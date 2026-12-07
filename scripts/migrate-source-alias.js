const fs = require("fs");
const path = require("path");
const { S3Client } = require("@aws-sdk/client-s3");
const IngestorFactory = require("../lib/IngestorFactory");
const { migrateSourceAliases } = require("../lib/sourceAliasMigration");

const SOURCES_DIR = path.join(__dirname, "../data/sources");
const BUCKET_NAME = process.env.R2_BUCKET || "deckkit-feeds";

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--source") options.sourceHash = args[++i];
    if (args[i] === "--canonical-url") options.canonicalUrl = args[++i];
  }
  if (!options.sourceHash || !options.canonicalUrl) {
    throw new Error(
      "Usage: node scripts/migrate-source-alias.js --source <hash> --canonical-url <url>",
    );
  }
  return options;
}

async function main() {
  const options = parseArgs();
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are required",
    );
  }

  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
  const sourcePath = path.join(SOURCES_DIR, `${options.sourceHash}.json`);
  const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  const ingestor = IngestorFactory.getIngestor(
    options.canonicalUrl,
    s3,
    BUCKET_NAME,
  );

  const result = await migrateSourceAliases({
    s3,
    bucket: BUCKET_NAME,
    sourcesDir: SOURCES_DIR,
    migrations: [
      {
        sourceHash: options.sourceHash,
        canonicalUrl: options.canonicalUrl,
        updates: {
          etag: source.etag || "",
          lastModified: source.lastModified || "",
          failures: 0,
        },
      },
    ],
    uploadCanonical: async ({
      source: canonicalSource,
      sourceHash,
      canonicalUrl,
      canonicalHash,
    }) => {
      const upload = await ingestor.run(
        canonicalSource,
        sourceHash,
        canonicalUrl,
        { force: true },
      );
      return { ...upload, sourceHash: upload.sourceHash || canonicalHash };
    },
  });

  console.log(
    `Migrated ${options.sourceHash} -> ${result.completed[0].canonicalHash}`,
  );
  console.log("Published and validated source alias map");
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
