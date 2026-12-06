const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function normalizeUrl(url) {
    try {
        const parsed = new URL(url);
        let host = parsed.hostname.toLowerCase();
        if (host.startsWith("www.")) host = host.slice(4);
        if (host === "old.reddit.com") host = "reddit.com";
        const pathname = parsed.pathname.endsWith("/")
            ? parsed.pathname.slice(0, -1)
            : parsed.pathname;
        return `${host}${pathname}${parsed.search}`;
    } catch {
        return url.toLowerCase().trim();
    }
}

function getSourceHash(url) {
    return crypto
        .createHash("sha256")
        .update(normalizeUrl(url))
        .digest("hex")
        .slice(0, 12);
}

function buildSourceAliasMap(sourcesDir) {
    const aliases = {};
    const canonicalUrls = {};
    const guidHosts = {};
    const guidAliases = {};

    if (!fs.existsSync(sourcesDir)) {
        return { version: 1, aliases, canonicalUrls, guidHosts, guidAliases };
    }

    for (const file of fs.readdirSync(sourcesDir)) {
        if (!file.endsWith(".json")) continue;
        const source = JSON.parse(
            fs.readFileSync(path.join(sourcesDir, file), "utf8"),
        );
        const requestedUrl = Buffer.from(source.u, "base64").toString("utf8");
        const requestedUrls = source.requestedUrls || [requestedUrl];
        const canonicalUrl = source.canonicalUrl || requestedUrl;
        const canonicalHash = getSourceHash(canonicalUrl);

        for (const url of requestedUrls) {
            const requestedHash = getSourceHash(url);
            if (requestedHash !== canonicalHash) {
                aliases[requestedHash] = canonicalHash;
                canonicalUrls[requestedHash] = canonicalUrl;
            }
        }

        for (const [oldHost, newHost] of Object.entries(
            source.guidHostAliases || {},
        )) {
            guidHosts[oldHost.toLowerCase()] = newHost;
        }
        for (const [oldGuid, newGuid] of Object.entries(
            source.guidAliases || {},
        )) {
            guidAliases[oldGuid.toLowerCase()] = newGuid;
        }
    }

    return { version: 1, aliases, canonicalUrls, guidHosts, guidAliases };
}

module.exports = { buildSourceAliasMap, getSourceHash, normalizeUrl };
