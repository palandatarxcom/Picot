// ABOUTME: Verifies checked-in migration inventory matches current runtime surfaces and callers.
// ABOUTME: Rebuilds inventory in a temporary workspace, then exits nonzero on any drift.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// import.meta.url.pathname yields "/D:/a/..." on Windows; fileURLToPath is the
// only spelling that produces a path fs calls accept on every platform.
function reportSetDiff(label, expected, actual) {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing = [...expectedSet].filter((value) => !actualSet.has(value));
  const extra = [...actualSet].filter((value) => !expectedSet.has(value));
  if (missing.length) console.error(`${label} only in committed: ${missing.slice(0, 20).join(", ")}`);
  if (extra.length) console.error(`${label} only in freshly generated: ${extra.slice(0, 20).join(", ")}`);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const inventoryPath = join(root, "scripts/gen/inventory.json");
const expected = JSON.parse(await readFile(inventoryPath, "utf8"));
const temp = await mkdtemp(join(tmpdir(), "picot-inventory-"));
try {
  const env = {
    ...process.env,
    MIGRATION_INVENTORY_OUTPUT: join(temp, "inventory.json"),
    MIGRATION_INVENTORY_DOC: join(temp, "inventory.md"),
  };
  const result = Bun.spawnSync(
    [
      process.execPath,
      fileURLToPath(new URL("./migration-inventory.mjs", import.meta.url)),
    ],
    { cwd: root, env, stdout: "pipe", stderr: "pipe" },
  );
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
  const actual = JSON.parse(await readFile(join(temp, "inventory.json"), "utf8"));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error("Migration inventory drift detected. Run: bun run migration:inventory");
    for (const key of Object.keys(actual.surfaces)) {
      reportSetDiff(key, expected.surfaces[key], actual.surfaces[key]);
    }
    const expectedIds = new Set(expected.callers.map((caller) => caller.id));
    const actualIds = new Set(actual.callers.map((caller) => caller.id));
    const missing = [...expectedIds].filter((id) => !actualIds.has(id));
    const extra = [...actualIds].filter((id) => !expectedIds.has(id));
    if (missing.length) console.error(`callers only in committed: ${missing.slice(0, 20).join(", ")}`);
    if (extra.length) console.error(`callers only in freshly generated: ${extra.slice(0, 20).join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("Migration inventory is up to date.");
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
