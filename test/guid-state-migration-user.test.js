const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { after, before, beforeEach, test } = require("node:test");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const {
    canonicalTargetId,
    decodeGuidStateValue,
    workerSafeId,
} = require("../lib/guidStateMigration");
const { runMigration } = require("../scripts/migrate-guid-state");
const { startFirestoreEmulator } = require("./helpers/firestore-emulator");

const aliases = {
    guidAliases: {
        "https://legacy.example/item/1": "https://canonical.example/item/1",
    },
    guidHosts: {
        "www.youtube.com": "youtube.com",
    },
};
const legacyGuid = "https://legacy.example/item/1";
const canonicalGuid = "https://canonical.example/item/1";
const hostLegacyGuid = "https://www.youtube.com/watch?v=1";
const hostCanonicalGuid = "https://youtube.com/watch?v=1";
const quietLogger = { warn() {} };

let emulator;
let app;
let db;

before(async () => {
    emulator = await startFirestoreEmulator();
    app = initializeApp(
        { projectId: "demo-deckkit" },
        "guid-migration-user-test",
    );
    db = getFirestore(app);
});

after(async () => {
    if (app) await app.delete();
    if (emulator) await emulator.stop();
});

beforeEach(async () => {
    const users = await db.collection("users").get();
    for (const user of users.docs) {
        for (const key of [
            "read",
            "starred",
            "hidden",
            "shuffleAvoidedItems",
        ]) {
            const documents = await db
                .collection(`users/${user.id}/${key}`)
                .get();
            await Promise.all(
                documents.docs.map((document) => document.ref.delete()),
            );
        }
        for (const key of ["state", "data"]) {
            const documents = await db
                .collection(`users/${user.id}/${key}`)
                .get();
            await Promise.all(
                documents.docs.map((document) => document.ref.delete()),
            );
        }
        await user.ref.delete();
    }
});

async function seedUser(uid, data = {}) {
    await db.doc(`users/${uid}`).set({
        createdAt: "2026-01-01T00:00:00.000Z",
        ...data,
    });
}

test("a user without GUID state is preserved and marked complete", async () => {
    await seedUser("no-guid-state", { displayName: "Unrelated profile" });

    const summary = await runMigration(db, { aliases, logger: quietLogger });

    assert.equal(summary.usersInspected, 1);
    assert.equal(summary.recordsRequiringMigration, 0);
    assert.equal(summary.expectedWrites, 1);
    assert.equal(summary.expectedDeletes, 0);

    const user = await db.doc("users/no-guid-state").get();
    assert.equal(user.get("displayName"), "Unrelated profile");
    const migrationVersion = (
        await db.doc("users/no-guid-state/data/guidStateMigration").get()
    ).get("version");
    assert.equal(Number.isInteger(migrationVersion), true);
    assert.equal(migrationVersion > 0, true);
});

test("unknown encodings are reported while known state continues migrating", async () => {
    await seedUser("known-user");
    await db.doc("users/known-user/state/read").set({
        value: [{ guid: legacyGuid, readAt: "2026-01-08T00:00:00.000Z" }],
    });
    await seedUser("unknown-user");
    await db.doc("users/unknown-user/state/read").set({
        value: "not-a-gzip-payload",
    });

    const summary = await runMigration(db, {
        aliases,
        allowUnknownEncodings: true,
        logger: quietLogger,
    });

    assert.deepEqual(summary.unknownEncodings, [
        "users/unknown-user/state/read.value",
    ]);
    assert.equal(
        (await db.doc("users/known-user/state/read").get()).get("value")[0]
            .guid,
        canonicalGuid,
    );
    assert.equal(
        (await db.doc("users/known-user/data/guidStateMigration").get()).exists,
        true,
    );
    assert.equal(
        (await db.doc("users/unknown-user/state/read").get()).get("value"),
        "not-a-gzip-payload",
    );
    assert.equal(
        (await db.doc("users/unknown-user/data/guidStateMigration").get())
            .exists,
        false,
    );
});

test("dry run makes no changes to any migration shape", async () => {
    await seedUser("dry-run");
    const sourceId = workerSafeId(legacyGuid);
    const targetId = workerSafeId(canonicalGuid);
    await db.doc(`users/dry-run/read/${sourceId}`).set({
        guid: legacyGuid,
        readAt: "2026-01-01T00:00:00.000Z",
    });
    await db.doc("users/dry-run/data/settings").set({
        currentDeckGuids: [
            { guid: legacyGuid, addedAt: "2026-01-02T00:00:00.000Z" },
        ],
    });
    await db.doc("users/dry-run/state/read").set({
        value: [{ guid: legacyGuid, readAt: "2026-01-03T00:00:00.000Z" }],
    });
    const compressed = zlib
        .gzipSync(
            Buffer.from(
                JSON.stringify([
                    { guid: legacyGuid, starredAt: "2026-01-04T00:00:00.000Z" },
                ]),
            ),
        )
        .toString("base64");
    await db.doc("users/dry-run/state/starred").set({ value: compressed });

    const summary = await runMigration(db, {
        aliases,
        dryRun: true,
        logger: quietLogger,
    });

    assert.ok(summary.expectedWrites > 0);
    assert.ok(summary.expectedDeletes > 0);
    assert.equal(
        (await db.doc(`users/dry-run/read/${sourceId}`).get()).exists,
        true,
    );
    assert.equal(
        (await db.doc(`users/dry-run/read/${targetId}`).get()).exists,
        false,
    );
    assert.equal(
        (await db.doc("users/dry-run/data/settings").get()).get(
            "currentDeckGuids",
        )[0].guid,
        legacyGuid,
    );
    assert.equal(
        (await db.doc("users/dry-run/state/read").get()).get("value")[0].guid,
        legacyGuid,
    );
    assert.equal(
        (await db.doc("users/dry-run/state/starred").get()).get("value"),
        compressed,
    );
    assert.equal(
        (await db.doc("users/dry-run/data/guidStateMigration").get()).exists,
        false,
    );
});

test("migration preserves every interaction timestamp and unrelated state", async () => {
    await seedUser("timestamps", { displayName: "Keep profile" });
    await db.doc("users/timestamps/read/" + workerSafeId(legacyGuid)).set({
        guid: legacyGuid,
        readAt: "2026-01-01T00:00:00.000Z",
        timestamp: "2026-01-02T00:00:00.000Z",
    });
    await db
        .doc(
            "users/timestamps/starred/" +
                canonicalTargetId(legacyGuid, "client"),
        )
        .set({
            guid: legacyGuid,
            starredAt: "2026-01-03T00:00:00.000Z",
            timestamp: "2026-01-04T00:00:00.000Z",
        });
    await db
        .doc(
            "users/timestamps/shuffleAvoidedItems/" +
                workerSafeId(hostLegacyGuid),
        )
        .set({
            guid: hostLegacyGuid,
            lastShuffleAvoidedAt: "2026-01-05T00:00:00.000Z",
            timestamp: "2026-01-06T00:00:00.000Z",
        });
    await db.doc("users/timestamps/hidden/" + workerSafeId(legacyGuid)).set({
        guid: legacyGuid,
        timestamp: "2026-01-07T00:00:00.000Z",
    });
    await db.doc("users/timestamps/data/settings").set({
        currentDeckGuids: [
            { guid: legacyGuid, addedAt: "2026-01-08T00:00:00.000Z" },
        ],
        shuffledOutGuids: [
            { guid: legacyGuid, shuffledAt: "2026-01-09T00:00:00.000Z" },
        ],
        shuffleAvoidedItems: [
            {
                guid: hostLegacyGuid,
                lastShuffleAvoidedAt: "2026-01-10T00:00:00.000Z",
            },
        ],
        unrelated: { keep: true },
    });
    await db.doc("users/timestamps/state/read").set({
        value: [{ guid: legacyGuid, readAt: "2026-01-11T00:00:00.000Z" }],
    });
    await db.doc("users/timestamps/state/starred").set({
        value: zlib
            .gzipSync(
                Buffer.from(
                    JSON.stringify([
                        {
                            guid: legacyGuid,
                            starredAt: "2026-01-12T00:00:00.000Z",
                        },
                    ]),
                ),
            )
            .toString("base64"),
    });
    await db.doc("users/timestamps/state/unrelated").set({ keep: "untouched" });

    await runMigration(db, { aliases, logger: quietLogger });

    assert.equal(
        (
            await db
                .doc("users/timestamps/read/" + workerSafeId(canonicalGuid))
                .get()
        ).get("readAt"),
        "2026-01-01T00:00:00.000Z",
    );
    assert.equal(
        (
            await db
                .doc(
                    "users/timestamps/starred/" +
                        canonicalTargetId(canonicalGuid, "client"),
                )
                .get()
        ).get("starredAt"),
        "2026-01-03T00:00:00.000Z",
    );
    assert.equal(
        (
            await db
                .doc(
                    "users/timestamps/shuffleAvoidedItems/" +
                        workerSafeId(hostCanonicalGuid),
                )
                .get()
        ).get("lastShuffleAvoidedAt"),
        "2026-01-05T00:00:00.000Z",
    );
    assert.equal(
        (
            await db
                .doc("users/timestamps/hidden/" + workerSafeId(canonicalGuid))
                .get()
        ).get("timestamp"),
        "2026-01-07T00:00:00.000Z",
    );

    const settings = await db.doc("users/timestamps/data/settings").get();
    assert.equal(
        settings.get("currentDeckGuids")[0].addedAt,
        "2026-01-08T00:00:00.000Z",
    );
    assert.equal(
        settings.get("shuffledOutGuids")[0].shuffledAt,
        "2026-01-09T00:00:00.000Z",
    );
    assert.equal(
        settings.get("shuffleAvoidedItems")[0].lastShuffleAvoidedAt,
        "2026-01-10T00:00:00.000Z",
    );
    assert.deepEqual(settings.get("unrelated"), { keep: true });
    assert.equal(
        (await db.doc("users/timestamps/state/read").get()).get("value")[0]
            .readAt,
        "2026-01-11T00:00:00.000Z",
    );
    const compressed = (
        await db.doc("users/timestamps/state/starred").get()
    ).get("value");
    assert.equal(
        decodeGuidStateValue(compressed, "test").items[0].starredAt,
        "2026-01-12T00:00:00.000Z",
    );
    assert.deepEqual(
        (await db.doc("users/timestamps/state/unrelated").get()).data(),
        { keep: "untouched" },
    );
    assert.equal(
        (await db.doc("users/timestamps").get()).get("displayName"),
        "Keep profile",
    );
});

test("501 records migrate across bounded batches without being skipped", async () => {
    await seedUser("batch-boundary");
    const count = 501;
    const guidAliases = {};
    const sourceRefs = [];

    for (let index = 0; index < count; index += 1) {
        const legacy = `https://legacy.example/item/${index}`;
        const canonical = `https://canonical.example/item/${index}`;
        guidAliases[legacy] = canonical;
        sourceRefs.push(
            db.doc(`users/batch-boundary/read/${workerSafeId(legacy)}`),
        );
    }

    for (let offset = 0; offset < count; offset += 250) {
        const batch = db.batch();
        for (
            let index = offset;
            index < Math.min(offset + 250, count);
            index += 1
        ) {
            batch.set(sourceRefs[index], {
                guid: `https://legacy.example/item/${index}`,
                readAt: "2026-01-01T00:00:00.000Z",
            });
        }
        await batch.commit();
    }

    const batchSizes = [];
    const originalBatch = db.batch.bind(db);
    db.batch = () => {
        const batch = originalBatch();
        let size = 0;
        const originalSet = batch.set.bind(batch);
        const originalDelete = batch.delete.bind(batch);
        const originalCommit = batch.commit.bind(batch);
        batch.set = (...args) => {
            size += 1;
            return originalSet(...args);
        };
        batch.delete = (...args) => {
            size += 1;
            return originalDelete(...args);
        };
        batch.commit = async () => {
            batchSizes.push(size);
            return originalCommit();
        };
        return batch;
    };

    let summary;
    try {
        summary = await runMigration(db, {
            aliases: { guidAliases, guidHosts: {} },
            logger: quietLogger,
        });
    } finally {
        db.batch = originalBatch;
    }

    assert.equal(summary.recordsRequiringMigration, count);
    assert.equal(summary.expectedWrites, count + 1);
    assert.equal(summary.expectedDeletes, count);
    assert.ok(batchSizes.length > 2);
    assert.ok(batchSizes.every((size) => size <= 450));

    const migrated = await db.collection("users/batch-boundary/read").get();
    const migratedIds = new Set(migrated.docs.map((snapshot) => snapshot.id));
    const sourceIds = new Set(
        sourceRefs.map((ref) => ref.path.split("/").pop()),
    );
    assert.equal(migrated.size, count);
    assert.equal(
        migrated.docs.every((snapshot) =>
            snapshot.get("guid").startsWith("https://canonical.example/item/"),
        ),
        true,
    );
    assert.equal(
        [...sourceIds].every((sourceId) => !migratedIds.has(sourceId)),
        true,
    );
});
