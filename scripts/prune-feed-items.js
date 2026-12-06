const { GetObjectCommand, S3Client } = require("@aws-sdk/client-s3");
const { getSourceHash, normalizeUrl } = require("../lib/sourceAliasMap");
const { pruneStaleItems } = require("./reprocess-feed");

const BUCKET_NAME = process.env.R2_BUCKET || "deckkit-feeds";

function parseArgs() {
    const args = process.argv.slice(2);
    let sourceHash = null;
    let url = null;
    for (let index = 0; index < args.length; index += 1) {
        if (args[index] === "--source") sourceHash = args[++index];
        if (args[index] === "--url") url = args[++index];
    }
    if (!sourceHash && !url) {
        throw new Error(
            "Usage: node scripts/prune-feed-items.js --source <hash> | --url <url>",
        );
    }
    if (!sourceHash) sourceHash = getSourceHash(normalizeUrl(url));
    return { sourceHash };
}

function createS3Client() {
    const accountId = process.env.R2_ACCOUNT_ID;
    const accessKeyId = process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
    if (!accountId || !accessKeyId || !secretAccessKey) {
        throw new Error(
            "R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are required",
        );
    }
    return new S3Client({
        region: "auto",
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId, secretAccessKey },
    });
}

async function main() {
    const { sourceHash } = parseArgs();
    const s3 = createS3Client();
    const response = await s3.send(
        new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: `feeds/${sourceHash}.json`,
        }),
    );
    const manifest = JSON.parse(await response.Body.transformToString());
    const itemHashes = manifest.map((item) => item.h);
    await pruneStaleItems(s3, sourceHash, itemHashes, false);
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.stack || error.message);
        process.exitCode = 1;
    });
}

module.exports = { parseArgs };
