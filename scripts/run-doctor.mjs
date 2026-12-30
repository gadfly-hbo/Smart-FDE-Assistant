import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const host = process.argv[2] ?? "codex";
const pkgRoot =
  process.argv[3] ??
  (host === "codex"
    ? join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant")
    : join(repoRoot, "build/packages/qoder/plugin/sfde-assistant"));
const entry = join(pkgRoot, "tools/sfde.mjs");
const checks = process.argv.includes("--checks")
  ? { checks: process.argv[process.argv.indexOf("--checks") + 1].split(",") }
  : {};
const body = JSON.stringify({ contractVersion: 1, requestId: `doctor-${host}-1`, input: checks });
const res = spawnSync(process.execPath, [entry, "plugin", "doctor", "--json", "--input", "-"], {
  input: body,
  encoding: "utf8",
  cwd: repoRoot,
});
process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exitCode = res.status ?? 1;
