const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.join(__dirname, "..");
const commands = ["lint", "test", "typecheck", "format"];
const clientCommit = "187ff0665159ff910130060188086b433dbdf5aa";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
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

function cleanCheckout(temporaryRoot, name) {
  const checkout = path.join(temporaryRoot, name);

  run("git", ["clone", "--no-hardlinks", "--no-checkout", root, checkout]);
  run("git", ["checkout", "--detach", "HEAD"], { cwd: checkout });
  assert.equal(
    fs.existsSync(path.join(checkout, ".task-worktrees")),
    false,
    "clean checkout unexpectedly contains .task-worktrees",
  );
  assert.equal(
    checkout.includes(".task-worktrees"),
    false,
    "clean checkout unexpectedly lives under .task-worktrees",
  );
  assert.equal(
    run("git", ["status", "--porcelain"], { cwd: checkout }).trim(),
    "",
    "clean checkout has tracked changes",
  );

  return checkout;
}

function prepareClient(temporaryRoot, checkout, cachedClient) {
  const clientCheckout = path.join(
    checkout,
    "node_modules/.cache/deckkit-feeds/not-the-news",
  );
  let clientSource = cachedClient;

  fs.mkdirSync(path.dirname(clientCheckout), { recursive: true });
  if (fs.existsSync(path.join(cachedClient, ".git"))) {
    run("git", ["clone", "--no-hardlinks", cachedClient, clientCheckout]);
  } else {
    clientSource = path.join(temporaryRoot, "not-the-news");
    run("git", [
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      "https://github.com/tim-projects/not-the-news.git",
      clientSource,
    ]);
    run("git", ["checkout", "--detach", clientCommit], {
      cwd: clientSource,
    });
    run("npm", ["ci", "--legacy-peer-deps", "--prefix", "worker"], {
      cwd: clientSource,
    });
    run("git", ["clone", "--no-hardlinks", clientSource, clientCheckout]);
  }

  if (fs.existsSync(path.join(clientSource, "worker/node_modules"))) {
    fs.symlinkSync(
      path.join(clientSource, "worker/node_modules"),
      path.join(clientCheckout, "worker/node_modules"),
      "dir",
    );
  }
}

const temporaryRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "deckkit-quality-gate-user-"),
);

try {
  const checkout = cleanCheckout(temporaryRoot, "checkout");
  const cachedClient = path.join(
    root,
    "node_modules/.cache/deckkit-feeds/not-the-news",
  );

  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: checkout,
  });
  prepareClient(temporaryRoot, checkout, cachedClient);

  for (const command of commands) {
    const output = run("npm", ["run", command], { cwd: checkout });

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

  const workflow = fs.readFileSync(
    path.join(root, ".github/workflows/demo-deck-gen.yml"),
    "utf8",
  );
  const environment = workflow.match(/^ {4}env:\n((?: {6}.*\n)+)/m);
  assert.ok(environment, "demo deck workflow has no job environment");
  assert.match(environment[1], /^ {6}AWS_REGION: auto$/m);
} finally {
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}
