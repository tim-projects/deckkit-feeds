# Agent Prompt: Finish the Deckkit Feeds Canonicalization and Reddit Ingestion Migration

## Your role

You are the implementation agent finishing a cross-repository feed-ingestion and identity-migration project.

Work directly in the local repositories described below. Read the relevant code and current Git state before editing. Do not assume that any summary in this document perfectly matches the live working tree; verify it.

Your job is to:

1. Finish the remaining implementation work.
2. Reconcile the earlier untracked Reddit and generic-alias draft with the already-merged task-140 source-alias implementation.
3. Close the remaining workflow and repository-configuration gaps.
4. Populate and validate the proven YouTube source alias locally.
5. Run the complete relevant test suite.
6. Prepare a safe, observable production rollout without performing destructive cleanup prematurely.

Do not claim completion until the acceptance criteria in this document are satisfied.

---

# 1. Original goal

This work began as a production fix for two separate but related problems.

## 1.1 Reddit ingestion was unreliable

The native Reddit RSS endpoint was observed returning:

- HTTP `403`, `404`, and `429` responses from automation runners.
- Reddit login or block HTML instead of an RSS/Atom feed.
- Malformed XML, including errors such as `Invalid character in tag name`.

The original failure prevented a reliable feed refresh path for all tracked Reddit sources.

The desired behavior was:

- Try native Reddit Atom/RSS first when it is usable.
- If native ranked Reddit feeds are unavailable, use a Redlib fallback while preserving Reddit ranking semantics.
- For ordinary feeds without explicit sort/query parameters, Arctic Shift may be used as an archive fallback.
- Never silently change the meaning of a ranked Reddit feed.
- Preserve Reddit's `top`/`new`/other supported sort, time filter, and `limit` semantics.
- Reject unsupported explicit query parameters rather than ignoring them.
- Preserve Reddit item identity so existing item hashes and user read/starred state remain attached.

## 1.2 Generic feed-domain canonicalization could break feed availability and user state

A feed may be requested through a subdomain, for example:

```text
https://feeds.example.com/rss
```

It may be proven equivalent to:

```text
https://example.com/rss
```

Using the parent-domain URL as the canonical feed source is desirable because it prevents the same logical feed from occupying separate source shards.

However, changing the URL changes hashed identities:

```text
feeds/{sourceHash}.json
items/{sourceHash}/{itemHash}.json
```

- `sourceHash` identifies the feed shard.
- `itemHash` is derived from the item GUID.
- User state stores item GUIDs in read/starred records and other GUID-bearing stores.

A naive canonicalization can therefore:

- Make the requested source hash return `404` after the old shard is deleted.
- Give the same logical item a new hash.
- Orphan existing read/starred state.
- Remove canonicalized items from active decks.
- Lose shuffle or avoidance history.
- Let dynamic Worker refreshes reintroduce retired legacy GUIDs after migration.

The migration had to be coordinated across the feed service, browser client, Worker, Firestore state, Cloudflare-backed state, IndexedDB state, and R2 object layout.

---

# 2. Repositories and ownership

## 2.1 Feed ingestion repository

Path:

```text
/home/vscode/git/deckkit-feeds
```

Primary responsibilities:

- Fetch and parse source feeds.
- Generate manifests and item payloads.
- Upload R2 objects.
- Maintain feed source metadata under `data/sources/`.
- Publish source alias metadata used by the browser and Worker.
- Migrate source metadata and safely clean up legacy feed shards.

Relevant current tracked files:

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
data/source-aliases.json
```

## 2.2 Browser client and Cloudflare Worker repository

Path:

```text
/home/vscode/git/not-the-news
```

Responsibilities:

- Request feed manifests by source hash.
- Fetch item payloads by source/item hash.
- Dynamically refresh missing feeds in the Worker.
- Store per-user state in Firestore, Cloudflare Worker state, and IndexedDB.
- Keep local and remote identities synchronized.

Relevant merged files include:

```text
shared/guidStateMigration.ts
src/js/data/sync/feedAliases.ts
src/js/data/sync/feed.ts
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

## 2.3 Shared Hammer tooling repository

Path:

```text
/home/vscode/git/tasks-ai
```

Task 150 changed Hammer's quality-check command selection:

- When `package_manager` is `npm` and the target repository has a matching `package.json` script, Hammer runs `npm run <script>` from the target repository.
- If there is no matching script, the previous fixed-tool behavior remains the fallback.

Task 151 added user-level coverage for that behavior.

---

# 3. Work already completed and merged

The Hammer task board currently reports tasks 140 through 151 as `DONE`.

## 3.1 Task 140: safe alias publication before legacy cleanup

Merged into `deckkit-feeds/main`.

The safe sequence is:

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

Important implementation commits:

```text
69e6eb376c feat(140): publish feed aliases before legacy cleanup
be40658d5f style(140): preserve existing ingestor formatting
d5dae92685 chore(140): scope formatter check to new files
```

The ingestion path no longer deletes legacy shards.

The cleanup operation is separately controlled and requires both:

```text
--execute
--confirm-rollout
```

It is dry-run by default, validates the canonical manifest and referenced items, handles fan-in mappings, and is idempotent.

## 3.2 Task 141: feed migration user-level tests

Merged and `DONE`.

Coverage includes:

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
- Every failure proves the requested source hash remains readable.
- Cleanup runs only after validated publication.

Recorded verification included:

- Backend focused tests: 7/7 passed.
- Backend full focused suite: 17/17 passed.
- Browser regressions: 2/2 passed.

## 3.3 Task 142: canonical Worker identities

Merged into `not-the-news/main`.

The Worker now:

- Loads the proven alias map.
- Resolves the canonical feed URL and source hash.
- Applies exact GUID mapping before host mapping.
- Uses canonical GUIDs for item hash and stored payload identity.
- Keeps Reddit GUIDs on `old.reddit.com`.
- Canonicalizes user-cache GUIDs.
- Canonicalizes stored payload identity, not just the R2 key.

Relevant commits:

```text
d43310fef feat: canonicalize feed GUID aliases and Worker identities
db9407ba6 chore: format task 142 worker changes
```

## 3.4 Task 143: Worker alias user tests

Merged and `DONE`.

Coverage includes exact aliases, host aliases, exact-over-host precedence, unrelated hosts, source-hash parity, Reddit legacy GUID behavior, alias-map failure/recovery, stored payload canonicalization, and no duplicate user-cache GUIDs.

## 3.5 Task 144: migrate all GUID-bearing local state

Merged into `not-the-news/main`.

The shared helper:

```text
shared/guidStateMigration.ts
```

Canonicalizes every GUID-bearing local store while:

- Preserving current-deck order.
- Preserving interaction timestamps.
- Collapsing legacy/canonical collisions deterministically.
- Retaining the earliest interaction timestamp.
- Covering read, starred, current deck, shuffled-out, and avoidance stores.
- Applying consistently to Firestore settings pulls, Cloudflare array pulls, and Worker consolidated settings.

Relevant commits:

```text
80b775339 feat(144): migrate GUID-bearing user state arrays
6039e6675 test(144): cover Worker consolidated settings migration
```

## 3.6 Task 145: deck/shuffle/avoidance user tests

Merged and `DONE`.

Coverage includes mixed legacy/canonical rows, collisions, unchanged order, unchanged timestamps, exact-over-host precedence, unrelated GUIDs, Firestore settings pulls, Cloudflare array pulls, visible/selectable deck items after reload, and preserved shuffle/avoidance behavior.

## 3.7 Task 146: migrate every server-state representation

Merged into the feed repository and `DONE`.

The implementation covers:

- Worker per-GUID documents with 12-character IDs.
- Firestore-client per-GUID documents with 64-character IDs.
- Consolidated `users/{uid}/data/settings` GUID arrays.
- Legacy `users/{uid}/state/{key}` arrays.
- Raw and gzip/base64-compressed values.
- Read, starred, current deck, shuffled-out, and avoidance keys.
- Deterministic collision merging.
- Canonical target writes before legacy deletion.
- Pagination and Firestore batches under 500 writes.
- Explicit failure on unknown encoding.
- Zero-write dry-run.
- Idempotent live reruns.

Relevant implementation commit:

```text
0aff647cc3 feat(146): migrate consolidated and compressed GUID state
```

## 3.8 Task 147: server migration user tests

Merged and `DONE`.

Coverage includes every storage shape, both ID schemes, exact/host aliases, timestamp preservation, collision merge, target-before-delete ordering, consolidated settings isolation, raw/compressed preservation, unknown-encoding failure, zero-write dry-run, idempotent live rerun, and pagination/batch boundaries.

Recorded evidence included a combined 11/11 emulator/user suite and a 501-record scale fixture with every observed batch at or below 450 writes.

## 3.9 Task 148: synchronize local canonical state to server

Merged into `not-the-news/main` and the feed repository; task is `DONE`.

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

Relevant commits:

```text
48e3e13f1b feat(148): migrate remote state during manual reprocessing
d2ff77861f feat(146): migrate consolidated and compressed GUID state
ec73a37ff feat(148): synchronize canonical GUID transitions
```

## 3.10 Task 149: cross-device/offline/old-client convergence tests

Merged and `DONE`.

Coverage includes transition generation, remove-before-add ordering, original timestamps, offline flush, duplicate/replay safety, Firestore/Worker convergence, old-client legacy writes, generic addition-diff regression, and manual reprocessing migration ordering.

## 3.11 Tasks 150 and 151: Hammer repository-defined checks

Both are `DONE`.

Task 150 implementation commit in `tasks-ai`:

```text
c3a84b1e feat: run repository-defined quality check scripts
```

---

# 4. Current repository state to verify before editing

Run these checks first:

```bash
cd /home/vscode/git/deckkit-feeds
git status --short
git branch -vv
git log --oneline --decorate -15

cd /home/vscode/git/not-the-news
git status --short
git branch -vv
git log --oneline --decorate -15
```

At the time this prompt was written:

- `deckkit-feeds/main` matched `origin/main` at `0ae99561ba`.
- `not-the-news/main` matched `origin/main` at `187ff0665`.
- The Hammer task board reported tasks 140–151 as `DONE`.

The state may have changed. Do not rely on those hashes without rechecking.

## 4.1 Preserve all unrelated working-tree changes

The `deckkit-feeds` main worktree currently has:

- A tracked `.gitignore` modification.
- Untracked `.pipeline-worktrees/` and `.task-worktrees/` directories.
- Untracked `feeds/` output.
- Untracked earlier Reddit/alias draft files and tests.

The `not-the-news` repository currently has an untracked `.task-worktrees/` directory.

Do not delete, reset, overwrite, or commit unrelated files.

## 4.2 Important untracked draft

The following files currently exist as an earlier untracked draft in `deckkit-feeds`:

```text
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

Some overlap with tracked task-140 modules. Do not blindly add them. First compare them against the tracked implementation and determine which behavior is missing.

---

# 5. Remaining implementation work

## 5.1 Merge the Reddit fallback implementation

Current tracked `deckkit-feeds/main` still uses the old RSS path. Its Reddit detection recognizes only `old.reddit.com` and `reddit.com`, and there is no tracked `RedditIngestor`.

The earlier draft implements the desired behavior but is untracked.

Required behavior:

### Native path

- Build the native Reddit feed URL correctly.
- Preserve sort, time filter, and limit.
- Use native Reddit Atom/RSS first.
- Parse native Atom and RSS safely.

### Ranked fallback

- Use Redlib only when needed for ranked feeds.
- Preserve:

```text
sort
t (time filter)
limit
```

- Reject unsupported explicit parameters.
- Keep sticky posts when required for ranked-feed semantics.
- Do not present archive self-posts as external links.

### Ordinary-feed archive fallback

- Arctic Shift may be used only when there is no explicit sort/query requirement.
- Parse posts into valid RSS-shaped items.

### Routing and identity

- Route every `*.reddit.com` host to the Reddit ingestor.
- Do not match unrelated hosts by URL substring.
- Canonicalize feed hosts to `reddit.com`.
- Preserve legacy Reddit item GUID identity on `old.reddit.com` so existing item hashes and user state remain attached.

### Files likely involved

```text
lib/IngestorFactory.js
lib/ingestors/RedditIngestor.js
lib/reddit.js
scripts/ingest-rss.js
```

Reuse any helper behavior already present in the tracked task-140 implementation rather than creating duplicate source-normalization modules.

## 5.2 Merge generic parent-host alias detection

The earlier draft uses `tldts` to find the registrable parent host safely.

Required behavior:

- Candidate host must be the registrable parent domain.
- Do not reduce `example.co.uk` to `co.uk`.
- A candidate is accepted only if:

  1. Feed titles match, ignoring surrounding whitespace and case.
  2. At least three item identity paths match.
  3. Item identity uses GUID/link path plus query, ignoring the host.

Required files likely involved:

```text
lib/feedAlias.js
lib/sourceAliases.js
lib/sourceMetadata.js
```

Do not create a second competing hash implementation. There is already tracked task-140 code in:

```text
lib/sourceAliases.js
lib/sourceMetadata.js
```

Reconcile the draft's proof logic with those tracked modules.

## 5.3 Fix the demo workflow region

The demo workflow failed with:

```text
InvalidRegionName: The region name 'us-west-2' is not valid.
Must be one of: wnam, enam, weur, eeur, apac, oc, auto.
```

Add the appropriate AWS CLI region setting to:

```text
.github/workflows/demo-deck-gen.yml
```

Expected value:

```text
AWS_REGION: auto
```

Verify the complete workflow diff. Do not change unrelated workflow behavior.

## 5.4 Replace stale quality-script paths

Current `deckkit-feeds/package.json` scripts point to a temporary sibling task worktree, approximately:

```text
../not-the-news/.task-worktrees/149-user-tests
```

The client implementation is now merged into `not-the-news/main`. Temporary task worktrees are not stable CI dependencies.

Update the scripts so they:

- Work from a clean checkout.
- Work in GitHub Actions.
- Do not require a deleted or task-specific worktree.
- Continue to exercise the relevant client/Worker checks.

Prefer repository-owned wrappers or stable sibling-repository paths. Do not create a new dependency if a simple stable path is enough.

## 5.5 Record the proven YouTube source alias locally

Current source metadata is still:

```text
data/sources/1f80e858dc2f.json
```

Its URL still resolves to the original `www.youtube.com` feed, and `data/source-aliases.json` is currently empty.

The proven canonical feed is:

```text
https://youtube.com/feeds/videos.xml?channel_id=UC5IwLQcbjAmGJ58jH-gHpaQ
```

The requested URL is:

```text
https://www.youtube.com/feeds/videos.xml?channel_id=UC5IwLQcbjAmGJ58jH-gHpaQ
```

Record both identities in the source metadata using the established schema, for example:

```json
{
  "u": "<base64 canonical URL>",
  "h": "<canonical source hash>",
  "canonicalUrl": "https://youtube.com/feeds/videos.xml?channel_id=UC5IwLQcbjAmGJ58jH-gHpaQ",
  "requestedUrls": [
    "https://www.youtube.com/feeds/videos.xml?channel_id=UC5IwLQcbjAmGJ58jH-gHpaQ"
  ],
  "guidHostAliases": {
    "www.youtube.com": "youtube.com"
  }
}
```

Use the repository's actual metadata migration helper rather than hand-constructing an incompatible shape.

Then regenerate the alias map and verify:

- The requested source hash resolves to the canonical source hash.
- The canonical URL is present.
- The GUID host alias is present.
- The source filename and `source.h` still match.
- No unrelated source metadata changes are introduced.

The YouTube source hash may or may not differ depending on the final agreed normalization. The map and client must use the exact same function as the source metadata. Do not assume the hash value; calculate and test it.

## 5.6 Ensure source discovery reuses proven aliases

Newly discovered uncached feeds must not create a second source shard for a URL already represented by an alias.

Check and update as needed:

```text
scripts/scan-uncached-feeds.js
scripts/clear-uncached-feeds.js
```

Both should resolve a requested hash through the published/local alias map before looking for a source file.

## 5.7 Ensure the ingest path uses persisted canonical URLs

The ingestion path must fetch `source.canonicalUrl` after it has been proven and persisted. It must not repeatedly fetch the retired requested URL.

Check:

```text
scripts/ingest-rss.js
lib/ingestors/RSSIngestor.js
```

The task-140 implementation already uses canonical URLs in some paths. Verify the complete path and preserve that behavior when adding Reddit/alias detection.

## 5.8 Ensure failure recovery cannot strand metadata

For every migration failure point, the requested source must remain readable:

- Canonical upload failure.
- Canonical manifest read-back failure.
- Metadata migration failure.
- Alias-map publication failure.
- Alias-map validation failure.
- A later source failing after an earlier source migrated.

Task 141 already has user-level coverage for these cases. Re-run it after reconciling the draft implementation.

## 5.9 Re-run all relevant tests after integration

Do not rely only on pre-merge task results. The final combined tree differs from the individual task branches.

---

# 6. Validation requirements

## 6.1 Feed repository tests

Run the repository's current test script after fixing stale paths:

```bash
cd /home/vscode/git/deckkit-feeds
npm test
```

It should cover at least:

- Reddit ranked parsing/fallback.
- Reddit ordinary-feed fallback.
- Reddit query rejection.
- Reddit legacy GUID identity.
- Reddit routing for every subdomain.
- Generic alias proof and rejection.
- Public-suffix handling.
- Canonical source hashing.
- Source metadata migration and fan-in merge.
- Alias publication and read-back validation.
- Failure recovery.
- Cleanup dry-run, fan-in, item verification, and idempotency.
- Firestore state migration across every known shape and encoding.

## 6.2 Client and Worker checks

Run from the stable merged `not-the-news` checkout, not a task worktree:

```bash
cd /home/vscode/git/not-the-news
npm run typecheck
npm run lint
npm run format:check
```

Run focused Worker Vitest suites for:

```text
worker/test/feedIdentity.spec.ts
worker/test/guidStateMigration.spec.ts
worker/test/guidStateMigrationHelper.spec.ts
worker/test/guidStateDeltas.spec.ts
```

Run focused browser tests for alias mapping and GUID state transitions, including the task-141 browser regression.

Use bounded timeouts for focused suites. The full Cloudflare Vitest suite has previously been slow under parallel load.

## 6.3 Repository integrity

Run:

```bash
cd /home/vscode/git/deckkit-feeds
git diff --check

cd /home/vscode/git/not-the-news
git diff --check
```

Audit source metadata:

- Every source filename equals `<source.h>.json`.
- No unrelated source URL changed.
- No unrelated source metadata changed.
- The alias map exactly matches the metadata-derived map.

## 6.4 Required acceptance checks

The final implementation is acceptable only if:

1. Every tracked Reddit source routes through the Reddit ingestor.
2. Ranked Reddit semantics are preserved.
3. Reddit GUID identity remains compatible with existing state.
4. A generic parent host is canonicalized only after the proof rule succeeds.
5. Public suffixes are not broken.
6. Canonical source metadata, alias map, and client/Worker hash logic agree exactly.
7. YouTube canonical and requested identities are both recorded locally.
8. Alias publication is validated before any legacy deletion.
9. Every injected failure leaves the requested shard recoverable.
10. Cleanup remains dry-run-first, rollout-gated, and idempotent.
11. Read/starred/deck/shuffle/avoidance state migrates across every known storage shape.
12. Local state synchronizes remove(old) before add(new) while preserving interaction timestamps.
13. Dynamic Worker refreshes cannot reintroduce legacy identities.
14. The demo workflow uses `AWS_REGION=auto`.
15. Quality scripts work from a clean checkout without a task-specific worktree.
16. All relevant tests and checks pass on the final combined tree.

---

# 7. Production rollout plan

Implementation and local tests do not authorize destructive production actions.

## 7.1 Deploy compatibility first

Deploy the merged client and Worker changes that understand `feeds/source-aliases.json` before changing or deleting feed shards.

Verify:

- Worker refreshes use canonical URLs.
- Worker item payloads use canonical GUIDs and source hashes.
- Browser reads resolve the alias map.
- Browser and Worker canonicalize read/starred/deck/shuffle/avoidance state.

## 7.2 Publish and validate the alias map

Run the repository's alias publisher with production R2 credentials.

Then read the published object back and verify:

- Every requested source hash maps to the intended canonical source hash.
- Every alias has a canonical URL.
- The canonical manifest is readable.
- Referenced canonical items exist.
- The published map equals the metadata-derived expected map.

Do not delete legacy shards during this step.

## 7.3 Dry-run Firestore migration

Run the state migration in dry-run mode with production Firebase credentials.

Review:

- Users inspected.
- Records requiring migration.
- Destination shapes.
- Collisions.
- Unknown encodings.
- Batches and pagination.
- Zero writes in dry-run mode.

Any unknown encoding must fail the migration rather than being silently skipped.

## 7.4 Apply and rerun

After reviewing the dry run:

1. Apply the live migration.
2. Rerun it to prove idempotency.
3. Verify read/starred state across devices.
4. Verify active decks still render and remain selectable.
5. Verify shuffle and avoidance behavior.
6. Verify old-client writes converge to one canonical record.

## 7.5 Legacy cleanup

Legacy cleanup is destructive and must be the final step.

Only after old-client rollout is confirmed:

```bash
node scripts/cleanup-source-aliases.js
```

Review the dry-run output first. Then use the explicitly gated execution path with rollout confirmation.

Do not clean unrelated shards.

---

# 8. Commands that should not be run casually

Do not run these without explicit authorization and verified credentials:

```text
node scripts/cleanup-source-aliases.js --execute --confirm-rollout
node scripts/migrate-guid-state.js       # with production credentials and no DRY_RUN
git reset --hard
git checkout -- <path>
git clean -fd
git push --force
```

Do not delete the `feeds/` untracked output directory or unrelated task worktrees.

Do not modify or overwrite unrelated public headers, redirects, task metadata, or sibling-repository changes.

Do not push unless the user or task workflow explicitly requires it.

---

# 9. Risks to manage

## 9.1 Feed disappearance

Cause: deleting a legacy shard before the alias map is published and validated.

Mitigation: publish and validate first; retain legacy data; cleanup separately.

## 9.2 Lost user interaction state

Cause: changing GUID/item hashes without migrating every state representation.

Mitigation: use the shared transition helper and task-146 multi-shape migration.

## 9.3 Dynamic refresh resurrects legacy identities

Cause: Worker bypasses the alias map.

Mitigation: task 142 canonicalizes URL, GUID, item hash, payload identity, source hash, and user cache.

## 9.4 Old-client breakage

Cause: deleting legacy shards before old clients can read the alias map.

Mitigation: retain legacy shards throughout the compatibility window.

## 9.5 Destructive or incomplete cleanup

Cause: cleanup lacks validation or is coupled to ingestion.

Mitigation: dry-run by default, explicit rollout confirmation, canonical item verification, fan-in handling, idempotency.

## 9.6 Silent state skips

Cause: migration handles only one Firestore shape or encoding.

Mitigation: enumerate all known shapes, preserve compression, and fail explicitly on unknown encodings.

## 9.7 Local/server divergence

Cause: local canonicalization is not synchronized to the server.

Mitigation: queue durable remove(old)+add(new) transitions while preserving original interaction timestamps.

## 9.8 Duplicate source-alias implementations

Cause: adding the earlier untracked draft on top of tracked task-140 modules.

Mitigation: diff carefully, keep one source hash/normalization contract, and run the combined suite.

## 9.9 Non-reproducible CI checks

Cause: package scripts refer to a temporary task worktree.

Mitigation: point checks to stable merged paths or repository-owned wrappers.

---

# 10. Final deliverables

When the implementation work is complete, provide:

1. A concise summary of changed files and behavior.
2. The exact test/check commands and results.
3. The final source-alias map shape and how it was generated.
4. Confirmation that all 160 source metadata hashes remain internally consistent.
5. Confirmation that no unrelated working-tree files were changed.
6. A production rollout checklist with explicit dry-run and live-migration checkpoints.
7. A clear list of anything not performed, especially live migration, deployment, and cleanup.

Do not describe the project as production-ready until the live alias map, state migration, and production verification have actually occurred.

---

# 11. Final assessment of where the project stands

The coordinated task pipeline is complete: the identity and availability designs now have implementation and user-level coverage, and the safe feed migration is merged.

The remaining engineering work is concentrated in four areas:

1. Reconcile and track the Reddit fallback and generic alias-detector draft.
2. Fix the demo region and stable quality-script configuration.
3. Populate and validate the YouTube canonical metadata and alias map locally.
4. Re-run the complete combined test suite.

After that, the remaining work is operational rather than architectural: staged deployment, alias-map publication, dry-run and live state migration, production verification, and only then explicitly gated legacy cleanup.
