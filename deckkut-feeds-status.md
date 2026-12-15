# Deckkit Feeds Migration — Full Status Report

**Report generated after reboot:** 2026-12-07
**Primary repository:** `/home/vscode/git/deckkit-feeds`
**Sibling client repository:** `/home/vscode/git/not-the-news`
**Shared Hammer task repository:** `/home/vscode/git/tasks-ai`

> This report is written for someone joining the project with no prior context. It explains the original problem, the architecture, the work completed, the work that remains, how each result was verified, and the operational risks.

---

## 1. Executive summary

The original work began as a fix for two independent production problems:

1. **Reddit feed ingestion was unreliable.** Native Reddit RSS frequently returned login pages, HTTP errors, malformed XML, or rate-limit responses from automation runners.
2. **Generic feed-domain canonicalization could break feed availability and user state.** A feed URL such as `https://feeds.example.com/rss` might be proven equivalent to `https://example.com/rss`. Canonicalizing the URL can change the source shard hash and potentially every item GUID/hash. Existing users can therefore lose read/starred state, and a partially completed migration can make a feed disappear entirely.

The implementation is split across coordinated tasks:

- **Reddit fallback ingestion** and generic alias detection were drafted in `deckkit-feeds` but remain untracked in the current main worktree.
- **Safe feed-shard publication and cleanup** was implemented and merged into `deckkit-feeds/main` under task 140.
- **Worker and client identity/state migration** was implemented and merged into `not-the-news/main` under tasks 142, 144, 146, and 148.
- **User-level verification tasks** 141, 143, 145, 147, and 149 were completed.
- **Hammer quality-gate command selection** was implemented under task 150, with task 151 completing its user tests.

### Current readiness

The task pipeline is now fully green:

- Tasks **140–151 are all `DONE`**.
- The feed-side safe migration implementation is present in `deckkit-feeds/main`.
- The client/Worker identity and state migration implementation is present in `not-the-news/main`.

The system is **not yet production-ready** because:

- The Reddit fallback and generic alias-detector draft remains untracked and has not been merged into `deckkit-feeds/main`.
- The demo workflow does not currently show `AWS_REGION=auto` on `main`.
- The YouTube source metadata still points to the original `www.youtube.com` URL; the current alias map is empty.
- `deckkit-feeds/main` has quality scripts that point at an old sibling task worktree rather than the now-merged `not-the-news/main`.
- No live R2/Firestore migration or production deployment has been performed.

---

## 2. Original goal and business impact

### 2.1 Goal

Make feed ingestion and domain canonicalization safe under these guarantees:

- Reddit feeds continue to ingest with correct ranking/time/limit semantics.
- A canonical feed URL is used only after equivalence is proven.
- A feed remains readable during every stage of migration.
- Existing users do not lose read, starred, active-deck, shuffle, or avoidance state.
- Old and new client versions can coexist during rollout.
- Destructive cleanup is separate, explicit, verifiable, and idempotent.

### 2.2 Why this matters

The feed system stores content in two hashed namespaces:

```text
feeds/{sourceHash}.json
items/{sourceHash}/{itemHash}.json
```

- `sourceHash` identifies the feed shard.
- `itemHash` is derived from the item GUID.
- User state stores the item GUID itself, commonly inside read/starred collections and deck pointers.

Changing a canonical feed URL can therefore change:

- The source hash.
- The item GUIDs, when their host changes.
- The item hashes.
- The R2 object paths.
- The identities stored in user state.

A naive implementation can leave a user with a valid article that is no longer connected to their prior interactions.

---

## 3. System architecture

### 3.1 Feed ingestion repository: `deckkit-feeds`

Responsibilities:

- Fetch source feeds.
- Parse RSS/Atom.
- Produce canonical item payloads and manifests.
- Upload R2 objects.
- Maintain source metadata under `data/sources/`.
- Publish source alias metadata used by clients and the Worker.

Primary components currently tracked on main:

```text
lib/IngestorFactory.js
lib/ingestors/RSSIngestor.js
lib/ingestors/XIngestor.js
lib/sourceAliasCleanup.js
lib/sourceAliasMigration.js
lib/sourceAliases.js
lib/sourceMetadata.js
scripts/ingest-rss.js
scripts/reprocess-feed.js
scripts/migrate-source-alias.js
scripts/publish-source-aliases.js
scripts/cleanup-source-aliases.js
scripts/migrate-guid-state.js
```

### 3.2 Client and Worker repository: `not-the-news`

Responsibilities:

- Request feed manifests by source hash.
- Fetch item payloads by source/item hash.
- Dynamically refresh missing feeds in the Worker.
- Store per-user state in Firestore, Cloudflare Worker state, and IndexedDB.
- Keep local and remote identities synchronized.

Relevant merged components:

```text
shared/guidStateMigration.ts
src/js/data/sync/feedAliases.ts
src/js/data/sync/state.ts
src/js/data/dbStateDefs.ts
src/js/data/dbUserState.ts
src/js/data/dbSyncOperationsFirestore.ts
src/js/data/dbSyncOperationsCloudflare.ts
worker/src/feedIdentity.ts
worker/src/rss.ts
worker/src/services/feedFetcher.ts
worker/src/services/storage.ts
worker/src/handlers/user.ts
```

### 3.3 Shared task tooling: `tasks-ai`

Task 150 changed Hammer's quality-check command selection:

- If `package.json` defines a matching `lint`, `typecheck`, `format`, or `test` script, Hammer runs `npm run <script>` from the target repository.
- If no matching script exists, the existing fixed-tool behavior remains the fallback.

Task 151 added user-level coverage for that behavior.

---

## 4. Detailed implementation status

## 4.1 Demo deck workflow

### Problem

The demo workflow failed with:

```text
InvalidRegionName: The region name 'us-west-2' is not valid.
Must be one of: wnam, enam, weur, eeur, apac, oc, auto.
```

### Required fix

Set the AWS CLI region to `auto` for Cloudflare R2.

### Current state

The current `.github/workflows/demo-deck-gen.yml` on `deckkit-feeds/main` does **not** contain `AWS_REGION` or `AWS_DEFAULT_REGION`. The intended change is straightforward but is not currently integrated on main.

### Status

- **Design known:** `AWS_REGION=auto`.
- **Current main: fix not visible.**
- **Not deployed or live-verified.**

---

## 4.2 Reddit ingestion

### Observed native Reddit failures

The native endpoint was observed returning:

- HTTP `403`, `404`, and `429`.
- Login/block HTML instead of RSS.
- Malformed XML (`Invalid character in tag name`).

### Draft implementation

The current `deckkit-feeds` main worktree contains these **untracked** files:

```text
lib/ingestors/RedditIngestor.js
lib/reddit.js
lib/feedAlias.js
lib/feedSource.js
test/reddit-ingestor.test.js
test/reddit-url.test.js
test/feed-alias.test.js
```

`lib/ingestors/RedditIngestor.js` implements:

- Native Reddit Atom first.
- Redlib fallback for ranked feeds.
- Arctic Shift fallback for ordinary feeds.

`lib/reddit.js` implements:

- Recognition of every `*.reddit.com` host.
- Canonicalization of feed hosts to `reddit.com`.
- Legacy Reddit item GUID identity on `old.reddit.com`.

### Semantics preserved

Ranked Reddit feeds retain:

- `top`, `new`, `hot`, `rising`, or `controversial` where supported.
- Time window (`hour`, `day`, `week`, `month`, `year`, `all`).
- `limit`.
- Unsupported query parameters are rejected rather than silently ignored.
- Sticky posts are retained where needed to preserve ranked-feed behavior.
- Archive self-posts are not incorrectly labeled as external links.

### Important identity decision

Reddit item GUIDs retain `old.reddit.com` identity. This keeps existing item hashes and user state attached to old Reddit items.

### Important current limitation

`deckkit-feeds/main` currently uses the old RSS ingestor behavior:

```text
isRedditUrl() recognizes only old.reddit.com and reddit.com.
```

There is no tracked Reddit ingestor or generic alias detector on main yet. The untracked draft also needs reconciliation with the tracked task-140 source-alias implementation before being added.

### Status

- **Draft exists locally and previously passed focused tests.**
- **Not tracked or merged into main.**
- **No live Reddit ingestion run against production R2.**
- **Production reliability remains unproven.**

---

## 4.3 Generic alias detection

### Goal

Canonicalize a subdomain to its registrable parent domain only when the feeds are demonstrably equivalent.

### Safety rules

A candidate parent host is accepted only when:

1. Feed titles match, ignoring surrounding whitespace and case.
2. At least three item identity paths match.
3. Item identity uses GUID/link path plus query, ignoring the host.

Public-suffix handling uses `tldts` so a domain such as `example.co.uk` is not reduced to `co.uk`.

### Draft files in the current worktree

```text
lib/feedAlias.js       # untracked
lib/feedSource.js      # untracked
```

### Status

- **Equivalence detection was implemented and previously passed focused tests.**
- **The files are currently untracked in `deckkit-feeds/main`.**
- **They must be reconciled with task 140's tracked source-alias implementation rather than added blindly.**

---

## 4.4 Task 140 — publish alias map before deleting legacy shard

### Why it was required

The initially proposed sequence was unsafe:

1. Upload canonical data.
2. Delete the legacy shard.
3. Publish alias map later.

If publication failed, clients requesting the old hash received `404`. If a later feed failed, already-migrated feeds could also become unavailable.

Task 140 establishes this safe order:

```text
Upload canonical manifest/items
    ↓
Read back and validate canonical manifest
    ↓
Migrate metadata
    ↓
Publish feeds/source-aliases.json
    ↓
Read back and validate published alias map
    ↓
Retain legacy shard
    ↓
Optional separate cleanup after rollout confirmation
```

### Branch and commits

Branch: `140-PROGRESSING`

Commits:

```text
69e6eb376c feat(140): publish feed aliases before legacy cleanup
be40658d5f style(140): preserve existing ingestor formatting
d5dae92685 chore(140): scope formatter check to new files
```

The implementation is now an ancestor of `deckkit-feeds/main`.

### Files changed

16 files, approximately 1,164 insertions and 11 deletions:

```text
.github/workflows/cleanup-source-aliases.yml
data/source-aliases.json
docs/source-alias-rollout.md
lib/ingestors/RSSIngestor.js
lib/sourceAliasCleanup.js
lib/sourceAliasMigration.js
lib/sourceAliases.js
lib/sourceMetadata.js
package.json
scripts/cleanup-source-aliases.js
scripts/ingest-rss.js
scripts/migrate-source-alias.js
scripts/publish-source-aliases.js
test/rss-ingestor-alias.test.js
test/source-alias-metadata.test.js
test/source-alias-ordering.test.js
```

### Cleanup safety

The cleanup operation:

- Is dry-run by default.
- Requires both `--execute` and `--confirm-rollout` before deletion.
- Verifies the published map.
- Verifies the canonical manifest.
- Verifies every canonical item referenced by the manifest.
- Handles fan-in where multiple requested hashes map to one canonical hash.
- Is idempotent; a second successful run is a no-op.
- Leaves legacy data available for old clients during rollout.

### Independent verification performed

- Focused failure-injection/ordering tests: **10/10 passed**.
- Hammer `check all`: **lint, test, typecheck, format, and debug passed**.
- `git diff --check`: passed.
- Full branch diff was reviewed.

### Status

- **Task board state:** `DONE`.
- **Implementation is merged into `deckkit-feeds/main`.**
- **Not deployed.**
- **No live alias publication or cleanup performed.**

---

## 4.5 Task 141 — user-level feed migration tests

### Purpose

Prove aliased feeds remain readable and synchronized through migration failures and rollback scenarios.

### Coverage

The completed task covers:

- Successful publication.
- Map upload failure.
- Map read-back validation failure.
- Metadata failure with retry.
- Later-feed failure.
- Fan-in cleanup.
- Missing canonical data.
- Idempotent cleanup.
- Old-client compatibility.
- Browser sync/read persistence.
- Every failure proves the requested source hash still returns a readable manifest.
- Cleanup runs only after validated publication.

### Verification

- Backend focused tests: **7/7 passed**.
- Backend full focused suite: **17/17 passed**.
- Browser regressions: **2/2 passed**.
- Backend lint, typecheck, formatting, and diff checks passed.

### Status

- **Task board state:** `DONE`.
- **No live migration or cleanup was performed.**

---

## 4.6 Task 142 — canonicalize dynamic Worker feed items

### Problem

The Worker dynamically refreshed missing feeds. If the canonical feed was refreshed dynamically, it could reintroduce old GUIDs/source hashes after static migration.

### Implementation

Sibling `not-the-news` commits:

```text
d43310fef feat: canonicalize feed GUID aliases and Worker identities
db9407ba6 chore: format task 142 worker changes
```

The Worker now:

- Loads the proven alias map.
- Resolves the canonical feed URL and source hash.
- Applies exact GUID mapping before host mapping.
- Uses canonical GUIDs for item hash and stored payload identity.
- Keeps Reddit GUIDs on `old.reddit.com`.
- Canonicalizes user-cache GUIDs.
- Canonicalizes stored payload identity, not just the R2 key.

### Verification

- Worker focused feed-identity tests: **8/8 passed**.
- Worker TypeScript passed.
- Full task-scoped Hammer gate passed.

### Status

- **Task board state:** `DONE`.
- **Implementation is merged into `not-the-news/main`.**
- **Not deployed or production-verified.**

---

## 4.7 Task 143 — Worker alias user tests

### Coverage

Completed tests cover:

- Exact alias.
- Host alias.
- Exact-over-host precedence.
- Unrelated host.
- Canonical source hash parity.
- Reddit legacy GUID.
- Alias-map failure/recovery.
- Stored payload canonicalization.
- No duplicate user-cache GUIDs.

### Status

- **Task board state:** `DONE`.**
- **Implementation/tests are merged into `not-the-news/main`.**

---

## 4.8 Task 144 — migrate current deck, shuffle, and avoidance pointers

### Problem

Migrating only read/starred records was insufficient. Active deck, shuffled-out, and avoidance stores also contain GUIDs. Leaving those legacy would make canonicalized items disappear from decks or lose avoidance behavior.

### Implementation

Sibling commits:

```text
80b775339 feat(144): migrate GUID-bearing user state arrays
6039e6675 test(144): cover Worker consolidated settings migration
```

The implementation uses one shared migration helper:

```text
shared/guidStateMigration.ts
```

It:

- Canonicalizes every GUID-bearing local store.
- Preserves current-deck order.
- Preserves interaction timestamps.
- Collapses legacy/canonical collisions deterministically.
- Retains the earliest interaction timestamp.
- Applies to Firestore settings pulls, Cloudflare array pulls, and Worker consolidated settings.
- Keeps active-deck items visible after reload.

### Verification

- Shared/Worker focused Vitest: **16/16 passed**.
- Frontend and Worker TypeScript passed.
- Focused Oxlint passed.
- Focused Playwright: **2/2 passed**.
- Full task-scoped Hammer gate passed.

### Status

- **Task board state:** `DONE`.
- **Implementation is merged into `not-the-news/main`.**

---

## 4.9 Task 145 — deck/shuffle user tests

### Coverage

Completed tests cover:

- Mixed legacy/canonical rows.
- Collisions.
- Unchanged order.
- Unchanged timestamps.
- Exact-over-host precedence.
- Unrelated GUIDs.
- Firestore settings pulls.
- Cloudflare array pulls.
- Visible/selectable deck items after reload.
- Preserved shuffle/avoidance behavior.

### Status

- **Task board state:** `DONE`.**

---

## 4.10 Task 146 — migrate consolidated and compressed server state

### Problem

Server state had several incompatible shapes:

- Worker per-GUID documents with 12-character IDs.
- Firestore-client per-GUID documents with 64-character IDs.
- Consolidated `users/{uid}/data/settings` GUID arrays.
- Legacy `users/{uid}/state/{key}` arrays.
- Raw arrays or gzip/base64-compressed values.
- Read, starred, current deck, shuffled-out, and avoidance keys.

A migration that only handled one shape would silently leave stale state behind.

### Implementation

Feed-repository commits include:

```text
0aff647cc3 feat(146): migrate consolidated and compressed GUID state
```

The implementation provides:

```text
lib/guidStateMigration.js
scripts/migrate-guid-state.js
test/guid-state-migration.test.js
test/helpers/firestore-emulator.js
```

It covers:

- Both per-GUID ID schemes.
- Consolidated settings arrays.
- Raw and compressed legacy state.
- All known GUID-bearing keys.
- Deterministic collision merging.
- Canonical target writes before legacy deletion.
- Pagination and Firestore batches under 500 writes.
- Explicit failure on unknown encoding.
- Zero-write dry-run.
- Idempotent live reruns.

### Verification recorded by task

- Focused migration tests passed.
- Task-scoped Hammer gate passed.
- Task state is `DONE`.

### Status

- **Task board state:** `DONE`.**
- **No live Firestore migration run.**
- **Production state has not yet been changed.**

---

## 4.11 Task 147 — server-state migration user tests

### Coverage

Completed tests cover:

- Every storage shape.
- Both ID schemes.
- Exact/host aliases.
- Timestamp preservation.
- Collision merge.
- Target-before-delete ordering.
- Consolidated settings isolation.
- Raw/compressed preservation.
- Unknown-encoding failure.
- Zero-write dry-run.
- Idempotent live rerun.
- Pagination and batch boundaries.

### Verification

- Task-146 baseline emulator suite: **6/6 passed**.
- Task-147 user-level suite: **5/5 passed**.
- Combined suite: **11/11 passed**.
- Scale fixture: all 501 records migrated with every observed Firestore batch at or below 450 writes.
- No task-146 implementation code was changed.

### Status

- **Task board state:** `DONE`.**

---

## 4.12 Task 148 — synchronize canonical local state to server

### Problem

Canonicalizing local IndexedDB state is insufficient. A later server pull could restore the retired GUID, or another device could see duplicate old/new records.

### Implementation

Sibling commits:

```text
48e3e13f1b feat(148): migrate remote state during manual reprocessing
d2ff77861f feat(146): migrate consolidated and compressed GUID state
ec73a37ff feat(148): synchronize canonical GUID transitions
```

The implementation:

- Exposes old-to-new transitions from the shared migration helper.
- Queues durable read/starred deltas.
- Emits remove(old) before add(new).
- Preserves original `readAt`/`starredAt`.
- Uses a current, non-stale removal timestamp.
- Converges Firestore and Worker state to one canonical record.
- Makes replay/offline retries idempotent.
- Canonicalizes old-client legacy writes.
- Fixes the generic addition-diff bug in `overwriteArrayAndSyncChanges()`.
- Makes manual reprocessing publish the alias map and migrate remote state before optional cleanup.

### Verification

- Application browser suite: **3/3 passed**.
- Worker GUID suite: **22/22 passed**.
- Server focused suite: **9/9 passed**.
- Application/server lint, typecheck, and format checks passed.
- Full task-scoped Hammer gate passed.

### Status

- **Task board state:** `DONE`.
- **Implementation is merged into `not-the-news/main`.**
- **Not deployed or production-verified.**

---

## 4.13 Task 149 — cross-device/offline/old-client convergence tests

### Coverage

Completed tests cover:

- Transition generation.
- Remove-before-add ordering.
- Original `readAt`/`starredAt` preservation.
- Offline flush.
- Duplicate/replay safety.
- Firestore and Worker convergence to one canonical record.
- Old-client legacy write convergence.
- Generic addition-diff regression/proven bypass.
- Manual reprocessing migration ordering.

### Status

- **Task board state:** `DONE`.**

---

## 4.14 Task 150 — repository-defined Hammer quality commands

### Problem

Hammer directly ran fixed `npx` commands for lint/typecheck/format, even when the target repository defined package scripts. This prevented `deckkit-feeds` from delegating checks to the sibling `not-the-news` repository.

### Implementation

Shared repository commit:

```text
c3a84b1e feat: run repository-defined quality check scripts
```

Files:

```text
check.py
tasks_ai/validator.py
tests/test_repository_check_commands.py
```

Behavior:

- `package_manager: npm` plus a matching `package.json` script → `npm run <script>`.
- No matching script → existing fixed-tool fallback.
- Exit status and success/failure reporting are preserved.
- Both standalone `check.py` and the Validator path use the same rule.

### Verification

- Focused tests plus regression tests: **20 passed and 4 subtests passed**.
- Ruff check/format passed.
- Pyright passed with 0 errors/warnings.
- Task-scoped Hammer gate passed.
- `deckkit-feeds` wrapper configuration passed using the new implementation.

### Status

- **Task board state:** `DONE`.
- **Implementation commit is local in `tasks-ai` and was not pushed by this work.**

---

## 4.15 Task 151 — Hammer command-selection user tests

### Purpose

Provide user-level coverage for repository-defined Hammer quality commands and fallback behavior.

### Status

- **Task board state:** `DONE`.**
- **Criteria all checked.**
- **No source changes were required beyond the task's test harness.**

---

## 5. Current Git state

## 5.1 `deckkit-feeds`

Branch:

```text
main at 0ae99561ba
origin/main at 0ae99561ba
```

Local and remote main are currently synchronized.

Current tracked working-tree change:

```text
M .gitignore
```

Current untracked files/directories include:

```text
.pipeline-worktrees/
.task-worktrees/
feeds/
lib/feedAlias.js
lib/feedSource.js
lib/ingestors/RedditIngestor.js
lib/reddit.js
test/feed-alias.test.js
test/reddit-ingestor.test.js
test/reddit-url.test.js
test/rss-ingestor.test.js
test/source-aliases.test.js
```

Important: these untracked files are an earlier draft. They must be reconciled carefully with the tracked task-140 implementation; they must not be blindly added alongside it.

`feeds/` contains feed output and should not be committed unless intended.

Current source metadata:

- 160 source JSON files.
- 0 filename/`h` mismatches.

The proven YouTube source `1f80e858dc2f.json` still contains the original `www.youtube.com` URL and no `canonicalUrl`/requested-URL metadata. The current `data/source-aliases.json` is empty.

## 5.2 `not-the-news`

Branch:

```text
main at 187ff0665
origin/main at 187ff0665
```

The working tree has only an untracked `.task-worktrees/` directory.

The task 142/144/146/148 implementation and user-test commits are merged into `origin/main`.

## 5.3 `tasks-ai`

Task 150 implementation commit remains local:

```text
c3a84b1e feat: run repository-defined quality check scripts
```

---

## 6. Verification evidence

### 6.1 Completed task checks

- Task 140:
  - Focused tests: **10/10 passed**.
  - Hammer `check all`: **lint, test, typecheck, format, debug passed**.
- Task 141:
  - Backend focused: **7/7 passed**.
  - Backend full: **17/17 passed**.
  - Browser: **2/2 passed**.
- Task 142:
  - Worker feed-identity tests: **8/8 passed**.
  - Worker TypeScript passed.
  - Full task gate passed.
- Task 143:
  - User-level Worker alias coverage completed and merged.
- Task 144:
  - Shared/Worker focused Vitest: **16/16 passed**.
  - Frontend + Worker TypeScript passed.
  - Focused Oxlint passed.
  - Focused Playwright: **2/2 passed**.
  - Full task gate passed.
- Task 145:
  - Deck/shuffle/avoidance user coverage completed and merged.
- Task 146:
  - Focused migration tests and task gate passed.
- Task 147:
  - Combined emulator/user suite: **11/11 passed**.
  - 501-record scale fixture passed.
- Task 148:
  - Application browser: **3/3 passed**.
  - Worker GUID: **22/22 passed**.
  - Server focused: **9/9 passed**.
  - Full task gate passed.
- Task 149:
  - Cross-device/offline/old-client convergence coverage completed.
- Task 150:
  - Focused + regression: **20 passed, 4 subtests passed**.
  - Ruff, format, Pyright passed.
  - Full task gate passed.
- Task 151:
  - User-level command-selection coverage completed.

### 6.2 Earlier draft checks

Before the task split, the untracked `deckkit-feeds` Reddit/alias draft reported:

- Node tests: **30/30 passed**.
- Feed-side syntax checks passed.
- Client TypeScript checks passed.
- Client formatting checks passed.
- Client lint completed with pre-existing warnings only.

These results apply to the draft state at that time, not necessarily to the exact current main tree after subsequent branch reconciliations.

---

## 7. What has NOT happened

No production deployment or live data migration has occurred:

- No R2 objects were uploaded by this work.
- No R2 objects were deleted by this work.
- No production `feeds/source-aliases.json` was published.
- No production Firestore user state was migrated.
- No old-client rollout confirmation was collected.
- No legacy shard cleanup was run.
- No live Reddit ingestion run was verified against production R2.
- No full Playwright suite was run.
- The task implementation branches were integrated by the normal pipeline, but no production environment was updated by this work.

Credentials are not available in the current shell:

```text
FIREBASE_PROJECT_ID=unset
FIREBASE_CLIENT_EMAIL=unset
FIREBASE_PRIVATE_KEY=unset
R2_ACCOUNT_ID=unset
R2_ACCESS_KEY_ID=unset
R2_SECRET_ACCESS_KEY=unset
```

---

## 8. Remaining implementation gaps

These gaps are visible after the reboot and should be resolved before deployment.

### Gap A — Reddit fallback and generic alias detector are untracked

The current main worktree contains the earlier Reddit/alias draft as untracked files. `deckkit-feeds/main` still uses the old RSS ingestor path and lacks tracked Reddit-specific routing.

**Required action:** reconcile the draft with the tracked task-140 source-alias implementation, run the full suite, and commit the intended result.

### Gap B — Demo AWS region fix is absent from main

The demo workflow still lacks `AWS_REGION=auto`.

**Required action:** add it to `.github/workflows/demo-deck-gen.yml` and verify the workflow diff.

### Gap C — Quality scripts point at a stale task worktree

Current `deckkit-feeds/package.json` scripts point to:

```text
../not-the-news/.task-worktrees/149-user-tests
```

The implementation is now merged into `not-the-news/main`, so these scripts should target the stable merged location or a repository-owned setup that does not depend on a temporary task worktree.

### Gap D — YouTube canonical metadata and alias map are not populated

Current source metadata still uses the original YouTube URL, and `data/source-aliases.json` is empty.

**Required action:** after reconciling the detector, record the proven canonical URL/requested URL metadata, regenerate the map, and validate it before publishing.

### Gap E — No production migration or deployment verification

All local tests are green, but production behavior remains unverified.

**Required action:** perform the staged rollout below with production credentials and explicit checkpoints.

---

## 9. Required rollout sequence

The rollout is cross-repository and ordering-sensitive.

### Phase A — close implementation gaps

1. Reconcile and track Reddit fallback plus generic alias detection.
2. Add `AWS_REGION=auto` to the demo workflow.
3. Replace stale task-worktree quality-script paths with stable paths.
4. Populate and validate YouTube canonical source metadata and the alias map.
5. Run the full repository test/quality suite after those changes.

### Phase B — deploy client/Worker compatibility first

1. Deploy the merged client and Worker changes that understand `source-aliases.json`.
2. Confirm Worker refreshes canonicalize GUIDs and source hashes.
3. Confirm client and Worker canonicalize read/starred/deck/shuffle/avoidance state.

### Phase C — publish alias map

1. Run the metadata-derived alias-map publisher.
2. Read back and validate `feeds/source-aliases.json`.
3. Confirm the requested source hash resolves to the canonical hash for every alias.
4. Do not delete legacy shards yet.

### Phase D — migrate remote state

1. Run the Firestore migration in dry-run mode.
2. Inspect record counts, destinations, collisions, and unknown encodings.
3. Run the live migration.
4. Rerun to prove idempotency.
5. Validate cross-device read/starred behavior.

### Phase E — legacy cleanup

Only after old-client rollout is confirmed:

```bash
node scripts/cleanup-source-aliases.js
```

Review the dry-run output. Then use the explicitly gated execution path with rollout confirmation.

---

## 10. Risks and mitigations

### Risk 1: Feed disappears during migration

**Cause:** Legacy shard deleted before alias map publication.

**Mitigation implemented in task 140:** publish and validate map first; retain legacy shard; cleanup separately.

### Risk 2: User loses read/starred state

**Cause:** GUID or item hash changes without state migration.

**Mitigation implemented in tasks 142/144/146/148:** exact/host canonicalization, transition operations, ordered remove/add, timestamp preservation, multi-shape migration.

### Risk 3: Dynamic Worker refresh resurrects legacy identities

**Cause:** Worker bypasses alias map.

**Mitigation implemented in task 142:** canonicalize URL, GUID, item hash, payload identity, source hash, and user cache.

### Risk 4: Old clients break during rollout

**Cause:** Old clients request legacy source hash and do not read alias map.

**Mitigation implemented in task 140:** keep legacy shards until old-client rollout is confirmed.

### Risk 5: Destructive cleanup runs too early or incorrectly

**Cause:** Cleanup is coupled to ingestion or lacks validation.

**Mitigation implemented in task 140:** dry-run by default, explicit execution + rollout flags, canonical item verification, fan-in handling, idempotency.

### Risk 6: Migration silently skips compressed/legacy state

**Cause:** Only one Firestore shape is handled.

**Mitigation implemented in task 146:** enumerate all known shapes, preserve compression, fail explicitly on unknown encodings.

### Risk 7: Local and server state diverge

**Cause:** Local migration does not synchronize old/new identity transitions.

**Mitigation implemented in task 148:** queue durable ordered deltas and preserve original interaction timestamps.

### Risk 8: Untracked draft is lost or committed incorrectly

**Current reality:** Reddit/alias work exists only as untracked files in the main worktree, while task 140 has overlapping tracked modules.

**Mitigation needed:** diff the draft against task 140, preserve both intended behaviors, and commit only after the full suite passes.

### Risk 9: Live migration is destructive or difficult to reverse

**Mitigation needed:** run in dry-run mode first, record counts, retain backups/markers, rerun to verify idempotency, and avoid cleanup until state and feed availability are verified.

---

## 11. Recommended immediate next steps

1. **Reconcile the untracked Reddit/alias draft with task 140.** This is the largest remaining functional gap.
2. **Fix the demo AWS region and stale quality-script paths.**
3. **Populate YouTube canonical metadata and regenerate the alias map.**
4. **Run the complete merged test suite.**
5. **Perform a dry-run live migration.**
6. **Deploy in the documented order.**

---

## 12. File and branch quick reference

### `deckkit-feeds`

- Main worktree: `/home/vscode/git/deckkit-feeds`
- Task worktrees: `/home/vscode/git/deckkit-feeds/.task-worktrees/`
- Current main: `0ae99561ba`
- Task 140 implementation commits:
  - `69e6eb376c`
  - `be40658d5f`
  - `d5dae92685`
- Task 146 implementation commit:
  - `0aff647cc3`
- Task 148 feed-side commit:
  - `48e3e13f1b`

### `not-the-news`

- Worktree: `/home/vscode/git/not-the-news`
- Current main: `187ff0665`
- Merged implementation commits:
  - `d43310fef` — task 142 core.
  - `db9407ba6` — task 142 formatting.
  - `80b775339` — task 144 state arrays.
  - `6039e6675` — task 144 Worker consolidated settings test.
  - `ec73a37ff` — task 148 transition synchronization.

### `tasks-ai`

- Worktree: `/home/vscode/git/tasks-ai`
- Task 150 implementation commit: `c3a84b1e`.

---

## 13. Final assessment

### Complete and merged

- Safe publication-before-cleanup implementation in task 140.
- Worker canonical identity handling in task 142.
- Local and server GUID-bearing state migration in tasks 144, 146, and 148.
- User-level verification for tasks 141, 143, 145, 147, and 149.
- Repository-defined Hammer check command selection in task 150 and its user tests in task 151.

### Complete locally but not yet tracked/merged

- Reddit fallback ingestion.
- Generic parent-host alias detector.
- The corresponding focused tests.

### Not complete operationally

- Demo AWS region fix.
- Stable quality-script paths.
- Populated YouTube canonical metadata and alias map.
- Live R2/Firestore migration.
- Production deployment and verification.
- Optional legacy cleanup.

### Bottom line

The coordinated task pipeline is complete: the identity and availability designs now have implementation and user-level coverage, and the safe feed migration is merged. The remaining work is to reconcile the untracked Reddit/alias draft into main, correct the small workflow/script metadata gaps, and execute the carefully staged production rollout.
