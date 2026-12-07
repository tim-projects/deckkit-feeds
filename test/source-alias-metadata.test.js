const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { buildSourceAliases, getSourceHash } = require("../lib/sourceAliases");
const { migrateSourceFile } = require("../lib/sourceMetadata");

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
