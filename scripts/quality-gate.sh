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
            node --test --test-concurrency=1 test/*.test.js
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
            (cd "$client_dir/worker" && PATH="$PWD/node_modules/.bin:$PATH" \
                timeout 600s vitest run \
                    test/guidStateSyncUser.spec.ts \
                    test/guidStateDeltas.spec.ts \
                    --reporter=dot --pool=threads --maxWorkers=1)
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
