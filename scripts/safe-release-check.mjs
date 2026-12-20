import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BASELINE_DIR = path.resolve(".backups/FINAL_STABLE_BASELINE_20261220");
const MANIFEST = path.join(BASELINE_DIR, "SHA256SUMS.txt");

function fail(msg) {
  console.error(`[RELEASE BLOCKED] ${msg}`);
  console.error(`Rollback hint: tar -xzf .backups/FINAL_STABLE_BASELINE_20261220.tar.gz -C /tmp && cp -a /tmp/FINAL_STABLE_BASELINE_20261220/<file> <file>`);
  process.exit(1);
}

// 1) Verify frozen baseline backup integrity (never modify/overwrite it)
if (!fs.existsSync(BASELINE_DIR) || !fs.existsSync(MANIFEST)) {
  fail("Frozen baseline backup or SHA256SUMS.txt missing.");
}
const lines = fs
  .readFileSync(MANIFEST, "utf8")
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter(Boolean);
for (const line of lines) {
  const m = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/);
  if (!m) fail(`Malformed checksum line: ${line}`);
  const [, expectedHash, relPath] = m;
  const fullPath = path.join(BASELINE_DIR, relPath);
  if (!fs.existsSync(fullPath)) fail(`Backup file missing: ${relPath}`);
  const actualHash = crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex");
  if (actualHash !== expectedHash) fail(`Backup integrity mismatch: ${relPath}`);
}
console.log(`[PASS] Baseline backup verified (${lines.length} files, SHA-256 intact)`);

// 2) Verify persisted store JSON parses cleanly
if (fs.existsSync("data/dubox-store.json")) {
  JSON.parse(fs.readFileSync("data/dubox-store.json", "utf8"));
  console.log("[PASS] data/dubox-store.json valid JSON");
} else {
  fail("data/dubox-store.json missing");
}

// 3) Run TypeScript lint & production Vite build
for (const [label, cmd, args] of [
  ["TypeScript lint (tsc --noEmit)", "npm", ["run", "lint"]],
  ["Production build (vite build)", "npm", ["run", "build"]],
]) {
  const res = spawnSync(cmd, args, { stdio: "inherit" });
  if (res.status !== 0) {
    fail(`${label} failed with exit code ${res.status}`);
  }
  console.log(`[PASS] ${label}`);
}

// 4) Run automated live regression suite
const reg = spawnSync("npx", ["tsx", "scripts/regression-check.mjs"], { stdio: "inherit" });
if (reg.status !== 0) {
  fail(`Regression tests failed with exit code ${reg.status}`);
}

console.log("\n[RELEASE GUARD PASSED] Stable baseline intact, build/lint green, regression tests green.");
