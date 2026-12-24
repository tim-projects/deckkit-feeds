#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
base_commit=${QUALITY_GATE_BASE_COMMIT:-}
if [[ -z "$base_commit" ]]; then
    base_commit=$(git -C "$repo_root" merge-base HEAD origin/main 2>/dev/null || git -C "$repo_root" rev-parse HEAD)
fi
client_commit=187ff0665159ff910130060188086b433dbdf5aa
client_dir="$repo_root/node_modules/.cache/deckkit-feeds/not-the-news"
client_url=https://github.com/tim-projects/not-the-news.git
oxlint_version=1.82.0
prettier_version=3.9.6
emulator_host=${FIRESTORE_EMULATOR_HOST:-127.0.0.1:8080}
emulator_project=${FIRESTORE_EMULATOR_PROJECT:-demo-deckkit}
local_test_timeout=${QUALITY_GATE_LOCAL_TEST_TIMEOUT:-900s}

prepare_client() {
    if [[ ! -d "$client_dir/.git" ]]; then
        mkdir -p "$(dirname "$client_dir")"
        git clone --filter=blob:none --no-checkout "$client_url" "$client_dir"
    fi

    git -C "$client_dir" fetch --depth 1 origin "$client_commit"
    git -C "$client_dir" checkout --detach "$client_commit"

    if [[ ! -x "$client_dir/worker/node_modules/.bin/vitest" ]]; then
        npm ci --legacy-peer-deps --prefix "$client_dir/worker"
    fi
}

changed_js_files() {
    {
        git -C "$repo_root" diff --name-only --diff-filter=ACMR "$base_commit" -- '*.js'
        git -C "$repo_root" ls-files --others --exclude-standard -- '*.js'
    } | sort -u | while IFS= read -r file; do
        [[ -f "$repo_root/$file" ]] && printf '%s\n' "$repo_root/$file"
    done
}

emulator_is_usable() {
    local host=${emulator_host%:*} port=${emulator_host##*:}
    [[ "$host" != "$emulator_host" && "$port" =~ ^[0-9]+$ ]] || return 1

    FIRESTORE_EMULATOR_HOST="$emulator_host" \
        GCLOUD_PROJECT="$emulator_project" \
        timeout --kill-after=2s 10s node - <<'NODE'
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

(async () => {
    const project = process.env.GCLOUD_PROJECT;
    const app = initializeApp({ projectId: project }, `quality-gate-probe-${Date.now()}`);
    try {
        await getFirestore(app).collection("__quality_gate_probe__").get();
    } finally {
        await deleteApp(app);
    }
})().catch(() => process.exit(1));
NODE
}

suite_js_files() {
    node - "$repo_root" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const root = process.argv[2];
const queue = [];

function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(target);
        else if (entry.name.endsWith(".js")) queue.push(target);
    }
}

walk(path.join(root, "test"));
const seen = new Set();

while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);

    const source = fs.readFileSync(file, "utf8");
    const requires = [...source.matchAll(/require\(["'](\.[^"']+)["']\)/g)];
    for (const match of requires) {
        const target = path.resolve(path.dirname(file), match[1]);
        for (const candidate of [target, `${target}.js`, path.join(target, "index.js")]) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                if (!seen.has(candidate)) queue.push(candidate);
                break;
            }
        }
    }
}

for (const file of [...seen].sort()) console.log(file);
NODE
}

run_local() {
    local changed=()
    local suite=()
    mapfile -t changed < <(changed_js_files)
    mapfile -t suite < <(suite_js_files)

    case "$1" in
        lint)
            local files=()
            mapfile -t files < <(printf '%s\n' "${changed[@]}" "${suite[@]}" | sed '/^$/d' | sort -u)
            if ((${#files[@]})); then
                (cd "$client_dir" && npx --yes "oxlint@$oxlint_version" "${files[@]}")
            fi
            ;;
        test)
            local emulator_tests=(
                test/guid-state-migration.test.js
                test/guid-state-migration-user.test.js
            )
            local test_files=()
            local file

            if emulator_is_usable; then
                printf 'Firestore emulator reachable at %s for project %s; running full test set.\n' \
                    "$emulator_host" "$emulator_project"
                mapfile -t test_files < <(printf '%s\n' test/*.test.js)
            else
                local emulator_test
                for emulator_test in "${emulator_tests[@]}"; do
                    printf 'SKIP %s: Firestore emulator is not usable at %s for project %s.\n' \
                        "$emulator_test" "$emulator_host" "$emulator_project"
                done
                for file in test/*.test.js; do
                    local skip=false
                    for emulator_test in "${emulator_tests[@]}"; do
                        [[ "$file" == "$emulator_test" ]] && skip=true
                    done
                    [[ "$skip" == false ]] && test_files+=("$file")
                done
            fi

            timeout --kill-after=10s "$local_test_timeout" \
                node --test --test-concurrency=1 "${test_files[@]}"
            ;;
        typecheck)
            find lib test -type f -name '*.js' -print0 \
                | xargs -0 -n 1 node --check
            ;;
        format)
            if ((${#changed[@]})); then
                (cd "$client_dir" && npx --yes "prettier@$prettier_version" --check "${changed[@]}")
            fi
            ;;
    esac
}

run_delegated() {
    case "$1" in
        lint)
            (cd "$client_dir" && npx --yes "oxlint@$oxlint_version" worker/test/guidStateSyncUser.spec.ts)
            ;;
        test)
            local spec
            for spec in test/guidStateSyncUser.spec.ts test/guidStateDeltas.spec.ts; do
                (cd "$client_dir/worker" && PATH="$PWD/node_modules/.bin:$PATH" \
                    timeout 600s vitest run "$spec" \
                        --reporter=dot --pool=forks --maxWorkers=1 --no-file-parallelism)
            done
            ;;
        typecheck)
            (cd "$client_dir/worker" && npx --no-install tsc --noEmit)
            ;;
        format)
            (cd "$client_dir" && npx --yes "prettier@$prettier_version" --check worker/test/guidStateSyncUser.spec.ts)
            ;;
    esac
}

check=$1
prepare_client
run_local "$check"
run_delegated "$check"
