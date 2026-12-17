const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { getSourceHash } = require("../lib/sourceAliases");
const {
  buildSourceAliases,
  resolveSourceHash,
} = require("../lib/sourceAliases");
const { migrateSourceFile } = require("../lib/sourceMetadata");

test("maps a requested source hash to the canonical source hash", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deckkit-source-aliases-"));
  const requestedUrl = "https://feeds.example.com/rss";
  const canonicalUrl = "https://example.com/rss";
  const requestedHash = getSourceHash(requestedUrl);
  const canonicalHash = getSourceHash(canonicalUrl);

  fs.writeFileSync(
    path.join(dir, `${requestedHash}.json`),
    JSON.stringify({
      u: Buffer.from(requestedUrl).toString("base64"),
      h: requestedHash,
      canonicalUrl,
      requestedUrls: [requestedUrl],
      guidHostAliases: { "feeds.example.com": "example.com" },
    }),
  );

  const aliases = buildSourceAliases(dir);
  assert.equal(aliases.aliases[requestedHash], canonicalHash);
  assert.equal(aliases.canonicalUrls[requestedHash], canonicalUrl);
  assert.equal(aliases.guidHosts["feeds.example.com"], "example.com");
});

test("resolves a requested hash through the alias map", () => {
  const requestedHash = "requested";
  const canonicalHash = "canonical";
  const aliases = { aliases: { [requestedHash]: canonicalHash } };

  assert.equal(resolveSourceHash(requestedHash, aliases), canonicalHash);
  assert.equal(resolveSourceHash(canonicalHash, aliases), canonicalHash);
});

test("resolves a canonical URL when the source hash did not change", () => {
  const canonicalUrl = "https://example.com/rss";
  const sourceHash = getSourceHash(canonicalUrl);
  const aliases = { canonicalUrls: { [sourceHash]: canonicalUrl } };

  assert.equal(resolveSourceHash(sourceHash, aliases), sourceHash);
});

test("keeps a canonical URL when requested and canonical hashes match", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-source-canonical-"),
  );
  const requestedUrl = "https://www.example.com/rss";
  const canonicalUrl = "https://example.com/rss";
  const sourceHash = getSourceHash(canonicalUrl);

  fs.writeFileSync(
    path.join(dir, `${sourceHash}.json`),
    JSON.stringify({
      u: Buffer.from(canonicalUrl).toString("base64"),
      h: sourceHash,
      canonicalUrl,
      requestedUrls: [requestedUrl],
      guidHostAliases: { "www.example.com": "example.com" },
    }),
  );

  const aliases = buildSourceAliases(dir);
  assert.equal(aliases.aliases[sourceHash], undefined);
  assert.equal(aliases.canonicalUrls[sourceHash], canonicalUrl);
  assert.equal(aliases.guidHosts["www.example.com"], "example.com");
});

test("merges alias metadata when two requested URLs share a canonical source", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deckkit-source-merge-"));
  const requestedUrl = "https://feeds.example.com/rss";
  const canonicalUrl = "https://example.com/rss";
  const requestedHash = getSourceHash(requestedUrl);
  const canonicalHash = getSourceHash(canonicalUrl);
  const sourcePath = path.join(dir, `${requestedHash}.json`);

  fs.writeFileSync(
    sourcePath,
    JSON.stringify({
      u: Buffer.from(requestedUrl).toString("base64"),
      h: requestedHash,
      guidAliases: {
        "https://feeds.example.com/old": "https://example.com/old",
      },
    }),
  );
  fs.writeFileSync(
    path.join(dir, `${canonicalHash}.json`),
    JSON.stringify({
      u: Buffer.from(canonicalUrl).toString("base64"),
      h: canonicalHash,
      requestedUrls: ["https://example.com/rss"],
      guidAliases: {
        "https://example.com/existing": "https://example.com/existing",
      },
      guidHostAliases: { "example.com": "example.com" },
    }),
  );

  const migrated = migrateSourceFile(sourcePath, canonicalUrl, {
    guidHostAliases: { "feeds.example.com": "example.com" },
  });

  assert.deepEqual(migrated.source.requestedUrls.sort(), [
    "https://example.com/rss",
    "https://feeds.example.com/rss",
  ]);
  assert.equal(
    migrated.source.guidAliases["https://feeds.example.com/old"],
    "https://example.com/old",
  );
  assert.equal(
    migrated.source.guidAliases["https://example.com/existing"],
    "https://example.com/existing",
  );
  assert.equal(
    migrated.source.guidHostAliases["feeds.example.com"],
    "example.com",
  );
});

test("migrates source metadata to the canonical source file", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-source-migration-"),
  );
  const requestedUrl = "https://feeds.example.com/rss";
  const canonicalUrl = "https://example.com/rss";
  const requestedHash = getSourceHash(requestedUrl);
  const canonicalHash = getSourceHash(canonicalUrl);
  const sourcePath = path.join(dir, `${requestedHash}.json`);

  fs.writeFileSync(
    sourcePath,
    JSON.stringify({
      u: Buffer.from(requestedUrl).toString("base64"),
      h: requestedHash,
    }),
  );

  const migrated = migrateSourceFile(sourcePath, canonicalUrl, {
    guidHostAliases: { "feeds.example.com": "example.com" },
  });

  assert.equal(migrated.sourceHash, canonicalHash);
  assert.equal(fs.existsSync(sourcePath), false);
  assert.equal(fs.existsSync(migrated.sourcePath), true);
  assert.deepEqual(migrated.source.requestedUrls, [requestedUrl]);
  assert.equal(
    migrated.source.guidHostAliases["feeds.example.com"],
    "example.com",
  );
});
