const Parser = require('rss-parser');
const { getDomain } = require('tldts');

const parser = new Parser();

function candidateHostnames(hostname) {
    const host = hostname.toLowerCase();
    const domain = getDomain(host);
    if (!domain || domain === host) return [];

    const suffix = host.slice(domain.length);
    const candidate = domain;
    return suffix ? [candidate] : [];
}

function itemIdentity(item) {
    const value = item.guid || item.link || '';
    try {
        const url = new URL(value);
        return url.pathname + url.search;
    } catch {
        return value;
    }
}

function guidAliases(original, candidate) {
    const aliases = {};
    const candidateByIdentity = new Map((candidate.items || []).map(item => [itemIdentity(item), item]));
    for (const item of original.items || []) {
        const candidateItem = candidateByIdentity.get(itemIdentity(item));
        if (!candidateItem) continue;
        const oldGuid = item.guid || item.link;
        const newGuid = candidateItem.guid || candidateItem.link;
        if (oldGuid && newGuid && oldGuid !== newGuid) {
            aliases[String(oldGuid).toLowerCase()] = newGuid;
        }
    }
    return aliases;
}

function feedsMatch(original, candidate) {
    if (!original.title || !candidate.title) return false;
    if (original.title.trim().toLowerCase() !== candidate.title.trim().toLowerCase()) return false;

    const originalIds = new Set((original.items || []).map(itemIdentity).filter(Boolean));
    const candidateIds = new Set((candidate.items || []).map(itemIdentity).filter(Boolean));
    if (originalIds.size === 0 || candidateIds.size === 0) return false;

    let matches = 0;
    for (const id of originalIds) {
        if (candidateIds.has(id)) matches++;
    }

    return matches >= 3;
}

async function resolveFeedAlias(feedUrl, fetchFeed) {
    const originalUrl = new URL(feedUrl);
    const original = await fetchFeed(originalUrl.toString(), false);
    let originalFeed;

    try {
        originalFeed = await parser.parseString(original.xml);
    } catch {
        return { ...original, canonicalHost: originalUrl.hostname, sourceHost: originalUrl.hostname };
    }

    for (const hostname of candidateHostnames(originalUrl.hostname)) {
        const candidateUrl = new URL(originalUrl);
        candidateUrl.hostname = hostname;

        try {
            const candidate = await fetchFeed(candidateUrl.toString(), true);
            const candidateFeed = await parser.parseString(candidate.xml);
            if (feedsMatch(originalFeed, candidateFeed)) {
                return {
                    ...candidate,
                    canonicalUrl: candidateUrl.toString(),
                    canonicalHost: candidateUrl.hostname,
                    sourceHost: originalUrl.hostname,
                    guidAliases: guidAliases(originalFeed, candidateFeed),
                    guidHostAliases: {
                        [originalUrl.hostname]: candidateUrl.hostname,
                    },
                };
            }
        } catch {}
    }

    return { ...original, canonicalHost: originalUrl.hostname, sourceHost: originalUrl.hostname };
}

function canonicalizeFeedItemUrl(value, canonicalHost, sourceHost) {
    if (!value || !canonicalHost) return value;
    try {
        const url = new URL(value);
        const hostname = url.hostname.toLowerCase();
        if (
            hostname === canonicalHost.toLowerCase() ||
            hostname === sourceHost.toLowerCase() ||
            hostname === `www.${canonicalHost.toLowerCase()}` ||
            hostname === `www.${sourceHost.toLowerCase()}`
        ) {
            url.hostname = canonicalHost;
        }
        return url.toString();
    } catch {
        return value;
    }
}

module.exports = { candidateHostnames, feedsMatch, guidAliases, resolveFeedAlias, canonicalizeFeedItemUrl };
