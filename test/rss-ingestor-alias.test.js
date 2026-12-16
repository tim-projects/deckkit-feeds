const assert = require("node:assert/strict");
const test = require("node:test");

const RSSIngestor = require("../lib/ingestors/RSSIngestor");
const { getSourceHash } = require("../lib/sourceAliases");

test("ingestor fetches the persisted canonical URL", async () => {
  const requestedUrl = "https://www.example.com/rss";
  const canonicalUrl = "https://example.com/rss";
  let fetchedUrl;
  const ingestor = new RSSIngestor(
    {
      send: async (command) => {
        if (command.constructor.name === "GetObjectCommand") {
          return { Body: { transformToString: async () => "[]" } };
        }
        return {};
      },
    },
    "bucket",
  );
  ingestor.fetch = async (url) => {
    fetchedUrl = url;
    return { modified: false };
  };

  const result = await ingestor.process(
    { u: Buffer.from(requestedUrl).toString("base64"), canonicalUrl },
    getSourceHash(requestedUrl),
    requestedUrl,
  );

  assert.equal(fetchedUrl, canonicalUrl);
  assert.equal(result.canonicalUrl, canonicalUrl);
  assert.equal(result.sourceHash, getSourceHash(canonicalUrl));
});

test("ingestor uploads canonical data without deleting the legacy shard", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/rss+xml" }),
    text: async () =>
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Example</title><item><guid>https://example.com/post/1</guid><link>https://example.com/post/1</link></item></channel></rss>',
  });

  const uploads = [];
  const deletions = [];
  const s3 = {
    send: async (command) => {
      if (command.constructor.name === "DeleteObjectCommand") {
        deletions.push(command.input.Key);
        return {};
      }
      if (command.constructor.name === "GetObjectCommand") {
        return { Body: { transformToString: async () => "[]" } };
      }
      uploads.push(command.input.Key);
      return {};
    },
  };

  try {
    const requestedUrl = "https://feeds.example.com/rss";
    const canonical = "https://example.com/rss";
    const result = await new RSSIngestor(s3, "bucket").process(
      {
        u: Buffer.from(requestedUrl).toString("base64"),
        canonicalUrl: canonical,
      },
      getSourceHash(requestedUrl),
      requestedUrl,
    );

    assert.equal(result.sourceHash, getSourceHash(canonical));
    assert.ok(uploads.includes(`feeds/${getSourceHash(canonical)}.json`));
    assert.ok(
      uploads.includes(
        `items/${getSourceHash(canonical)}/${result.manifest[0].h}.json`,
      ),
    );
    assert.deepEqual(deletions, []);
  } finally {
    global.fetch = originalFetch;
  }
});
