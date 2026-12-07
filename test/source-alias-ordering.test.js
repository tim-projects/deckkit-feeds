const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { migrateSourceAliases } = require("../lib/sourceAliasMigration");
const { publishSourceAliases } = require("../lib/sourceAliases");
const { cleanupLegacyShards } = require("../lib/sourceAliasCleanup");

function requestedUrl() {
  return "https://feeds.example.com/rss";
}

function canonicalUrl() {
  return "https://example.com/rss";
}

function sourceMetadata(url = requestedUrl()) {
  return {
    u: Buffer.from(url).toString("base64"),
    h: "requested",
    etag: "etag",
    lastModified: "last-modified",
  };
}

function writeSource(directory, hash = "requested", url = requestedUrl()) {
  fs.writeFileSync(
    path.join(directory, `${hash}.json`),
    JSON.stringify(sourceMetadata(url)),
  );
}

function aliasMap(requested = "requested", canonical = "canonical") {
  return {
    version: 1,
    aliases: { [requested]: canonical },
    canonicalUrls: { [requested]: canonicalUrl() },
    guidHosts: {},
    guidAliases: {},
  };
}

function s3Mock(options = {}) {
  const operations = [];
  const objects = new Map(Object.entries(options.objects || {}));
  const published = options.published;

  return {
    operations,
    objects,
    send: async (command) => {
      const name = command.constructor.name;
      const key = command.input.Key;
      operations.push({ name, key });

      if (name === "PutObjectCommand") {
        objects.set(key, command.input.Body);
        return {};
      }
      if (name === "GetObjectCommand") {
        const body =
          key === "feeds/source-aliases.json" && published !== undefined
            ? published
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
            .filter((item) => item.startsWith(prefix))
            .map((item) => ({ Key: item })),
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

test("migration uploads canonical data before metadata and publication", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-alias-order-"),
  );
  try {
    writeSource(directory);
    const order = [];
    const aliases = aliasMap();

    await migrateSourceAliases({
      s3: s3Mock(),
      bucket: "bucket",
      sourcesDir: directory,
      migrations: [{ sourceHash: "requested", canonicalUrl: canonicalUrl() }],
      uploadCanonical: async ({ canonicalHash }) => {
        order.push("upload");
        return { success: true, sourceHash: canonicalHash };
      },
      migrateMetadata: (sourcePath, url, updates) => {
        order.push("metadata");
        return { sourcePath: path.join(directory, "canonical.json") };
      },
      publishAliases: async () => {
        order.push("publish");
        return aliases;
      },
    });

    assert.deepEqual(order, ["upload", "metadata", "publish"]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const failure of ["publication", "validation", "metadata"]) {
  test(`${failure} failure leaves the legacy shard recoverable`, async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "deckkit-alias-failure-"),
    );
    try {
      writeSource(directory);
      const s3 = s3Mock({ objects: { "feeds/requested.json": "[]" } });
      let uploadCount = 0;

      await assert.rejects(
        migrateSourceAliases({
          s3,
          bucket: "bucket",
          sourcesDir: directory,
          migrations: [
            { sourceHash: "requested", canonicalUrl: canonicalUrl() },
          ],
          uploadCanonical: async ({ canonicalHash }) => {
            uploadCount++;
            return { success: true, sourceHash: canonicalHash };
          },
          migrateMetadata: () => {
            if (failure === "metadata") throw new Error("metadata failed");
            return { sourcePath: path.join(directory, "canonical.json") };
          },
          publishAliases: async () => {
            if (failure === "publication")
              throw new Error("publication failed");
            throw new Error("validation failed");
          },
        }),
      );

      assert.equal(uploadCount, 1);
      assert.equal(s3.objects.has("feeds/requested.json"), true);
      assert.equal(
        s3.operations.some(
          (operation) => operation.name === "DeleteObjectCommand",
        ),
        false,
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("a later migration failure leaves earlier legacy shards recoverable", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-alias-later-"),
  );
  try {
    writeSource(directory, "first", "https://first.example/feed");
    writeSource(directory, "second", "https://second.example/feed");
    const s3 = s3Mock({
      objects: { "feeds/first.json": "[]", "feeds/second.json": "[]" },
    });

    await assert.rejects(
      migrateSourceAliases({
        s3,
        bucket: "bucket",
        sourcesDir: directory,
        migrations: [
          {
            sourceHash: "first",
            canonicalUrl: "https://first.example/canonical",
          },
          {
            sourceHash: "second",
            canonicalUrl: "https://second.example/canonical",
          },
        ],
        uploadCanonical: async ({ canonicalHash, sourceHash }) => {
          if (sourceHash === "second") throw new Error("later source failed");
          return { success: true, sourceHash: canonicalHash };
        },
        migrateMetadata: (sourcePath, url) => ({
          sourcePath: path.join(directory, `${url}.json`),
        }),
        publishAliases: async () => aliasMap(),
      }),
    );

    assert.equal(s3.objects.has("feeds/first.json"), true);
    assert.equal(s3.objects.has("feeds/second.json"), true);
    assert.equal(
      s3.operations.some(
        (operation) => operation.name === "DeleteObjectCommand",
      ),
      false,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("publication read-back mismatch does not write a validated local map", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-alias-validation-"),
  );
  try {
    writeSource(directory);
    const s3 = s3Mock({
      published: JSON.stringify(aliasMap("wrong", "canonical")),
    });

    await assert.rejects(
      publishSourceAliases(s3, {
        bucket: "bucket",
        sourcesDir: directory,
        aliasFile: path.join(directory, "source-aliases.json"),
      }),
    );

    assert.equal(
      fs.existsSync(path.join(directory, "source-aliases.json")),
      false,
    );
    assert.equal(
      s3.operations.some(
        (operation) => operation.name === "DeleteObjectCommand",
      ),
      false,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("cleanup is dry-run-first, handles fan-in, and is idempotent", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-alias-cleanup-"),
  );
  try {
    const aliases = {
      version: 1,
      aliases: { first: "canonical", second: "canonical" },
      canonicalUrls: { first: canonicalUrl(), second: canonicalUrl() },
      guidHosts: {},
      guidAliases: {},
    };
    const s3 = s3Mock({
      objects: {
        "feeds/canonical.json": JSON.stringify([{ g: "guid", h: "item" }]),
        "items/canonical/item.json": "{}",
        "feeds/first.json": "[]",
        "feeds/second.json": "[]",
        "items/first/old.json": "{}",
        "items/second/old.json": "{}",
      },
    });

    const dryRun = await cleanupLegacyShards({
      s3,
      bucket: "bucket",
      aliases,
      expectedAliases: aliases,
    });
    assert.equal(dryRun.verified.length, 2);
    assert.equal(
      s3.operations.some(
        (operation) => operation.name === "DeleteObjectCommand",
      ),
      false,
    );

    const first = await cleanupLegacyShards({
      s3,
      bucket: "bucket",
      aliases,
      expectedAliases: aliases,
      execute: true,
      allowDeletion: true,
    });
    assert.equal(first.deleted.length, 4);
    assert.equal(s3.objects.has("feeds/canonical.json"), true);
    assert.equal(s3.objects.has("feeds/first.json"), false);
    assert.equal(s3.objects.has("feeds/second.json"), false);

    const second = await cleanupLegacyShards({
      s3,
      bucket: "bucket",
      aliases,
      expectedAliases: aliases,
      execute: true,
      allowDeletion: true,
    });
    assert.deepEqual(second.deleted, []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("cleanup verifies every canonical item before deleting legacy shards", async () => {
  const aliases = aliasMap();
  const s3 = s3Mock({
    objects: {
      "feeds/canonical.json": JSON.stringify([{ g: "guid", h: "missing" }]),
      "feeds/requested.json": "[]",
    },
  });

  await assert.rejects(
    cleanupLegacyShards({
      s3,
      bucket: "bucket",
      aliases,
      expectedAliases: aliases,
      execute: true,
      allowDeletion: true,
    }),
  );

  assert.equal(s3.objects.has("feeds/requested.json"), true);
  assert.equal(
    s3.operations.some((operation) => operation.name === "DeleteObjectCommand"),
    false,
  );
});
