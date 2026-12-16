const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { GetObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
const { normalizeFeedHostname } = require("./reddit");

const DATA_DIR = path.join(__dirname, "../data");
const SOURCES_DIR = path.join(DATA_DIR, "sources");
const ALIAS_FILE = path.join(DATA_DIR, "source-aliases.json");
const ALIAS_KEY = "feeds/source-aliases.json";

function normalizeFeedUrl(url) {
  try {
    const parsed = new URL(url);
    const host = normalizeFeedHostname(parsed.hostname);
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
    .update(normalizeFeedUrl(url))
    .digest("hex")
    .substring(0, 12);
}

function emptyAliases() {
  return {
    version: 1,
    aliases: {},
    canonicalUrls: {},
    guidHosts: {},
    guidAliases: {},
  };
}

function resolveSourceHash(sourceHash, aliases = {}) {
  if (aliases.aliases?.[sourceHash]) return aliases.aliases[sourceHash];
  const canonicalUrl = aliases.canonicalUrls?.[sourceHash];
  return canonicalUrl ? getSourceHash(canonicalUrl) : sourceHash;
}

function sourceEntries(sourcesDir = SOURCES_DIR) {
  if (!fs.existsSync(sourcesDir)) return [];

  return fs
    .readdirSync(sourcesDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const sourcePath = path.join(sourcesDir, file);
      const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
      const sourceHash = file.replace(".json", "");
      const requestedUrls = source.requestedUrls || [
        Buffer.from(source.u, "base64").toString("utf8"),
      ];
      return {
        source,
        sourceHash,
        requestedUrl: requestedUrls[0],
        requestedUrls,
        canonicalUrl: source.canonicalUrl || requestedUrls[0],
        sourcePath,
      };
    });
}

function buildSourceAliases(sourcesDir = SOURCES_DIR) {
  const aliases = emptyAliases();

  for (const entry of sourceEntries(sourcesDir)) {
    const canonicalHash = getSourceHash(entry.canonicalUrl);
    for (const requestedUrl of entry.requestedUrls) {
      const requestedHash = getSourceHash(requestedUrl);
      if (requestedHash !== canonicalHash) {
        aliases.aliases[requestedHash] = canonicalHash;
      }
      if (requestedUrl !== entry.canonicalUrl) {
        aliases.canonicalUrls[requestedHash] = entry.canonicalUrl;
      }
    }

    for (const [oldHost, newHost] of Object.entries(
      entry.source.guidHostAliases || {},
    )) {
      aliases.guidHosts[oldHost.toLowerCase()] = newHost;
    }
    for (const [oldGuid, newGuid] of Object.entries(
      entry.source.guidAliases || {},
    )) {
      aliases.guidAliases[oldGuid.toLowerCase()] = newGuid;
    }
  }

  return aliases;
}

function validateSourceAliases(published, expected = buildSourceAliases()) {
  for (const key of ["aliases", "canonicalUrls", "guidHosts", "guidAliases"]) {
    if (
      JSON.stringify(published?.[key] || {}) !== JSON.stringify(expected[key])
    ) {
      throw new Error(
        `Published source alias map failed validation for ${key}`,
      );
    }
  }
  if (published?.version !== expected.version) {
    throw new Error("Published source alias map failed validation for version");
  }
  return published;
}

async function publishSourceAliases(s3, options = {}) {
  const bucket = options.bucket || process.env.R2_BUCKET || "deckkit-feeds";
  const sourcesDir = options.sourcesDir || SOURCES_DIR;
  const aliasFile = options.aliasFile || ALIAS_FILE;
  const expected = buildSourceAliases(sourcesDir);
  const body = JSON.stringify(expected, null, 2);

  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: ALIAS_KEY,
      Body: body,
      ContentType: "application/json",
    }),
  );

  const response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: ALIAS_KEY }),
  );
  const publishedBody = await response.Body.transformToString();
  let published;
  try {
    published = JSON.parse(publishedBody);
  } catch {
    throw new Error("Published source alias map is not valid JSON");
  }
  validateSourceAliases(published, expected);

  fs.writeFileSync(aliasFile, `${JSON.stringify(published, null, 2)}\n`);
  return published;
}

module.exports = {
  ALIAS_FILE,
  ALIAS_KEY,
  buildSourceAliases,
  getSourceHash,
  normalizeFeedUrl,
  publishSourceAliases,
  resolveSourceHash,
  sourceEntries,
  validateSourceAliases,
};
