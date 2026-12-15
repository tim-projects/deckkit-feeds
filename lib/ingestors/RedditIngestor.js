const { parse } = require('node-html-parser');
const RSSIngestor = require('./RSSIngestor');
const { isRedditHostname } = require('../reddit');

const REDLIB_BASE_URL = (process.env.REDLIB_BASE_URL || 'https://redlib.zanity.net').replace(/\/$/, '');
const ARCTIC_SHIFT_API = 'https://arctic-shift.photon-reddit.com/api/posts/search';
const TIME_FILTERS = new Set(['hour', 'day', 'week', 'month', 'year', 'all']);
const SORT_METHODS = new Set(['hot', 'new', 'top', 'rising', 'controversial']);

function escapeXml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

class RedditIngestor extends RSSIngestor {
    getRequest(feedUrl) {
        const url = new URL(feedUrl);
        if (!isRedditHostname(url.hostname)) throw new Error(`Not a Reddit feed: ${feedUrl}`);
        const match = url.pathname.match(/\/r\/([^/]+)(?:\/([^/]*))?\.rss$/i);
        if (!match) throw new Error(`Could not determine Reddit feed from ${feedUrl}`);

        const subreddit = match[1];
        const sort = match[2]?.toLowerCase();
        const hasParameters = url.searchParams.keys().next().done === false;
        if (!sort && hasParameters) throw new Error(`Reddit feed parameters require an explicit sort: ${feedUrl}`);
        if (sort && !SORT_METHODS.has(sort)) throw new Error(`Unsupported Reddit sort: ${sort}`);

        if (!sort) {
            const archiveUrl = new URL(ARCTIC_SHIFT_API);
            archiveUrl.searchParams.set('subreddit', subreddit);
            archiveUrl.searchParams.set('sort', 'desc');
            archiveUrl.searchParams.set('limit', '25');
            archiveUrl.searchParams.set('md2html', 'true');
            return {
                subreddit,
                sort: null,
                time: null,
                limit: 25,
                nativeUrl: `https://reddit.com/r/${subreddit}/.rss`,
                fallbackType: 'archive',
                fallbackUrl: archiveUrl.toString(),
            };
        }

        const time = url.searchParams.get('t') || 'day';
        if (!TIME_FILTERS.has(time)) throw new Error(`Unsupported Reddit time filter: ${time}`);

        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 25, 1), 100);
        for (const key of url.searchParams.keys()) {
            if (key !== 't' && key !== 'limit') throw new Error(`Unsupported Reddit parameter: ${key}`);
        }
        const nativeUrl = new URL(`https://reddit.com/r/${subreddit}/${sort}/.rss`);
        nativeUrl.searchParams.set('t', time);
        nativeUrl.searchParams.set('limit', String(limit));

        const fallbackUrl = new URL(`${REDLIB_BASE_URL}/r/${subreddit}/${sort}`);
        fallbackUrl.searchParams.set('sort', sort);
        fallbackUrl.searchParams.set('t', time);
        fallbackUrl.searchParams.set('limit', String(limit));

        return {
            subreddit,
            sort,
            time,
            limit,
            nativeUrl: nativeUrl.toString(),
            fallbackType: 'ranked',
            fallbackUrl: fallbackUrl.toString(),
        };
    }

    async fetchWithRetry(url, attempts = 3) {
        let lastError;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                const response = await fetch(url, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DeckkitFeeds/1.0; +https://feeds.deckk.it)' },
                    signal: AbortSignal.timeout(30000),
                });
                if (response.ok) return response;
                lastError = new Error(`HTTP ${response.status}`);
            } catch (e) {
                lastError = e;
            }

            if (attempt < attempts) {
                await new Promise(resolve => setTimeout(resolve, attempt * 2000));
            }
        }
        throw lastError;
    }

    async fetchNative(url) {
        const response = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; DeckkitFeeds/1.0; +https://feeds.deckk.it)',
                Accept: 'application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
            },
            signal: AbortSignal.timeout(30000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const xml = await response.text();
        const contentType = response.headers.get('content-type') || '';
        if (/^text\/html\b/i.test(contentType) || /^\s*(?:<!doctype\s+html|<html\b)/i.test(xml)) {
            throw new Error('Reddit returned HTML instead of RSS');
        }
        if (/<title(?:\s[^>]*)?>\s*Not Found\s*<\/title>/i.test(xml)) {
            throw new Error('Reddit returned a not-found feed');
        }
        return xml
            .replace(/(<(?:guid|id)(?:\s[^>]*)?>)https?:\/\/(?:www\.|old\.)?reddit\.com\//gi, '$1https://old.reddit.com/')
            .replace(/(<link(?:\s[^>]*)?\bhref=["'])https?:\/\/(?:[^/"']+\.)?reddit\.com\//gi, '$1https://reddit.com/');
    }

    parseArchive(payload, limit) {
        if (!Array.isArray(payload.data)) throw new Error(payload.error || 'Invalid Arctic Shift response');

        const items = payload.data
            .filter(post => post.title && post.title !== '[ Removed by moderator ]' && post.title !== '[ Removed by subreddit ]')
            .slice(0, limit)
            .map(post => {
                const commentsUrl = `https://old.reddit.com${post.permalink}`;
                const externalUrl = post.url && post.url !== commentsUrl && !post.is_self ? post.url : null;
                return {
                    title: post.title,
                    guid: commentsUrl,
                    link: `https://reddit.com${post.permalink}`,
                    description: `${externalUrl ? `<a href="${escapeXml(externalUrl)}">[link]</a>` : ''}${post.selftext_html || post.selftext || ''}`,
                    pubDate: new Date(post.created_utc * 1000).toISOString(),
                };
            });

        if (items.length === 0) throw new Error('Arctic Shift returned no posts');
        return items;
    }

    parseFallback(html, limit) {
        const root = parse(html);
        const posts = root.querySelectorAll('div.post').slice(0, limit);

        if (posts.length === 0) throw new Error('Reddit fallback returned no posts');

        return posts.map(post => {
            const titleLink = post.querySelectorAll('.post_title a').find(link => link.getAttribute('href')?.includes('/comments/'));
            if (!titleLink) throw new Error('Reddit fallback post has no permalink');

            const permalink = new URL(titleLink.getAttribute('href'), REDLIB_BASE_URL).toString();
            const guidUrl = new URL(permalink);
            guidUrl.hostname = 'old.reddit.com';
            guidUrl.protocol = 'https:';
            const linkUrl = new URL(permalink);
            linkUrl.hostname = 'reddit.com';
            linkUrl.protocol = 'https:';

            const thumbnail = post.querySelector('a.post_thumbnail')?.getAttribute('href');
            const media = post.querySelector('.post_media_content a')?.getAttribute('href');
            let externalUrl = thumbnail && /^https?:\/\//i.test(thumbnail) && !thumbnail.includes('reddit.com')
                ? thumbnail
                : null;
            if (!externalUrl && media?.startsWith('/img/')) {
                externalUrl = `https://i.redd.it/${media.slice('/img/'.length)}`;
            }
            const body = post.querySelector('.post_body .md')?.innerHTML || '';
            const created = post.querySelector('.created')?.getAttribute('title');

            return {
                title: titleLink.text.trim(),
                guid: guidUrl.toString(),
                link: linkUrl.toString(),
                description: `${externalUrl ? `<a href="${escapeXml(externalUrl)}">[link]</a>` : ''}${body}`,
                pubDate: created ? new Date(created).toISOString() : new Date().toISOString(),
            };
        });
    }

    toRss(items) {
        const xmlItems = items.map(item => `    <item>
      <guid>${escapeXml(item.guid || item.link)}</guid>
      <title>${escapeXml(item.title)}</title>
      <link>${escapeXml(item.link)}</link>
      <description><![CDATA[${item.description.replace(/]]>/g, ']]]]><![CDATA[>')}]]></description>
      <pubDate>${new Date(item.pubDate).toUTCString()}</pubDate>
    </item>`);

        return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
${xmlItems.join('\n')}
  </channel>
</rss>`;
    }

    async fetch(feedUrl, etag, lastModified, options = {}) {
        try {
            const request = this.getRequest(feedUrl);
            let xml;
            try {
                xml = await this.fetchNative(request.nativeUrl);
            } catch (nativeError) {
                console.log(`  -> Native Reddit RSS unavailable (${nativeError.message}); using ${request.fallbackType} fallback`);
                const response = await this.fetchWithRetry(request.fallbackUrl);

                if (request.fallbackType === 'archive') {
                    const payload = await response.json();
                    xml = this.toRss(this.parseArchive(payload, request.limit));
                } else {
                    const html = await response.text();
                    xml = this.toRss(this.parseFallback(html, request.limit));
                }
            }

            return { modified: true, xml, etag: '', lastModified: '' };
        } catch (e) {
            return { modified: false, error: e.message };
        }
    }
}

module.exports = RedditIngestor;
