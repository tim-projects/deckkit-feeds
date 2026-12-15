const assert = require('node:assert/strict');
const test = require('node:test');

const RSSIngestor = require('../lib/ingestors/RSSIngestor');
const { getSourceHash } = require('../lib/sourceAliases');

test('rejects HTML responses instead of parsing them as RSS', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => '<!doctype html><html><body>Login</body></html>',
    });

    try {
        const result = await new RSSIngestor({ send: async () => ({}) }, 'bucket').fetch('https://example.com/feed');

        assert.equal(result.modified, false);
        assert.equal(result.error, 'Expected RSS feed but received HTML (200)');
    } finally {
        global.fetch = originalFetch;
    }
});

test('migrates an aliased feed to the canonical source shard and records GUID aliases', async () => {
    const originalFetch = global.fetch;
    global.fetch = async url => {
        const host = new URL(url).hostname;
        return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/rss+xml' }),
            text: async () => `<?xml version="1.0"?><rss version="2.0"><channel><title>Example</title><item><guid>https://${host}/post/1</guid><link>https://${host}/post/1</link></item><item><guid>https://${host}/post/2</guid><link>https://${host}/post/2</link></item><item><guid>https://${host}/post/3</guid><link>https://${host}/post/3</link></item></channel></rss>`,
        };
    };

    const uploads = [];
    const deletions = [];
    const s3 = {
        send: async command => {
            if (command.constructor.name === 'ListObjectsV2Command') return { Contents: [] };
            if (command.constructor.name === 'DeleteObjectCommand') {
                deletions.push(command.input.Key);
                return {};
            }
            if (command.constructor.name === 'GetObjectCommand') {
                return { Body: { transformToString: async () => '[]' } };
            }
            uploads.push(command.input.Key);
            return {};
        },
    };

    try {
        const requestedUrl = 'https://feeds.example.com/rss';
        const canonicalUrl = 'https://example.com/rss';
        const source = {
            u: Buffer.from(requestedUrl).toString('base64'),
            requestedUrls: [requestedUrl],
        };
        const result = await new RSSIngestor(s3, 'bucket').process(
            source,
            getSourceHash(requestedUrl),
            requestedUrl,
        );

        assert.equal(result.canonicalUrl, canonicalUrl);
        assert.equal(result.sourceHash, getSourceHash(canonicalUrl));
        assert.equal(result.guidAliases['https://feeds.example.com/post/1'], 'https://example.com/post/1');
        assert.deepEqual(result.guidHostAliases, { 'feeds.example.com': 'example.com' });
        assert.ok(uploads.includes(`feeds/${getSourceHash(canonicalUrl)}.json`));
        assert.deepEqual(deletions, []);
    } finally {
        global.fetch = originalFetch;
    }
});

test('passes cache validators to the requested feed', async () => {
    const originalFetch = global.fetch;
    let request;
    global.fetch = async (url, options) => {
        request = { url, headers: options.headers };
        return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/rss+xml' }),
            text: async () => '<?xml version="1.0"?><rss version="2.0"><channel><title>Example</title></channel></rss>',
        };
    };

    try {
        await new RSSIngestor({ send: async () => ({}) }, 'bucket').fetch(
            'https://example.com/feed',
            'etag-value',
            'last-modified-value',
        );

        assert.equal(request.url, 'https://example.com/feed');
        assert.equal(request.headers['If-None-Match'], 'etag-value');
        assert.equal(request.headers['If-Modified-Since'], 'last-modified-value');
    } finally {
        global.fetch = originalFetch;
    }
});
