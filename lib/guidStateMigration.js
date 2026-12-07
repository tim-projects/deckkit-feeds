const crypto = require("node:crypto");
const zlib = require("node:zlib");

const GUID_ARRAY_KEYS = Object.freeze([
    "read",
    "starred",
    "hidden",
    "currentDeckGuids",
    "shuffledOutGuids",
    "shuffleAvoidedItems",
]);

const PER_GUID_COLLECTIONS = Object.freeze([
    "read",
    "starred",
    "hidden",
    "shuffleAvoidedItems",
]);

const TIMESTAMP_KEYS = Object.freeze({
    read: "readAt",
    starred: "starredAt",
    hidden: "timestamp",
    currentDeckGuids: "addedAt",
    shuffledOutGuids: "shuffledAt",
    shuffleAvoidedItems: "lastShuffleAvoidedAt",
});

class UnknownEncodingError extends Error {
    constructor(location, detail) {
        super(`Unknown encoding at ${location}: ${detail}`);
        this.name = "UnknownEncodingError";
        this.location = location;
    }
}

function canonicalizeGuid(guid, aliases = {}) {
    if (typeof guid !== "string" || !guid) return guid;

    const exact = aliases.guidAliases?.[guid.toLowerCase()];
    if (exact) return preserveLegacyRedditGuid(exact).toLowerCase();

    try {
        const parsed = new URL(guid);
        const canonicalHost =
            aliases.guidHosts?.[parsed.hostname.toLowerCase()];
        if (canonicalHost) parsed.hostname = canonicalHost;
        return preserveLegacyRedditGuid(parsed.toString()).toLowerCase();
    } catch {
        return guid.toLowerCase();
    }
}

function preserveLegacyRedditGuid(value) {
    try {
        const parsed = new URL(value);
        if (
            parsed.hostname === "reddit.com" ||
            parsed.hostname.endsWith(".reddit.com")
        ) {
            parsed.hostname = "old.reddit.com";
        }
        return parsed.toString();
    } catch {
        return value;
    }
}

function workerSafeId(guid) {
    const normalized = guid.includes("://")
        ? normalizeWorkerUrl(guid)
        : guid.toLowerCase().trim();
    return crypto
        .createHash("sha256")
        .update(normalized)
        .digest("hex")
        .slice(0, 12);
}

function normalizeWorkerUrl(value) {
    try {
        const parsed = new URL(value);
        let host = parsed.hostname.toLowerCase();
        if (host.startsWith("www.")) host = host.slice(4);
        if (host === "old.reddit.com") host = "reddit.com";
        let path = parsed.pathname;
        if (path.endsWith("/")) path = path.slice(0, -1);
        return `${host}${path}${parsed.search}`;
    } catch {
        return value.toLowerCase().trim();
    }
}

function clientSafeId(guid) {
    return crypto.createHash("sha256").update(guid).digest("hex");
}

function canonicalTargetId(guid, scheme) {
    if (scheme === "worker") return workerSafeId(guid);
    if (scheme === "client") return clientSafeId(guid);
    throw new Error(`Unsupported per-GUID ID scheme: ${scheme}`);
}

function timestampValue(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "string" || !value) return null;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
}

function mergeGuidRecords(records, stateKey, canonicalGuid = null) {
    const valid = records.filter(
        (record) => record && typeof record === "object",
    );
    if (!valid.length)
        throw new Error(`No GUID records to merge for ${stateKey}`);

    canonicalGuid = String(canonicalGuid || valid[0].guid).toLowerCase();
    const canonical = valid.find(
        (record) => String(record.guid).toLowerCase() === canonicalGuid,
    );
    const preferred = canonical || valid[0];
    const merged = { ...preferred };

    for (const record of valid) {
        for (const [key, value] of Object.entries(record)) {
            if (!(key in merged)) merged[key] = value;
        }
    }
    merged.guid = canonicalGuid;

    const interactionKey = TIMESTAMP_KEYS[stateKey];
    if (interactionKey && interactionKey !== "timestamp") {
        const earliest = valid
            .map((record) => ({
                record,
                value: timestampValue(record[interactionKey]),
            }))
            .filter(({ value }) => value !== null)
            .sort((left, right) => left.value - right.value)[0];
        if (earliest) merged[interactionKey] = earliest.record[interactionKey];
    }

    const genericTimestamps = valid
        .map((record) => ({ record, value: timestampValue(record.timestamp) }))
        .filter(({ value }) => value !== null)
        .sort((left, right) => right.value - left.value);
    if (genericTimestamps.length)
        merged.timestamp = genericTimestamps[0].record.timestamp;

    return merged;
}

function migrateGuidArray(items, stateKey, aliases) {
    if (!Array.isArray(items)) throw new Error(`${stateKey} must be an array`);

    const groups = new Map();
    items.forEach((item, index) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new Error(
                `Invalid ${stateKey} item at index ${index}: expected an object with guid`,
            );
        }
        if (typeof item.guid !== "string" || !item.guid) {
            throw new Error(
                `Invalid ${stateKey} item at index ${index}: missing guid`,
            );
        }

        const guid = canonicalizeGuid(item.guid, aliases);
        const group = groups.get(guid) || [];
        group.push({ ...item, guid });
        groups.set(guid, group);
    });

    const migrated = [];
    for (const [guid, records] of groups) {
        migrated.push(mergeGuidRecords(records, stateKey, guid));
    }
    return migrated;
}

function decodeGuidStateValue(value, location) {
    if (Array.isArray(value)) return { items: value, encoding: "raw" };

    if (typeof value !== "string") {
        throw new UnknownEncodingError(
            location,
            `expected an array or gzip/base64 string, got ${typeof value}`,
        );
    }

    const trimmed = value.trim();
    if (!trimmed) throw new UnknownEncodingError(location, "empty string");

    if (trimmed.startsWith("[")) {
        try {
            const parsed = JSON.parse(trimmed);
            if (!Array.isArray(parsed))
                throw new Error("decoded JSON is not an array");
            return { items: parsed, encoding: "json" };
        } catch (error) {
            throw new UnknownEncodingError(
                location,
                `invalid raw JSON array (${error.message})`,
            );
        }
    }

    try {
        const compressed = Buffer.from(trimmed, "base64");
        if (
            !compressed.length ||
            compressed[0] !== 0x1f ||
            compressed[1] !== 0x8b
        ) {
            throw new Error("base64 payload does not contain a gzip header");
        }
        const decoded = zlib.gunzipSync(compressed).toString("utf8");
        const parsed = JSON.parse(decoded);
        if (!Array.isArray(parsed))
            throw new Error("decoded JSON is not an array");
        return { items: parsed, encoding: "gzip-base64" };
    } catch (error) {
        throw new UnknownEncodingError(location, error.message);
    }
}

function encodeGuidStateValue(items, encoding) {
    if (encoding === "raw") return items;
    if (encoding === "json") return JSON.stringify(items);
    if (encoding === "gzip-base64") {
        return zlib
            .gzipSync(Buffer.from(JSON.stringify(items), "utf8"))
            .toString("base64");
    }
    throw new Error(`Unsupported state encoding: ${encoding}`);
}

module.exports = {
    GUID_ARRAY_KEYS,
    PER_GUID_COLLECTIONS,
    TIMESTAMP_KEYS,
    UnknownEncodingError,
    canonicalTargetId,
    canonicalizeGuid,
    clientSafeId,
    decodeGuidStateValue,
    encodeGuidStateValue,
    mergeGuidRecords,
    migrateGuidArray,
    workerSafeId,
};
