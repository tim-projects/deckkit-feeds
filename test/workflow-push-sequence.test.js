const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");
const workflowDirectory = path.join(root, ".github/workflows");
const workflows = [
  {
    file: "rss-ingest.yml",
    step: "Commit and Push Metadata Changes",
  },
  {
    file: "reprocess-feed.yml",
    step: "Commit Source Metadata Changes",
  },
];

function readWorkflow(file) {
  return fs.readFileSync(path.join(workflowDirectory, file), "utf8");
}

function extractRunScript(workflow, stepName) {
  const lines = workflow.split("\n");
  const stepIndex = lines.findIndex(
    (line) => line.trim() === `- name: ${stepName}`,
  );
  assert.ok(stepIndex >= 0, `missing workflow step: ${stepName}`);

  const runIndex = lines.findIndex(
    (line, index) => index > stepIndex && line === "        run: |",
  );
  assert.ok(runIndex >= 0, `missing run block for workflow step: ${stepName}`);

  const script = [];
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() === "") {
      script.push("");
      continue;
    }
    if (!line.startsWith("          ")) break;
    script.push(line.slice(10));
  }

  return script.join("\n");
}

function git(cwd, args, env = process.env) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
  });
}

function createRepository(t) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-push-race-"),
  );
  const remote = path.join(directory, "remote.git");
  const seed = path.join(directory, "seed");
  const home = path.join(directory, "home");
  fs.mkdirSync(home);

  git(directory, ["init", "--bare", "--initial-branch=main", remote]);
  git(directory, ["init", "--initial-branch=main", seed]);
  git(seed, ["config", "user.name", "Task Test"]);
  git(seed, ["config", "user.email", "task-test@example.com"]);

  fs.mkdirSync(path.join(seed, "data/sources"), { recursive: true });
  fs.writeFileSync(
    path.join(seed, "data/sources/source.json"),
    JSON.stringify({ etag: "initial" }),
  );
  fs.writeFileSync(
    path.join(seed, "data/source-aliases.json"),
    JSON.stringify({ version: 1 }),
  );
  fs.writeFileSync(
    path.join(seed, "data/user-feeds.json"),
    JSON.stringify({ users: [] }),
  );
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "base"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", "main"]);

  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, remote, seed, home };
}

function clone(remote, directory, name) {
  const target = path.join(directory, name);
  git(directory, ["clone", remote, target]);
  git(target, ["config", "user.name", "Task Test"]);
  git(target, ["config", "user.email", "task-test@example.com"]);
  return target;
}

function writeGeneratedMetadata(repository) {
  fs.writeFileSync(
    path.join(repository, "data/sources/source.json"),
    JSON.stringify({ etag: "generated" }),
  );
  fs.writeFileSync(
    path.join(repository, "data/source-aliases.json"),
    JSON.stringify({ version: 1, generated: true }),
  );
  fs.writeFileSync(
    path.join(repository, "data/user-feeds.json"),
    JSON.stringify({ users: ["generated"] }),
  );
}

test("metadata workflows use the same ordered, non-forced push sequence", () => {
  for (const { file, step } of workflows) {
    const workflow = readWorkflow(file);
    const script = extractRunScript(workflow, step);
    const sequence = [
      /git add data\//,
      /git commit -m /,
      /git fetch --no-tags origin main/,
      /git rebase origin\/main/,
      /git merge-base --is-ancestor origin\/main HEAD/,
      /git push origin HEAD:main/,
    ];
    let previousIndex = -1;

    for (const pattern of sequence) {
      const index = script.search(pattern);
      assert.ok(index >= 0, `${file} is missing ${pattern}`);
      assert.ok(index > previousIndex, `${file} has ${pattern} out of order`);
      previousIndex = index;
    }

    assert.match(
      script,
      /Refusing to push: origin\/main is not an ancestor of HEAD/,
    );
    assert.match(script, /exit 1/);
    assert.doesNotMatch(script, /git push\s+(?:-f\b|--force\b)/);
  }

  for (const file of fs.readdirSync(workflowDirectory)) {
    if (!file.endsWith(".yml")) continue;
    const workflow = readWorkflow(file);
    for (const line of workflow.split("\n")) {
      const forcesPush =
        /git\s+push/.test(line) && /(?:-f\b|--force\b)/.test(line);
      if (forcesPush) {
        assert.doesNotMatch(line, /\bmain\b/, `${file} force-pushes main`);
      }
    }
  }
});

test("a runner race fails loudly without dropping the reviewed commit", (t) => {
  const { directory, remote, home } = createRepository(t);
  const runner = clone(remote, directory, "runner");
  const reviewer = clone(remote, directory, "reviewer");
  const realGit = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  const wrapperDirectory = path.join(directory, "bin");
  const wrapper = path.join(wrapperDirectory, "git");
  fs.mkdirSync(wrapperDirectory);
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1" = "fetch" ]; then
  "$REAL_GIT" "$@"
  "$REAL_GIT" -C "$REVIEWER_DIR" push origin HEAD:main
  exit $?
fi
exec "$REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );

  writeGeneratedMetadata(runner);

  fs.writeFileSync(path.join(reviewer, "reviewed.txt"), "reviewed work\n");
  git(reviewer, ["add", "reviewed.txt"]);
  git(reviewer, ["commit", "-m", "reviewed change"]);
  const reviewedCommit = git(reviewer, ["rev-parse", "HEAD"]).trim();

  const script = extractRunScript(
    readWorkflow("rss-ingest.yml"),
    "Commit and Push Metadata Changes",
  );
  const result = spawnSync("bash", ["-c", script], {
    cwd: runner,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      PATH: `${wrapperDirectory}:${process.env.PATH}`,
      REAL_GIT: realGit,
      REVIEWER_DIR: reviewer,
    },
  });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.notEqual(result.status, 0, output);
  assert.match(output, /rejected|non-fast-forward|stale info/i);

  const remoteMain = git(directory, ["ls-remote", remote, "refs/heads/main"])
    .trim()
    .split(/\s+/)[0];
  assert.equal(remoteMain, reviewedCommit);

  const verification = clone(remote, directory, "verification");
  assert.equal(
    fs.readFileSync(path.join(verification, "reviewed.txt"), "utf8"),
    "reviewed work\n",
  );
  assert.equal(
    git(verification, [
      "merge-base",
      "--is-ancestor",
      reviewedCommit,
      "HEAD",
    ]).trim(),
    "",
  );
});

test("generated source metadata reaches main through the workflow", (t) => {
  const { directory, remote, home } = createRepository(t);
  const runner = clone(remote, directory, "runner");
  writeGeneratedMetadata(runner);

  const script = extractRunScript(
    readWorkflow("rss-ingest.yml"),
    "Commit and Push Metadata Changes",
  );
  const result = spawnSync("bash", ["-c", script], {
    cwd: runner,
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const verification = clone(remote, directory, "verification");
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(
        path.join(verification, "data/sources/source.json"),
        "utf8",
      ),
    ),
    { etag: "generated" },
  );
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(
        path.join(verification, "data/source-aliases.json"),
        "utf8",
      ),
    ),
    { version: 1, generated: true },
  );
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(path.join(verification, "data/user-feeds.json"), "utf8"),
    ),
    { users: ["generated"] },
  );
});
