// T05-FIX / T05-FIX-PATCH special tests for verify.dataset coverage semantics. Self-contained: synthetic data only,
// no dependency on evals/runs, personal directories or any unversioned material (portable to a clean checkout).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
if (!existsSync(join(pkgRoot, ".mcp.json"))) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
const cli = join(pkgRoot, "tools/sfde.mjs");
const { runVerifyDataset, datasetCoverage, DATASET_FIELD_RULE_CHECKS, DATASET_FIELD_RULES_MISSING_REASON } = await import(pathToFileURL(join(pkgRoot, "tools/lib/verify/dataset.mjs")).href);
const verifyDataSchema = JSON.parse(readFileSync(join(pkgRoot, "schemas/v1/verify-data.schema.json"), "utf8"));

function tmp(t: any, prefix: string) { const d = mkdtempSync(join(tmpdir(), prefix)); t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} }); return d; }
function write(d: string, name: string, content: unknown) { writeFileSync(join(d, name), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`); return name; }
function runCli(cwd: string, input: Record<string, unknown>) {
  const r = spawnSync(process.execPath, [cli, "verify", "dataset", "--json", "--input", "-"], { cwd, input: JSON.stringify({ contractVersion: 1, requestId: `t05p-${Math.random()}`, input }), encoding: "utf8", timeout: 30000 });
  let parsed: any = null; try { parsed = JSON.parse(r.stdout); } catch {}
  return { exit: r.status, parsed, stdout: r.stdout };
}
function assertVerifyDataShape(data: any) {
  for (const k of ["mismatchCount", "differences", "unchecked", "checks"]) assert.ok(k in data, `data.${k} present`);
  for (const u of data.unchecked ?? []) for (const k of verifyDataSchema.properties.unchecked.items.required) assert.ok(typeof u[k] === "string" && u[k].length > 0, `unchecked item has ${k}`);
  const overlap = (data.checks as string[]).filter((c) => (data.unchecked as any[]).some((u) => u.scope === c));
  assert.deepEqual(overlap, [], "a check never appears in both checks and unchecked");
}

// Equivalent to the real T02 call-53 rules (full field rules + explicit summary request), with in-test synthetic rows
// (source channels, numeric member fields, stable keys). Numbers as numbers, as the real session converted them.
const t02FieldTypes = {
  "来源渠道": { type: "string", required: true },
  "统计月份": { type: "string", required: true },
  "新增会员数": { type: "integer", required: true },
  "首购有效人数": { type: "integer", required: true },
  "平均客单价_元": { type: "number", required: true },
};
const t02Rules = { rulesVersion: 1, fieldTypes: t02FieldTypes, summary: { sumFields: ["新增会员数", "首购有效人数"] }, requiredChecks: ["schema", "keys", "fields", "summary"] };
const t02Rows = [
  { "来源渠道": "短视频投放", "统计月份": "2026-05", "新增会员数": 214, "首购有效人数": 190, "平均客单价_元": 169.8 },
  { "来源渠道": "自然搜索", "统计月份": "2026-05", "新增会员数": 128, "首购有效人数": 120, "平均客单价_元": 238.5 },
  { "来源渠道": "门店地推", "统计月份": "2026-05", "新增会员数": 97, "首购有效人数": 92, "平均客单价_元": 205.4 },
  { "来源渠道": "老客转介绍", "统计月份": "2026-05", "新增会员数": 86, "首购有效人数": 84, "平均客单价_元": 312.0 },
  { "来源渠道": "异业合作", "统计月份": "2026-05", "新增会员数": 54, "首购有效人数": 51, "平均客单价_元": 276.2 },
];
const storeFieldTypes = { storeCode: { type: "string", required: true }, period: { type: "string", required: true }, sales: { type: "integer", required: true } };
const storeRows = [{ storeCode: "01", period: "2026-10", sales: 20 }, { storeCode: "02", period: "2026-10", sales: 35 }];

test("P09 原始 T02 完整规则离线等价：CSV 字符串类型按原规则失败；数值 JSON 字段与键检查完成，仅 summary 未覆盖 -> blocked/3", (t) => {
  const d = tmp(t, "t05p-p09-");
  write(d, "rows.json", t02Rows); write(d, "rules.json", t02Rules);
  const r = runCli(d, { actualRef: "rows.json", keyFields: ["来源渠道", "统计月份"], rulesRef: "rules.json" });
  assert.equal(r.exit, 3, r.stdout); assert.equal(r.parsed.status, "blocked"); assert.equal(r.parsed.issues[0].code, "EVIDENCE_INCOMPLETE");
  assert.equal(r.parsed.data.mismatchCount, 0);
  assert.deepEqual(r.parsed.data.checks, ["schema", "keys", "fields"]);
  assert.deepEqual(r.parsed.data.unchecked.map((u: any) => u.scope), ["summary"]);
  assert.match(r.parsed.data.unchecked[0].reason, /verify\.compare/);
  assert.equal(r.parsed.data.rowCount, 5);
  assertVerifyDataShape(r.parsed.data);
  // CSV keeps leading-zero strings; numeric fields stay strings -> integer rules fail (unchanged behaviour)
  write(d, "rows.csv", "来源渠道,统计月份,新增会员数,首购有效人数,平均客单价_元\n自然搜索,2026-05,128,120,238.5\n短视频投放,2026-05,214,190,169.8\n");
  const csv = runCli(d, { actualRef: "rows.csv", keyFields: ["来源渠道", "统计月份"], rulesRef: "rules.json" });
  assert.equal(csv.exit, 1); assert.equal(csv.parsed.status, "failed"); assert.equal(csv.parsed.issues[0].code, "MISMATCH");
  assert.ok(csv.parsed.data.differences.some((x: any) => x.kind === "type_mismatch"));
  assert.deepEqual(csv.parsed.data.unchecked.map((u: any) => u.scope), ["summary"]);
});

test("P01 请求 fields 但无 fieldTypes -> blocked，checks 不含 fields，unchecked 说明缺少字段规则", (t) => {
  const d = tmp(t, "t05p-p01-");
  write(d, "rows.json", storeRows); write(d, "rules.json", { rulesVersion: 1, requiredChecks: ["fields"] });
  const r = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode"], rulesRef: "rules.json" });
  assert.equal(r.exit, 3); assert.equal(r.parsed.status, "blocked"); assert.equal(r.parsed.issues[0].code, "EVIDENCE_INCOMPLETE");
  assert.deepEqual(r.parsed.data.checks, []); assert.deepEqual(r.parsed.data.unchecked.map((u: any) => u.scope), ["fields"]);
  assert.equal(r.parsed.data.unchecked[0].reason, DATASET_FIELD_RULES_MISSING_REASON);
  assert.match(r.parsed.data.unchecked[0].reason, /fieldTypes/);
  assertVerifyDataShape(r.parsed.data);
});

test("P02 fieldTypes 为空对象且请求 schema/keys/fields -> checks=[keys]，unchecked=[schema, fields]", (t) => {
  const d = tmp(t, "t05p-p02-");
  write(d, "rows.json", storeRows); write(d, "rules.json", { rulesVersion: 1, fieldTypes: {}, requiredChecks: ["schema", "keys", "fields"] });
  const r = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "rules.json" });
  assert.equal(r.exit, 3); assert.equal(r.parsed.status, "blocked");
  assert.deepEqual(r.parsed.data.checks, ["keys"]); assert.deepEqual(r.parsed.data.unchecked.map((u: any) => u.scope), ["schema", "fields"]);
  assert.match(r.parsed.issues[0].message, /fieldTypes/);
  assertVerifyDataShape(r.parsed.data);
});

test("P03 缺少字段规则且请求 keys/summary（及 schema/fields 变体）-> 已完成与未覆盖准确，原因分别说明", (t) => {
  const d = tmp(t, "t05p-p03-");
  write(d, "rows.json", storeRows);
  write(d, "r-keys-summary.json", { rulesVersion: 1, summary: { sumFields: ["sales"] }, requiredChecks: ["keys", "summary"] });
  write(d, "r-all.json", { rulesVersion: 1, summary: { sumFields: ["sales"] }, requiredChecks: ["schema", "keys", "fields", "summary"] });
  const r1 = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "r-keys-summary.json" });
  assert.equal(r1.exit, 3); assert.deepEqual(r1.parsed.data.checks, ["keys"]); assert.deepEqual(r1.parsed.data.unchecked.map((u: any) => u.scope), ["summary"]);
  assert.match(r1.parsed.data.unchecked[0].reason, /verify\.compare/);
  const r2 = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "r-all.json" });
  assert.equal(r2.exit, 3); assert.deepEqual(r2.parsed.data.checks, ["keys"]);
  assert.deepEqual(r2.parsed.data.unchecked.map((u: any) => u.scope), ["schema", "fields", "summary"]);
  assert.equal(r2.parsed.data.unchecked.find((u: any) => u.scope === "fields").reason, DATASET_FIELD_RULES_MISSING_REASON);
  assert.match(r2.parsed.data.unchecked.find((u: any) => u.scope === "summary").reason, /verify\.compare/);
  for (const s of ["schema", "fields", "summary"]) assert.ok(r2.parsed.issues[0].message.includes(s));
  assertVerifyDataShape(r2.parsed.data);
});

test("P04 有效字段规则与稳定键、数据正确 -> ok/0，checks 准确，unchecked 为空", (t) => {
  const d = tmp(t, "t05p-p04-");
  write(d, "rows.json", storeRows);
  write(d, "r-full.json", { rulesVersion: 1, fieldTypes: storeFieldTypes, requiredChecks: ["schema", "keys", "fields"] });
  write(d, "r-none.json", { rulesVersion: 1, fieldTypes: storeFieldTypes });
  for (const rulesRef of ["r-full.json", "r-none.json"]) {
    const r = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef });
    assert.equal(r.exit, 0, r.stdout); assert.equal(r.parsed.status, "ok"); assert.equal(r.parsed.data.mismatchCount, 0); assert.deepEqual(r.parsed.data.unchecked, []);
  }
  const full = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "r-full.json" });
  assert.deepEqual(full.parsed.data.checks, ["schema", "keys", "fields"]);
});

test("P05 有效字段规则 + 显式请求 summary（或 set/sideEffect）-> blocked，仅未支持项未覆盖且全部列出", (t) => {
  const d = tmp(t, "t05p-p05-");
  write(d, "rows.json", storeRows);
  write(d, "r-summary.json", { rulesVersion: 1, fieldTypes: storeFieldTypes, requiredChecks: ["schema", "keys", "fields", "summary"] });
  write(d, "r-all.json", { rulesVersion: 1, fieldTypes: storeFieldTypes, requiredChecks: ["schema", "keys", "set", "summary", "sideEffect"], sideEffectRule: { required: true, expectedFileCount: 1 } });
  write(d, "r-side.json", { rulesVersion: 1, fieldTypes: storeFieldTypes, sideEffectRule: { required: true } });
  const r1 = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "r-summary.json" });
  assert.equal(r1.exit, 3); assert.deepEqual(r1.parsed.data.checks, ["schema", "keys", "fields"]); assert.deepEqual(r1.parsed.data.unchecked.map((u: any) => u.scope), ["summary"]);
  const r2 = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "r-all.json" });
  assert.equal(r2.exit, 3); assert.deepEqual(r2.parsed.data.checks, ["schema", "keys"]); assert.deepEqual(r2.parsed.data.unchecked.map((u: any) => u.scope), ["set", "summary", "sideEffect"]);
  const r3 = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "r-side.json" });
  assert.equal(r3.exit, 3); assert.deepEqual(r3.parsed.data.checks, []); assert.deepEqual(r3.parsed.data.unchecked.map((u: any) => u.scope), ["sideEffect"]);
});

test("P06 真实差异与多个未覆盖检查并存（缺字段规则 + 重复键）-> failed/1/MISMATCH，保留差异与全部未覆盖项", (t) => {
  const d = tmp(t, "t05p-p06-");
  write(d, "rows.json", [{ storeCode: "01", period: "2026-10", sales: 20 }, { storeCode: "01", period: "2026-10", sales: 35 }]);
  write(d, "rules.json", { rulesVersion: 1, summary: { sumFields: ["sales"] }, requiredChecks: ["schema", "keys", "fields", "summary"] });
  const r = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef: "rules.json" });
  assert.equal(r.exit, 1); assert.equal(r.parsed.status, "failed"); assert.equal(r.parsed.issues[0].code, "MISMATCH");
  assert.equal(r.parsed.data.mismatchCount, 1); assert.equal(r.parsed.data.differences[0].kind, "duplicate_key");
  assert.deepEqual(r.parsed.data.checks, ["keys"]); assert.deepEqual(r.parsed.data.unchecked.map((u: any) => u.scope), ["schema", "fields", "summary"]);
  assert.match(r.parsed.issues[0].message, /schema、fields、summary/);
  assertVerifyDataShape(r.parsed.data);
  // with valid field rules + type mismatch + summary requested -> failed keeps unchecked [summary]
  write(d, "rows2.json", [{ storeCode: "01", period: "2026-10", sales: "twenty" }]);
  write(d, "rules2.json", { rulesVersion: 1, fieldTypes: storeFieldTypes, requiredChecks: ["keys", "summary"] });
  const r2 = runCli(d, { actualRef: "rows2.json", keyFields: ["storeCode", "period"], rulesRef: "rules2.json" });
  assert.equal(r2.exit, 1); assert.equal(r2.parsed.data.mismatchCount, 1); assert.deepEqual(r2.parsed.data.unchecked.map((u: any) => u.scope), ["summary"]);
});

test("P07 兼容性：未显式请求 schema/fields 且缺少 fieldTypes -> ok；仅配置 summary 未请求 -> ok；既有 stores 规则口径（schema, keys）-> ok", (t) => {
  const d = tmp(t, "t05p-p07-");
  write(d, "rows.json", storeRows);
  write(d, "r-bare.json", { rulesVersion: 1 });
  write(d, "r-summary-configured.json", { rulesVersion: 1, fieldTypes: storeFieldTypes, summary: { sumFields: ["sales"] }, requiredChecks: ["schema", "keys"] });
  for (const rulesRef of ["r-bare.json", "r-summary-configured.json"]) {
    const r = runCli(d, { actualRef: "rows.json", keyFields: ["storeCode", "period"], rulesRef });
    assert.equal(r.exit, 0, `${rulesRef}: ${r.stdout}`); assert.equal(r.parsed.status, "ok"); assert.deepEqual(r.parsed.data.unchecked, []);
  }
  // coverage function: field-rule checks are covered only with executable field rules
  assert.deepEqual(datasetCoverage({ requiredChecks: ["schema", "fields", "keys"] }).covered, ["keys"]);
  assert.deepEqual(datasetCoverage({ fieldTypes: {}, requiredChecks: ["schema", "fields", "keys"] }).covered, ["keys"]);
  assert.deepEqual(datasetCoverage({ fieldTypes: storeFieldTypes, requiredChecks: ["schema", "fields", "keys"] }).covered, ["schema", "fields", "keys"]);
  assert.deepEqual([...DATASET_FIELD_RULE_CHECKS], ["schema", "fields"]);
});

test("P08 既有能力无回归：verify.compare 汇总/集合比较、plugin.doctor 自检（dataset-rules）", (t) => {
  const d = tmp(t, "t05p-p08-");
  const sc = join(repoRoot, "resources/examples/self-check");
  for (const f of ["member-expected.json", "member-actual-bad.json", "member-rules.json", "compare-expected.json", "compare-actual-ok.json", "compare-rules.json"]) cpSync(join(sc, f), join(d, f));
  const run = (args: string[], input: Record<string, unknown>) => { const r = spawnSync(process.execPath, [cli, ...args, "--json", "--input", "-"], { cwd: d, input: JSON.stringify({ contractVersion: 1, requestId: `t05p-${Math.random()}`, input }), encoding: "utf8", timeout: 30000 }); return { exit: r.status, parsed: JSON.parse(r.stdout) }; };
  const good = run(["verify", "compare"], { expectedRef: "compare-expected.json", actualRef: "compare-actual-ok.json", keyFields: ["storeCode", "period"], rulesRef: "compare-rules.json" });
  assert.equal(good.parsed.status, "ok");
  const bad = run(["verify", "compare"], { expectedRef: "member-expected.json", actualRef: "member-actual-bad.json", keyFields: ["member"], rulesRef: "member-rules.json" });
  assert.equal(bad.parsed.status, "failed"); assert.equal(bad.parsed.issues[0].code, "MISMATCH"); assert.ok(bad.parsed.data.mismatchCount > 0);
  const doc = run(["plugin", "doctor"], {});
  assert.equal(doc.exit, 0);
  const sample = doc.parsed.data.checks.find((c: any) => c.id === "synthetic_sample");
  assert.equal(sample.status, "ok"); for (const k of ["schema", "dataset", "compare_good", "compare_negative", "reference_lookup", "reference_validation"]) assert.equal(sample.details[k], "ok", k);
});

test("P11 直接函数与正式 CLI 一致：状态/退出码/checks/unchecked/issues（含缺字段规则场景）", () => {
  const mk = (input: any): any => ({ request: { contractVersion: 1, requestId: `t05p-fn:${Math.random()}`, input }, operation: { name: "verify.dataset", cli: ["verify", "dataset"], ownerSpec: "SFDE-03", summary: "test", inputSchema: { type: "object" }, status: "implemented", readOnly: true, requiresBinding: false, idempotent: true }, packageRoot: pkgRoot, hostContext: { baseDir: pkgRoot } });
  const ok = runVerifyDataset(mk({ actualRef: "pkg:resources/examples/self-check/compare-actual-ok.json", keyFields: ["storeCode", "period"], rulesRef: "pkg:resources/examples/self-check/dataset-rules.json" }));
  assert.equal(ok.status, "ok"); assert.deepEqual(ok.data!.checks, ["schema", "keys", "fields"]);
  const noRules = runVerifyDataset(mk({ actualRef: "pkg:resources/examples/self-check/compare-actual-ok.json", keyFields: ["storeCode", "period"], rulesRef: "pkg:resources/examples/self-check/compare-rules.json" }));
  assert.equal(noRules.status, "blocked"); assert.deepEqual(noRules.data!.unchecked.map((u: any) => u.scope), ["set"]); assert.equal(noRules.issues[0].code, "EVIDENCE_INCOMPLETE");
});
