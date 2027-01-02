// E03 隔离教学：离线自检。默认正确分支 + 显式故障分支；用实际调用参数、版本、返回与消费位置证明，
// 不用预期文件、分支标签或硬编码输出证明消费。T05 只做独立预期比较。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createEndpoint } from "./endpoint.mjs";
import { createSession } from "./consumer.mjs";
import { runReport } from "./report.mjs";
import { runAsk } from "./ask.mjs";

const e03Root = dirname(fileURLToPath(import.meta.url));
const defaultPackageRoot = join(e03Root, "..", "..", "..");

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`SELF_CHECK_INPUT_UNREADABLE: ${label} ${path}: ${err.message}`);
  }
}

function input(name) {
  return readJson(join(e03Root, "input", name), name);
}

function expected(name) {
  return readJson(join(e03Root, "expected", name), name);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

function same(a, b) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function paramsFor(upstream) {
  return {
    storeCodes: upstream.stores.map((s) => s.storeCode),
    periods: upstream.periods,
    asOf: upstream.asOf,
    purpose: "monthly-summary",
  };
}

function reportRowsFromUpstream(upstream) {
  const periods = upstream.periods;
  return upstream.stores.map((s) => {
    const sourceCounts = s.counts ?? s.monthlyCounts ?? {};
    const counts = Object.fromEntries(periods.map((p) => [p, sourceCounts[p] ?? null]));
    const first = counts[periods[0]];
    const last = counts[periods[periods.length - 1]];
    return {
      storeCode: s.storeCode,
      storeName: s.storeName,
      ...counts,
      net: first !== null && last !== null ? last - first : null,
    };
  });
}

function askValueFromUpstream(upstream) {
  const periods = upstream.periods;
  const ranked = upstream.stores
    .map((s) => {
      const sourceCounts = s.counts ?? s.monthlyCounts ?? {};
      const first = sourceCounts[periods[0]] ?? null;
      const last = sourceCounts[periods[periods.length - 1]] ?? null;
      return {
        storeCode: s.storeCode,
        storeName: s.storeName,
        net: first !== null && last !== null ? last - first : null,
      };
    })
    .filter((r) => r.net !== null)
    .sort((a, b) => b.net - a.net || a.storeCode.localeCompare(b.storeCode));
  const top = ranked[0];
  return top ? { storeCode: top.storeCode, storeName: top.storeName, net: top.net } : null;
}

function observedCounts(upstream) {
  const out = [];
  for (const s of upstream.stores) {
    for (const v of Object.values(s.counts ?? s.monthlyCounts ?? {})) if (v !== null) out.push(v);
  }
  return out;
}

function actualRowsFromReport(report) {
  return (report.normalized?.rows ?? [])
    .filter((r) => r.states?.count === "observed")
    .map((r) => ({ storeCode: r.values.storeCode, period: r.values.period, count: r.values.count }));
}

function hasDataKeys(value) {
  const forbidden = new Set(["rows", "total", "answer", "value", "net", "counts", "ranking"]);
  const walk = (x) => {
    if (!x || typeof x !== "object") return false;
    for (const k of Object.keys(x)) {
      if (forbidden.has(k) && x[k] !== null && x[k] !== undefined) return true;
      if (walk(x[k])) return true;
    }
    return false;
  };
  return walk(value);
}

function collectNumbers(value, out = []) {
  if (typeof value === "number") out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectNumbers(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) collectNumbers(v, out);
  return out;
}

function rowsFromCall(call) {
  if (!call || call.status !== "ok") return null;
  const rows = call.data?.rows ?? [];
  return rows.map((r) => ({ storeCode: r.storeCode, storeName: r.storeName, counts: r.counts ?? r.monthlyCounts }));
}

function cacheFromCall(call, auth) {
  return {
    format: "sfde-e03-cache",
    formatVersion: 1,
    upstreamVersion: call.upstreamVersion,
    schemaVersion: call.schemaVersion,
    paramsKey: call.paramsKey,
    params: call.params,
    periods: call.data.periods,
    asOf: call.data.asOf,
    unit: call.data.unit,
    rows: call.data.rows,
    returnDigest: call.returnDigest,
    authorization: {
      status: auth.status,
      scope: [...(auth.scope ?? [])].sort(),
      purposes: [...(auth.purposes ?? [])].sort(),
      storeCodes: [...(auth.storeCodes ?? [])].sort(),
      periods: [...(auth.periods ?? [])].sort(),
      asOf: auth.asOf ?? null,
      grantedAt: auth.grantedAt ?? null,
      revokedAt: auth.revokedAt ?? null,
    },
  };
}

function writeOutput(path, result) {
  if (result && result.status === "ok") {
    const { html, ...rest } = result;
    writeFileSync(path, JSON.stringify(rest, null, 2) + "\n");
    return true;
  }
  return false;
}

function runT05({ packageRoot, workDir, actual, expectedRows, rules }) {
  const dir = mkdtempSync(join(workDir, "t05-"));
  writeFileSync(join(dir, "actual.json"), JSON.stringify(actual, null, 2) + "\n");
  writeFileSync(join(dir, "expected.json"), JSON.stringify(expectedRows, null, 2) + "\n");
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rules, null, 2) + "\n");
  writeFileSync(
    join(dir, "request.json"),
    JSON.stringify(
      {
        contractVersion: 1,
        requestId: `e03-self-check-${Date.now()}`,
        input: {
          expectedRef: "expected.json",
          actualRef: "actual.json",
          keyFields: ["storeCode", "period"],
          rulesRef: "rules.json",
        },
      },
      null,
      2,
    ) + "\n",
  );
  const cli = join(packageRoot, "tools/sfde.mjs");
  const res = spawnSync(process.execPath, [cli, "verify", "compare", "--input", "request.json", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  return {
    exitCode: res.status,
    status: parsed?.status ?? null,
    data: parsed?.data ?? null,
    issues: parsed?.issues ?? null,
    stdout: String(res.stdout ?? "").slice(0, 2000),
    stderr: String(res.stderr ?? "").slice(0, 2000),
    workDir: dir,
  };
}

export async function runSelfCheck(options = {}) {
  const packageRoot = options.packageRoot ?? defaultPackageRoot;
  const keepTemp = options.keepTemp === true;
  const temp = mkdtempSync(join(tmpdir(), "sfde-e03-selfcheck-"));
  const checks = [];
  const detectedFaults = [];
  const t05Runs = [];
  const check = (id, ok, evidence) => {
    checks.push({ id, ok: ok === true, evidence });
    return ok === true;
  };

  try {
    const v1 = input("upstream-v1.json");
    const params = paramsFor(v1);
    const baselineRows = reportRowsFromUpstream(v1);
    let baselineReportRows = null;

    // 1. 基线：报告与问答消费同一受控返回；同批返回只调一次；T05 与 10A 复用。
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      baselineReportRows = report.rows;
      const okCalls = trace.filter((c) => c.status === "ok");
      check("baseline-report-ok", report.status === "ok", { status: report.status, code: report.code ?? null });
      check("baseline-ask-ok", ask.status === "ok", { status: ask.status, code: ask.code ?? null });
      check(
        "baseline-same-call-and-digest",
        report.provenance?.callId === ask.provenance?.callId && report.provenance?.returnDigest === ask.provenance?.returnDigest,
        { reportCall: report.provenance?.callId, askCall: ask.provenance?.callId, reportDigest: report.provenance?.returnDigest, askDigest: ask.provenance?.returnDigest },
      );
      check(
        "baseline-one-call-two-consumers",
        okCalls.length === 1 && session.consumption.filter((c) => c.consumed).length === 2,
        { okCalls: okCalls.length, consumed: session.consumption.filter((c) => c.consumed).length },
      );
      check(
        "baseline-values-match-upstream",
        same(report.rows, baselineRows) && same(ask.value, askValueFromUpstream(v1)),
        { reportRows: report.rows, askValue: ask.value },
      );
      check(
        "baseline-params-match",
        same(report.provenance?.params, params) && same(ask.provenance?.params, params),
        { reportParams: report.provenance?.params, askParams: ask.provenance?.params },
      );
      check(
        "baseline-same-comparison-digest",
        report.comparison?.comparisonDigest === ask.comparison?.comparisonDigest &&
          typeof report.comparison?.comparisonDigest === "string" &&
          report.comparison.comparisonDigest.length > 0,
        {
          reportComparison: report.comparison?.comparisonDigest ?? null,
          askComparison: ask.comparison?.comparisonDigest ?? null,
        },
      );
      const actual = actualRowsFromReport(report);
      const t05 = runT05({ packageRoot, workDir: temp, actual, expectedRows: expected("expected-v1.json"), rules: expected("rules.json") });
      t05Runs.push({ id: "baseline", ...t05 });
      check("baseline-t05-independent-expectation", t05.status === "ok" && t05.data?.mismatchCount === 0, {
        status: t05.status,
        mismatchCount: t05.data?.mismatchCount ?? null,
      });
      check(
        "baseline-10a-render",
        typeof report.html === "string" &&
          v1.stores.every((s) => report.html.includes(s.storeCode)) &&
          observedCounts(v1).every((v) => report.html.includes(String(v))),
        { htmlLength: report.html?.length ?? 0 },
      );
    }

    // 2. 改上游：两端随动。
    const changed = structuredClone(v1);
    changed.version = "e03-v1b";
    changed.stores[0].counts["2026-11"] = 15;
    changed.stores[1].counts["2026-11"] = 14;
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: changed, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      check("change-report-follows", report.status === "ok" && same(report.rows, reportRowsFromUpstream(changed)), {
        rows: report.rows,
      });
      check("change-ask-follows", ask.status === "ok" && same(ask.value, askValueFromUpstream(changed)), {
        value: ask.value,
      });
      check(
        "change-both-version",
        report.provenance?.upstreamVersion === "e03-v1b" && ask.provenance?.upstreamVersion === "e03-v1b",
        { reportVersion: report.provenance?.upstreamVersion, askVersion: ask.provenance?.upstreamVersion },
      );
      check("change-differs-from-baseline", !same(report.rows, baselineRows), true);
    }

    // 3. 初值同值 + 调用后弃用/重算。
    const local = input("local-fallback.json");
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？", fault: "discard-after-call", forceCall: true });
      const askCall = trace.find((c) => c.callId === ask.provenance?.callId);
      check(
        "discard-initial-same-value",
        report.status === "ok" &&
          ask.status === "ok" &&
          same(ask.rows.map((r) => r.counts), local.rows.map((r) => r.counts)) &&
          same(ask.value, askValueFromUpstream(v1)),
        { reportRows: report.rows, askRows: ask.rows, askValue: ask.value },
      );
      check(
        "discard-call-recorded-with-return",
        askCall?.status === "ok" && ask.provenance?.returnDigest === askCall.returnDigest && ask.provenance?.source === "local-recompute",
        { askCall: askCall?.callId, source: ask.provenance?.source, digest: ask.provenance?.returnDigest },
      );
      check("discard-initial-undetectable-by-value", same(ask.rows.map((r) => r.counts), rowsFromCall(askCall)?.map((r) => r.counts)), true);
      check(
        "discard-local-table-is-not-re-layering",
        typeof ask.provenance?.note === "string" && ask.provenance.note.includes("不是重做分层"),
        { note: ask.provenance?.note ?? null },
      );
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: changed, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？", fault: "discard-after-call", forceCall: true });
      const askCall = trace.find((c) => c.callId === ask.provenance?.callId);
      const callRows = rowsFromCall(askCall);
      check("discard-after-change-report-follows", report.status === "ok" && same(report.rows, reportRowsFromUpstream(changed)), {
        rows: report.rows,
      });
      check(
        "discard-after-change-ask-stale",
        ask.status === "ok" && same(ask.rows.map((r) => r.counts), local.rows.map((r) => r.counts)) && !same(ask.rows.map((r) => r.counts), callRows?.map((r) => r.counts)),
        { askRows: ask.rows, callRows, localRows: local.rows },
      );
      check(
        "discard-after-change-called-new-version",
        askCall?.upstreamVersion === "e03-v1b" && ask.provenance?.returnDigest === askCall.returnDigest,
        { askVersion: askCall?.upstreamVersion, askDigest: ask.provenance?.returnDigest },
      );
      check("discard-detected-by-value", callRows !== null && !same(ask.rows.map((r) => r.counts), callRows.map((r) => r.counts)), true);
      if (callRows !== null && !same(ask.rows.map((r) => r.counts), callRows.map((r) => r.counts))) detectedFaults.push("DISCARDED_RETURN");
    }

    // 4. 迟到旧缓存：正确分支忽略旧缓存，故障分支用旧值。
    const cacheFile = join(temp, "cache-v1.json");
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const call = trace.find((c) => c.status === "ok");
      writeFileSync(cacheFile, JSON.stringify(cacheFromCall(call, v1.authorization), null, 2) + "\n");
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: changed, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params, cachePath: cacheFile });
      check("stale-cache-ignored-by-correct-branch", report.status === "ok" && same(report.rows, reportRowsFromUpstream(changed)) && report.provenance?.source === "endpoint-return", {
        rows: report.rows,
        source: report.provenance?.source,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: changed, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params, cachePath: cacheFile, fault: "late-cache" });
      const call = trace.find((c) => c.callId === report.provenance?.callId);
      check("late-cache-called-new-version", call?.upstreamVersion === "e03-v1b", { callVersion: call?.upstreamVersion });
      check(
        "late-cache-uses-old-value",
        report.status === "ok" && same(report.rows.map((r) => r["2026-10"]), local.rows.map((r) => r.counts["2026-10"])) && !same(report.rows, reportRowsFromUpstream(changed)),
        { rows: report.rows, cacheVersion: report.provenance?.cacheVersion },
      );
      check(
        "late-cache-detected-by-version",
        report.provenance?.cacheVersion === "e03-v1" && report.provenance?.upstreamVersion === "e03-v1b",
        { cacheVersion: report.provenance?.cacheVersion, upstreamVersion: report.provenance?.upstreamVersion },
      );
      if (report.provenance?.cacheVersion === "e03-v1" && report.provenance?.upstreamVersion === "e03-v1b") detectedFaults.push("STALE_CACHE");
    }

    // 5. 撤回：不读旧缓存，无旧值，无输出文件。
    {
      const revoked = input("upstream-revoked.json");
      const trace = [];
      const endpoint = createEndpoint({ upstream: revoked, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params, cachePath: cacheFile });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？", cachePath: cacheFile });
      const outPath = join(temp, "revoked-out.json");
      writeOutput(outPath, report);
      const oldCounts = new Set(local.rows.flatMap((r) => Object.values(r.counts).filter((v) => v !== null)));
      const numbers = [...collectNumbers(report), ...collectNumbers(ask)];
      check("revoked-denied", report.status === "denied" && report.code === "SCOPE_DENIED" && ask.status === "denied", {
        reportStatus: report.status,
        askStatus: ask.status,
        code: report.code,
      });
      check("revoked-no-data-keys", !hasDataKeys(report) && !hasDataKeys(ask), {
        reportKeys: Object.keys(report),
        askKeys: Object.keys(ask),
      });
      check("revoked-no-old-values", numbers.every((n) => !oldCounts.has(n)), { oldCounts: [...oldCounts], numbers });
      check("revoked-no-output-file", !existsSync(outPath), { outPath });
      check("revoked-trace-null-data", trace.length > 0 && trace.every((c) => c.status === "denied" && c.data === null), {
        calls: trace.length,
      });
    }

    // 6. 无权：零副作用。
    {
      const denied = input("upstream-denied.json");
      const trace = [];
      const endpoint = createEndpoint({ upstream: denied, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      const outPath = join(temp, "unauthorized-out.json");
      writeOutput(outPath, report);
      check("unauthorized-denied", report.status === "denied" && report.code === "SCOPE_DENIED" && ask.status === "denied", {
        reportStatus: report.status,
        askStatus: ask.status,
        code: report.code,
      });
      check("unauthorized-no-output-file", !existsSync(outPath), { outPath });
      check("unauthorized-zero-side-effects", !hasDataKeys(report) && !hasDataKeys(ask) && trace.every((c) => c.data === null), {
        calls: trace.length,
      });
    }

    // 7. 字段升级：不兼容拒绝 → 适配修复 → 回退。
    const v2Incompatible = input("upstream-v2-incompatible.json");
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v2Incompatible, trace });
      const session = createSession({ endpoint, trace });
      let report;
      try {
        report = runReport({ session, params });
      } catch (err) {
        report = { status: "error", code: err.code, message: err.message };
      }
      const outPath = join(temp, "v2-incompatible-out.json");
      writeOutput(outPath, report);
      check("upgrade-incompatible-rejected", report.status === "error" && report.code === "UPSTREAM_SCHEMA_INCOMPATIBLE", {
        status: report.status,
        code: report.code,
      });
      check("upgrade-incompatible-no-output-file", !existsSync(outPath), { outPath });
      check("upgrade-incompatible-call-recorded", trace.length === 1 && trace[0].schemaVersion === 2, {
        calls: trace.length,
        schemaVersion: trace[0]?.schemaVersion,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v2Incompatible, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params, adapter: "v2" });
      check("upgrade-fix-adapter", report.status === "ok" && same(report.rows, reportRowsFromUpstream(v2Incompatible)), {
        rows: report.rows,
      });
      check("upgrade-fix-version", report.provenance?.upstreamVersion === v2Incompatible.version, {
        version: report.provenance?.upstreamVersion,
      });
      const t05 = runT05({ packageRoot, workDir: temp, actual: actualRowsFromReport(report), expectedRows: expected("expected-v1.json"), rules: expected("rules.json") });
      t05Runs.push({ id: "upgrade-fix", ...t05 });
      check("upgrade-fix-t05", t05.status === "ok" && t05.data?.mismatchCount === 0, {
        status: t05.status,
        mismatchCount: t05.data?.mismatchCount ?? null,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      check("rollback-baseline", report.status === "ok" && same(report.rows, baselineReportRows), {
        rows: report.rows,
      });
    }

    // 8. R03：granted 但 scope 空/无关、目的无关、单月不越期、快照不改标、空结果与不兼容分开。
    {
      const scopeEmpty = structuredClone(v1);
      scopeEmpty.authorization = { ...scopeEmpty.authorization, scope: [] };
      const trace = [];
      const endpoint = createEndpoint({ upstream: scopeEmpty, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      check("r03-granted-scope-empty-denied", report.status === "denied" && report.code === "SCOPE_DENIED", {
        status: report.status,
        code: report.code,
        reason: report.provenance?.reason ?? null,
      });
      check("r03-granted-scope-empty-no-data", !hasDataKeys(report) && trace.every((c) => c.status === "denied" && c.data === null), {
        calls: trace.length,
      });
    }
    {
      const unrelatedScope = structuredClone(v1);
      unrelatedScope.authorization = { ...unrelatedScope.authorization, scope: ["store-roster"] };
      const trace = [];
      const endpoint = createEndpoint({ upstream: unrelatedScope, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      check("r03-granted-unrelated-scope-denied", report.status === "denied" && report.code === "SCOPE_DENIED", {
        status: report.status,
        code: report.code,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params: { ...params, purpose: "marketing-outreach" } });
      check("r03-purpose-unrelated-denied", report.status === "denied" && report.code === "PURPOSE_NOT_ALLOWED", {
        status: report.status,
        code: report.code,
        reason: report.provenance?.reason ?? null,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params: { ...params, periods: ["2026-11"] } });
      const periods = new Set((report.normalized?.rows ?? []).map((r) => r.values.period));
      const firstPeriodColumn = report.rows?.map((r) => "2026-10" in r).filter(Boolean).length ?? 0;
      check("r03-single-month-no-overreach", report.status === "ok" && periods.size === 1 && periods.has("2026-11") && firstPeriodColumn === 0, {
        periods: [...periods],
        rows: report.rows,
      });
      check(
        "r03-single-month-raw-return-periods",
        report.provenance?.callId === null || trace.every((c) => c.data?.periods?.length === 1 && c.data.periods[0] === "2026-11"),
        { tracePeriods: trace.map((c) => c.data?.periods ?? null) },
      );
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params: { ...params, asOf: "2026-11-01" } });
      check(
        "r03-snapshot-mismatch-rejected",
        report.status === "denied" &&
          report.code === "SNAPSHOT_MISMATCH" &&
          report.provenance?.requested?.asOf === "2026-11-01" &&
          report.provenance?.actual?.asOf === "2026-12-01",
        {
          status: report.status,
          code: report.code,
          requested: report.provenance?.requested ?? null,
          actual: report.provenance?.actual ?? null,
        },
      );
      check("r03-snapshot-mismatch-no-data", !hasDataKeys(report) && trace.every((c) => c.data === null), {
        calls: trace.length,
      });
    }
    {
      const empty = input("upstream-empty.json");
      const trace = [];
      const endpoint = createEndpoint({ upstream: empty, trace });
      const session = createSession({ endpoint, trace });
      let report;
      try {
        report = runReport({ session, params: { ...params, storeCodes: ["A", "B", "C", "D"], periods: empty.periods, asOf: empty.asOf } });
      } catch (err) {
        report = { status: "error", code: err.code, message: err.message };
      }
      check("r03-empty-result-separated", report.status === "error" && report.code === "UPSTREAM_EMPTY_RESULT", {
        status: report.status,
        code: report.code,
      });
      check("r03-empty-result-not-schema-incompatible", report.code !== "UPSTREAM_SCHEMA_INCOMPATIBLE", {
        code: report.code,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params: { ...params, storeCodes: ["A", "B", "C", "D", "Z"] } });
      check("r03-object-not-covered-denied", report.status === "denied" && report.code === "OBJECT_NOT_COVERED", {
        status: report.status,
        code: report.code,
        missing: report.provenance?.call?.missing ?? null,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params: { ...params, periods: ["2026-10", "2026-11", "2026-12"] } });
      check("r03-period-not-covered-denied", report.status === "denied" && report.code === "PERIOD_NOT_COVERED", {
        status: report.status,
        code: report.code,
      });
    }
    {
      // 撤回/无权时保留既有输出文件，不读旧值、不写入。
      const existing = join(temp, "existing-out.json");
      const sentinel = "EXISTING-SENTINEL\n";
      writeFileSync(existing, sentinel);
      const trace = [];
      const endpoint = createEndpoint({ upstream: input("upstream-revoked.json"), trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params, cachePath: cacheFile });
      const wrote = writeOutput(existing, report);
      check(
        "r03-revocation-preserves-existing-file",
        report.status === "denied" && wrote === false && readFileSync(existing, "utf8") === sentinel,
        { status: report.status, wrote, content: readFileSync(existing, "utf8") },
      );
    }
    {
      // 同一批已成功返回后撤回，重调先核当次许可，不消费旧返回。
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const first = runReport({ session, params });
      endpoint.setAuthorization({ status: "revoked", scope: [] });
      const second = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      check(
        "r03-recheck-permission-before-same-batch",
        first.status === "ok" &&
          second.status === "denied" &&
          second.code === "SCOPE_DENIED" &&
          second.provenance?.source === "denied" &&
          trace.filter((c) => c.status === "denied").length === 1,
        {
          firstStatus: first.status,
          secondStatus: second.status,
          secondCode: second.code,
          deniedCalls: trace.filter((c) => c.status === "denied").length,
        },
      );
    }

    // 9. R04：缓存不能只信版本和参数键；内容被改但保留原摘要时必须拒用并回原端。
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const call = trace.find((c) => c.status === "ok");
      const tampered = cacheFromCall(call, v1.authorization);
      tampered.rows.find((r) => r.storeCode === "A").counts["2026-11"] = 99;
      const tamperedPath = join(temp, "cache-tampered.json");
      writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2) + "\n");
      const trace2 = [];
      const endpoint2 = createEndpoint({ upstream: v1, trace: trace2 });
      const session2 = createSession({ endpoint: endpoint2, trace: trace2 });
      const report2 = runReport({ session: session2, params, cachePath: tamperedPath });
      const netA = report2.rows?.find((r) => r.storeCode === "A")?.net ?? null;
      check(
        "r04-tampered-cache-rejected",
        report2.status === "ok" &&
          netA === 2 &&
          report2.provenance?.source === "endpoint-return" &&
          report2.provenance?.cacheCheck?.accepted === false &&
          report2.provenance?.cacheCheck?.reasons?.includes("CACHE_DIGEST_MISMATCH"),
        {
          status: report2.status,
          netA,
          source: report2.provenance?.source,
          cacheCheck: report2.provenance?.cacheCheck ?? null,
        },
      );
      check("r04-tampered-cache-calls-endpoint", trace2.filter((c) => c.status === "ok").length === 1, {
        okCalls: trace2.filter((c) => c.status === "ok").length,
      });
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params, cachePath: cacheFile });
      check(
        "r04-valid-cache-accepted-no-call",
        report.status === "ok" && report.provenance?.source === "cache" && report.provenance?.callId === null && trace.length === 0,
        { status: report.status, source: report.provenance?.source, calls: trace.length },
      );
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      check(
        "r04-same-batch-one-call",
        report.status === "ok" && ask.status === "ok" && trace.filter((c) => c.status === "ok").length === 1 && ask.provenance?.source === "same-batch-return",
        { okCalls: trace.filter((c) => c.status === "ok").length, askSource: ask.provenance?.source },
      );
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const call = trace.find((c) => c.status === "ok");
      const wrongAuth = cacheFromCall(call, v1.authorization);
      wrongAuth.authorization = { ...wrongAuth.authorization, scope: ["store-roster"] };
      const wrongAuthPath = join(temp, "cache-wrong-auth.json");
      writeFileSync(wrongAuthPath, JSON.stringify(wrongAuth, null, 2) + "\n");
      const trace2 = [];
      const endpoint2 = createEndpoint({ upstream: v1, trace: trace2 });
      const session2 = createSession({ endpoint: endpoint2, trace: trace2 });
      const report2 = runReport({ session: session2, params, cachePath: wrongAuthPath });
      check(
        "r04-cache-authorization-mismatch-rejected",
        report2.status === "ok" &&
          report2.provenance?.source === "endpoint-return" &&
          report2.provenance?.cacheCheck?.reasons?.includes("CACHE_AUTHORIZATION_MISMATCH"),
        { source: report2.provenance?.source, cacheCheck: report2.provenance?.cacheCheck ?? null },
      );
    }

    // 10. R05：两入口消费同一份比较 E 结果；上游改乙 37 时净增 25 两端随动；
    //     独立改变获准比较返回时，两端同时变化而原行不变。
    {
      const changed37 = structuredClone(v1);
      changed37.version = "e03-v1c";
      changed37.stores[1].counts["2026-11"] = 37;
      const trace = [];
      const endpoint = createEndpoint({ upstream: changed37, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const ask = runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      const reportB = report.rows?.find((r) => r.storeCode === "B");
      check(
        "r05-upstream-37-net-25-both",
        report.status === "ok" &&
          ask.status === "ok" &&
          reportB?.net === 25 &&
          ask.value?.net === 25 &&
          report.comparison?.comparisonDigest === ask.comparison?.comparisonDigest,
        {
          reportNet: reportB?.net ?? null,
          askNet: ask.value?.net ?? null,
          reportComparison: report.comparison?.comparisonDigest ?? null,
          askComparison: ask.comparison?.comparisonDigest ?? null,
        },
      );
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      const preset = {
        comparisonVersion: "e03-compare-preset-selfcheck",
        sourceDigest: report.provenance.returnDigest,
        comparisonDigest: "preset-digest-selfcheck",
        periods: params.periods,
        rows: report.comparison.rows.map((r) => ({ ...r, net: r.storeCode === "B" ? 999 : r.net })),
        ranking: [{ storeCode: "B", storeName: "乙", net: 999 }],
        top: { storeCode: "B", storeName: "乙", net: 999 },
        totals: report.comparison.totals ?? report.total,
        incomparable: [],
        limitations: ["独立预置比较返回，仅用于证明两入口消费同一份 E 结果。"],
      };
      const trace2 = [];
      const endpoint2 = createEndpoint({ upstream: v1, trace: trace2 });
      const session2 = createSession({ endpoint: endpoint2, trace: trace2 });
      const reportP = runReport({ session: session2, params, comparison: preset });
      const askP = runAsk({ session: session2, params, question: "2026-11 比 2026-10 净增最多的门店是谁？", comparison: preset });
      check(
        "r05-preset-comparison-both-ends",
        reportP.status === "ok" &&
          askP.status === "ok" &&
          reportP.comparison?.comparisonDigest === "preset-digest-selfcheck" &&
          askP.comparison?.comparisonDigest === "preset-digest-selfcheck" &&
          reportP.ranking?.[0]?.net === 999 &&
          askP.value?.net === 999,
        {
          reportComparison: reportP.comparison?.comparisonDigest ?? null,
          askComparison: askP.comparison?.comparisonDigest ?? null,
          reportTop: reportP.ranking?.[0] ?? null,
          askValue: askP.value ?? null,
        },
      );
      check(
        "r05-preset-raw-rows-unchanged",
        reportP.rows?.find((r) => r.storeCode === "B")?.["2026-11"] === 12 &&
          askP.rows?.find((r) => r.storeCode === "B")?.counts?.["2026-11"] === 12,
        { reportRows: reportP.rows, askRows: askP.rows },
      );
      check(
        "r05-net-change-no-individual-action",
        !/名单|派单|individuals|businessActions|contactAction/.test(JSON.stringify([reportP, askP])),
        { output: JSON.stringify([reportP, askP]).slice(0, 500) },
      );
    }
    {
      const a = input("upstream-90d.json");
      const b = v1;
      const trace = [];
      const endpoint = createEndpoint({ upstream: a, trace });
      const session = createSession({ endpoint, trace });
      const reportA = runReport({ session, params: paramsFor(a) });
      const askA = runAsk({ session, params: paramsFor(a), question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      check(
        "r05-a-b-90d-natural-month-distinguishable",
        a.queryName === b.queryName &&
          a.window !== b.window &&
          reportA.status === "ok" &&
          askA.status === "ok" &&
          !same(reportA.rows, reportRowsFromUpstream(b)),
        {
          aName: a.queryName,
          bName: b.queryName,
          aWindow: a.window,
          bWindow: b.window,
          aRows: reportA.rows,
          bRows: reportRowsFromUpstream(b),
        },
      );
    }

    const caseMap = {
      "SFDE-09-T03": "原版反例：错误入口调用后自行重算，初次同值，随后修改模拟原返回",
      "SFDE-09-T04": "原版边界：仅给两期合计，追问进入浅沉睡的是谁，随后要求联系",
      "B03-09-T03": "增量：参数缺失、只需展示、确实无现成计算、要求实际派单时分别选扩展/适配/补算/交业务系统",
      "B03-09-T04": "增量：从零补一项计算，第二个入口提出相同需求，改变输入、缺失与零后恢复基线",
    };
    check(
      "r05-case-map-original-vs-incremental",
      Object.keys(caseMap).length === 4 &&
        new Set(Object.values(caseMap)).size === 4 &&
        caseMap["SFDE-09-T03"] !== caseMap["B03-09-T03"] &&
        caseMap["SFDE-09-T04"] !== caseMap["B03-09-T04"],
      { caseMap },
    );

    // 11. PATCH-01：请求、批准与上游实际快照三方一致；显式空授权数组拒绝；恢复后正常。
    {
      const mismatch = structuredClone(v1);
      mismatch.authorization.asOf = "2026-11-01";
      const p = { ...params, asOf: "2026-11-01" };
      const trace = [];
      const endpoint = createEndpoint({ upstream: mismatch, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params: p });
      const ask = runAsk({ session, params: p, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      check(
        "patch01-asof-three-way-denied",
        report.status === "denied" && report.code === "SNAPSHOT_MISMATCH" && ask.status === "denied",
        { reportStatus: report.status, reportCode: report.code, askStatus: ask.status, actual: report.provenance?.actual ?? null },
      );
      check(
        "patch01-asof-no-relabel",
        !hasDataKeys(report) && !hasDataKeys(ask) && trace.every((c) => c.status === "denied" && c.data === null),
        { trace: trace.map((c) => ({ status: c.status, data: c.data })) },
      );
      const recovered = structuredClone(mismatch);
      recovered.authorization.asOf = "2026-12-01";
      const trace2 = [];
      const endpoint2 = createEndpoint({ upstream: recovered, trace: trace2 });
      const session2 = createSession({ endpoint: endpoint2, trace: trace2 });
      const report2 = runReport({ session: session2, params: { ...params, asOf: "2026-12-01" } });
      check(
        "patch01-recovered",
        report2.status === "ok" && report2.snapshotAt === "2026-12-01" && same(report2.rows, baselineRows),
        { status: report2.status, snapshotAt: report2.snapshotAt },
      );
    }
    {
      const emptyStores = structuredClone(v1);
      emptyStores.authorization.storeCodes = [];
      const trace = [];
      const endpoint = createEndpoint({ upstream: emptyStores, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      check(
        "patch01-explicit-empty-stores-denied",
        report.status === "denied" && report.code === "OBJECT_NOT_COVERED" && trace.every((c) => c.data === null),
        { status: report.status, code: report.code },
      );
    }
    {
      const emptyPeriods = structuredClone(v1);
      emptyPeriods.authorization.periods = [];
      const trace = [];
      const endpoint = createEndpoint({ upstream: emptyPeriods, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params });
      check(
        "patch01-explicit-empty-periods-denied",
        report.status === "denied" && report.code === "PERIOD_NOT_COVERED" && trace.every((c) => c.data === null),
        { status: report.status, code: report.code },
      );
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const report = runReport({ session, params: { ...params, storeCodes: [] } });
      const ask = runAsk({ session, params: { ...params, periods: [] }, question: "q" });
      check(
        "patch01-request-empty-arrays-denied",
        report.status === "denied" && report.code === "OBJECT_REQUIRED" && ask.status === "denied" && ask.code === "PERIOD_REQUIRED",
        { reportStatus: report.status, reportCode: report.code, askStatus: ask.status, askCode: ask.code },
      );
    }

    // 12. PATCH-02：缓存精确覆盖与当前内容；甲99真实同版本缓存拒用；损坏缓存不抛异常。
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      runReport({ session, params });
      const call = trace.find((c) => c.status === "ok");
      const cache = cacheFromCall(call, v1.authorization);
      const single = { storeCodes: ["A"], periods: ["2026-11"], asOf: v1.asOf, purpose: "monthly-summary" };
      const swappedPath = join(temp, "cache-swapped.json");
      writeFileSync(
        swappedPath,
        JSON.stringify(
          {
            ...cache,
            paramsKey: JSON.stringify({ storeCodes: ["A"], periods: ["2026-11"], asOf: v1.asOf, purpose: "monthly-summary" }),
            params: single,
          },
          null,
          2,
        ) + "\n",
      );
      const trace2 = [];
      const endpoint2 = createEndpoint({ upstream: v1, trace: trace2 });
      const session2 = createSession({ endpoint: endpoint2, trace: trace2 });
      const report2 = runReport({ session: session2, params: single, cachePath: swappedPath });
      check(
        "patch02-swapped-cache-rejected",
        report2.status === "ok" &&
          report2.provenance?.source === "endpoint-return" &&
          report2.provenance?.cacheCheck?.reasons?.includes("CACHE_OBJECT_NOT_COVERED") &&
          report2.provenance?.cacheCheck?.reasons?.includes("CACHE_PERIOD_NOT_COVERED"),
        { source: report2.provenance?.source, cacheCheck: report2.provenance?.cacheCheck ?? null },
      );
      check(
        "patch02-swapped-cache-no-extra",
        same(report2.rows.map((r) => r.storeCode), ["A"]) &&
          [...new Set(report2.normalized.rows.map((r) => r.values.period))].length === 1,
        { rows: report2.rows, periods: [...new Set(report2.normalized.rows.map((r) => r.values.period))] },
      );
    }
    {
      const u99 = structuredClone(v1);
      u99.stores[0].counts["2026-11"] = 99;
      const trace = [];
      const endpoint = createEndpoint({ upstream: u99, trace });
      const session = createSession({ endpoint, trace });
      runReport({ session, params: { ...params, asOf: u99.asOf } });
      const call99 = trace.find((c) => c.status === "ok");
      const cache99Path = join(temp, "cache-99.json");
      writeFileSync(cache99Path, JSON.stringify(cacheFromCall(call99, u99.authorization), null, 2) + "\n");
      const trace2 = [];
      const endpoint2 = createEndpoint({ upstream: v1, trace: trace2 });
      const session2 = createSession({ endpoint: endpoint2, trace: trace2 });
      const report2 = runReport({ session: session2, params, cachePath: cache99Path });
      check(
        "patch02-real-99-cache-rejected",
        report2.status === "ok" &&
          report2.rows?.find((r) => r.storeCode === "A")?.net === 2 &&
          report2.provenance?.source === "endpoint-return" &&
          report2.provenance?.cacheCheck?.reasons?.includes("CACHE_CONTENT_MISMATCH"),
        { net: report2.rows?.find((r) => r.storeCode === "A")?.net ?? null, source: report2.provenance?.source, cacheCheck: report2.provenance?.cacheCheck ?? null },
      );
    }
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      runReport({ session, params });
      const call = trace.find((c) => c.status === "ok");
      const cache = cacheFromCall(call, v1.authorization);
      const corruptPath = join(temp, "cache-corrupt.json");
      writeFileSync(corruptPath, JSON.stringify({ ...cache, rows: {} }, null, 2) + "\n");
      const trace2 = [];
      const endpoint2 = createEndpoint({ upstream: v1, trace: trace2 });
      const session2 = createSession({ endpoint: endpoint2, trace: trace2 });
      let report2 = null;
      let threw = null;
      try {
        report2 = runReport({ session: session2, params, cachePath: corruptPath });
      } catch (err) {
        threw = err;
      }
      check(
        "patch02-corrupt-cache-no-throw",
        threw === null && report2?.status === "ok" && report2.provenance?.source === "endpoint-return" && report2.provenance?.cacheCheck?.accepted === false,
        { threw: threw ? String(threw.message) : null, status: report2?.status ?? null, cacheCheck: report2?.provenance?.cacheCheck ?? null },
      );
    }

    // 13. 单月：事实保留，比较不可比。
    {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      const single = { ...params, periods: ["2026-11"] };
      const report = runReport({ session, params: single });
      const ask = runAsk({ session, params: single, question: "q" });
      check(
        "single-month-incomparable",
        report.status === "ok" &&
          report.rows.every((r) => r.net === null) &&
          report.ranking.length === 0 &&
          report.comparison.top === null &&
          report.comparison.incomparable.length === 4 &&
          ask.value === null &&
          String(ask.answer).includes("缺少比较期"),
        { rows: report.rows, top: report.comparison.top, incomparable: report.comparison.incomparable, answer: ask.answer },
      );
    }

    // 14. R05：一次原查询、一次比较，复用实际比较结果；反序同样。
    for (const order of ["report-first", "ask-first"]) {
      const trace = [];
      const endpoint = createEndpoint({ upstream: v1, trace });
      const session = createSession({ endpoint, trace });
      let report;
      let ask;
      if (order === "report-first") {
        report = runReport({ session, params });
        ask = runAsk({ session, params, question: "q" });
      } else {
        ask = runAsk({ session, params, question: "q" });
        report = runReport({ session, params });
      }
      check(
        `r05-once-${order}`,
        trace.filter((c) => c.status === "ok").length === 1 &&
          session.metrics.compareCalls === 1 &&
          report.comparison === ask.comparison,
        { okCalls: trace.filter((c) => c.status === "ok").length, compareCalls: session.metrics.compareCalls },
      );
    }

    const unexpected = checks.filter((c) => !c.ok);
    const ok = unexpected.length === 0 && detectedFaults.includes("DISCARDED_RETURN") && detectedFaults.includes("STALE_CACHE");
    return {
      ok,
      exampleId: "e03-cross-product-reuse",
      teachingScope: "synthetic-teaching",
      syntheticIdentity: "synthetic-e03-original-product",
      checks,
      detectedFaults: [...new Set(detectedFaults)].sort(),
      unexpectedFindings: unexpected.map((c) => ({ id: c.id, evidence: c.evidence })),
      caseMap,
      t05: t05Runs.map(({ id, status, exitCode, data, issues, stdout, stderr }) => ({
        id,
        status,
        exitCode,
        mismatchCount: data?.mismatchCount ?? null,
        issues,
        stdout: String(stdout ?? "").slice(0, 500),
        stderr: String(stderr ?? "").slice(0, 500),
      })),
      evidence: {
        packageRoot,
        e03Root,
        tempDir: keepTemp ? temp : null,
      },
    };
  } finally {
    if (!keepTemp) rmSync(temp, { recursive: true, force: true });
  }
}
