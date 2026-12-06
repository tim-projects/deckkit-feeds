const fs = require("node:fs");
const path = require("node:path");
const {
    GetObjectCommand,
    PutObjectCommand,
    S3Client,
} = require("@aws-sdk/client-s3");
const { buildSourceAliasMap } = require("../lib/sourceAliasMap");

const DATA_DIR = path.join(__dirname, "../data");
const SOURCES_DIR = path.join(DATA_DIR, "sources");
const ALIAS_FILE = path.join(DATA_DIR, "source-aliases.json");
const ALIAS_KEY = "feeds/source-aliases.json";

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

async function publishSourceAliases(s3) {
    const aliases = buildSourceAliasMap(SOURCES_DIR);
    const body = JSON.stringify(aliases, null, 2);
    fs.writeFileSync(ALIAS_FILE, body);

    await s3.send(
        new PutObjectCommand({
            Bucket: process.env.R2_BUCKET || "deckkit-feeds",
            Key: ALIAS_KEY,
            Body: body,
            ContentType: "application/json",
        }),
    );

    const published = await s3.send(
        new GetObjectCommand({
            Bucket: process.env.R2_BUCKET || "deckkit-feeds",
            Key: ALIAS_KEY,
        }),
    );
    const publishedBody = await published.Body.transformToString();
    if (publishedBody !== body) {
        throw new Error(
            "Published source alias map failed read-after-write validation",
        );
    }

    return aliases;
}

async function main() {
    const aliases = await publishSourceAliases(createS3Client());
    console.log(
        `Published and validated ${Object.keys(aliases.guidAliases).length} GUID alias(es)`,
    );
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.stack || error.message);
        process.exitCode = 1;
    });
}

module.exports = { ALIAS_FILE, ALIAS_KEY, publishSourceAliases };
