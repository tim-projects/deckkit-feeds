const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { GetObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
const { cleanupLegacyShards } = require("../lib/sourceAliasCleanup");
const { migrateSourceAliases } = require("../lib/sourceAliasMigration");
const { ALIAS_KEY, getSourceHash } = require("../lib/sourceAliases");

const requestedUrl = "https://feeds.example.com/rss";
const canonicalUrl = "https://example.com/rss";
const requestedHash = getSourceHash(requestedUrl);
const canonicalHash = getSourceHash(canonicalUrl);
const itemHash = "canonical-item";
const itemGuid = "https://example.com/posts/alias-regression";

function sourceMetadata(url, hash) {
  return {
    u: Buffer.from(url).toString("base64"),
    h: hash,
    etag: "etag",
    lastModified: "last-modified",
  };
}

function writeSource(directory, hash, url) {
  fs.writeFileSync(
    path.join(directory, `${hash}.json`),
    JSON.stringify(sourceMetadata(url, hash)),
  );
}

function r2Mock(options = {}) {
  const operations = [];
  const objects = new Map(Object.entries(options.objects || {}));
  const failPut = options.failPut || (() => false);
  const publishedBody = options.publishedBody;

  return {
    operations,
    objects,
    send: async (command) => {
      const name = command.constructor.name;
      const key = command.input.Key;
      operations.push({ name, key });

      if (name === "PutObjectCommand") {
        if (failPut(command)) throw new Error(`upload failed: ${key}`);
        objects.set(key, command.input.Body);
        return {};
      }
      if (name === "GetObjectCommand") {
        const body =
          key === ALIAS_KEY && publishedBody !== undefined
            ? publishedBody
            : objects.get(key);
        if (body === undefined) {
          const error = new Error(`Missing ${key}`);
          error.name = "NotFound";
          error.$metadata = { httpStatusCode: 404 };
          throw error;
        }
        return { Body: { transformToString: async () => body } };
      }
      if (name === "HeadObjectCommand") {
        if (!objects.has(key)) {
          const error = new Error(`Missing ${key}`);
          error.name = "NotFound";
          error.$metadata = { httpStatusCode: 404 };
          throw error;
        }
        return {};
      }
      if (name === "ListObjectsV2Command") {
        const prefix = command.input.Prefix;
        return {
          Contents: [...objects.keys()]
            .filter((objectKey) => objectKey.startsWith(prefix))
            .map((objectKey) => ({ Key: objectKey })),
        };
      }
      if (name === "DeleteObjectCommand") {
        objects.delete(key);
        return {};
      }
      throw new Error(`Unexpected command ${name}`);
    },
  };
}

function legacyObjects(hash = requestedHash) {
  return {
    [`feeds/${hash}.json`]: JSON.stringify([{ g: itemGuid, h: itemHash }]),
    [`items/${hash}/${itemHash}.json`]: JSON.stringify({
      guid: itemGuid,
      title: "Legacy alias item",
      description: "Legacy alias item",
    }),
  };
}

function canonicalObjects(hash = canonicalHash) {
  return {
    [`feeds/${hash}.json`]: JSON.stringify([{ g: itemGuid, h: itemHash }]),
    [`items/${hash}/${itemHash}.json`]: JSON.stringify({
      guid: itemGuid,
      title: "Canonical alias item",
      description: "Canonical alias item",
    }),
  };
}

async function assertReadableFeed(s3, hash, title) {
  const manifest = await s3.send(
    new GetObjectCommand({
      Bucket: "bucket",
      Key: `feeds/${hash}.json`,
    }),
  );
  const entries = JSON.parse(await manifest.Body.transformToString());
  assert.equal(entries.length, 1);
  const item = await s3.send(
    new GetObjectCommand({
      Bucket: "bucket",
      Key: `items/${hash}/${entries[0].h}.json`,
    }),
  );
  assert.equal(JSON.parse(await item.Body.transformToString()).title, title);
}

async function uploadCanonical(s3, canonicalHash) {
  await s3.send(
    new PutObjectCommand({
      Bucket: "bucket",
      Key: `items/${canonicalHash}/${itemHash}.json`,
      Body: JSON.stringify({
        guid: itemGuid,
        title: "Canonical alias item",
        description: "Canonical alias item",
      }),
    }),
  );
  await s3.send(
    new PutObjectCommand({
      Bucket: "bucket",
      Key: `feeds/${canonicalHash}.json`,
      Body: JSON.stringify([{ g: itemGuid, h: itemHash }]),
    }),
  );
  return { success: true, sourceHash: canonicalHash };
}

function operationIndex(operations, name, key) {
  return operations.findIndex(
    (operation) => operation.name === name && operation.key === key,
  );
}

function temporarySources(t) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-alias-user-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("successful publication keeps old clients readable and deletes only after validation", async (t) => {
  const sourcesDir = temporarySources(t);
  writeSource(sourcesDir, requestedHash, requestedUrl);
  const s3 = r2Mock({ objects: { ...legacyObjects(), ...canonicalObjects() } });

  const result = await migrateSourceAliases({
    s3,
    bucket: "bucket",
    sourcesDir,
    aliasFile: path.join(sourcesDir, "source-aliases.json"),
    migrations: [{ sourceHash: requestedHash, canonicalUrl }],
    uploadCanonical: () => uploadCanonical(s3, canonicalHash),
  });

  assert.equal(result.aliases.aliases[requestedHash], canonicalHash);
  await assertReadableFeed(s3, requestedHash, "Legacy alias item");
  await assertReadableFeed(s3, canonicalHash, "Canonical alias item");
  assert.equal(
    s3.operations.some((operation) => operation.name === "DeleteObjectCommand"),
    false,
  );

  const aliasPut = operationIndex(s3.operations, "PutObjectCommand", ALIAS_KEY);
  const aliasValidation = operationIndex(
    s3.operations,
    "GetObjectCommand",
    ALIAS_KEY,
  );
  assert.ok(aliasPut >= 0);
  assert.ok(aliasValidation > aliasPut);

  const cleanup = await cleanupLegacyShards({
    s3,
    bucket: "bucket",
    aliases: result.aliases,
    expectedAliases: result.aliases,
    execute: true,
    allowDeletion: true,
  });

  assert.equal(cleanup.deleted.length, 2);
  assert.equal(s3.objects.has(`feeds/${requestedHash}.json`), false);
  assert.equal(
    s3.objects.has(`items/${requestedHash}/${itemHash}.json`),
    false,
  );
  const firstDelete = operationIndex(
    s3.operations,
    "DeleteObjectCommand",
    `feeds/${requestedHash}.json`,
  );
  assert.ok(firstDelete > aliasValidation);
});

test("alias map upload failure leaves the requested feed readable", async (t) => {
  const sourcesDir = temporarySources(t);
  writeSource(sourcesDir, requestedHash, requestedUrl);
  const s3 = r2Mock({
    objects: { ...legacyObjects(), ...canonicalObjects() },
    failPut: (command) => command.input.Key === ALIAS_KEY,
  });

  await assert.rejects(
    migrateSourceAliases({
      s3,
      bucket: "bucket",
      sourcesDir,
      aliasFile: path.join(sourcesDir, "source-aliases.json"),
      migrations: [{ sourceHash: requestedHash, canonicalUrl }],
      uploadCanonical: () => uploadCanonical(s3, canonicalHash),
    }),
    /upload failed/,
  );

  await assertReadableFeed(s3, requestedHash, "Legacy alias item");
  assert.equal(
    s3.operations.some((operation) => operation.name === "DeleteObjectCommand"),
    false,
  );
});

test("alias map validation failure leaves the requested feed readable", async (t) => {
  const sourcesDir = temporarySources(t);
  writeSource(sourcesDir, requestedHash, requestedUrl);
  const invalidMap = JSON.stringify({
    version: 1,
    aliases: { wrong: canonicalHash },
    canonicalUrls: { wrong: canonicalUrl },
    guidHosts: {},
    guidAliases: {},
  });
  const s3 = r2Mock({
    objects: { ...legacyObjects(), ...canonicalObjects() },
    publishedBody: invalidMap,
  });

  await assert.rejects(
    migrateSourceAliases({
      s3,
      bucket: "bucket",
      sourcesDir,
      aliasFile: path.join(sourcesDir, "source-aliases.json"),
      migrations: [{ sourceHash: requestedHash, canonicalUrl }],
      uploadCanonical: () => uploadCanonical(s3, canonicalHash),
    }),
    /failed validation/,
  );

  await assertReadableFeed(s3, requestedHash, "Legacy alias item");
  assert.equal(
    fs.existsSync(path.join(sourcesDir, "source-aliases.json")),
    false,
  );
  assert.equal(
    s3.operations.some((operation) => operation.name === "DeleteObjectCommand"),
    false,
  );
});

test("metadata failure leaves the requested feed readable and can be retried", async (t) => {
  const sourcesDir = temporarySources(t);
  writeSource(sourcesDir, requestedHash, requestedUrl);
  const s3 = r2Mock({ objects: { ...legacyObjects(), ...canonicalObjects() } });
  let failMetadata = true;

  await assert.rejects(
    migrateSourceAliases({
      s3,
      bucket: "bucket",
      sourcesDir,
      aliasFile: path.join(sourcesDir, "source-aliases.json"),
      migrations: [{ sourceHash: requestedHash, canonicalUrl }],
      uploadCanonical: () => uploadCanonical(s3, canonicalHash),
      migrateMetadata: () => {
        if (failMetadata) throw new Error("metadata failed");
        throw new Error("unreachable");
      },
    }),
    /metadata failed/,
  );

  await assertReadableFeed(s3, requestedHash, "Legacy alias item");
  failMetadata = false;
  const retried = await migrateSourceAliases({
    s3,
    bucket: "bucket",
    sourcesDir,
    aliasFile: path.join(sourcesDir, "source-aliases.json"),
    migrations: [{ sourceHash: requestedHash, canonicalUrl }],
    uploadCanonical: () => uploadCanonical(s3, canonicalHash),
    migrateMetadata: (sourcePath, url, updates) => {
      const { migrateSourceFile } = require("../lib/sourceMetadata");
      return migrateSourceFile(sourcePath, url, updates);
    },
  });
  assert.equal(retried.aliases.aliases[requestedHash], canonicalHash);
});

test("a later-feed failure leaves the earlier requested feed readable", async (t) => {
  const sourcesDir = temporarySources(t);
  const firstUrl = "https://first.example/feed";
  const secondUrl = "https://second.example/feed";
  const firstHash = getSourceHash(firstUrl);
  const secondHash = getSourceHash(secondUrl);
  writeSource(sourcesDir, firstHash, firstUrl);
  writeSource(sourcesDir, secondHash, secondUrl);
  const s3 = r2Mock({
    objects: {
      ...legacyObjects(firstHash),
      ...legacyObjects(secondHash),
      ...canonicalObjects(),
    },
  });

  await assert.rejects(
    migrateSourceAliases({
      s3,
      bucket: "bucket",
      sourcesDir,
      aliasFile: path.join(sourcesDir, "source-aliases.json"),
      migrations: [
        { sourceHash: firstHash, canonicalUrl: canonicalUrl },
        { sourceHash: secondHash, canonicalUrl: canonicalUrl },
      ],
      uploadCanonical: async ({ canonicalHash: targetHash, sourceHash }) => {
        if (sourceHash === secondHash) throw new Error("later feed failed");
        return uploadCanonical(s3, targetHash);
      },
    }),
    /later feed failed/,
  );

  await assertReadableFeed(s3, firstHash, "Legacy alias item");
  await assertReadableFeed(s3, secondHash, "Legacy alias item");
  assert.equal(
    s3.operations.some((operation) => operation.name === "DeleteObjectCommand"),
    false,
  );
});

test("fan-in publication cleans both legacy shards only after map validation", async (t) => {
  const sourcesDir = temporarySources(t);
  const firstUrl = "https://first.example/feed";
  const secondUrl = "https://second.example/feed";
  const firstHash = getSourceHash(firstUrl);
  const secondHash = getSourceHash(secondUrl);
  writeSource(sourcesDir, firstHash, firstUrl);
  writeSource(sourcesDir, secondHash, secondUrl);
  const s3 = r2Mock({
    objects: {
      ...legacyObjects(firstHash),
      ...legacyObjects(secondHash),
      ...canonicalObjects(),
    },
  });

  const result = await migrateSourceAliases({
    s3,
    bucket: "bucket",
    sourcesDir,
    aliasFile: path.join(sourcesDir, "source-aliases.json"),
    migrations: [
      { sourceHash: firstHash, canonicalUrl },
      { sourceHash: secondHash, canonicalUrl },
    ],
    uploadCanonical: () => uploadCanonical(s3, canonicalHash),
  });

  assert.equal(result.aliases.aliases[firstHash], canonicalHash);
  assert.equal(result.aliases.aliases[secondHash], canonicalHash);
  await assertReadableFeed(s3, firstHash, "Legacy alias item");
  await assertReadableFeed(s3, secondHash, "Legacy alias item");

  const cleanup = await cleanupLegacyShards({
    s3,
    bucket: "bucket",
    aliases: result.aliases,
    expectedAliases: result.aliases,
    execute: true,
    allowDeletion: true,
  });
  assert.equal(cleanup.deleted.length, 4);
  assert.equal(s3.objects.has(`feeds/${firstHash}.json`), false);
  assert.equal(s3.objects.has(`feeds/${secondHash}.json`), false);
  assert.equal(s3.objects.has(`feeds/${canonicalHash}.json`), true);

  const aliasValidation = operationIndex(
    s3.operations,
    "GetObjectCommand",
    ALIAS_KEY,
  );
  const firstDelete = operationIndex(
    s3.operations,
    "DeleteObjectCommand",
    `feeds/${firstHash}.json`,
  );
  assert.ok(firstDelete > aliasValidation);
});

test("cleanup is idempotent and preserves legacy shards when canonical data is missing", async (t) => {
  const sourcesDir = temporarySources(t);
  writeSource(sourcesDir, requestedHash, requestedUrl);
  const aliases = {
    version: 1,
    aliases: { [requestedHash]: canonicalHash },
    canonicalUrls: { [requestedHash]: canonicalUrl },
    guidHosts: {},
    guidAliases: {},
  };
  const s3 = r2Mock({ objects: legacyObjects() });

  await assert.rejects(
    cleanupLegacyShards({
      s3,
      bucket: "bucket",
      aliases,
      expectedAliases: aliases,
      execute: true,
      allowDeletion: true,
    }),
    /Missing feeds|canonical manifest/i,
  );
  await assertReadableFeed(s3, requestedHash, "Legacy alias item");

  for (const [key, body] of Object.entries(canonicalObjects())) {
    s3.objects.set(key, body);
  }
  const first = await cleanupLegacyShards({
    s3,
    bucket: "bucket",
    aliases,
    expectedAliases: aliases,
    execute: true,
    allowDeletion: true,
  });
  assert.equal(first.deleted.length, 2);
  const second = await cleanupLegacyShards({
    s3,
    bucket: "bucket",
    aliases,
    expectedAliases: aliases,
    execute: true,
    allowDeletion: true,
  });
  assert.deepEqual(second.deleted, []);
});
