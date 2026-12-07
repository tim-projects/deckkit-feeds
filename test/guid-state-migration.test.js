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
    app = initializeApp({ projectId: "demo-deckkit" }, "guid-migration-test");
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
        const state = await db.collection(`users/${user.id}/state`).get();
        await Promise.all(state.docs.map((document) => document.ref.delete()));
        await db.doc(`users/${user.id}/data/settings`).delete();
        await db.doc(`users/${user.id}/data/guidStateMigration`).delete();
        await user.ref.delete();
    }
});

async function seedUser(uid) {
    await db.doc(`users/${uid}`).set({ createdAt: "2026-01-01T00:00:00.000Z" });
}

async function seedAllShapes(uid) {
    await seedUser(uid);
    const workerSourceId = workerSafeId(legacyGuid);
    const workerTargetId = workerSafeId(canonicalGuid);
    const clientSourceId = canonicalTargetId(legacyGuid, "client");
    const clientTargetId = canonicalTargetId(canonicalGuid, "client");

    await db.doc(`users/${uid}/read/${workerSourceId}`).set({
        guid: legacyGuid,
        readAt: "2026-01-01T00:00:00.000Z",
        timestamp: "2026-01-03T00:00:00.000Z",
        sourceOnly: true,
    });
    await db.doc(`users/${uid}/read/${workerTargetId}`).set({
        guid: canonicalGuid,
        readAt: "2026-01-02T00:00:00.000Z",
        timestamp: "2026-01-04T00:00:00.000Z",
        targetOnly: true,
    });
    await db.doc(`users/${uid}/starred/${clientSourceId}`).set({
        guid: legacyGuid,
        starredAt: "2026-01-02T00:00:00.000Z",
        timestamp: "2026-01-02T00:00:00.000Z",
    });
    await db.doc(`users/${uid}/hidden/${workerSourceId}`).set({
        guid: legacyGuid,
        timestamp: "2026-01-02T00:00:00.000Z",
    });
    await db.doc(`users/${uid}/shuffleAvoidedItems/${workerSourceId}`).set({
        guid: hostLegacyGuid,
        lastShuffleAvoidedAt: "2026-01-03T00:00:00.000Z",
        timestamp: "2026-01-03T00:00:00.000Z",
    });

    await db.doc(`users/${uid}/data/settings`).set({
        currentDeckGuids: [
            { guid: legacyGuid, addedAt: "2026-01-05T00:00:00.000Z" },
        ],
        currentDeckGuids_updatedAt: "2026-01-05T00:00:00.000Z",
        shuffledOutGuids: [
            { guid: legacyGuid, shuffledAt: "2026-01-06T00:00:00.000Z" },
        ],
        shuffleAvoidedItems: [
            {
                guid: hostLegacyGuid,
                lastShuffleAvoidedAt: "2026-01-07T00:00:00.000Z",
            },
        ],
        unrelated: { keep: true },
    });

    await db.doc(`users/${uid}/state/read`).set({
        value: [{ guid: legacyGuid, readAt: "2026-01-08T00:00:00.000Z" }],
    });
    await db.doc(`users/${uid}/state/starred`).set({
        value: zlib
            .gzipSync(
                Buffer.from(
                    JSON.stringify([
                        {
                            guid: legacyGuid,
                            starredAt: "2026-01-09T00:00:00.000Z",
                        },
                    ]),
                ),
            )
            .toString("base64"),
    });
    await db.doc(`users/${uid}/state/currentDeckGuids`).set({
        value: [{ guid: legacyGuid, addedAt: "2026-01-10T00:00:00.000Z" }],
    });
    await db.doc(`users/${uid}/state/shuffleAvoidedItems`).set({
        value: zlib
            .gzipSync(
                Buffer.from(
                    JSON.stringify([
                        {
                            guid: hostLegacyGuid,
                            lastShuffleAvoidedAt: "2026-01-11T00:00:00.000Z",
                        },
                    ]),
                ),
            )
            .toString("base64"),
    });

    return { workerSourceId, workerTargetId, clientSourceId, clientTargetId };
}

test("dry run reports migration work without mutating Firestore", async () => {
    const uid = "dry-run";
    const ids = await seedAllShapes(uid);
    const summary = await runMigration(db, {
        aliases,
        dryRun: true,
        logger: quietLogger,
    });

    assert.equal(summary.usersInspected, 1);
    assert.ok(summary.recordsRequiringMigration > 0);
    assert.ok(summary.expectedWrites > 0);
    assert.ok(summary.expectedDeletes > 0);
    assert.equal(summary.collisions, 1);
    assert.equal(
        (await db.doc(`users/${uid}/read/${ids.workerSourceId}`).get()).exists,
        true,
    );
    assert.equal(
        (await db.doc(`users/${uid}/read/${ids.workerTargetId}`).get()).exists,
        true,
    );
    assert.equal(
        (await db.doc(`users/${uid}/data/guidStateMigration`).get()).exists,
        false,
    );
    assert.equal(
        (await db.doc(`users/${uid}/data/settings`).get()).get(
            "currentDeckGuids",
        )[0].guid,
        legacyGuid,
    );
});

test("live migration covers every shape, both ID schemes, and collisions", async () => {
    const uid = "all-shapes";
    const ids = await seedAllShapes(uid);
    const summary = await runMigration(db, { aliases, logger: quietLogger });

    assert.equal(summary.collisions, 1);
    assert.equal(
        (await db.doc(`users/${uid}/read/${ids.workerSourceId}`).get()).exists,
        false,
    );
    assert.equal(
        (await db.doc(`users/${uid}/starred/${ids.clientSourceId}`).get())
            .exists,
        false,
    );

    const workerTarget = await db
        .doc(`users/${uid}/read/${ids.workerTargetId}`)
        .get();
    assert.equal(workerTarget.exists, true);
    assert.equal(workerTarget.get("guid"), canonicalGuid);
    assert.equal(workerTarget.get("readAt"), "2026-01-01T00:00:00.000Z");
    assert.equal(workerTarget.get("timestamp"), "2026-01-04T00:00:00.000Z");
    assert.equal(workerTarget.get("sourceOnly"), true);
    assert.equal(workerTarget.get("targetOnly"), true);
    assert.equal(ids.workerTargetId.length, 12);

    const clientTarget = await db
        .doc(`users/${uid}/starred/${ids.clientTargetId}`)
        .get();
    assert.equal(clientTarget.exists, true);
    assert.equal(clientTarget.get("guid"), canonicalGuid);
    assert.equal(clientTarget.get("starredAt"), "2026-01-02T00:00:00.000Z");
    assert.equal(ids.clientTargetId.length, 64);

    const hiddenTargetId = workerSafeId(canonicalGuid);
    const hiddenTarget = await db
        .doc(`users/${uid}/hidden/${hiddenTargetId}`)
        .get();
    assert.equal(hiddenTarget.get("guid"), canonicalGuid);

    const avoidanceTargetId = workerSafeId(hostCanonicalGuid);
    const avoidanceTarget = await db
        .doc(`users/${uid}/shuffleAvoidedItems/${avoidanceTargetId}`)
        .get();
    assert.equal(avoidanceTarget.get("guid"), hostCanonicalGuid);

    const settings = await db.doc(`users/${uid}/data/settings`).get();
    assert.equal(settings.get("currentDeckGuids")[0].guid, canonicalGuid);
    assert.equal(
        settings.get("currentDeckGuids")[0].addedAt,
        "2026-01-05T00:00:00.000Z",
    );
    assert.equal(settings.get("shuffledOutGuids")[0].guid, canonicalGuid);
    assert.equal(
        settings.get("shuffleAvoidedItems")[0].guid,
        hostCanonicalGuid,
    );
    assert.deepEqual(settings.get("unrelated"), { keep: true });
    assert.equal(
        settings.get("currentDeckGuids_updatedAt"),
        "2026-01-05T00:00:00.000Z",
    );

    const rawLegacy = await db.doc(`users/${uid}/state/read`).get();
    assert.equal(Array.isArray(rawLegacy.get("value")), true);
    assert.equal(rawLegacy.get("value")[0].guid, canonicalGuid);

    const compressedLegacy = await db.doc(`users/${uid}/state/starred`).get();
    assert.equal(typeof compressedLegacy.get("value"), "string");
    assert.equal(
        decodeGuidStateValue(compressedLegacy.get("value"), "test").items[0]
            .guid,
        canonicalGuid,
    );

    const compressedAvoidance = await db
        .doc(`users/${uid}/state/shuffleAvoidedItems`)
        .get();
    assert.equal(
        decodeGuidStateValue(compressedAvoidance.get("value"), "test").items[0]
            .guid,
        hostCanonicalGuid,
    );
});

test("a repeated live run is a no-op", async () => {
    const uid = "idempotent";
    await seedAllShapes(uid);
    await runMigration(db, { aliases, logger: quietLogger });
    const second = await runMigration(db, { aliases, logger: quietLogger });

    assert.equal(second.usersSkippedByMarker, 1);
    assert.equal(second.expectedWrites, 0);
    assert.equal(second.expectedDeletes, 0);
});

test("a changed alias map reruns migration despite the previous marker", async () => {
    const uid = "changed-aliases";
    await seedUser(uid);
    const sourceId = canonicalTargetId(legacyGuid, "client");
    const targetId = canonicalTargetId(canonicalGuid, "client");
    await db.doc(`users/${uid}/read/${sourceId}`).set({
        guid: legacyGuid,
        readAt: "2026-01-01T00:00:00.000Z",
    });

    await runMigration(db, {
        aliases: { guidAliases: {}, guidHosts: {} },
        logger: quietLogger,
    });
    const second = await runMigration(db, { aliases, logger: quietLogger });

    assert.equal(second.usersSkippedByMarker, 0);
    assert.ok(second.recordsRequiringMigration > 0);
    assert.equal(
        (await db.doc(`users/${uid}/read/${sourceId}`).get()).exists,
        false,
    );
    const target = await db.doc(`users/${uid}/read/${targetId}`).get();
    assert.equal(target.get("guid"), canonicalGuid);
    assert.equal(target.get("readAt"), "2026-01-01T00:00:00.000Z");
});

test("unknown encodings fail explicitly", async () => {
    const uid = "unknown-encoding";
    await seedUser(uid);
    await db
        .doc(`users/${uid}/state/read`)
        .set({ value: "not-a-gzip-payload" });

    await assert.rejects(
        runMigration(db, { aliases, logger: quietLogger }),
        /Unknown encoding at users\/unknown-encoding\/state\/read\.value/,
    );
    assert.equal(
        (await db.doc(`users/${uid}/data/guidStateMigration`).get()).exists,
        false,
    );
});

test("legacy records are not deleted when the canonical write fails", async () => {
    const uid = "target-before-delete";
    await seedUser(uid);
    const sourceId = workerSafeId(legacyGuid);
    const targetId = workerSafeId(canonicalGuid);
    await db.doc(`users/${uid}/read/${sourceId}`).set({
        guid: legacyGuid,
        readAt: "2026-01-01T00:00:00.000Z",
    });

    const originalBatch = db.batch.bind(db);
    db.batch = () => {
        const batch = originalBatch();
        batch.commit = async () => {
            throw new Error("injected canonical write failure");
        };
        return batch;
    };
    try {
        await assert.rejects(
            runMigration(db, { aliases, logger: quietLogger }),
            /injected canonical write failure/,
        );
    } finally {
        db.batch = originalBatch;
    }

    assert.equal(
        (await db.doc(`users/${uid}/read/${sourceId}`).get()).exists,
        true,
    );
    assert.equal(
        (await db.doc(`users/${uid}/read/${targetId}`).get()).exists,
        false,
    );
});

test("users and records are paginated and writes stay bounded", async () => {
    for (const uid of ["page-1", "page-2", "page-3"]) {
        await seedUser(uid);
        for (let index = 0; index < 3; index += 1) {
            const guid = `https://legacy.example/item/${index}`;
            await db.doc(`users/${uid}/read/${workerSafeId(guid)}`).set({
                guid,
                readAt: `2026-01-0${index + 1}T00:00:00.000Z`,
            });
        }
    }

    const summary = await runMigration(db, {
        aliases: {
            guidAliases: Object.fromEntries(
                Array.from({ length: 3 }, (_, index) => [
                    `https://legacy.example/item/${index}`,
                    `https://canonical.example/item/${index}`,
                ]),
            ),
            guidHosts: {},
        },
        pageSize: 2,
        recordPageSize: 2,
        batchSize: 2,
        logger: quietLogger,
    });

    assert.equal(summary.usersInspected, 3);
    for (const uid of ["page-1", "page-2", "page-3"]) {
        for (let index = 0; index < 3; index += 1) {
            const targetId = workerSafeId(
                `https://canonical.example/item/${index}`,
            );
            assert.equal(
                (await db.doc(`users/${uid}/read/${targetId}`).get()).exists,
                true,
            );
        }
    }
});
