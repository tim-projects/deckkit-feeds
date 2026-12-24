const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");
const workflowDirectory = path.join(root, ".github/workflows");
const publishSteps = [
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

test("both publish steps stage the whole generated data set", () => {
  for (const { file, step } of publishSteps) {
    const script = extractRunScript(readWorkflow(file), step);

    // Workflow wording is intentionally tracked: the regression was `data/sources/`.
    assert.match(script, /^\s*git add data\/$/m, `${file} must stage data/`);
    assert.doesNotMatch(
      script,
      /git add data\/sources\/?/,
      `${file} must not stage only data/sources/`,
    );
  }
});

test("a rewritten alias map reaches remote main through the real publish script", (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "deckkit-alias-publish-"),
  );
  const remote = path.join(directory, "remote.git");
  const runner = path.join(directory, "runner");
  const home = path.join(directory, "home");
  const wrapperDirectory = path.join(directory, "bin");
  const wrapper = path.join(wrapperDirectory, "git");
  const commandLog = path.join(directory, "git-commands.log");
  const realGit = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  const initialAliases = { version: 1, aliases: {} };
  const rewrittenAliases = {
    version: 1,
    aliases: { oldUrl: "https://example.com/canonical" },
  };

  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(home);
  fs.mkdirSync(wrapperDirectory);

  git(directory, ["init", "--bare", "--initial-branch=main", remote]);
  git(directory, ["init", "--initial-branch=main", runner]);
  git(runner, ["config", "user.name", "Task Test"]);
  git(runner, ["config", "user.email", "task-test@example.com"]);
  fs.mkdirSync(path.join(runner, "data"));
  fs.writeFileSync(
    path.join(runner, "data/source-aliases.json"),
    `${JSON.stringify(initialAliases, null, 2)}\n`,
  );
  git(runner, ["add", "."]);
  git(runner, ["commit", "-m", "base"]);
  git(runner, ["remote", "add", "origin", remote]);
  git(runner, ["push", "-u", "origin", "main"]);

  fs.writeFileSync(
    path.join(runner, "data/source-aliases.json"),
    `${JSON.stringify(rewrittenAliases, null, 2)}\n`,
  );

  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$GIT_COMMAND_LOG"
exec "$REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );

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
      GIT_COMMAND_LOG: commandLog,
    },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const commands = fs.readFileSync(commandLog, "utf8").trim().split("\n");
  const staging = commands.indexOf("add data/");
  const fetch = commands.indexOf("fetch --no-tags origin main");
  const rebase = commands.indexOf("rebase origin/main");
  const ancestryGuard = commands.indexOf(
    "merge-base --is-ancestor origin/main HEAD",
  );

  assert.ok(staging >= 0, `staging command missing from ${commandLog}`);
  assert.ok(fetch > staging, "fetch did not run after staging");
  assert.ok(rebase > fetch, "rebase did not run after fetch");
  assert.ok(ancestryGuard > rebase, "ancestry guard did not run after rebase");

  const verification = path.join(directory, "verification");
  git(directory, ["clone", remote, verification]);
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(
        path.join(verification, "data/source-aliases.json"),
        "utf8",
      ),
    ),
    rewrittenAliases,
  );
  assert.deepEqual(
    git(verification, ["show", "--name-only", "--format=", "HEAD"])
      .trim()
      .split("\n"),
    ["data/source-aliases.json"],
  );
});
