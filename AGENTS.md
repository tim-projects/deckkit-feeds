# AGENTS.md — deckkit-feeds

## Purpose
This repository ingests RSS/Atom/Reddit feeds, canonicalizes feed identities, publishes an alias map, and uploads processed manifests + items to the `deckkit-feeds` R2 bucket. It is the feed-side half of a cross-repository migration (client/Worker live in `not-the-news`).

## How the GitHub runner ingest works

### Scheduled runner — `.github/workflows/rss-ingest.yml`
- **Triggers:** `schedule: '*/5 * * * *'` (every 5 minutes) and `workflow_dispatch`.
- **Runner:** `ubuntu-latest`, Node 24.
- **Secrets injected as env:** `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY_ID`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`.
- **Steps (in order):**
  1. Checkout (`fetch-depth: 0`).
  2. Setup Node.js.
  3. `npm install`.
  4. `node scripts/scan-uncached-feeds.js` — queries Firestore `users.{id}.uncachedFeeds`, creates `data/sources/<hash>.json` for any feed URL not already represented, writes `data/user-feeds.json`.
  5. `npm run ingest` → `node scripts/ingest-rss.js` — processes every source file (see pipeline below).
  6. `node scripts/clear-uncached-feeds.js` — for each user, removes successfully cached feeds (0 failures) from `uncachedFeeds`, moves feeds with `>= 3` failures to `failedFeeds`.
  7. Commit + push `data/` changes to `origin/main` with rebase + ancestor guard (`origin/main` must be an ancestor of HEAD; refuses to push otherwise).

### Manual reprocess runner — `.github/workflows/reprocess-feed.yml`
- `workflow_dispatch` with inputs: `source_hash`, `feed_url`, `prune`, `dry_run`.
- Runs `node scripts/reprocess-feed.js` (single-feed reprocess), then (unless dry-run): publish alias map, `npm run migrate-guid-state`, optional `prune-feed-items.js`, commit/push `data/`.

## Data pipeline — `scripts/ingest-rss.js`

For each source file in `data/sources/*.json` (sorted by `lastFetchedAt`, oldest first):

1. **Resolve feed URL:** `source.canonicalUrl` if present, else `Buffer.from(source.u, "base64")`.
2. **Validate URL:** must be `http(s)`; otherwise increment `failures`, set `lastError`/`brokenSince`, skip.
3. **Reddit cooldown:** Reddit URLs are skipped if fetched within the last 10 minutes (`REDDIT_COOLDOWN_MS`). Between Reddit requests there is a ~65s delay (`REDDIT_REQUEST_DELAY_MS`).
4. **Pick ingestor** via `lib/IngestorFactory.js`:
   - `isRedditHostname(hostname)` → `RedditIngestor`
   - `x.com` / `twitter.com` → `XIngestor`
   - everything else → `RSSIngestor`
5. **Run ingestor** (`Ingestor.run(source, sourceHash, feedUrl)`):
   - Ensures default icon exists in R2 (`assets/default-icon.svg`, downloaded from `https://deckk.it/images/favicon.svg` if missing).
   - Fetch: RSS/X use `fetch` with `If-None-Match`/`If-Modified-Since` conditional headers; YouTube uses `curl` (`--http1.1`, UA `curl/8.0`) with up to 20 retries; Reddit tries native Atom/RSS first, then falls back to Redlib (ranked) or Arctic Shift (archive).
   - **Alias resolution** (`lib/feedAlias.js` `resolveFeedAlias`): for RSS feeds, candidate parent hostnames are derived via `tldts` `getDomain`. A candidate is accepted only if feed titles match (case/whitespace-insensitive) AND >= 3 item identity paths match (identity = GUID/link pathname + search, host ignored). On match, returns `canonicalUrl`, `guidAliases`, `guidHostAliases`. Public-suffix safety: `example.co.uk` is not reduced to `co.uk`.
   - On change: parse XML, build manifest entries `{ g: guid, h: itemHash }` where `itemHash = sha256(guid).substring(0,12)`, upload `items/<canonicalHash>/<itemHash>.json` (prettified item: title wrapped as links, HTML sanitized, YouTube embeds, icon defaulted) and `feeds/<canonicalHash>.json` manifest, then read back the manifest to validate.
   - Return `{ success, etag, lastModified, canonicalUrl, sourceHash (canonical hash), guidAliases, guidHostAliases, manifest, skip }`.
6. **Update source metadata** (`lib/sourceMetadata.js` `migrateSourceFile` if the canonical hash differs from the file hash, else in-place update):
   - `etag`, `lastModified`, `failures: 0`, `canonicalUrl`, `guidAliases`, `guidHostAliases`.
   - Clear `brokenSince`/`lastError` on success; on failure increment `failures`, set `lastError`/`brokenSince`.
   - Migration merges `requestedUrls`, `guidAliases`, `guidHostAliases` across old/new source files and rewrites `u`/`h` to the canonical values; old file deleted.
7. **After all sources:** `publishSourceAliases(s3, { bucket })` builds `data/source-aliases.json` from all source entries, PUTs it to R2 as `feeds/source-aliases.json`, read-back validates it (aliases/canonicalUrls/guidHosts/guidAliases/version must match exactly), and writes it locally.

### R2 object layout (bucket `deckkit-feeds`)
- `feeds/<sourceHash>.json` — manifest: array of `{ g: guid, h: itemHash }`.
- `items/<sourceHash>/<itemHash>.json` — prettified item payload.
- `feeds/source-aliases.json` — published alias map.
- `assets/default-icon.svg` — default feed icon.

### Source file schema (`data/sources/<hash>.json`)
- `u` — base64-encoded canonical URL.
- `h` — source hash (must equal filename without `.json`).
- `canonicalUrl`, `requestedUrls[]`, `guidHostAliases`, `guidAliases`.
- `etag`, `lastModified`, `failures`, `lastError`, `brokenSince`, `lastFetchedAt`, `registeredAt`.

### Alias map schema (`data/source-aliases.json`)
- `{ version, aliases: { requestedHash -> canonicalHash }, canonicalUrls: { requestedHash -> canonicalUrl }, guidHosts: { oldHost -> newHost }, guidAliases: { oldGuid -> newGuid } }`.

## Hashing
- `getSourceHash(url) = sha256(normalizeFeedUrl(url)).substring(0, 12)`.
- `normalizeFeedUrl`: lowercase host, strip `www.`, Reddit hosts → `reddit.com`, strip trailing slash from pathname, keep search.
- `itemHash = sha256(guid).substring(0, 12)`.

## Reddit handling (`lib/ingestors/RedditIngestor.js`, `lib/reddit.js`)
- Native Reddit Atom/RSS first. On failure (HTTP error, HTML instead of RSS, "Not Found", invalid XML):
  - Ranked feeds (explicit `sort`+`t`+`limit`) → Redlib fallback preserving sort/time/limit; rejects unsupported params; keeps sticky posts; archive self-posts not labeled external.
  - Ordinary feeds (no sort) → Arctic Shift archive fallback (`arctic-shift.photon-reddit.com/api/posts/search`), parsed into RSS-shaped items via `toRss()`.
- GUIDs are normalized to `old.reddit.com` so existing item hashes/user state stay attached.
- Feed hosts canonicalized to `reddit.com`.

## "Live log" / feed health
- `reports/feeds-working.md` — feeds that checked OK (136 checked at last run; e.g. Reddit top feeds, BBC, HN frontpage, Google News).
- `reports/feeds-failed.md` — feeds that failed (e.g. Indeed, Google News topics, hotukdeals returning HTTP 404).
- These are static reports, not runner logs. Runner output lives in GitHub Actions run logs.

## Cross-repository notes
- Client/Worker identity/state migration lives in `not-the-news` (merged under tasks 142/144/146/148): `shared/guidStateMigration.ts`, `worker/src/feedIdentity.ts`, `src/js/data/sync/feedAliases.ts`, etc.
- `not-the-news` reads manifests from `https://feeds.deckk.it/feeds/{sourceHash}.json` (separate `feeds.deckk.it` R2 bucket written by the Cloudflare Worker), NOT the `deckkit-feeds` bucket.
- Quality scripts (`lint`/`test`/`typecheck`/`format`) delegate to `scripts/quality-gate.sh`.

## Test-environment shutdown rule
Shut down test environments when they are not in use — they consume a lot of memory and host memory pressure already stretches check runs from ~20 to 60+ minutes under load.

Concrete environments in this repo:

- **Firestore emulator** (`test/helpers/firestore-emulator.js`, `127.0.0.1:8080`) — stop the emulator process when guid-state migration tests are not actively running.
- **Delegated client/Worker test pools** — do not leave Playwright/Vitest pools running between sessions.
- **Dev servers/watchers** — stop any `npm run dev`, `wrangler dev`, or file watcher when not actively developing.

## Safety rules
- Cleanup (`scripts/cleanup-source-aliases.js`) is dry-run by default; requires `--execute --confirm-rollout`; validates canonical manifest + items before deletion; idempotent. Never run without explicit authorization.
- Production credentials ARE stored as GitHub secrets (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY_ID`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`) and are injected into the scheduled `rss-ingest.yml`, `demo-deck-gen.yml`, and `pull-reports.yml` workflows that run against `main` every 5 minutes. **Pushing to `main` triggers live production runs against R2 and Firestore.** Treat a push to `main` as a production deployment.
- No production credentials are available in this shell (`FIREBASE_*` / `R2_*` unset). No live migration, deployment, or destructive cleanup may be performed from this shell.
- Do not `git reset --hard`, `git checkout --`, `git clean -fd`, or `git push --force` without explicit instruction.
