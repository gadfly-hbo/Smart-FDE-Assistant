// SFDE-B03-2B（08B）验收侧场景 C（C1）原料与可靠事实对账。
// 只验证 6 行→5 事件、身份/重发/冲突/日期映射/缺失/零退货/增量/变更/恢复与受限声明；
// 不写净额、知识规则或金额汇总，也不读取 08C/09B-1 的成果。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { transformC1Facts } from "./c1/transform-facts.mjs";

const c1Dir = join(repoRoot, "tests/b03-2b/fixtures/c1");
const cli = join(repoRoot, "tests/b03-2b/c1/transform-facts.mjs");
const input = (name: string) => readJson(join(c1Dir, name));

const EVENT_KEYS = ["id", "revision", "store", "date", "type", "amountMinor", "originalSaleDate"];
const TOP_KEYS = ["scope", "batch", "factVersion", "currency", "events", "issues", "status", "reconciliation"];

function assertFactShape(f: any) {
  for (const k of TOP_KEYS) assert.ok(k in f, `fact object has ${k}`);
  assert.equal(f.scope, "C");
  assert.equal(f.batch, "C1");
  assert.equal(f.currency, "CNY");
  assert.equal(typeof f.factVersion, "string");
  assert.ok(Array.isArray(f.events) && Array.isArray(f.issues));
  assert.ok(f.reconciliation && typeof f.reconciliation === "object");
  for (const e of f.events) {
    assert.deepEqual(Object.keys(e).sort(), [...EVENT_KEYS].sort(), "event carries exactly the contracted fields");
    assert.equal(typeof e.id, "string");
    assert.ok(e.id.length > 0);
    assert.equal(typeof e.revision, "string");
    assert.ok(e.store === "甲" || e.store === "乙", `store without 店 suffix: ${e.store}`);
    assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(e.type === "sale" || e.type === "return");
    assert.ok(Number.isSafeInteger(e.amountMinor));
    assert.ok(e.originalSaleDate === null || /^\d{4}-\d{2}-\d{2}$/.test(e.originalSaleDate));
  }
  const ids = f.events.map((e: any) => e.id);
  assert.equal(new Set(ids).size, ids.length, "event ids unique in fact object");
}

test("C1 基线对账：6 行→5 事件，同额独立事件不合并、重发不重复、原销售日已核、无净额与知识字段", () => {
  const raw = input("raw-c1.json");
  assert.equal(raw.rows.length, 6, "raw material has six rows from final/04");
  const f = transformC1Facts(raw);
  assertFactShape(f);
  assert.equal(f.factVersion, "f1");
  assert.equal(f.events.length, 5);
  assert.deepEqual(f.issues, [], "verified baseline has no issues");
  assert.equal(f.status, "ok");
  assert.equal(f.reconciliation.complete, true);
  assert.deepEqual(f.reconciliation, {
    sourceRows: 6,
    quarantinedRows: 0,
    resendDropped: 1,
    supersededDropped: 0,
    conflictEvents: 0,
    validEventRows: 5,
    issueCount: 0,
    complete: true,
  });
  const expected = readJson(join(c1Dir, "expected-verified-facts.json"));
  assert.deepEqual(f.events, expected.events);
  assert.deepEqual(f.issues, expected.issues);
  const byId = Object.fromEntries(f.events.map((e: any) => [e.id, e]));
  assert.equal(byId.a.amountMinor, 6000);
  assert.equal(byId.b.amountMinor, 6000);
  assert.equal(byId.c.amountMinor, -2000);
  assert.equal(byId.d.amountMinor, -1000);
  assert.equal(byId.e.amountMinor, 0);
  assert.equal(byId.c.originalSaleDate, "2026-01-31");
  assert.equal(byId.d.originalSaleDate, "2026-01-31");
  for (const forbidden of ["net", "netAmount", "returnDisplay", "ruleVersion", "netBasis", "returnBasis", "total"]) {
    assert.equal(forbidden in f, false, `fact object must not contain ${forbidden}`);
  }
  const snapshot = JSON.stringify(raw);
  const f2 = transformC1Facts(raw);
  assert.deepEqual(f2, f);
  assert.equal(JSON.stringify(raw), snapshot, "input not mutated");
});

test("C1 同修订冲突反例不吞：b 同号同版异值→隔离冲突并保留两版本，不进 events；确认修订后恢复", () => {
  const f = transformC1Facts(input("conflict-c1.json"));
  assertFactShape(f);
  assert.equal(f.issues.length, 1);
  assert.equal(f.issues[0].code, "SAME_REVISION_CONFLICT");
  assert.equal(f.issues[0].id, "b");
  assert.equal(f.issues[0].candidates.length, 2, "both versions retained in issue");
  assert.deepEqual(f.issues[0].candidates.map((c: any) => c.event.amountMinor).sort((a: number, b: number) => a - b), [6000, 6500]);
  assert.equal(f.events.some((e: any) => e.id === "b"), false, "conflicted event must not be silently chosen");
  assert.equal(f.events.length, 4);
  assert.equal(f.status, "limited");
  assert.equal(f.reconciliation.complete, false, "issues non-empty means restricted, never pretend full");

  const fix = input("raw-c1.json");
  fix.rows.push({ id: "b", revision: "2", store: "甲", date: "2026-01-31", type: "sale", amountMinor: 6500, originalSaleDate: null, package: "更正", lineNo: 1 });
  fix.factVersion = "f2";
  const recovered = transformC1Facts(fix);
  assertFactShape(recovered);
  assert.deepEqual(recovered.issues, []);
  assert.equal(recovered.status, "ok");
  assert.equal(recovered.events.find((e: any) => e.id === "b").amountMinor, 6500);
  assert.equal(recovered.events.find((e: any) => e.id === "b").revision, "2");
});

test("C1 未决与恢复各自独立：pending 不得正式计算，恢复重核后回到基线事实", () => {
  const p = transformC1Facts(input("pending-c1.json"));
  assertFactShape(p);
  assert.equal(p.status, "pending");
  assert.equal(p.reconciliation.complete, false);
  assert.ok(p.issues.some((i: any) => i.code === "SOURCE_NOT_CONFIRMED"));
  assert.ok(p.issues.some((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED"));
  assert.ok(p.issues.some((i: any) => i.code === "AMOUNT_INVALID"), "未核金额隔离，不按默认成功");
  assert.equal(p.events.some((e: any) => e.id === "d"), false);
  assert.ok(p.issues.some((i: any) => i.code === "ORIGINAL_SALE_DATE_UNVERIFIED"), "原销售日未核声明受限");

  const rec = transformC1Facts(input("recovery-c1.json"));
  const base = transformC1Facts(input("raw-c1.json"));
  assertFactShape(rec);
  assert.equal(rec.status, "ok");
  assert.deepEqual(rec.events, base.events, "恢复后事实与基线一致（重新计算而非恢复上次结论）");
  assert.notEqual(p.events.length, rec.events.length);
});

test("C1 变更与历史重放：c 修订 2 进入 f2 当前视图，f1 原料仍可原样重放", () => {
  const f2 = transformC1Facts(input("changed-c1.json"));
  assertFactShape(f2);
  assert.equal(f2.factVersion, "f2");
  assert.deepEqual(f2.issues, []);
  assert.equal(f2.events.length, 5);
  const c = f2.events.find((e: any) => e.id === "c");
  assert.equal(c.revision, "2");
  assert.equal(c.amountMinor, -2500);
  assert.equal(c.originalSaleDate, "2026-01-31");
  assert.equal(f2.reconciliation.supersededDropped, 1);
  assert.equal(f2.reconciliation.resendDropped, 1);
  assert.equal("ruleVersion" in f2, false);
  const f1 = transformC1Facts(input("raw-c1.json"));
  assert.equal(f1.events.find((e: any) => e.id === "c").revision, "1");
});

test("C1 日期映射及缺失、零退货、增量变体", () => {
  const dm = transformC1Facts(input("date-mapping-c1.json"));
  assertFactShape(dm);
  assert.equal(dm.events.length, 5, "mapped six rows still give five events");
  assert.equal(dm.reconciliation.quarantinedRows, 2);
  assert.ok(dm.issues.some((i: any) => i.code === "DATE_UNMAPPED" && i.id === "x-unmapped"));
  assert.ok(dm.issues.some((i: any) => i.code === "DATE_MISSING" && i.id === "x-missing"));
  assert.equal(dm.events.find((e: any) => e.id === "d").date, "2026-02-01");
  assert.equal(dm.status, "limited");

  const zr = transformC1Facts(input("zero-return-c1.json"));
  assertFactShape(zr);
  assert.equal(zr.events.length, 6);
  const z = zr.events.find((e: any) => e.id === "z-zero-return");
  assert.equal(z.type, "return");
  assert.equal(z.amountMinor, 0, "真实零退货是 0，不是 null 也不是缺失");
  assert.deepEqual(zr.issues, []);

  const inc = transformC1Facts(input("increment-c1.json"));
  assertFactShape(inc);
  assert.deepEqual(inc.events.map((e: any) => e.id).sort(), ["a", "b", "c"], "增量补包不整日覆盖月包的 a");
  assert.deepEqual(inc.issues, []);
});

test("C1 入口可独立命令行调用、原料与入口不进入分发清单", () => {
  const tmp = makeTempDir("b03-2b-c1-cli-");
  const out = join(tmp, "facts.json");
  const res = spawnSync(process.execPath, [cli, "--input", join(c1Dir, "raw-c1.json"), "--out", out], {
    cwd: tmp,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const fromDisk = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(fromDisk.events.length, 5);
  const readme = readFileSync(join(repoRoot, "tests/b03-2b/c1/README.md"), "utf8");
  assert.ok(readme.includes("transformC1Facts") && readme.includes("issues") && readme.includes("非空"));
  const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
  for (const entry of allow.files) {
    assert.equal(String(entry.source).includes("tests/b03-2b"), false, `allowlist must not contain test C1 files: ${entry.source}`);
  }
  // 实际构建包内 skills/resources/references 均不含 C1 专用字段
  const pkg = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]));
  for (const sub of ["skills", "resources", "references"]) {
    for (const file of walk(join(pkg, sub))) {
      const text = readFileSync(file, "utf8");
      assert.equal(text.includes("factVersion"), false, `distributed ${file} must not contain C1 factVersion`);
      assert.equal(text.includes('"batch": "C1"'), false, `distributed ${file} must not contain C1 batch`);
    }
  }
});
