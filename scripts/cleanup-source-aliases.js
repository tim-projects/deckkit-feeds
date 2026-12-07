const { S3Client } = require("@aws-sdk/client-s3");
const { ALIAS_KEY } = require("../lib/sourceAliases");
const { cleanupLegacyShards, readJson } = require("../lib/sourceAliasCleanup");

const ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const BUCKET_NAME = process.env.R2_BUCKET || "deckkit-feeds";
const EXECUTE = process.argv.includes("--execute");
const CONFIRM_ROLLOUT = process.argv.includes("--confirm-rollout");

if (!ACCOUNT_ID || !ACCESS_KEY_ID || !SECRET_ACCESS_KEY) {
  console.error(
    "R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are required",
  );
  process.exit(1);
}

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: SECRET_ACCESS_KEY,
  },
});

async function main() {
  const aliases = await readJson(s3, BUCKET_NAME, ALIAS_KEY);
  const result = await cleanupLegacyShards({
    s3,
    bucket: BUCKET_NAME,
    aliases,
    execute: EXECUTE,
    allowDeletion: CONFIRM_ROLLOUT,
  });

  for (const candidate of result.verified) {
    console.log(
      `${EXECUTE ? "Deleted" : "Would delete"} legacy shard ${candidate.requestedHash} -> ${candidate.canonicalHash}`,
    );
  }
  console.log(
    `${EXECUTE ? "Deleted" : "Would delete"} ${result.verified.length} legacy shard(s)`,
  );
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
