const Parser = require('rss-parser');
const BaseIngestor = require('./BaseIngestor');
const { execFile } = require('child_process');
const { GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSourceHash } = require('../sourceAliases');
const { resolveFeedAlias } = require('../feedAlias');

const FEED_USER_AGENT = 'Mozilla/5.0 (compatible; DeckkitFeeds/1.0; +https://feeds.deckk.it)';
const YOUTUBE_USER_AGENT = 'curl/8.0';
const MAX_RETRIES = 20;
const RETRY_DELAY_MS = 3000;

class RSSIngestor extends BaseIngestor {
    constructor(s3Client, bucketName) {
        super(s3Client, bucketName);
        this.parser = new Parser({
            customFields: {
                item: [['content:encoded', 'contentEncoded']],
            }
        });
    }

    isYoutubeUrl(url) {
        try {
            const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
            return hostname === 'youtube.com' || hostname === 'm.youtube.com' || hostname === 'youtu.be';
        } catch {
            return false;
        }
    }

    async fetchWithCurl(url) {
        return new Promise((resolve) => {
            execFile('curl', [
                '-sS',
                '-L',
                '--http1.1',
                '-A', YOUTUBE_USER_AGENT,
                '--max-time', '20',
                '--connect-timeout', '10',
                '-w', '%{http_code}',
                url
            ], { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
                if (err) {
                    resolve({ error: `curl exit ${err.code || '?'}: ${stderr.trim() || err.message}` });
                    return;
                }
                const statusCode = parseInt(stdout.slice(-3) || '0');
                const body = stdout.slice(0, -3);
                if (statusCode === 0) {
                    resolve({ error: `HTTP 0 (no response): ${stderr.trim() || 'connection failed'}` });
                    return;
                }
                if (statusCode < 200 || statusCode >= 300) {
                    resolve({ error: `HTTP ${statusCode}` });
                    return;
                }
                resolve({ body, error: '' });
            });
        });
    }

    async fetch(url, etag, lastModified, options = {}) {
        const useCurl = this.isYoutubeUrl(url);
        if (useCurl) {
            const maxRetries = options.force ? MAX_RETRIES : 0;
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                const result = await this.fetchWithCurl(url);
                if (!result.error) {
                    return { modified: true, xml: result.body, etag: '', lastModified: '' };
                }
                if (attempt < maxRetries) {
                    console.log(`  -> ${result.error}, retrying (${attempt + 1}/${maxRetries})...`);
                    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
                    continue;
                }
                return { modified: false, error: result.error };
            }
            return { modified: false, error: 'Max retries exceeded' };
        }

        const headers = { 'User-Agent': FEED_USER_AGENT };
        if (!options.force) {
            if (etag) headers['If-None-Match'] = etag;
            if (lastModified) headers['If-Modified-Since'] = lastModified;
        }
        const maxRetries = options.force ? MAX_RETRIES : 0;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
                if (response.status === 304) return { modified: false };
                if (!response.ok) {
                    if (attempt < maxRetries) {
                        console.log(`  -> HTTP ${response.status}, retrying (${attempt + 1}/${maxRetries})...`);
                        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
                        continue;
                    }
                    throw new Error(`HTTP ${response.status}`);
                }
                const xml = await response.text();
                const contentType = response.headers.get('content-type') || '';
                if (/^text\/html\b/i.test(contentType) || /^\s*(?:<!doctype\s+html|<html\b)/i.test(xml)) {
                    throw new Error(`Expected RSS feed but received HTML (${response.status})`);
                }
                const result = {
                    modified: true,
                    xml,
                    etag: response.headers.get('etag'),
                    lastModified: response.headers.get('last-modified'),
                };
                const aliasResult = await resolveFeedAlias(url, async candidateUrl =>
                    candidateUrl === new URL(url).toString()
                        ? result
                        : this.fetch(candidateUrl, etag, lastModified, options)
                );
                return { ...result, ...aliasResult };
            } catch (e) {
                if (attempt < maxRetries && (e.name === 'TimeoutError' || e.name === 'AbortError' || /500|404/.test(e.message))) {
                    console.log(`  -> ${e.message}, retrying (${attempt + 1}/${maxRetries})...`);
                    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
                    continue;
                }
                return { modified: false, error: e.message };
            }
        }
        return { modified: false, error: 'Max retries exceeded' };
    }

    isRedditUrl(url) {
        try {
            const hostname = new URL(url).hostname.replace(/^www\./, '');
            return hostname === 'old.reddit.com' || hostname === 'reddit.com';
        } catch {
            return false;
        }
    }

    async readManifest(sourceHash) {
        const response = await this.s3.send(new GetObjectCommand({
            Bucket: this.bucketName,
            Key: `feeds/${sourceHash}.json`,
        }));
        const manifest = JSON.parse(await response.Body.transformToString());
        if (!Array.isArray(manifest)) throw new Error(`Canonical manifest ${sourceHash} is invalid`);
        return manifest;
    }

    async process(source, sourceHash, feedUrl, options = {}) {
        const requestedUrl = source.canonicalUrl || feedUrl;
        const result = await this.fetch(requestedUrl, source.etag, source.lastModified, options);
        const canonicalUrl = result.canonicalUrl || requestedUrl;
        const canonicalHash = getSourceHash(canonicalUrl);
        if (result.modified) {
            console.log(`  -> Processing ${canonicalHash}...`);
            const sanitizedXml = this.sanitizeXml(result.xml);
            const feed = await this.parser.parseString(sanitizedXml);
            const manifest = [];
            const uploadPromises = [];
            const isReddit = this.isRedditUrl(feedUrl);

            for (const item of feed.items) {
                const guid = item.guid || item.link;
                const itemHash = this.getHash(guid);
                manifest.push({ g: guid, h: itemHash });
                const processed = this.prettifyItem({
                    guid,
                    title: item.title,
                    link: item.link,
                    pubDate: item.pubDate,
                    description: item.contentEncoded || item.content || item.summary || item.description,
                    timestamp: Date.parse(item.pubDate) || Date.now(),
                }, canonicalHash, { isReddit });
                uploadPromises.push(this.uploadToR2(`items/${canonicalHash}/${itemHash}.json`, processed));
            }
            uploadPromises.push(this.uploadToR2(`feeds/${canonicalHash}.json`, manifest));
            await Promise.all(uploadPromises);
            await this.readManifest(canonicalHash);

            return {
                success: true,
                etag: result.etag || "",
                lastModified: result.lastModified || "",
                canonicalUrl,
                sourceHash: canonicalHash,
                guidAliases: result.guidAliases || {},
                guidHostAliases: result.guidHostAliases || {},
                manifest
            };
        } else if (result.error) {
            return { success: false, error: result.error };
        } else {
            return { success: true, skip: true, canonicalUrl, sourceHash: canonicalHash }; // Not modified
        }
    }
}

module.exports = RSSIngestor;
