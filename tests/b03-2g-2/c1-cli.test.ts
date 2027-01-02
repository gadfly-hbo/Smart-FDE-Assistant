// B03-2G-2（09B-2）· 包外 CLI：可换输入/规则/授权；许可先行不泄露；拒绝不覆盖、不建新文件；两端同源写出与生成物隔离。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { loadRules, restoreRule, withdrawRule } from "../b03-2c/c/local-rules.mjs";
import { rawVariant } from "./variants.mjs";

const pkgRoot = ensureMinimalPackage();
const cliPath = join(repoRoot, "tests/b03-2g-2/cli.mjs");
const EXPECTED = readJson(join(repoRoot, "tests/b03-2g-2/expected/expected-cases.json"));
const fixture = (name: string) => readJson(join(repoRoot, "tests/b03-2b/fixtures/c1", `${name}.json`));

function setup() {
  const root = makeTempDir("sfde-2g2-cli-outside-");
  const inputs = join(root, "inputs");
  const outDir = join(root, "输出 目录");
  mkdirSync(inputs, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const paths: Record<string, string> = {
    raw: join(inputs, "raw.json"),
    request: join(inputs, "request.json"),
    auth: join(inputs, "auth.json"),
  };
  writeFileSync(paths.raw, `${JSON.stringify(fixture("raw-c1"), null, 2)}\n`);
  writeFileSync(paths.request, `${JSON.stringify(EXPECTED.request, null, 2)}\n`);
  writeFileSync(paths.auth, `${JSON.stringify({ status: "granted", scope: "C", purpose: "daily-net" }, null, 2)}\n`);
  const run = (args: string[], cwd = root) =>
    spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  const base = (over: Record<string, string> = {}) => [
    "--raw", over.raw ?? paths.raw,
    "--request", paths.request,
    "--authorization", over.auth ?? paths.auth,
    "--package-root", pkgRoot,
    ...(over.rulesFile ? ["--rules-file", over.rulesFile] : []),
    ...(over.ruleVersion ? ["--rule-version", over.ruleVersion] : []),
  ];
  const parse = (res: { stdout: string }) => JSON.parse(res.stdout);
  return { root, inputs, outDir, paths, run, base, parse };
}

function visibleRows(html: string): string[][] {
  const withoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const visible = withoutScripts.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const start = visible.indexOf("<tbody>");
  const end = visible.indexOf("</tbody>");
  const segments = visible.slice(start, end).match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  return segments.map((segment) => [...segment.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim()));
}

test("09B-2 CLI 包外 both：同一会话报告与问答写出同一 callId/摘要，10A 真渲染可见逐列等于独立预期；换规则 r2 只改展示列", () => {
  const { outDir, run, base, parse } = setup();
  const out = join(outDir, "结果.json");
  const html = join(outDir, "报告.html");
  const res = run([...base({ ruleVersion: "r1" }), "--consumer", "both", "--out", out, "--render-out", html]);
  assert.equal(res.status, 0, `exit 0: ${res.stdout} ${res.stderr}`);
  const summary = parse(res).summary;
  assert.equal(summary.ok, true);
  assert.equal(summary.computeCalls, 1, "同会话只精算一次");
  assert.equal(summary.verificationOk, true, "写出前同源核验通过");
  assert.ok(summary.rendererFrom.includes("build/packages/") && summary.rendererFrom.endsWith("tools/lib/result/render.mjs"), `渲染器来自实际包：${summary.rendererFrom}`);
  assert.deepEqual(summary.written.sort(), [out, html].sort());
  const written = readJson(out);
  assert.equal(written.pipelineVersion, "b03-2g-2-c1-pipeline-v1");
  assert.equal(written.report.computeDigest, written.ask.computeDigest);
  assert.equal(written.report.callId, written.ask.callId);
  assert.equal(written.verification.ok, true);
  assert.equal(written.report.ruleVersion, "r1");
  assert.equal(written.report.factVersion, "f1");
  assert.equal(written.report.unit, "minor");
  assert.deepEqual(written.report.rows, EXPECTED.cases["baseline-r1"].rows);
  assert.deepEqual(written.ask.rows, EXPECTED.cases["baseline-r1"].rows);
  assert.equal(written.decision.basis.returnDisplay, "eventDate", "规则来自 08C 实件");
  assert.equal(written.report.provenance.entryPoints.facts, "tests/b03-2b/c1/transform-facts.mjs#transformC1Facts");
  const cells = visibleRows(readFileSync(html, "utf8"));
  assert.equal(cells.length, 4);
  assert.deepEqual(cells[0].slice(1, 5), ["甲", "2026-01-31", "10000", "2000"], "可见首行逐列");
  assert.deepEqual(cells[3].slice(1, 6), ["乙", "2026-02-01", "0", "留空（无退货）", "r1"], "已核零与留空可见");
  assert.ok(readFileSync(html, "utf8").includes("r1"), "可见规则版本");
  for (const name of readdirSync(outDir)) assert.equal(name.startsWith(".sfde-2g1-"), false, `无暂存残留：${name}`);

  const out2 = join(outDir, "r2.json");
  const html2 = join(outDir, "r2.html");
  const res2 = run([...base({ ruleVersion: "r2" }), "--consumer", "both", "--out", out2, "--render-out", html2]);
  assert.equal(res2.status, 0, res2.stdout);
  const written2 = readJson(out2);
  assert.equal(written2.report.ruleVersion, "r2");
  assert.deepEqual(
    written2.report.rows.map((r: any) => r.netMinor),
    written.report.rows.map((r: any) => r.netMinor),
    "换规则净额列不变",
  );
  assert.equal(written2.report.rows[0].returnDisplayMinor, 3000, "1 月 31 日退货展示归集 3000");
  assert.equal(written2.report.rows[1].returnDisplayMinor, null, "2 月 1 日无归集展示留空");
  assert.notEqual(written2.report.computeDigest, written.report.computeDigest);
  assert.deepEqual(visibleRows(readFileSync(html2, "utf8"))[0].slice(1, 5), ["甲", "2026-01-31", "10000", "3000"]);
  assert.equal(readFileSync(out, "utf8").includes('"ruleVersion": "r1"'), true, "首次结果未被第二次运行覆盖");
});

test("09B-2 CLI 换规则文件：撤回 r1 后整批停止、不回落 r2、不写文件、既有文件字节不变", () => {
  const { outDir, run, base, parse, inputs } = setup();
  const withdrawnPath = join(inputs, "withdrawn-rules.json");
  const withdrawn = withdrawRule(loadRules(), "r1", { by: "门店运营负责人", at: "2026-02-03", reason: "CLI 撤回核对" });
  writeFileSync(withdrawnPath, `${JSON.stringify(withdrawn, null, 2)}\n`);
  const sentinel = join(outDir, "既有结果.json");
  writeFileSync(sentinel, '{"keep":true}\n');
  const before = readFileSync(sentinel, "utf8");
  const beforeMtime = statSync(sentinel).mtimeMs;
  const out = join(outDir, "新结果.json");
  const html = join(outDir, "新报告.html");
  const res = run([...base({ ruleVersion: "r1", rulesFile: withdrawnPath }), "--consumer", "both", "--out", out, "--render-out", html]);
  assert.equal(res.status, 2, "撤回规则退出非零");
  const summary = parse(res).summary;
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.statuses, [
    { kind: "report", status: "stopped", code: "RULE_WITHDRAWN" },
    { kind: "ask", status: "stopped", code: "RULE_WITHDRAWN" },
  ]);
  assert.equal(summary.computeCalls, 0, "未精算");
  assert.deepEqual(summary.written, []);
  assert.equal(existsSync(out), false, "不建新文件");
  assert.equal(existsSync(html), false);
  assert.equal(readFileSync(sentinel, "utf8"), before, "既有文件字节不变");
  assert.equal(statSync(sentinel).mtimeMs, beforeMtime, "既有文件未被重写");
  const output = parse(res).output;
  assert.equal(output.decision.ruleVersion, "r1", "仍指向被撤回的 r1");
  assert.equal(output.decision.basis, null, "不沿用 basis");
  assert.ok(output.decision.stopped[0].candidates.includes("r2:confirmed"), "r2 仍确认但不自动回落");
  const restoredPath = join(inputs, "restored-rules.json");
  writeFileSync(restoredPath, `${JSON.stringify(restoreRule(withdrawn, "r1", { by: "门店运营负责人", at: "2026-02-04", reason: "复核恢复" }), null, 2)}\n`);
  const resRestored = run([...base({ ruleVersion: "r1", rulesFile: restoredPath }), "--consumer", "both", "--out", out]);
  assert.equal(resRestored.status, 0, `恢复后可算：${resRestored.stdout}`);
  assert.equal(readJson(out).report.ruleVersion, "r1");
  assert.equal(readJson(out).report.rows[0].netMinor, 10000);
});

test("09B-2 CLI 许可先行：无权时不读原料（不存在的原料路径也返回 SCOPE_DENIED 而非 INPUT_UNREADABLE）、不写文件", () => {
  const { outDir, inputs, run, base, parse } = setup();
  const denied = join(inputs, "denied.json");
  writeFileSync(denied, JSON.stringify({ status: "denied", scope: "C", purpose: "daily-net" }));
  const out = join(outDir, "无权.json");
  const res = run([...base({ auth: denied, raw: join(inputs, "不存在的原料.json") }), "--consumer", "both", "--out", out]);
  assert.equal(res.status, 2);
  const summary = parse(res).summary;
  assert.deepEqual(summary.statuses, [
    { kind: "report", status: "denied", code: "SCOPE_DENIED" },
    { kind: "ask", status: "denied", code: "SCOPE_DENIED" },
  ]);
  assert.equal(summary.computeCalls, 0);
  assert.equal(parse(res).output.entries.report.provenance.rawTouched, false);
  assert.equal(existsSync(out), false);
  assert.deepEqual(summary.written, []);
  const revoked = join(inputs, "revoked.json");
  writeFileSync(revoked, JSON.stringify({ status: "revoked", scope: "C", purpose: "daily-net" }));
  const resRevoked = run([...base({ auth: revoked }), "--consumer", "ask", "--out", out]);
  assert.equal(resRevoked.status, 2);
  assert.equal(parse(resRevoked).summary.statuses[0].code, "SCOPE_REVOKED");
  assert.equal(existsSync(out), false);
});

test("09B-2 CLI limited 不写出：缺原单结果退出 2，既有输出字节不变，stdout 仍给受限结果供调查", () => {
  const { outDir, inputs, run, base, parse, paths } = setup();
  const rawBefore = readFileSync(paths.raw, "utf8");
  const rawMissing = join(inputs, "missing-link.json");
  writeFileSync(rawMissing, `${JSON.stringify(rawVariant("missing-link"), null, 2)}\n`);
  const out = join(outDir, "既有.json");
  writeFileSync(out, "PRIOR\n");
  const res = run([...base({ ruleVersion: "r2", raw: rawMissing }), "--consumer", "both", "--out", out]);
  assert.equal(res.status, 2);
  const summary = parse(res).summary;
  assert.equal(summary.ok, false);
  assert.ok(summary.statuses.every((s: any) => s.status === "limited"));
  assert.equal(readFileSync(out, "utf8"), "PRIOR\n", "受限结果不覆盖既有文件");
  const output = parse(res).output;
  assert.equal(output.entries.report.status, "limited", "stdout 仍返回受限结果供调查");
  assert.equal(output.entries.report.rows[0].returnDisplayState, "incomplete");
  assert.ok(output.entries.report.limitations.some((l: any) => l.code === "RETURN_ORIGINAL_LINK_MISSING"));
  assert.equal(readFileSync(paths.raw, "utf8"), rawBefore, "原料文件未被改动");
});

test("09B-2 CLI 输出冲突：--out 指向原料或两输出同目标均拒绝，原件字节不变；ask 单端与无 --out 可用", () => {
  const { outDir, run, base, parse, paths } = setup();
  const rawBefore = readFileSync(paths.raw, "utf8");
  const alias = run([...base({ ruleVersion: "r1" }), "--consumer", "both", "--out", paths.raw]);
  assert.equal(alias.status, 2);
  assert.equal(parse(alias).summary.code, "OUTPUT_CONFLICT");
  assert.equal(readFileSync(paths.raw, "utf8"), rawBefore, "原料未被覆盖");
  const same = join(outDir, "同一目标.json");
  const both = run([...base({ ruleVersion: "r1" }), "--consumer", "both", "--out", same, "--render-out", same]);
  assert.equal(both.status, 2);
  assert.equal(parse(both).summary.code, "OUTPUT_CONFLICT");
  assert.equal(existsSync(same), false);
  const askOut = join(outDir, "问答.json");
  const ask = run([...base({ ruleVersion: "r1" }), "--consumer", "ask", "--out", askOut]);
  assert.equal(ask.status, 0, ask.stdout);
  const askJson = readJson(askOut);
  assert.equal(askJson.kind, "ask");
  assert.equal(typeof askJson.answer, "string");
  assert.ok(askJson.answer.includes("甲店 2026-02-01：净额 -1000 分"));
  assert.equal(readdirSync(outDir).some((n) => n.endsWith(".html")), false, "ask 单端不渲染 HTML");
  const noOut = run([...base({ ruleVersion: "r1" }), "--consumer", "both"]);
  assert.equal(noOut.status, 0, noOut.stdout);
  const full = parse(noOut).output;
  assert.equal(full.verification.ok, true, "未指定 --out 时 stdout 返回完整结果");
  assert.equal(typeof full.entries.report.html, "string");
  assert.equal(readdirSync(outDir).filter((n) => n !== "问答.json").length, 0, "无 --out 时不建文件");
});
