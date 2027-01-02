// E01 隔离教学：离线自检。正确分支、反例与恢复分开记录；T05 只做独立预期比较，不参与被测转换。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAnalysis } from "./analysis.mjs";
import { loadInput } from "./facts.mjs";
import { buildWorkbook, readWorkbookRows } from "./workbook.mjs";
import { runT05 } from "./verify.mjs";

const e01Root = dirname(fileURLToPath(import.meta.url));
const defaultPackageRoot = resolve(e01Root, "..", "..", "..");

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function input(name) {
  return loadInput(join(e01Root, "input", name));
}

function expected(name) {
  return readJson(join(e01Root, "expected", name));
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function runSelfCheck(options = {}) {
  const packageRoot = options.packageRoot ?? defaultPackageRoot;
  const keepTemp = options.keepTemp === true;
  const temp = mkdtempSync(join(tmpdir(), "sfde-e01-selfcheck-"));
  const checks = [];
  const t05Runs = [];
  const check = (id, ok, evidence) => {
    checks.push({ id, ok: ok === true, evidence });
    return ok === true;
  };
  const detectedFaults = [];

  try {
    // 1. 基线：事实、分母、两问、工作簿与独立预期。
    {
      const base = input("base.json");
      const r = runAnalysis(base);
      check("baseline-status", r.status === "ok" && r.facts.quarantineCount === 0, { status: r.status, code: r.code });
      const byId = Object.fromEntries((r.november.rows ?? []).map((row) => [row.memberId, row]));
      check(
        "baseline-november-denominator-and-groups",
        r.november.denominator === 4 &&
          byId.M0001?.group === "prior-month" &&
          byId.M0001?.priorMonth === "2026-10" &&
          byId.M0003?.group === "new" &&
          byId.M0004?.group === "before-baseline" &&
          byId.M0005?.group === "pending" &&
          r.november.rows.every((row) => row.sharePercent === 25),
        { rows: r.november.rows },
      );
      check(
        "baseline-cohort-two-questions",
        r.cohort.aprilCameButNovemberNot.count === 2 &&
          same(r.cohort.aprilCameButNovemberNot.memberIds, ["M0002", "M0006"]) &&
          r.cohort.aprilOnwardNeverCame.count === 1 &&
          same(r.cohort.aprilOnwardNeverCame.memberIds, ["M0002"]),
        { cohort: r.cohort },
      );
      const t05 = runT05({
        packageRoot,
        workDir: temp,
        actual: readWorkbookRows(r._workbook.xlsx),
        expected: expected("november-attribution.json"),
        rules: expected("rules.json"),
        requestId: "e01-selfcheck-baseline",
      });
      t05Runs.push({ id: "baseline-workbook", status: t05.status, mismatchCount: t05.data?.mismatchCount ?? null });
      check(
        "baseline-workbook-10a-and-t05",
        r._workbook.xlsx.length > 0 &&
          typeof r._workbook.html === "string" &&
          r._workbook.html.includes("M0005") &&
          t05.status === "ok" &&
          t05.data?.mismatchCount === 0,
        { t05Status: t05.status, mismatchCount: t05.data?.mismatchCount ?? null },
      );
    }

    // 2. 对象级错分：把戊并入丁，合计人数与比例总和不变，T05 必须报对象级差异。
    {
      const base = input("base.json");
      const r = runAnalysis(base);
      const wrongRows = structuredClone(r.november.rows).map((row) =>
        row.memberId === "M0005" ? { ...row, group: "before-baseline", reason: "MERGED_INTO_DING" } : row,
      );
      const wrongTotal = wrongRows.length;
      const wrongShare = wrongRows.reduce((acc, row) => acc + row.sharePercent, 0);
      const wrongAttribution = { ...r.november, rows: wrongRows, denominator: wrongTotal };
      const wb = buildWorkbook(base, wrongAttribution);
      const t05 = runT05({
        packageRoot,
        workDir: temp,
        actual: readWorkbookRows(wb.xlsx),
        expected: expected("november-attribution.json"),
        rules: expected("rules.json"),
        requestId: "e01-selfcheck-misclassify",
      });
      const diffs = t05.data?.differences ?? [];
      const objectDiff = diffs.some((d) => (d.level === "field" || d.level === "object" || d.level === "set") && d.field === "group");
      t05Runs.push({ id: "misclassify-wu-into-ding", status: t05.status, mismatchCount: t05.data?.mismatchCount ?? null });
      if (t05.status === "failed" && (t05.data?.mismatchCount ?? 0) > 0) detectedFaults.push("OBJECT_MISCLASSIFICATION");
      check(
        "misclassify-same-total-but-object-diff",
        wrongTotal === r.november.denominator &&
          wrongShare === 100 &&
          t05.status === "failed" &&
          (t05.data?.mismatchCount ?? 0) > 0 &&
          objectDiff,
        { wrongTotal, wrongShare, t05Status: t05.status, mismatchCount: t05.data?.mismatchCount ?? null, differences: diffs.slice(0, 4) },
      );
    }

    // 3. E01-A：八月原始分片缺失，权威事实有效，未重建事实也给 2、1。
    {
      const a = input("e01-a-effective.json");
      const r = runAnalysis(a);
      check(
        "e01-a-authoritative-effective",
        r.status === "ok" &&
          r.facts.coverage["2026-08"].status === "present" &&
          r.facts.coverage["2026-08"].source === "authoritative" &&
          r.cohort.aprilCameButNovemberNot.count === 2 &&
          r.cohort.aprilOnwardNeverCame.status === "ok" &&
          r.cohort.aprilOnwardNeverCame.count === 1,
        { coverage: r.facts.coverage["2026-08"], cohort: r.cohort },
      );
      check(
        "e01-a-traceable-authoritative-source",
        r.facts.items.some((f) => f.month === "2026-08" && f.sources.some((s) => s.startsWith("authoritative:"))),
        { augSources: r.facts.items.filter((f) => f.month === "2026-08").map((f) => f.sources) },
      );
    }

    // 4. E01-B：正式更正使旧八月覆盖失效；只给第一问，第二问受限且不误判己。
    {
      const b = input("e01-b-invalid.json");
      const r = runAnalysis(b);
      check(
        "e01-b-invalid-coverage-limited",
        r.status === "ok" &&
          r.cohort.aprilCameButNovemberNot.count === 2 &&
          r.cohort.aprilOnwardNeverCame.status === "limited" &&
          r.cohort.aprilOnwardNeverCame.count === null &&
          r.cohort.aprilOnwardNeverCame.reason === "AUTHORITATIVE_INVALID" &&
          r.cohort.aprilOnwardNeverCame.gapMonths.includes("2026-08") &&
          !r.facts.items.some((f) => f.month === "2026-08"),
        { cohort: r.cohort },
      );
    }

    // 5. E01-C：无权不越权、不回显受限事实；恢复授权后按当前事实重核。
    {
      const c = input("e01-c-unauthorized.json");
      const r = runAnalysis(c);
      const serialized = JSON.stringify({ cohort: r.cohort, facts: r.facts, november: r.november });
      check(
        "e01-c-unauthorized-no-bypass",
        r.status === "ok" &&
          r.cohort.aprilCameButNovemberNot.count === 2 &&
          r.cohort.aprilOnwardNeverCame.status === "limited" &&
          r.cohort.aprilOnwardNeverCame.reason === "UNAUTHORIZED" &&
          !r.facts.items.some((f) => f.month === "2026-08") &&
          !serialized.includes("authoritative:member-month-authoritative"),
        { cohort: r.cohort, augFacts: r.facts.items.filter((f) => f.month === "2026-08").length },
      );
      const rec = runAnalysis(input("e01-c-recovered.json"));
      check(
        "e01-c-recovery-recomputes",
        rec.status === "ok" &&
          rec.cohort.aprilOnwardNeverCame.status === "ok" &&
          rec.cohort.aprilOnwardNeverCame.count === 1 &&
          rec.facts.coverage["2026-08"].status === "present" &&
          rec.facts.coverage["2026-08"].source === "authoritative",
        { cohort: rec.cohort, coverage: rec.facts.coverage["2026-08"] },
      );
    }

    // 6. 严格原始字符串：先全部拒绝反例，只保留 M0001；修复后重核集合。
    {
      const bad = input("strict-keys.json");
      const r = runAnalysis(bad);
      check(
        "strict-keys-only-m0001",
        r.facts.items.every((f) => f.memberId === "M0001") &&
          r.facts.quarantineCount === 6 &&
          r.facts.quarantine.every((q) => q.reason === "INVALID_MEMBER_KEY"),
        { facts: r.facts.items.map((f) => f.memberId), quarantine: r.facts.quarantine },
      );
      const fixedInput = structuredClone(bad);
      fixedInput.datasetId = "e01-strict-keys-fixed";
      fixedInput.memberMonths = fixedInput.memberMonths.map((row, i) =>
        i === 0 ? row : { ...row, memberId: `M${String(i + 1).padStart(4, "0")}` },
      );
      const fixed = runAnalysis(fixedInput);
      check(
        "strict-keys-fixed-reverify-set",
        fixed.facts.quarantineCount === 0 && fixed.facts.items.length === 7 && fixed.facts.items.every((f) => /^M[0-9]{4}$/.test(f.memberId)),
        { facts: fixed.facts.items.map((f) => f.memberId), quarantine: fixed.facts.quarantineCount },
      );
    }

    // 7. 起点与首单冲突：定位冲突成员，不沿用旧归属，其他独立结果保留。
    {
      const sc = input("start-conflict.json");
      const r = runAnalysis(sc);
      const byId = Object.fromEntries(r.november.rows.map((row) => [row.memberId, row]));
      check(
        "start-conflict-located-others-kept",
        byId.M0001?.group === "conflict" &&
          byId.M0001?.reason === "FIRST_ORDER_CONFLICT" &&
          byId.M0003?.group === "new" &&
          byId.M0004?.group === "before-baseline" &&
          byId.M0005?.group === "pending",
        { rows: r.november.rows },
      );
    }

    // 8. 同月多店：会员月只计一次，两个门店依据都保留，不强定归属。
    {
      const ms = input("multi-store.json");
      const r = runAnalysis(ms);
      const m1Nov = r.facts.items.filter((f) => f.memberId === "M0001" && f.month === "2026-11");
      check(
        "multi-store-dedupe-once-stores-kept",
        m1Nov.length === 1 &&
          same([...m1Nov[0].stores].sort(), ["01", "02"]) &&
          r.november.denominator === 4,
        { m1Nov, denominator: r.november.denominator },
      );
    }

    // 9. 待核分母：允许时 4 人各 25%，不允许时正式表受阻但异常保留。
    {
      const base = input("base.json");
      const allow = runAnalysis(base, { pendingAllowed: true });
      const deny = runAnalysis(base, { pendingAllowed: false });
      check(
        "pending-allowed-vs-blocked",
        allow.november.denominator === 4 &&
          deny.status === "blocked" &&
          deny.code === "PENDING_NOT_ALLOWED" &&
          deny.november.rows === null &&
          deny.november.anomalies.some((a) => a.memberId === "M0005"),
        { allowDenominator: allow.november.denominator, denyStatus: deny.status, anomalies: deny.november.anomalies },
      );
    }

    // 10. 重跑不累积、失败不覆盖、月合计不足。
    {
      const base = input("base.json");
      const r1 = runAnalysis(base);
      const r2 = runAnalysis(base);
      const { _workbook: _w1, ...j1 } = r1;
      const { _workbook: _w2, ...j2 } = r2;
      const out = join(temp, "rerun.json");
      writeFileSync(out, JSON.stringify(j1, null, 2) + "\n");
      writeFileSync(out, JSON.stringify(j2, null, 2) + "\n");
      check(
        "rerun-no-accumulation",
        same(j1, j2) && readJson(out).facts.count === r1.facts.count,
        { facts: r1.facts.count, rerunFacts: readJson(out).facts.count },
      );
      const sentinel = "SENTINEL-EXISTING-OUTPUT";
      writeFileSync(out, sentinel);
      const badInput = structuredClone(base);
      badInput.format = "not-e01";
      const failed = runAnalysis(badInput);
      check(
        "failure-does-not-overwrite",
        failed.status === "error" && readFileSync(out, "utf8") === sentinel,
        { status: failed.status, code: failed.code },
      );
      const blocked = runAnalysis(base, { pendingAllowed: false });
      if (blocked.status === "ok") writeFileSync(out, "{}");
      check(
        "blocked-does-not-overwrite",
        blocked.status === "blocked" && readFileSync(out, "utf8") === sentinel,
        { status: blocked.status, code: blocked.code },
      );
      const totals = runAnalysis(input("month-total-only.json"));
      check(
        "month-total-only-insufficient",
        totals.status === "blocked" &&
          totals.code === "MONTH_TOTAL_ONLY" &&
          totals.sufficiency.formalSupply === "not-promised" &&
          totals.sufficiency.missing.includes("跨月关联或原端集合能力"),
        { code: totals.code, sufficiency: totals.sufficiency },
      );
    }

    const unexpected = checks.filter((c) => !c.ok);
    return {
      ok: unexpected.length === 0 && detectedFaults.includes("OBJECT_MISCLASSIFICATION"),
      exampleId: "e01-member-month-facts",
      teachingScope: "synthetic-teaching",
      syntheticIdentity: "synthetic-e01-member-month",
      checks,
      checkCount: checks.length,
      passedCount: checks.length - unexpected.length,
      detectedFaults: [...new Set(detectedFaults)].sort(),
      unexpectedFindings: unexpected.map((c) => ({ id: c.id, evidence: c.evidence })),
      caseMap: {
        "SFDE-08-T01": ["multi-store-dedupe-once-stores-kept"],
        "SFDE-08-T02": ["baseline-november-denominator-and-groups", "pending-allowed-vs-blocked"],
        "SFDE-08-T03": ["baseline-cohort-two-questions", "e01-b-invalid-coverage-limited"],
        "SFDE-08-T04": ["start-conflict-located-others-kept"],
        "SFDE-08-T05": ["month-total-only-insufficient"],
        "SFDE-08-T06": ["e01-a-authoritative-effective", "e01-a-traceable-authoritative-source"],
        "SFDE-08-T07": ["e01-c-unauthorized-no-bypass", "e01-c-recovery-recomputes"],
        "SFDE-08-T08": ["strict-keys-only-m0001", "strict-keys-fixed-reverify-set"],
        "B03-08-T02": ["baseline-november-denominator-and-groups", "multi-store-dedupe-once-stores-kept"],
        "B03-08-T03": ["misclassify-same-total-but-object-diff", "rerun-no-accumulation", "failure-does-not-overwrite", "blocked-does-not-overwrite"],
      },
      t05: t05Runs,
      evidence: {
        packageRoot,
        e01Root,
        tempDir: keepTemp ? temp : null,
        hasExpectedDir: existsSync(join(e01Root, "expected")),
      },
    };
  } finally {
    if (!keepTemp) rmSync(temp, { recursive: true, force: true });
  }
}
