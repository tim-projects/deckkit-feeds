const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");
const nestedGateRun = process.env.QUALITY_GATE_USER_TEST_NESTED === "1";
const commands = ["lint", "test", "typecheck", "format"];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
    timeout: 15 * 60 * 1000,
    ...options,
  });

  assert.equal(
    result.error,
    undefined,
    `${command} ${args.join(" ")} failed to start: ${result.error}`,
  );
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`,
  );

  return `${result.stdout}\n${result.stderr}`;
}

test(
  "quality gates pass from a clean checkout and execute local specs",
  { skip: nestedGateRun && "nested clean-checkout gate run" },
  (t) => {
    const temporaryRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "deckkit-quality-gate-user-"),
    );
    const checkout = path.join(temporaryRoot, "checkout");

    t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));

    run("git", ["clone", "--no-hardlinks", "--no-checkout", root, checkout]);
    run("git", ["checkout", "--detach", "HEAD"], { cwd: checkout });
    assert.equal(
      fs.existsSync(path.join(checkout, ".task-worktrees")),
      false,
      "clean checkout unexpectedly contains .task-worktrees",
    );
    assert.equal(
      temporaryRoot.includes(".task-worktrees"),
      false,
      "clean checkout unexpectedly lives under .task-worktrees",
    );

    run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: checkout,
    });

    const clientCheckout = path.join(
      checkout,
      "node_modules/.cache/deckkit-feeds/not-the-news",
    );
    const cachedClient = path.join(
      root,
      "node_modules/.cache/deckkit-feeds/not-the-news",
    );

    if (fs.existsSync(path.join(cachedClient, ".git"))) {
      run("git", ["clone", "--no-hardlinks", cachedClient, clientCheckout]);
    } else {
      const clientMirror = path.join(temporaryRoot, "not-the-news");
      run("git", [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "https://github.com/tim-projects/not-the-news.git",
        clientMirror,
      ]);
      run("git", ["clone", "--no-hardlinks", clientMirror, clientCheckout]);
    }

    if (fs.existsSync(path.join(cachedClient, "worker/node_modules"))) {
      fs.symlinkSync(
        path.join(cachedClient, "worker/node_modules"),
        path.join(clientCheckout, "worker/node_modules"),
        "dir",
      );
    }

    const gateEnvironment = {
      ...process.env,
      QUALITY_GATE_USER_TEST_NESTED: "1",
    };
    delete gateEnvironment.NODE_TEST_CONTEXT;

    for (const command of commands) {
      const output = run("npm", ["run", command], {
        cwd: checkout,
        env: gateEnvironment,
      });

      if (command === "test") {
        assert.match(
          output,
          /generates parent hostname candidates without reducing to a public suffix/,
          "local deckkit-feeds specs did not execute",
        );
        const testCount = output.match(/^ℹ tests (\d+)$/m);
        assert.ok(testCount, `missing local test count:\n${output}`);
        assert.ok(
          Number(testCount[1]) >= 40,
          `expected local specs to execute, got ${testCount[1]}`,
        );
      }
    }
  },
);

test("quality scripts do not reference task worktrees", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const qualityScripts = Object.entries(packageJson.scripts || {})
    .filter(([name]) => commands.includes(name))
    .map(([, command]) => command)
    .concat(
      fs
        .readdirSync(path.join(root, "scripts"))
        .filter((name) => name.startsWith("quality"))
        .map((name) =>
          fs.readFileSync(path.join(root, "scripts", name), "utf8"),
        ),
    );

  for (const source of qualityScripts) {
    assert.doesNotMatch(source, /\.task-worktrees/);
  }
});

test("demo deck workflow pins the automatic AWS region", () => {
  const workflow = fs.readFileSync(
    path.join(root, ".github/workflows/demo-deck-gen.yml"),
    "utf8",
  );
  const environment = workflow.match(/^ {4}env:\n((?: {6}.*\n)+)/m);

  assert.ok(environment, "demo deck workflow has no job environment");
  assert.match(environment[1], /^ {6}AWS_REGION: auto$/m);
});
