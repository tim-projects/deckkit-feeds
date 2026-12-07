const fs = require("fs");
const path = require("path");
const { getSourceHash, publishSourceAliases } = require("./sourceAliases");
const { migrateSourceFile } = require("./sourceMetadata");

async function migrateSourceAliases(options) {
  const {
    s3,
    bucket,
    sourcesDir,
    aliasFile,
    migrations,
    uploadCanonical,
    migrateMetadata = migrateSourceFile,
    publishAliases = publishSourceAliases,
  } = options;

  const completed = [];
  for (const migration of migrations) {
    const sourcePath = path.join(sourcesDir, `${migration.sourceHash}.json`);
    const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
    const canonicalHash = getSourceHash(migration.canonicalUrl);
    const upload = await uploadCanonical({
      source: { ...source, canonicalUrl: migration.canonicalUrl },
      sourceHash: migration.sourceHash,
      canonicalUrl: migration.canonicalUrl,
      canonicalHash,
    });

    if (!upload.success || upload.sourceHash !== canonicalHash) {
      throw new Error(`Canonical upload failed for ${migration.sourceHash}`);
    }

    const migrated = migrateMetadata(
      sourcePath,
      migration.canonicalUrl,
      migration.updates || {},
    );
    completed.push({
      sourceHash: migration.sourceHash,
      canonicalHash,
      sourcePath: migrated.sourcePath,
    });
  }

  const aliases = await publishAliases(s3, { bucket, sourcesDir, aliasFile });
  return { completed, aliases };
}

module.exports = { migrateSourceAliases };
