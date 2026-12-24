const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const YAML = require("yaml");

const root = path.join(__dirname, "..");
const packageJsonPath = path.join(root, "package.json");
const workflowDirectory = path.join(root, ".github/workflows");
const nestedCleanCheckout = process.env.WORKFLOW_USER_TEST_NESTED === "1";

function readPackageJson() {
  return JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
}

function readWorkflows() {
  return fs
    .readdirSync(workflowDirectory)
    .filter((file) => file.endsWith(".yml"))
    .map((file) => ({
      file,
      document: YAML.parse(
        fs.readFileSync(path.join(workflowDirectory, file), "utf8"),
      ),
    }));
}

function collectStrings(value, strings = []) {
  if (typeof value === "string") {
    strings.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, strings);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, strings);
  }
  return strings;
}

function npmRunReferences(document) {
  const references = [];
  for (const value of collectStrings(document)) {
    for (const match of value.matchAll(
      /\bnpm\s+run\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/g,
    )) {
      references.push(match[1] || match[2] || match[3]);
    }
  }
  return references;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
    timeout: 15 * 60 * 1000,
    ...options,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(
    result.error,
    undefined,
    `${command} ${args.join(" ")} failed to start: ${result.error}`,
  );
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed:\n${output}`,
  );
  return output;
}

test("every workflow npm run reference resolves to a declared script", () => {
  const declaredScripts = new Set(Object.keys(readPackageJson().scripts || {}));
  const undeclaredScripts = [];

  for (const { file, document } of readWorkflows()) {
    for (const script of npmRunReferences(document)) {
      if (!declaredScripts.has(script)) {
        undeclaredScripts.push(`${file}: ${script}`);
      }
    }
  }

  assert.deepEqual(undeclaredScripts, []);
});

test("the workflow script guard fails when a declaration is missing", () => {
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-workflow-script-guard-"),
  );
  const originalPackageJson = path.join(temporaryDirectory, "package.json");
  fs.copyFileSync(packageJsonPath, originalPackageJson);

  const packageJson = readPackageJson();
  delete packageJson.scripts["migrate-guid-state"];
  fs.writeFileSync(
    packageJsonPath,
    `${JSON.stringify(packageJson, null, 2)}\n`,
  );

  try {
    const environment = { ...process.env };
    delete environment.NODE_TEST_CONTEXT;
    const result = spawnSync(
      process.execPath,
      ["--test", path.join(root, "test/workflow-npm-scripts.test.js")],
      { cwd: root, encoding: "utf8", env: environment },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /reprocess-feed\.yml: migrate-guid-state/);
  } finally {
    fs.copyFileSync(originalPackageJson, packageJsonPath);
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }

  assert.equal(
    readPackageJson().scripts["migrate-guid-state"],
    "node scripts/migrate-guid-state.js",
  );
});

test("a Reprocess Feed dry run skips publish, migrate, and commit", () => {
  const workflow = readWorkflows().find(
    ({ file }) => file === "reprocess-feed.yml",
  );
  assert.ok(workflow, "missing reprocess-feed.yml");

  const input = workflow.document.on.workflow_dispatch.inputs.dry_run;
  assert.equal(input.default, "false");

  const steps = workflow.document.jobs.reprocess.steps;
  const guardedSteps = [
    ["Publish Source Alias Map", "publish"],
    ["Migrate Remote User State", "migrate"],
    ["Commit Source Metadata Changes", "commit"],
  ];

  for (const [name, label] of guardedSteps) {
    const step = steps.find((candidate) => candidate.name === name);
    assert.ok(step, `missing ${label} step`);
    assert.equal(
      step.if,
      "${{ inputs.dry_run != 'true' }}",
      `${label} must be skipped for a dry run`,
    );
  }
});

test("npm run resolves migrate-guid-state to the direct node command", () => {
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-npm-resolution-"),
  );
  const binDirectory = path.join(temporaryDirectory, "bin");
  const logPath = path.join(temporaryDirectory, "node-command.txt");
  const realNode = execFileSync("sh", ["-c", "command -v node"], {
    encoding: "utf8",
  }).trim();
  fs.mkdirSync(binDirectory);
  fs.writeFileSync(
    path.join(binDirectory, "node"),
    `#!/bin/sh
if [ "$1" = "scripts/migrate-guid-state.js" ]; then
  printf '%s\\n' "$*" > "$NODE_COMMAND_LOG"
  exit 0
fi
exec "$REAL_NODE" "$@"
`,
    { mode: 0o755 },
  );

  const environment = {
    ...process.env,
    PATH: `${binDirectory}:${process.env.PATH}`,
    NODE_COMMAND_LOG: logPath,
    REAL_NODE: realNode,
  };

  try {
    run("npm", ["run", "migrate-guid-state"], { env: environment });
    const npmCommand = fs.readFileSync(logPath, "utf8").trim();
    fs.rmSync(logPath);
    run("node", ["scripts/migrate-guid-state.js"], { env: environment });
    const directCommand = fs.readFileSync(logPath, "utf8").trim();

    assert.equal(npmCommand, directCommand);
    assert.equal(npmCommand, "scripts/migrate-guid-state.js");
    assert.equal(
      readPackageJson().scripts["migrate-guid-state"],
      "node scripts/migrate-guid-state.js",
    );
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("the task-163 push sequence test still passes", () => {
  run("node", [
    "--test",
    path.join(root, "test/workflow-push-sequence.test.js"),
  ]);
});

test("the task-163 push sequence YAML block is untouched", () => {
  const workflow = readWorkflows().find(
    ({ file }) => file === "reprocess-feed.yml",
  );
  const commitStep = workflow.document.jobs.reprocess.steps.find(
    (step) => step.name === "Commit Source Metadata Changes",
  );
  const expectedRun = [
    'git config --global user.name "Tim Jefferies"',
    'git config --global user.email "tim.jefferies@gmail.com"',
    "git add data/",
    "if git diff --staged --quiet; then",
    '  echo "No metadata changes to commit"',
    "else",
    '  git commit -m "chore: reprocess feed [skip ci]"',
    "  git fetch --no-tags origin main",
    "  git rebase origin/main",
    "  if ! git merge-base --is-ancestor origin/main HEAD; then",
    '    echo "Refusing to push: origin/main is not an ancestor of HEAD" >&2',
    "    exit 1",
    "  fi",
    "  git push origin HEAD:main",
    "fi",
    "",
  ].join("\n");

  assert.equal(commitStep.run, expectedRun);
});

test(
  "workflow user tests pass from a clean checkout",
  { skip: nestedCleanCheckout && "nested clean-checkout test" },
  (t) => {
    const temporaryRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "deckkit-workflow-user-checkout-"),
    );
    const checkout = path.join(temporaryRoot, "checkout");

    t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));

    run("git", ["clone", "--no-hardlinks", "--no-checkout", root, checkout]);
    run("git", ["checkout", "--detach", "HEAD"], { cwd: checkout });
    assert.equal(fs.existsSync(path.join(checkout, ".task-worktrees")), false);
    assert.equal(temporaryRoot.includes(".task-worktrees"), false);

    run(
      "npm",
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
      { cwd: checkout },
    );
    const environment = {
      ...process.env,
      WORKFLOW_USER_TEST_NESTED: "1",
    };
    delete environment.NODE_TEST_CONTEXT;

    run(
      "node",
      [
        "--test",
        path.join(checkout, "test/workflow-npm-scripts-user.test.js"),
        path.join(checkout, "test/workflow-push-sequence.test.js"),
      ],
      { cwd: checkout, env: environment },
    );
  },
);
