const crypto = require('crypto');
const { normalizeFeedHostname } = require('./reddit');

function normalizeFeedUrl(url) {
    try {
        const parsed = new URL(url);
        const host = normalizeFeedHostname(parsed.hostname);
        let path = parsed.pathname;
        if (path.endsWith('/')) path = path.slice(0, -1);
        return `${host}${path}${parsed.search}`;
    } catch {
        return url.toLowerCase().trim();
    }
}

function getSourceHash(url) {
    return crypto.createHash('sha256').update(normalizeFeedUrl(url)).digest('hex').substring(0, 12);
}

module.exports = { normalizeFeedUrl, getSourceHash };
