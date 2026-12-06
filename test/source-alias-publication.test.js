const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { buildSourceAliasMap } = require("../lib/sourceAliasMap");

test("builds the publishable alias map from source metadata", () => {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "deckkit-alias-map-"),
    );
    try {
        const requestedUrl = "https://legacy.example/feed.xml";
        const canonicalUrl = "https://example.com/feed.xml";
        fs.writeFileSync(
            path.join(directory, "source.json"),
            JSON.stringify({
                u: Buffer.from(requestedUrl).toString("base64"),
                h: "source",
                canonicalUrl,
                requestedUrls: [requestedUrl],
                guidAliases: {
                    "https://www.example.com/post/1":
                        "https://example.com/post/1",
                },
                guidHostAliases: {
                    "www.example.com": "example.com",
                },
            }),
        );

        const aliases = buildSourceAliasMap(directory);

        assert.equal(Object.keys(aliases.aliases).length, 1);
        assert.equal(Object.keys(aliases.canonicalUrls).length, 1);
        assert.equal(aliases.guidHosts["www.example.com"], "example.com");
        assert.equal(
            aliases.guidAliases["https://www.example.com/post/1"],
            "https://example.com/post/1",
        );
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("manual reprocessing publishes and migrates before cleanup", () => {
    const workflow = fs.readFileSync(
        path.join(__dirname, "../.github/workflows/reprocess-feed.yml"),
        "utf8",
    );
    const publish = workflow.indexOf("Publish Source Alias Map");
    const migrate = workflow.indexOf("Migrate Remote User State");
    const cleanup = workflow.indexOf("Cleanup Stale Feed Items");

    assert.ok(publish >= 0);
    assert.ok(migrate > publish);
    assert.ok(cleanup > migrate);
    assert.match(workflow, /node scripts\/publish-source-aliases\.js/);
    assert.match(workflow, /npm run migrate-guid-state/);
    assert.match(workflow, /node scripts\/prune-feed-items\.js/);
});
