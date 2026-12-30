import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const QODER_WORKER =
  "/Applications/Qoder CN.app/Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-cn-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs";

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 15000 });
  return {
    ok: res.status === 0,
    exitCode: res.status,
    stdout: (res.stdout ?? "").trim().split("\n").slice(0, 3),
    stderr: (res.stderr ?? "").trim().split("\n").slice(0, 2),
  };
}

const codex = run("codex", ["--version"]);
const qoder = existsSync(QODER_WORKER) ? run(process.execPath, [QODER_WORKER, "--version"]) : { ok: false, missing: true };
const sqliteCaps = await (async () => { try { const m = await import("node:sqlite"); return { databaseSync: typeof m.DatabaseSync === "function", backup: typeof m.backup === "function" }; } catch { return { databaseSync: false, backup: false }; } })();
const output = {
  ok: true,
  nodeRuntime: { node: process.versions.node, required: ">=24.21.0", sqlite: sqliteCaps, completePluginReady: sqliteCaps.databaseSync && sqliteCaps.backup },
  os: { platform: process.platform, release: run("uname", ["-r"]).stdout?.[0] ?? null },
  node: process.versions.node,
  npm: run("npm", ["--version"]).stdout?.[0] ?? null,
  gitHead: run("git", ["rev-parse", "HEAD"]).stdout?.[0] ?? null,
  codexCli: { ...codex, path: run("which", ["codex"]).stdout?.[0] ?? null },
  qoderCli: {
    ...qoder,
    workerPath: QODER_WORKER,
    appVersion: existsSync("/Applications/Qoder CN.app/Contents/Info.plist")
      ? run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleShortVersionString", "/Applications/Qoder CN.app/Contents/Info.plist"]).stdout?.[0] ?? null
      : null,
  },
  repoRoot,
  buildExists: existsSync(resolve(repoRoot, "build/packages/diff-report.json")),
};
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
