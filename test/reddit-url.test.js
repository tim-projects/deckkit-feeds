const assert = require("node:assert/strict");
const test = require("node:test");

const {
  canonicalizeFeedUrl,
  isRedditHostname,
  normalizeFeedHostname,
} = require("../lib/reddit");
const { getSourceHash } = require("../lib/sourceAliases");
const IngestorFactory = require("../lib/IngestorFactory");
const RSSIngestor = require("../lib/ingestors/RSSIngestor");
const RedditIngestor = require("../lib/ingestors/RedditIngestor");

test("recognizes every Reddit subdomain without matching unrelated hosts", () => {
  for (const host of [
    "reddit.com",
    "www.reddit.com",
    "old.reddit.com",
    "np.reddit.com",
    "oauth.reddit.com",
  ]) {
    assert.equal(isRedditHostname(host), true, host);
  }
  for (const host of [
    "notreddit.com",
    "reddit.com.example.org",
    "example.com",
  ]) {
    assert.equal(isRedditHostname(host), false, host);
  }
});

test("canonicalizes every Reddit feed host to reddit.com", () => {
  for (const host of [
    "reddit.com",
    "www.reddit.com",
    "old.reddit.com",
    "np.reddit.com",
    "oauth.reddit.com",
  ]) {
    assert.equal(normalizeFeedHostname(host), "reddit.com", host);
  }
  assert.equal(normalizeFeedHostname("www.example.com"), "example.com");
});

test("canonicalizes Reddit feed URLs while preserving their path and query", () => {
  assert.equal(
    canonicalizeFeedUrl(
      "https://old.reddit.com/r/selfhosted/top.rss?t=year&limit=5",
    ),
    "https://reddit.com/r/selfhosted/top.rss?t=year&limit=5",
  );
  assert.equal(
    canonicalizeFeedUrl("https://np.reddit.com/r/selfhosted/.rss"),
    "https://reddit.com/r/selfhosted/.rss",
  );
  assert.equal(
    canonicalizeFeedUrl("https://www.example.com/feed.xml"),
    "https://www.example.com/feed.xml",
  );
  assert.equal(canonicalizeFeedUrl("# commented feed"), "# commented feed");
});

test("keeps existing Reddit source hashes unchanged", () => {
  const path = "/r/selfhosted/top.rss?t=year&limit=5";
  const canonicalHash = getSourceHash(`https://reddit.com${path}`);

  for (const host of [
    "reddit.com",
    "www.reddit.com",
    "old.reddit.com",
    "np.reddit.com",
  ]) {
    assert.equal(getSourceHash(`https://${host}${path}`), canonicalHash, host);
  }
});

test("routes every Reddit subdomain to the Reddit ingestor", () => {
  for (const host of [
    "reddit.com",
    "www.reddit.com",
    "old.reddit.com",
    "np.reddit.com",
    "oauth.reddit.com",
  ]) {
    const ingestor = IngestorFactory.getIngestor(
      `https://${host}/r/selfhosted/top.rss`,
      { send: async () => ({}) },
      "bucket",
    );
    assert.ok(ingestor instanceof RedditIngestor, host);
  }
});

test("does not route unrelated hosts by URL substring", () => {
  const redditIngestor = IngestorFactory.getIngestor(
    "https://reddit.com/r/test/comments/x.com/test",
    { send: async () => ({}) },
    "bucket",
  );
  assert.ok(redditIngestor instanceof RedditIngestor);

  const unrelatedIngestor = IngestorFactory.getIngestor(
    "https://example.com/reddit.com/feed",
    { send: async () => ({}) },
    "bucket",
  );
  assert.ok(unrelatedIngestor instanceof RSSIngestor);
});
