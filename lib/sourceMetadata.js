const fs = require("fs");
const path = require("path");
const { getSourceHash } = require("./sourceAliases");

function migrateSourceFile(sourcePath, canonicalUrl, updates = {}) {
  const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  const requestedUrl = Buffer.from(source.u, "base64").toString("utf8");
  const requestedUrls = new Set(source.requestedUrls || [requestedUrl]);
  if (!source.canonicalUrl) requestedUrls.add(requestedUrl);

  const canonicalHash = getSourceHash(canonicalUrl);
  const canonicalPath = path.join(
    path.dirname(sourcePath),
    `${canonicalHash}.json`,
  );
  const canonicalSource = fs.existsSync(canonicalPath)
    ? JSON.parse(fs.readFileSync(canonicalPath, "utf8"))
    : {};

  const merged = {
    ...canonicalSource,
    ...source,
    ...updates,
    u: Buffer.from(canonicalUrl, "utf8").toString("base64"),
    h: canonicalHash,
    canonicalUrl,
    requestedUrls: [
      ...new Set([
        ...(canonicalSource.requestedUrls || []),
        ...(source.requestedUrls || []),
        ...requestedUrls,
      ]),
    ],
    guidAliases: {
      ...(canonicalSource.guidAliases || {}),
      ...(source.guidAliases || {}),
      ...(updates.guidAliases || {}),
    },
    guidHostAliases: {
      ...(canonicalSource.guidHostAliases || {}),
      ...(source.guidHostAliases || {}),
      ...(updates.guidHostAliases || {}),
    },
  };

  fs.writeFileSync(canonicalPath, JSON.stringify(merged, null, 2));
  if (canonicalPath !== sourcePath) fs.unlinkSync(sourcePath);

  return {
    source: merged,
    sourceHash: canonicalHash,
    sourcePath: canonicalPath,
    requestedUrls: merged.requestedUrls,
  };
}

module.exports = { migrateSourceFile };
