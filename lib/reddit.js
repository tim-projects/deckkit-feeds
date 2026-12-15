function isRedditHostname(hostname) {
    const host = hostname.toLowerCase();
    return host === 'reddit.com' || host.endsWith('.reddit.com');
}

function normalizeFeedHostname(hostname) {
    let host = hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    return isRedditHostname(host) ? 'reddit.com' : host;
}

function canonicalizeFeedUrl(url) {
    try {
        const parsed = new URL(url);
        if (isRedditHostname(parsed.hostname)) parsed.hostname = 'reddit.com';
        return parsed.toString();
    } catch {
        return url;
    }
}

function legacyRedditGuid(value) {
    try {
        const parsed = new URL(value);
        if (!isRedditHostname(parsed.hostname)) return value;
        parsed.hostname = 'old.reddit.com';
        return parsed.toString();
    } catch {
        return value;
    }
}

module.exports = { isRedditHostname, normalizeFeedHostname, canonicalizeFeedUrl, legacyRedditGuid };
