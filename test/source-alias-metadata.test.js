const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { buildSourceAliases, getSourceHash } = require("../lib/sourceAliases");
const { migrateSourceFile, updateSource } = require("../lib/sourceMetadata");

test("metadata migration keeps both URL identities when hashes match", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-source-metadata-canonical-"),
  );
  try {
    const requestedUrl = "https://www.example.com/rss";
    const canonicalUrl = "https://example.com/rss";
    const canonicalHash = getSourceHash(canonicalUrl);
    const sourcePath = path.join(directory, `${canonicalHash}.json`);
    fs.writeFileSync(
      sourcePath,
      JSON.stringify({
        u: Buffer.from(requestedUrl).toString("base64"),
        h: canonicalHash,
      }),
    );

    const migrated = migrateSourceFile(sourcePath, canonicalUrl, {
      guidHostAliases: { "www.example.com": "example.com" },
    });

    assert.equal(migrated.sourceHash, canonicalHash);
    assert.equal(migrated.sourcePath, sourcePath);
    assert.equal(migrated.source.canonicalUrl, canonicalUrl);
    assert.deepEqual(migrated.source.requestedUrls, [requestedUrl]);
    assert.equal(
      migrated.source.guidHostAliases["www.example.com"],
      "example.com",
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("successful source update preserves recorded aliases when fetch derives none", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-source-update-"),
  );
  try {
    const sourcePath = path.join(directory, "source.json");
    const source = {
      guidAliases: { "https://old.example/post": "https://example.com/post" },
      guidHostAliases: { "www.example.com": "example.com" },
    };
    fs.writeFileSync(sourcePath, JSON.stringify(source));

    updateSource(source, sourcePath, {
      etag: "etag",
      lastModified: "last-modified",
      failures: 0,
      canonicalUrl: "https://example.com/rss",
      guidAliases: {},
      guidHostAliases: {},
    });

    const updated = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
    assert.deepEqual(updated.guidAliases, {
      "https://old.example/post": "https://example.com/post",
    });
    assert.deepEqual(updated.guidHostAliases, {
      "www.example.com": "example.com",
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("metadata migration merges fan-in requested URLs under one canonical source", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-source-metadata-"),
  );
  try {
    const firstUrl = "https://first.example/feed";
    const secondUrl = "https://second.example/feed";
    const canonical = "https://example.com/feed";
    const firstHash = getSourceHash(firstUrl);
    const secondHash = getSourceHash(secondUrl);
    const canonicalHash = getSourceHash(canonical);

    fs.writeFileSync(
      path.join(directory, `${firstHash}.json`),
      JSON.stringify({
        u: Buffer.from(firstUrl).toString("base64"),
        h: firstHash,
      }),
    );
    fs.writeFileSync(
      path.join(directory, `${secondHash}.json`),
      JSON.stringify({
        u: Buffer.from(secondUrl).toString("base64"),
        h: secondHash,
      }),
    );

    migrateSourceFile(path.join(directory, `${firstHash}.json`), canonical);
    migrateSourceFile(path.join(directory, `${secondHash}.json`), canonical);

    const aliases = buildSourceAliases(directory);
    assert.equal(aliases.aliases[firstHash], canonicalHash);
    assert.equal(aliases.aliases[secondHash], canonicalHash);
    assert.equal(aliases.canonicalUrls[firstHash], canonical);
    assert.equal(aliases.canonicalUrls[secondHash], canonical);
    assert.equal(
      fs.existsSync(path.join(directory, `${firstHash}.json`)),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(directory, `${secondHash}.json`)),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(directory, `${canonicalHash}.json`)),
      true,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
