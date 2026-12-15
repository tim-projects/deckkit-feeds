const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");

const {
  candidateHostnames,
  canonicalizeFeedItemUrl,
  feedsMatch,
  resolveFeedAlias,
} = require("../lib/feedAlias");

function feedXml(host, title = "Example Feed") {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><item><guid>https://${host}/post/1</guid><link>https://${host}/post/1</link></item><item><guid>https://${host}/post/2</guid><link>https://${host}/post/2</link></item><item><guid>https://${host}/post/3</guid><link>https://${host}/post/3</link></item></channel></rss>`;
}

test("generates parent hostname candidates without reducing to a public suffix", () => {
  assert.deepEqual(candidateHostnames("www.example.com"), ["example.com"]);
  assert.deepEqual(candidateHostnames("feeds.example.com"), ["example.com"]);
  assert.deepEqual(candidateHostnames("a.b.example.com"), ["example.com"]);
  assert.deepEqual(candidateHostnames("feeds.example.co.uk"), [
    "example.co.uk",
  ]);
  assert.deepEqual(candidateHostnames("example.co.uk"), []);
});

test("matches feeds by title and item identities", () => {
  const original = {
    title: "Example Feed",
    items: [
      { guid: "https://feeds.example.com/1" },
      { guid: "https://feeds.example.com/2" },
      { guid: "https://feeds.example.com/3" },
    ],
  };
  const candidate = {
    title: " Example Feed ",
    items: [
      { guid: "https://example.com/1" },
      { guid: "https://example.com/2" },
      { guid: "https://example.com/3" },
    ],
  };

  assert.equal(feedsMatch(original, candidate), true);
  assert.equal(
    feedsMatch(original, { ...candidate, title: "Different Feed" }),
    false,
  );
  assert.equal(
    feedsMatch(original, {
      ...candidate,
      items: [{ guid: "https://example.com/1" }],
    }),
    false,
  );
  assert.equal(
    feedsMatch(original, {
      ...candidate,
      items: [
        { guid: "https://example.com/1" },
        { guid: "https://example.com/2" },
      ],
    }),
    false,
  );
  assert.equal(
    feedsMatch(original, {
      ...candidate,
      items: [
        { guid: "https://example.com/1" },
        { guid: "https://example.com/2" },
        { guid: "https://example.com/3" },
        { guid: "https://example.com/4" },
      ],
    }),
    true,
  );
  assert.equal(
    feedsMatch(original, {
      ...candidate,
      items: [
        { guid: "https://example.com/x" },
        { guid: "https://example.com/y" },
        { guid: "https://example.com/z" },
      ],
    }),
    false,
  );
});

test("matches item identities by path and query while ignoring host", () => {
  const original = {
    title: "Example Feed",
    items: [
      { guid: "https://feeds.example.com/1?mode=a" },
      { guid: "https://feeds.example.com/2?mode=a" },
      { guid: "https://feeds.example.com/3?mode=a" },
    ],
  };
  const candidate = {
    title: "Example Feed",
    items: [
      { guid: "https://example.com/1?mode=a" },
      { guid: "https://example.com/2?mode=a" },
      { guid: "https://example.com/3?mode=a" },
    ],
  };
  const differentQuery = {
    ...candidate,
    items: candidate.items.map((item) => ({
      guid: item.guid.replace("mode=a", "mode=b"),
    })),
  };

  assert.equal(feedsMatch(original, candidate), true);
  assert.equal(feedsMatch(original, differentQuery), false);
});

test("resolves a matching parent feed and records its canonical host", async () => {
  const requested = [];
  const result = await resolveFeedAlias(
    "https://feeds.example.com/rss",
    async (url, isCandidate) => {
      requested.push(url);
      const host = new URL(url).hostname;
      return { xml: feedXml(host), modified: true, isCandidate };
    },
  );

  assert.deepEqual(requested, [
    "https://feeds.example.com/rss",
    "https://example.com/rss",
  ]);
  assert.equal(result.canonicalUrl, "https://example.com/rss");
  assert.equal(result.canonicalHost, "example.com");
  assert.equal(result.sourceHost, "feeds.example.com");
});

test("persists a canonical URL for subsequent ingestion", async () => {
  const ingestor = new (require("../lib/ingestors/RSSIngestor"))(
    { send: async () => ({}) },
    "bucket",
  );
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const host = new URL(url).hostname;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/rss+xml" }),
      text: async () => feedXml(host),
    };
  };

  try {
    const result = await ingestor.fetch("https://feeds.example.com/rss");
    assert.equal(result.canonicalUrl, "https://example.com/rss");
  } finally {
    global.fetch = originalFetch;
  }
});

test("keeps the original feed when no candidate matches", async () => {
  const result = await resolveFeedAlias(
    "https://feeds.example.com/rss",
    async (url) => {
      const host = new URL(url).hostname;
      return { xml: feedXml(host, host), modified: true };
    },
  );

  assert.equal(result.canonicalUrl, undefined);
  assert.equal(result.canonicalHost, "feeds.example.com");
});

test("canonicalizes only GUID and link hosts owned by the feed", () => {
  assert.equal(
    canonicalizeFeedItemUrl(
      "https://feeds.example.com/post/1",
      "example.com",
      "feeds.example.com",
    ),
    "https://example.com/post/1",
  );
  assert.equal(
    canonicalizeFeedItemUrl(
      "https://www.example.com/post/1",
      "example.com",
      "feeds.example.com",
    ),
    "https://example.com/post/1",
  );
  assert.equal(
    canonicalizeFeedItemUrl(
      "https://other.example/post/1",
      "example.com",
      "feeds.example.com",
    ),
    "https://other.example/post/1",
  );
  assert.equal(
    canonicalizeFeedItemUrl(
      "https://unrelated.test/post/1",
      "example.com",
      "feeds.example.com",
    ),
    "https://unrelated.test/post/1",
  );
});

test("gives matching alias GUIDs the same item hash", () => {
  const hash = (value) =>
    crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
  const originalGuid = canonicalizeFeedItemUrl(
    "https://feeds.example.com/post/1",
    "example.com",
    "feeds.example.com",
  );
  const candidateGuid = canonicalizeFeedItemUrl(
    "https://example.com/post/1",
    "example.com",
    "feeds.example.com",
  );

  assert.equal(originalGuid, candidateGuid);
  assert.equal(hash(originalGuid), hash(candidateGuid));
});
