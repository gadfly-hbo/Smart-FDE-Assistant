// B03-2G-2（09B-2）· 自测证据生成（验收侧，不随包分发）。
// 顺序执行且不并发：pack:minimal → check:package → 本单专项 → 相关组合回归；保存命令、退出码、原始 stdout/stderr；
// 最后生成候选差异清单（相对路径、状态、逐文件 SHA-256，含未跟踪文件）。输出到 build/b03-2g-2/evidence-<时间戳>/，不进入发行包。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
const outDir = join(repoRoot, "build/b03-2g-2", `evidence-${stamp}`);
mkdirSync(outDir, { recursive: true });

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function git(args) {
  const res = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  return { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

const environment = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  head: git(["rev-parse", "HEAD"]).stdout.trim(),
  branch: git(["branch", "--show-current"]).stdout.trim() || "(detached)",
  upstream: git(["rev-parse", "--abbrev-ref", "HEAD@{upstream}"]).stdout.trim(),
};
writeFileSync(join(outDir, "environment.json"), `${JSON.stringify(environment, null, 2)}\n`);

const steps = [
  { name: "01-pack-minimal", cmd: "npm", args: ["run", "pack:minimal"] },
  { name: "02-check-package", cmd: "npm", args: ["run", "check:package"] },
  { name: "03-b03-2g-2-unit", cmd: "node", args: ["--test", "--test-reporter=tap", "tests/b03-2g-2/c1-pipeline.test.ts", "tests/b03-2g-2/c1-cli.test.ts"] },
  {
    name: "04-combined-regression",
    cmd: "sh",
    args: [
      "-c",
      "node --test --test-reporter=tap tests/b03-*/*.test.ts tests/sfde01/*.test.ts tests/sfde02/*.test.ts tests/sfde03/*.test.ts tests/contract/*.test.ts",
    ],
  },
];

const results = [];
for (const step of steps) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const res = spawnSync(step.cmd, step.args, { cwd: repoRoot, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: 1_800_000 });
  const stdout = res.stdout ?? Buffer.alloc(0);
  const stderr = res.stderr ?? Buffer.alloc(0);
  writeFileSync(join(outDir, `${step.name}.stdout.txt`), stdout);
  writeFileSync(join(outDir, `${step.name}.stderr.txt`), stderr);
  const text = stdout.toString("utf8");
  const tap = (key) => {
    const m = text.match(new RegExp(`^# ${key} (\\d+)$`, "m"));
    return m ? Number(m[1]) : null;
  };
  results.push({
    name: step.name,
    command: [step.cmd, ...step.args].join(" "),
    cwd: relative(repoRoot, repoRoot) || ".",
    startedAt,
    durationMs: Date.now() - t0,
    exitCode: res.status,
    signal: res.signal ?? null,
    tap: text.includes("TAP version") ? { tests: tap("tests"), pass: tap("pass"), fail: tap("fail"), skipped: tap("skipped") } : null,
    stdoutFile: `${step.name}.stdout.txt`,
    stderrFile: `${step.name}.stderr.txt`,
  });
  process.stdout.write(`${step.name}: exit=${res.status} ${JSON.stringify(results.at(-1).tap ?? {})} ${Date.now() - t0}ms\n`);
}
writeFileSync(join(outDir, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
writeFileSync(
  join(outDir, "commands.md"),
  [
    "# B03-2G-2 自测命令（按执行顺序，未并发）",
    "",
    `HEAD: ${environment.head}`,
    "",
    ...results.map((r) => `- \`${r.command}\` → exit ${r.exitCode}${r.tap ? `，tests ${r.tap.tests} / pass ${r.tap.pass} / fail ${r.tap.fail} / skipped ${r.tap.skipped}` : ""}；原始输出：${r.stdoutFile}、${r.stderrFile}`),
    "",
  ].join("\n"),
);

// 候选差异清单：相对路径 + 状态 + 逐文件 SHA-256，含未跟踪文件（build/ 已被 .gitignore 忽略，不会出现）。
const status = git(["status", "--porcelain", "--untracked-files=all"]);
const files = status.stdout
  .split("\n")
  .filter((line) => line.length > 0)
  .map((line) => {
    const state = line.slice(0, 2).trim();
    const path = line.slice(3).trim().replace(/^"|"$/g, "");
    const abs = join(repoRoot, path);
    const stat = existsSync(abs) ? statSync(abs) : null;
    return { path, state, sha256: stat && stat.isFile() ? sha256(abs) : null, size: stat && stat.isFile() ? stat.size : null };
  })
  .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const diffStat = git(["diff", "--stat"]);
writeFileSync(join(outDir, "candidate-diff-manifest.json"), `${JSON.stringify({ head: environment.head, generatedAt: new Date().toISOString(), files, diffStat: diffStat.stdout }, null, 2)}\n`);
writeFileSync(join(outDir, "candidate-diff-stat.txt"), diffStat.stdout);
process.stdout.write(`evidence dir: ${outDir}\n`);
process.stdout.write(`candidate files: ${files.length}\n`);
if (results.some((r) => r.exitCode !== 0)) process.exitCode = 1;
