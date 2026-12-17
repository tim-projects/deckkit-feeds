const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
const declaredScripts = new Set(Object.keys(packageJson.scripts || {}));
const workflowDirectory = path.join(root, ".github/workflows");

test("workflow npm run references use declared package scripts", () => {
  const undeclaredScripts = [];

  for (const file of fs
    .readdirSync(workflowDirectory)
    .filter((name) => name.endsWith(".yml"))) {
    const workflow = fs.readFileSync(
      path.join(workflowDirectory, file),
      "utf8",
    );
    const references = workflow.matchAll(
      /\bnpm\s+run\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/g,
    );

    for (const match of references) {
      const script = match[1] || match[2] || match[3];
      if (!declaredScripts.has(script)) {
        undeclaredScripts.push(`${file}: ${script}`);
      }
    }
  }

  assert.deepEqual(undeclaredScripts, []);
});
