// E03 隔离教学：报告入口。消费共享比较 E 的结果，用 10A 最小展示渲染，不自行重算差值与排名。
import { consumeComparison, ConsumptionError } from "./consumer.mjs";

const rendererUrl = new URL("../../../tools/lib/result/render.mjs", import.meta.url);
let renderReportHtml;
try {
  ({ renderReportHtml } = await import(rendererUrl.href));
} catch (err) {
  throw new Error(`PUBLIC_DEPENDENCY_MISSING: tools/lib/result/render.mjs (${err.message})`);
}

function reportRows(comparisonRows, periods) {
  return comparisonRows.map((r) => {
    const counts = Object.fromEntries(periods.map((p) => [p, r.counts?.[p] ?? null]));
    return {
      storeCode: r.storeCode,
      storeName: r.storeName,
      ...counts,
      net: r.comparable ? r.net : null,
    };
  });
}

function normalized(report, periods, upstreamVersion, asOf, comparison) {
  const columns = [
    { name: "storeCode", type: "string", unit: null, nullable: false, key: true, semantic: "门店标识" },
    { name: "period", type: "string", unit: null, nullable: false, key: true, semantic: "月份" },
    { name: "count", type: "number", unit: "人", nullable: true, key: false, semantic: "人数" },
  ];
  const rows = [];
  const excluded = [];
  let rowIndex = 0;
  for (const r of report.rows) {
    for (const p of periods) {
      rowIndex += 1;
      const value = r[p];
      const missing = value === null || value === undefined;
      const row = {
        rowIndex,
        key: { storeCode: r.storeCode, period: p },
        values: { storeCode: r.storeCode, period: p, count: missing ? null : value },
        states: { storeCode: "observed", period: "observed", count: missing ? "missing" : "observed" },
      };
      rows.push(row);
      if (missing) excluded.push({ rowIndex, reasons: ["缺失，不是已核零"] });
    }
  }
  return {
    schemaVersion: 1,
    scope: "synthetic-e03-store-month",
    periods,
    sourceRefs: [`synthetic:${upstreamVersion}`],
    snapshotAt: asOf,
    columns,
    rows,
    comparisonBasis: {
      basisVersion: upstreamVersion,
      comparisonVersion: comparison.comparisonVersion,
      comparisonDigest: comparison.comparisonDigest,
    },
    eligibleCount: rows.filter((r) => r.states.count === "observed").length,
    excluded,
    incomparable: comparison.incomparable,
    issues: [],
    limitations: [
      "E03 隔离教学：合成门店月度汇总，不是企业真实结果；缺失与已核零分开。",
      ...comparison.limitations,
    ],
  };
}

export function runReport({ session, params, ...opts }) {
  let res;
  try {
    res = consumeComparison(session, params, { ...opts, consumer: "report" });
  } catch (err) {
    if (err instanceof ConsumptionError) {
      return {
        kind: "report",
        status: "error",
        code: err.code,
        message: err.message,
        teachingScope: "synthetic-teaching",
        provenance: null,
        rows: null,
      };
    }
    throw err;
  }
  if (res.status !== "ok") {
    return {
      kind: "report",
      status: res.status,
      code: res.code,
      teachingScope: "synthetic-teaching",
      provenance: res.provenance,
      rows: null,
    };
  }
  const comparison = res.comparison;
  const rows = reportRows(comparison.rows, comparison.periods);
  // 快照时点取实际消费到的原返回，不用请求值改标。
  const normalizedResult = normalized({ rows }, comparison.periods, res.provenance.upstreamVersion, res.provenance.asOf, comparison);
  return {
    kind: "report",
    status: "ok",
    teachingScope: "synthetic-teaching",
    provenance: res.provenance,
    snapshotAt: res.provenance.asOf,
    rows,
    total: comparison.totals,
    ranking: comparison.ranking,
    comparison,
    normalized: normalizedResult,
    html: renderReportHtml(normalizedResult),
  };
}
