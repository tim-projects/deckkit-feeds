const {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const {
  buildSourceAliases,
  validateSourceAliases,
} = require("./sourceAliases");

async function objectExists(s3, bucket, key) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error) {
    if (error.name === "NotFound" || error.$metadata?.httpStatusCode === 404)
      return false;
    throw error;
  }
}

async function readJson(s3, bucket, key) {
  const response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  return JSON.parse(await response.Body.transformToString());
}

function validateAliasMap(aliases) {
  if (
    !aliases ||
    aliases.version !== 1 ||
    !aliases.aliases ||
    !aliases.canonicalUrls
  ) {
    throw new Error("Published source alias map has an invalid shape");
  }
  for (const [requestedHash, canonicalHash] of Object.entries(
    aliases.aliases,
  )) {
    const canonicalUrl = aliases.canonicalUrls[requestedHash];
    if (!canonicalUrl)
      throw new Error(`Alias ${requestedHash} has no canonical URL`);
    if (requestedHash === canonicalHash)
      throw new Error(`Alias ${requestedHash} points to itself`);
  }
}

async function listItems(s3, bucket, prefix) {
  const items = [];
  let continuationToken;
  do {
    const response = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }),
    );
    items.push(...(response.Contents || []).map((object) => object.Key));
    continuationToken = response.NextContinuationToken;
  } while (continuationToken);
  return items;
}

async function cleanupLegacyShards(options) {
  const {
    s3,
    bucket,
    aliases,
    execute = false,
    allowDeletion = false,
  } = options;

  validateAliasMap(aliases);
  validateSourceAliases(
    aliases,
    options.expectedAliases || buildSourceAliases(options.sourcesDir),
  );
  const canonicalTargets = new Set(Object.values(aliases.aliases));
  const candidates = Object.entries(aliases.aliases)
    .filter(([requestedHash]) => !canonicalTargets.has(requestedHash))
    .map(([requestedHash, canonicalHash]) => ({
      requestedHash,
      canonicalHash,
    }));

  const verified = [];
  for (const candidate of candidates) {
    const manifest = await readJson(
      s3,
      bucket,
      `feeds/${candidate.canonicalHash}.json`,
    );
    if (!Array.isArray(manifest))
      throw new Error(
        `Canonical manifest ${candidate.canonicalHash} is invalid`,
      );

    const canonicalItems = manifest.map((entry) => entry.h).filter(Boolean);
    for (const itemHash of canonicalItems) {
      const key = `items/${candidate.canonicalHash}/${itemHash}.json`;
      if (!(await objectExists(s3, bucket, key))) {
        throw new Error(`Canonical item ${key} is missing`);
      }
    }

    const legacyManifest = `feeds/${candidate.requestedHash}.json`;
    const legacyItems = await listItems(
      s3,
      bucket,
      `items/${candidate.requestedHash}/`,
    );
    const legacyExists = await objectExists(s3, bucket, legacyManifest);
    if (legacyExists || legacyItems.length > 0) {
      verified.push({ ...candidate, legacyManifest, legacyItems });
    }
  }

  if (!execute) {
    return { verified, deleted: [] };
  }
  if (!allowDeletion) {
    throw new Error("Legacy deletion requires explicit rollout confirmation");
  }

  const deleted = [];
  for (const candidate of verified) {
    if (await objectExists(s3, bucket, candidate.legacyManifest)) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: candidate.legacyManifest,
        }),
      );
      deleted.push(candidate.legacyManifest);
    }
    for (const key of candidate.legacyItems) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      deleted.push(key);
    }
  }
  return { verified, deleted };
}

module.exports = { cleanupLegacyShards, readJson, validateAliasMap };
