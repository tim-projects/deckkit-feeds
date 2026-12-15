const assert = require("node:assert/strict");
const test = require("node:test");
const Parser = require("rss-parser");

const RedditIngestor = require("../lib/ingestors/RedditIngestor");
const IngestorFactory = require("../lib/IngestorFactory");

const s3 = { send: async () => ({}) };

test("routes Reddit feeds to the Reddit ingestor", () => {
  const ingestor = IngestorFactory.getIngestor(
    "https://old.reddit.com/r/selfhosted/top.rss",
    s3,
    "bucket",
  );

  assert.ok(ingestor instanceof RedditIngestor);
});

test("maps top, time filter, and limit to native Reddit and fallback URLs", () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const request = ingestor.getRequest(
    "https://old.reddit.com/r/selfhosted/top.rss?t=year&limit=5",
  );

  assert.equal(request.subreddit, "selfhosted");
  assert.equal(request.sort, "top");
  assert.equal(request.time, "year");
  assert.equal(request.limit, 5);
  assert.equal(
    request.nativeUrl,
    "https://reddit.com/r/selfhosted/top/.rss?t=year&limit=5",
  );
  assert.equal(request.fallbackType, "ranked");
  assert.equal(
    request.fallbackUrl,
    "https://redlib.zanity.net/r/selfhosted/top?sort=top&t=year&limit=5",
  );
});

test("preserves every supported sort and time filter", () => {
  const ingestor = new RedditIngestor(s3, "bucket");

  for (const sort of ["top", "new", "hot", "rising", "controversial"]) {
    for (const time of ["hour", "day", "week", "month", "year", "all"]) {
      const request = ingestor.getRequest(
        `https://reddit.com/r/test/${sort}.rss?t=${time}&limit=7`,
      );
      assert.equal(request.sort, sort);
      assert.equal(request.time, time);
      assert.equal(request.limit, 7);
      assert.equal(request.fallbackType, "ranked");
      assert.match(request.fallbackUrl, new RegExp(`sort=${sort}`));
      assert.match(request.fallbackUrl, new RegExp(`t=${time}`));
    }
  }
});

test("uses Arctic Shift only for feeds without sort or query parameters", () => {
  const ingestor = new RedditIngestor(s3, "bucket");

  for (const feedUrl of [
    "https://old.reddit.com/r/selfhosted.rss",
    "https://old.reddit.com/r/selfhosted/.rss",
  ]) {
    const request = ingestor.getRequest(feedUrl);

    assert.equal(request.subreddit, "selfhosted");
    assert.equal(request.sort, null);
    assert.equal(request.time, null);
    assert.equal(request.limit, 25);
    assert.equal(request.nativeUrl, "https://reddit.com/r/selfhosted/.rss");
    assert.equal(request.fallbackType, "archive");
    assert.equal(
      request.fallbackUrl,
      "https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=selfhosted&sort=desc&limit=25&md2html=true",
    );
  }
});

test("rejects unsupported ranked query parameters", () => {
  const ingestor = new RedditIngestor(s3, "bucket");

  assert.throws(
    () =>
      ingestor.getRequest(
        "https://old.reddit.com/r/selfhosted/top.rss?t=year&limit=5&after=abc",
      ),
    /Unsupported Reddit parameter: after/,
  );
});

test("attempts native Reddit RSS before fallback", async () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const requests = [];
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    requests.push(url);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/rss+xml" }),
      text: async () =>
        '<?xml version="1.0"?><rss version="2.0"><channel><title>Native</title></channel></rss>',
    };
  };

  try {
    const result = await ingestor.fetch(
      "https://reddit.com/r/test/top.rss?t=year&limit=5",
    );
    assert.equal(result.modified, true);
    assert.deepEqual(requests, [
      "https://reddit.com/r/test/top/.rss?t=year&limit=5",
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("keeps native Reddit GUIDs on the legacy identity host", async () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const nativeXml =
    '<feed xmlns="http://www.w3.org/2005/Atom"><entry><guid>https://www.reddit.com/r/test/comments/123/test/</guid><link href="https://www.reddit.com/r/test/comments/123/test/"/></entry></feed>';
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/atom+xml" }),
    text: async () => nativeXml,
  });

  try {
    const xml = await ingestor.fetchNative(
      "https://www.reddit.com/r/test/top/.rss",
    );
    assert.match(
      xml,
      /<guid>https:\/\/old\.reddit\.com\/r\/test\/comments\/123\/test\/<\/guid>/,
    );
    assert.match(
      xml,
      /<link href="https:\/\/reddit\.com\/r\/test\/comments\/123\/test\/"\/>/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("keeps native Atom entry IDs on the legacy identity host", async () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const nativeXml =
    '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://www.reddit.com/r/test/comments/123/test/</id><link href="https://www.reddit.com/r/test/comments/123/test/"/></entry></feed>';
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/atom+xml" }),
    text: async () => nativeXml,
  });

  try {
    const xml = await ingestor.fetchNative(
      "https://www.reddit.com/r/test/top/.rss",
    );
    assert.match(
      xml,
      /<id>https:\/\/old\.reddit\.com\/r\/test\/comments\/123\/test\/<\/id>/,
    );
    assert.match(
      xml,
      /<link href="https:\/\/reddit\.com\/r\/test\/comments\/123\/test\/"\/>/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("parses archive posts into valid RSS", async () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const items = ingestor.parseArchive(
    {
      data: [
        {
          title: "Archived",
          permalink: "/r/test/comments/archived/archived/",
          url: "https://example.com/archived",
          created_utc: 1700000000,
          selftext_html: "<p>Archived body</p>",
        },
      ],
    },
    25,
  );
  const feed = await new Parser().parseString(ingestor.toRss(items));

  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].title, "Archived");
  assert.equal(
    feed.items[0].guid,
    "https://old.reddit.com/r/test/comments/archived/archived/",
  );
  assert.equal(
    feed.items[0].link,
    "https://reddit.com/r/test/comments/archived/archived/",
  );
  assert.match(feed.items[0].content, /\[link\]/);
  assert.match(feed.items[0].content, /Archived body/);
});

test("does not mark archive self-posts as external links", () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const items = ingestor.parseArchive(
    {
      data: [
        {
          title: "Self post",
          permalink: "/r/test/comments/self/self/",
          url: "https://www.reddit.com/r/test/comments/self/self/",
          is_self: true,
          created_utc: 1700000000,
          selftext_html: "<p>Self post body</p>",
        },
      ],
    },
    25,
  );

  assert.doesNotMatch(items[0].description, /\[link\]/);
  assert.match(items[0].description, /Self post body/);
});

test("parses ranked fallback posts into valid RSS with the requested limit", async () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const html = `
        <div class="post" id="first">
            <h2 class="post_title"><a href="/r/test/comments/first/first/">First</a></h2>
            <span class="created" title="Aug 17 2026, 20:27:47 UTC">Aug 17 '26</span>
            <div class="post_body post_preview"><div class="md"><p>First body</p></div></div>
        </div>
        <div class="post stickied" id="sticky">
            <h2 class="post_title"><a href="/r/test/comments/sticky/sticky/">Sticky</a></h2>
        </div>
        <div class="post" id="second">
            <h2 class="post_title"><a href="/r/test/comments/second/second/">Second</a></h2>
            <span class="created" title="Mar 12 2026, 22:47:02 UTC">Mar 12 '26</span>
            <div class="post_body post_preview"><div class="md"><p>Second body</p></div></div>
        </div>`;
  const items = ingestor.parseFallback(html, 1);
  const feed = await new Parser().parseString(ingestor.toRss(items));

  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].title, "First");
  assert.equal(
    feed.items[0].guid,
    "https://old.reddit.com/r/test/comments/first/first/",
  );
  assert.equal(
    feed.items[0].link,
    "https://reddit.com/r/test/comments/first/first/",
  );
  assert.match(feed.items[0].content, /First body/);
});

test("retains sticky posts in ranked fallback output", () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const html = `
        <div class="post stickied" id="sticky">
            <h2 class="post_title"><a href="/r/test/comments/sticky/sticky/">Sticky</a></h2>
            <div class="post_body post_preview"><div class="md"><p>Sticky body</p></div></div>
        </div>
        <div class="post" id="first">
            <h2 class="post_title"><a href="/r/test/comments/first/first/">First</a></h2>
        </div>`;
  const items = ingestor.parseFallback(html, 5);

  assert.deepEqual(
    items.map((item) => item.title),
    ["Sticky", "First"],
  );
});

test("preserves external link posts", () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const html = `
        <div class="post" id="link">
            <h2 class="post_title"><a href="/r/test/comments/link/link/">External</a></h2>
            <span class="created" title="Mar 12 2026, 22:47:02 UTC">Mar 12 '26</span>
            <a class="post_thumbnail" href="https://example.com/article"></a>
            <div class="post_body post_preview"><div class="md"><p>Body</p></div></div>
        </div>`;
  const items = ingestor.parseFallback(html, 5);

  assert.match(
    items[0].description,
    /<a href="https:\/\/example\.com\/article">\[link\]<\/a>/,
  );
});

test("preserves Reddit image media links", () => {
  const ingestor = new RedditIngestor(s3, "bucket");
  const html = `
        <div class="post" id="image">
            <h2 class="post_title"><a href="/r/test/comments/image/image/">Image</a></h2>
            <span class="created" title="Mar 12 2026, 22:47:02 UTC">Mar 12 '26</span>
            <div class="post_media_content"><a href="/img/example.jpg"><img src="/img/example.jpg"></a></div>
            <div class="post_body post_preview"><div class="md"><p>Body</p></div></div>
        </div>`;
  const items = ingestor.parseFallback(html, 5);

  assert.match(
    items[0].description,
    /<a href="https:\/\/i\.redd\.it\/example\.jpg">\[link\]<\/a>/,
  );
});
