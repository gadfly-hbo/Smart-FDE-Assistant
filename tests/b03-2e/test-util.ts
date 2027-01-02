// B03-2E-1（08E-1）联验测试薄工具：只读取既有独立预期、抽取 10A 可见 HTML 单元格并调用包内既有 T05。
// 不含金额/净额/展示算法，不生成预期，不做评分聚合；运行实现也不 import 本文件或任何 expected 文件。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";

export const pkgRoot = ensureMinimalPackage();
export const EXPECTED_CASES = readJson(join(repoRoot, "tests/b03-2g-2/expected/expected-cases.json"));
export const T05_RULES = readJson(join(repoRoot, "tests/b03-2g-2/expected/rules.json"));
export const EXPECTED_C = readJson(join(repoRoot, "tests/b03-2c/c/expected/expected-c.json"));
export const EXPECTED_FACTS = readJson(join(repoRoot, "tests/b03-2b/fixtures/c1/expected-verified-facts.json"));

export const AUTH = Object.freeze({ scope: "C", status: "granted", purpose: "daily-net" });
export const REQUEST = Object.freeze({ scope: "C", stores: ["甲", "乙"], dates: ["2026-01-31", "2026-02-01"] });

export const fixture = (name: string) => readJson(join(repoRoot, "tests/b03-2b/fixtures/c1", `${name}.json`));
export const constraintFixture = (name: string) =>
  readJson(join(repoRoot, "tests/b03-2d/c/constraints", `${name}.json`));
export const candidateFixture = (name: string) =>
  readJson(join(repoRoot, "tests/b03-2d/c/candidates", `${name}.json`));
export const semanticExpected = (name: string) =>
  readJson(join(repoRoot, "tests/b03-2d/expected", `${name}.json`));

export function visibleHtml(html: string): string {
  return typeof html === "string" ? html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "") : "";
}

export function visibleTableCells(html: string): string[][] {
  const text = visibleHtml(html);
  const start = text.indexOf("<tbody>");
  const end = text.indexOf("</tbody>");
  assert.ok(start >= 0 && end > start, "可见 HTML 含完整 tbody");
  return (text.slice(start, end).match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? []).map((segment) =>
    [...segment.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim()),
  );
}

/** 独立按 expected-cases 的行状态/值推导出可见文本（10A 固定展示契约），不调用被测 normalizeForRender/formatRow。 */
function expectedNetCell(row: any): string {
  return row.netState === "missing" || row.netMinor === null ? "缺失" : String(row.netMinor);
}
function expectedDisplayCell(row: any): string {
  if (row.returnDisplayState === "incomplete") return "限制：展示留空（完整性待核）";
  return row.returnDisplayMinor === null ? "留空（无退货）" : String(row.returnDisplayMinor);
}
function expectedAskLine(row: any): string {
  const net =
    row.netState === "observed"
      ? row.netMinor === 0
        ? "净额 0 分（已核零）"
        : `净额 ${row.netMinor} 分`
      : "净额缺失（无已核事件，不是已核零）";
  const display =
    row.returnDisplayState === "observed"
      ? row.returnDisplayMinor === 0
        ? "退货展示 0 分（已核零）"
        : `退货展示 ${row.returnDisplayMinor} 分`
      : row.returnDisplayState === "incomplete"
        ? "退货展示限制：完整性待核（留空，不以局部值冒充完整）"
        : "无退货展示（留空，非缺失）";
  return `${row.store}店 ${row.date}：${net}，${display}`;
}

export function assertEntriesMatchExpectedRows(res: any, expectedRows: any[], label: string) {
  assert.deepEqual(res.entries.report.rows, expectedRows, `${label}: report.rows 逐字段等于独立预期`);
  assert.deepEqual(res.entries.ask.rows, expectedRows, `${label}: ask.rows 逐字段等于独立预期`);
  const cells = visibleTableCells(res.entries.report.html);
  assert.equal(cells.length, expectedRows.length, `${label}: 可见 HTML 行数等于独立预期`);
  const askLines = res.entries.ask.answer.split("\n");
  expectedRows.forEach((row, i) => {
    assert.equal(cells[i]?.[1], row.store, `${label} 第 ${i} 行可见门店`);
    assert.equal(cells[i]?.[2], row.date, `${label} 第 ${i} 行可见日期`);
    assert.equal(cells[i]?.[3], expectedNetCell(row), `${label} 第 ${i} 行可见净额（缺失/零分开）`);
    assert.equal(cells[i]?.[4], expectedDisplayCell(row), `${label} 第 ${i} 行可见退货展示（留空/零/限用分开）`);
    assert.ok(askLines.includes(expectedAskLine(row)), `${label}: 问答含精确行文本 ${expectedAskLine(row)}`);
  });
}

export function assertSemanticAgainstExpected(report: any, exp: any, label: string) {
  assert.equal(report.status, exp.status, `${label}: semantic.status`);
  for (const k of ["scope", "batch", "factVersion", "currency", "status"]) {
    assert.equal(report.loaded.facts[k], exp.facts[k], `${label}: facts.${k}`);
  }
  assert.deepEqual(report.loaded.facts.eventKeys, exp.facts.eventKeys, `${label}: facts.eventKeys`);
  const loaded: Record<string, string> = {};
  for (const r of report.loaded.rules.loaded) loaded[r.ruleVersion] = r.status;
  assert.deepEqual(loaded, exp.rulesLoaded, `${label}: 实际加载规则状态`);
  assert.equal(report.loaded.rules.selected.length, exp.selected.length, `${label}: selected 数量`);
  exp.selected.forEach((s: any, i: number) => {
    const a = report.loaded.rules.selected[i];
    for (const k of ["requested", "ruleVersion", "ruleStatus", "status", "batchStopped"]) {
      assert.equal(a[k], s[k], `${label}: selected[${i}].${k}`);
    }
    assert.equal(a.basis.net, s.net, `${label}: selected[${i}].netBasis`);
    assert.equal(a.basis.returnDisplay, s.returnDisplay, `${label}: selected[${i}].returnBasis`);
    assert.deepEqual(a.effective, s.effective, `${label}: selected[${i}].effective`);
    assert.deepEqual(
      a.stopped.map((x: any) => ({ scope: x.scope, code: x.code, eventIds: x.eventIds, column: x.column ?? null })),
      s.stopped.map((x: any) => ({ scope: x.scope, code: x.code, eventIds: x.eventIds, column: x.column ?? null })),
      `${label}: selected[${i}].stopped`,
    );
  });
  assert.deepEqual(report.objects.map((o: any) => o.key), exp.objectKeys, `${label}: 物化对象身份键`);
  for (const [key, b] of Object.entries(exp.dateBindings ?? {})) {
    assert.deepEqual(report.objects.find((o: any) => o.key === key)?.dateBinding, b, `${label}: 对象 ${key} 日期绑定`);
  }
  for (const [key, ka] of Object.entries(exp.knowledgeAnchors ?? {})) {
    assert.deepEqual(report.objects.find((o: any) => o.key === key)?.knowledgeAnchor, ka, `${label}: 对象 ${key} 知识锚点`);
  }
  for (const key of exp.absentObjectKeys ?? []) {
    assert.ok(!report.objects.some((o: any) => o.key === key), `${label}: ${key} 不得物化`);
  }
  assert.deepEqual(
    report.checks.filter((c: any) => c.verdict !== "pass").map((c: any) => ({ id: c.id, verdict: c.verdict })),
    exp.nonPassChecks,
    `${label}: 非通过检查项与独立预期一致`,
  );
  const normLimited = (list: any[]) =>
    list.map((l) => ({ ruleVersion: l.ruleVersion, scope: l.scope, code: l.code, eventIds: l.eventIds, column: l.column ?? null }));
  assert.deepEqual(normLimited(report.limitedObjects), normLimited(exp.limitedObjects), `${label}: limitedObjects`);
  const normIssues = (list: any[]) => list.map((u) => ({ code: u.code, id: u.id ?? null }));
  assert.deepEqual(normIssues(report.upstreamInterception ?? []), normIssues(exp.upstreamInterception ?? []), `${label}: 上游拦截项`);
  assert.equal(report.computationVerified, false, `${label}: 08D 报告不自称计算已验`);
  assert.equal(report.consumptionVerified, false, `${label}: 08D 报告不自称消费已验`);
}

export function runT05(actualRows: unknown, expectedRows: unknown, tag: string) {
  const dir = makeTempDir(`sfde-2e1-t05-${tag}-`);
  writeFileSync(join(dir, "actual.json"), `${JSON.stringify(actualRows, null, 2)}\n`);
  writeFileSync(join(dir, "expected.json"), `${JSON.stringify(expectedRows, null, 2)}\n`);
  writeFileSync(join(dir, "rules.json"), `${JSON.stringify(T05_RULES, null, 2)}\n`);
  writeFileSync(
    join(dir, "request.json"),
    `${JSON.stringify(
      {
        contractVersion: 1,
        requestId: `b03-2e1-${tag}`,
        input: { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["store", "date"], rulesRef: "rules.json" },
      },
      null,
      2,
    )}\n`,
  );
  const res = spawnSync(process.execPath, [join(pkgRoot, "tools/sfde.mjs"), "verify", "compare", "--input", "request.json", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.operation, "verify.compare");
  assert.ok(parsed.status === "ok" || parsed.status === "failed", `T05 返回有效比较状态：${res.stdout}`);
  assert.equal(res.status, parsed.status === "ok" ? 0 : 1, "T05 退出码与比较状态一致");
  return parsed;
}
