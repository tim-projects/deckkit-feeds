const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldPath } = require("firebase-admin/firestore");
const {
    GUID_ARRAY_KEYS,
    PER_GUID_COLLECTIONS,
    UnknownEncodingError,
    canonicalTargetId,
    canonicalizeGuid,
    decodeGuidStateValue,
    encodeGuidStateValue,
    mergeGuidRecords,
    migrateGuidArray,
} = require("../lib/guidStateMigration");

const MIGRATION_VERSION = 2;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_RECORD_PAGE_SIZE = 450;
const DEFAULT_BATCH_SIZE = 450;

function chunks(values, size) {
    const result = [];
    for (let index = 0; index < values.length; index += size) {
        result.push(values.slice(index, index + size));
    }
    return result;
}

function sameValue(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

function aliasesHash(aliases) {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(aliases))
        .digest("hex");
}

async function listCollectionPages(collectionRef, pageSize) {
    const documents = [];
    let cursor = null;

    do {
        let query = collectionRef
            .orderBy(FieldPath.documentId())
            .limit(pageSize);
        if (cursor) query = query.startAfter(cursor);
        const snapshot = await query.get();
        documents.push(...snapshot.docs);
        cursor = snapshot.docs.length
            ? snapshot.docs[snapshot.docs.length - 1]
            : null;
        if (snapshot.docs.length < pageSize) break;
    } while (cursor);

    return documents;
}

async function listUsers(db, pageSize) {
    return listCollectionPages(db.collection("users"), pageSize);
}

async function commitWrites(db, writes, batchSize) {
    for (const batchWrites of chunks(writes, batchSize)) {
        const batch = db.batch();
        for (const write of batchWrites)
            batch.set(write.ref, write.data, { merge: true });
        await batch.commit();
    }
}

async function commitDeletes(db, deletes, batchSize) {
    for (const batchDeletes of chunks(deletes, batchSize)) {
        const batch = db.batch();
        for (const ref of batchDeletes) batch.delete(ref);
        await batch.commit();
    }
}

function idScheme(documentId) {
    if (documentId.length === 12) return "worker";
    if (documentId.length === 64) return "client";
    throw new Error(
        `Unsupported per-GUID document ID length ${documentId.length} for ${documentId}`,
    );
}

async function planUser(db, uid, options, summary) {
    const markerRef = db.doc(`users/${uid}/data/guidStateMigration`);
    const marker = await markerRef.get();
    if (
        !options.force &&
        marker.exists &&
        marker.get("version") === MIGRATION_VERSION &&
        marker.get("aliasesHash") === options.aliasesHash
    ) {
        summary.usersSkippedByMarker += 1;
        return null;
    }

    const settingsRef = db.doc(`users/${uid}/data/settings`);
    const settings = await settingsRef.get();
    const updates = [];
    const unknownEncodings = [];

    if (settings.exists) {
        const settingsData = settings.data() || {};
        const changedSettings = {};
        for (const key of GUID_ARRAY_KEYS) {
            if (!(key in settingsData)) continue;
            try {
                const decoded = decodeGuidStateValue(
                    settingsData[key],
                    `users/${uid}/data/settings.${key}`,
                );
                const migrated = migrateGuidArray(
                    decoded.items,
                    key,
                    options.aliases,
                );
                if (sameValue(decoded.items, migrated)) continue;
                summary.collisions += decoded.items.length - migrated.length;
                changedSettings[key] = encodeGuidStateValue(
                    migrated,
                    decoded.encoding,
                );
                summary.recordsRequiringMigration += 1;
            } catch (error) {
                if (!(error instanceof UnknownEncodingError)) throw error;
                if (!options.allowUnknownEncodings) throw error;
                unknownEncodings.push(error.location);
                summary.unknownEncodings.push(error.location);
            }
        }
        if (Object.keys(changedSettings).length) {
            updates.push({ ref: settingsRef, data: changedSettings });
            summary.destinations.push(`users/${uid}/data/settings`);
        }
    }

    const legacyDocuments = await listCollectionPages(
        db.collection(`users/${uid}/state`),
        options.recordPageSize,
    );
    for (const document of legacyDocuments) {
        const key = document.id;
        if (!GUID_ARRAY_KEYS.includes(key)) continue;
        const data = document.data() || {};
        if (!("value" in data)) {
            throw new Error(
                `Legacy state document users/${uid}/state/${key} has no value field`,
            );
        }
        try {
            const decoded = decodeGuidStateValue(
                data.value,
                `users/${uid}/state/${key}.value`,
            );
            const migrated = migrateGuidArray(
                decoded.items,
                key,
                options.aliases,
            );
            if (sameValue(decoded.items, migrated)) continue;
            summary.collisions += decoded.items.length - migrated.length;
            updates.push({
                ref: document.ref,
                data: {
                    value: encodeGuidStateValue(migrated, decoded.encoding),
                },
            });
            summary.recordsRequiringMigration += 1;
            summary.destinations.push(`users/${uid}/state/${key}`);
        } catch (error) {
            if (!(error instanceof UnknownEncodingError)) throw error;
            if (!options.allowUnknownEncodings) throw error;
            unknownEncodings.push(error.location);
            summary.unknownEncodings.push(error.location);
        }
    }

    const targetWrites = [];
    const deletes = [];
    for (const key of PER_GUID_COLLECTIONS) {
        const documents = await listCollectionPages(
            db.collection(`users/${uid}/${key}`),
            options.recordPageSize,
        );
        const groups = new Map();

        for (const document of documents) {
            const data = document.data() || {};
            if (typeof data.guid !== "string" || !data.guid) {
                throw new Error(
                    `Per-GUID document users/${uid}/${key}/${document.id} has no guid`,
                );
            }
            const scheme = idScheme(document.id);
            const guid = canonicalizeGuid(data.guid, options.aliases);
            if (guid === data.guid) continue;

            const targetId = canonicalTargetId(guid, scheme);
            const groupKey = `${key}/${targetId}`;
            const group = groups.get(groupKey) || {
                key,
                scheme,
                guid,
                targetId,
                sources: [],
            };
            group.sources.push({ document, data: { ...data, guid } });
            groups.set(groupKey, group);
        }

        for (const group of groups.values()) {
            const targetRef = db.doc(
                `users/${uid}/${group.key}/${group.targetId}`,
            );
            const target = await targetRef.get();
            const records = group.sources.map((source) => source.data);
            if (target.exists) records.unshift(target.data() || {});
            const merged = mergeGuidRecords(records, group.key, group.guid);

            targetWrites.push({ ref: targetRef, data: merged });
            summary.recordsRequiringMigration += group.sources.length;
            summary.destinations.push(
                `users/${uid}/${group.key}/${group.targetId}`,
            );
            if (target.exists || group.sources.length > 1)
                summary.collisions += 1;

            for (const source of group.sources) {
                if (source.document.ref.path === targetRef.path) continue;
                deletes.push(source.document.ref);
            }
        }
    }

    return { markerRef, updates, targetWrites, deletes, unknownEncodings };
}

async function runMigration(db, options = {}) {
    const logger = options.logger || console;
    const summary = {
        usersInspected: 0,
        usersSkippedByMarker: 0,
        shapesInspected: {
            consolidatedSettings: 0,
            legacyState: 0,
            perGuid: 0,
        },
        recordsRequiringMigration: 0,
        collisions: 0,
        unknownEncodings: [],
        expectedWrites: 0,
        expectedDeletes: 0,
        destinations: [],
        r2Fallback: "out of scope (Firestore migration only)",
    };

    const resolved = {
        aliases: options.aliases || {},
        aliasesHash: aliasesHash(options.aliases || {}),
        dryRun: options.dryRun === true,
        force: options.force === true,
        allowUnknownEncodings: options.allowUnknownEncodings === true,
        pageSize: options.pageSize || DEFAULT_PAGE_SIZE,
        recordPageSize: options.recordPageSize || DEFAULT_RECORD_PAGE_SIZE,
        batchSize: options.batchSize || DEFAULT_BATCH_SIZE,
    };

    if (resolved.batchSize >= 500)
        throw new Error("Firestore batch size must stay below 500");
    logger.warn(
        "R2 user-content fallback is out of scope; only Firestore state is migrated.",
    );

    const users = await listUsers(db, resolved.pageSize);
    for (const user of users) {
        summary.usersInspected += 1;
        const plan = await planUser(db, user.id, resolved, summary);
        if (!plan) continue;

        summary.shapesInspected.consolidatedSettings += 1;
        summary.shapesInspected.legacyState += 1;
        summary.shapesInspected.perGuid += PER_GUID_COLLECTIONS.length;
        const markerWrite = plan.unknownEncodings.length ? 0 : 1;
        summary.expectedWrites +=
            plan.targetWrites.length + plan.updates.length + markerWrite;
        summary.expectedDeletes += plan.deletes.length;

        if (resolved.dryRun) continue;

        await commitWrites(db, plan.targetWrites, resolved.batchSize);
        await commitWrites(db, plan.updates, resolved.batchSize);
        await commitDeletes(db, plan.deletes, resolved.batchSize);
        if (markerWrite) {
            await db.doc(`users/${user.id}/data/guidStateMigration`).set(
                {
                    version: MIGRATION_VERSION,
                    aliasesHash: resolved.aliasesHash,
                    completedAt: new Date().toISOString(),
                },
                { merge: true },
            );
        }
    }

    return summary;
}

function loadAliases(aliasesPath) {
    if (!fs.existsSync(aliasesPath)) {
        throw new Error(`Alias file not found: ${aliasesPath}`);
    }
    return JSON.parse(fs.readFileSync(aliasesPath, "utf8"));
}

async function main() {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const dryRun = process.env.DRY_RUN === "true";
    const aliasesPath = path.resolve(
        process.env.GUID_ALIAS_FILE ||
            path.join(__dirname, "../data/source-aliases.json"),
    );

    const app = process.env.FIRESTORE_EMULATOR_HOST
        ? initializeApp({ projectId: projectId || "demo-deckkit" })
        : initializeApp({
              credential: cert({
                  projectId,
                  privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(
                      /\\n/g,
                      "\n",
                  ),
                  clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
              }),
          });
    const db = getFirestore(app);

    if (process.env.DEBUG === "true") {
        const maskedProjectId = projectId
            ? projectId.replace(/(.{2}).*(.{2})$/, "$1***$2")
            : "undefined";
        console.log(
            `DEBUG: projectId=${maskedProjectId} emulatorHost=${process.env.FIRESTORE_EMULATOR_HOST || "(unset)"}`,
        );
        try {
            const collections = await db.listCollections();
            const names = collections.map((c) => c.id);
            console.log(`DEBUG: accessibleCollections=${JSON.stringify(names)}`);
        } catch (error) {
            console.log(`DEBUG: listCollections failed: ${error.message}`);
        }
    }

    const summary = await runMigration(db, {
        aliases: loadAliases(aliasesPath),
        dryRun,
        allowUnknownEncodings: process.env.ALLOW_UNKNOWN_ENCODINGS === "true",
    });
    console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.stack || error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    MIGRATION_VERSION,
    listCollectionPages,
    listUsers,
    runMigration,
};
