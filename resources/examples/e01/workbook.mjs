// E01 隔离教学：工作簿输出。复用 10A 最小展示渲染与最小 XLSX 读写，不自行写另一套表格算法。
const renderUrl = new URL("../../../tools/lib/result/render.mjs", import.meta.url);
const xlsxUrl = new URL("../../../tools/lib/result/xlsx.mjs", import.meta.url);
let renderReportHtml;
let buildXlsxBuffer;
let parseXlsxRows;
try {
  ({ renderReportHtml } = await import(renderUrl.href));
  ({ buildXlsxBuffer, parseXlsxRows } = await import(xlsxUrl.href));
} catch (err) {
  throw new Error(`PUBLIC_DEPENDENCY_MISSING: 10A render/xlsx (${err.message})`);
}

const LABELS = {
  "prior-month": "归上月",
  new: "纯新",
  "before-baseline": "起点前",
  pending: "待核",
  conflict: "首单冲突待核",
};

export function workbookMatrix(attribution) {
  const rows = attribution.rows ?? [];
  const matrix = [["memberId", "group", "priorMonth", "sharePercent"]];
  for (const r of rows) {
    // 10A parseXlsxRows 对自闭合空单元格的正则处理有局限：写入非空占位 "-", 读回时再还原为 null。
    matrix.push([r.memberId, r.group, r.priorMonth ?? "-", r.sharePercent]);
  }
  return matrix;
}

export function buildWorkbook(input, attribution, extra = {}) {
  if (attribution.status !== "ok") {
    return { status: attribution.status, xlsx: null, html: null, normalized: null };
  }
  const labels = {
    "prior-month": "归上月（附最近活跃月）",
    new: "纯新",
    "before-baseline": "起点前",
    pending: "待核",
    conflict: "首单冲突待核",
    ...extra.labels,
  };
  const columns = [
    { name: "memberId", type: "string", unit: null, nullable: false, key: true, semantic: "会员标识（原始字符串）" },
    { name: "group", type: "string", unit: null, nullable: false, key: false, semantic: `分组：${Object.values(labels).join("/")}` },
    { name: "priorMonth", type: "string", unit: null, nullable: true, key: false, semantic: "最近历史活跃月" },
    { name: "sharePercent", type: "number", unit: "%", nullable: false, key: false, semantic: "占分母比例" },
  ];
  const normalized = {
    schemaVersion: 1,
    title: `E01 十一月归属（合成教学，分母 ${attribution.denominator}）`,
    scope: `synthetic-e01:${input.datasetId}`,
    periods: [input.analysisMonth],
    sourceRefs: [`synthetic:${input.datasetId}`],
    snapshotAt: null,
    columns,
    rows: attribution.rows.map((r, i) => ({
      rowIndex: i + 1,
      key: { memberId: r.memberId },
      values: {
        memberId: r.memberId,
        group: `${r.group}（${LABELS[r.group] ?? r.group}）`,
        priorMonth: r.priorMonth,
        sharePercent: r.sharePercent,
      },
      states: {
        memberId: "observed",
        group: "observed",
        priorMonth: r.priorMonth === null ? "missing" : "observed",
        sharePercent: "observed",
      },
    })),
    comparisonBasis: { basisVersion: input.datasetId, comparisonVersion: "e01-workbook-v1" },
    eligibleCount: attribution.rows.length,
    excluded: (attribution.anomalies ?? []).map((a, i) => ({ rowIndex: i + 1, reasons: [`异常保留：${a.memberId} ${a.reason}`] })),
    incomparable: [],
    issues: (attribution.anomalies ?? []).map((a) => ({ code: a.reason, message: `${a.memberId} 待核，未并入其他组` })),
    limitations: [
      "E01 隔离教学：合成会员月事实，不是企业真实结果。",
      "分母含待核项时已标注；待核未并入其他分组。",
      "同月多店只保留门店依据，不替业务裁归属。",
    ],
  };
  return {
    status: "ok",
    matrix: workbookMatrix(attribution),
    xlsx: buildXlsxBuffer(workbookMatrix(attribution), "e01-november"),
    html: renderReportHtml(normalized),
    normalized,
  };
}

/** 读回 XLSX 工作簿并转为 T05 可比较的对象行。 */
export function readWorkbookRows(xlsx) {
  const matrix = parseXlsxRows(xlsx);
  if (matrix.length === 0) return [];
  const header = matrix[0];
  return matrix.slice(1).map((cells) => {
    const out = {};
    for (let i = 0; i < header.length; i += 1) {
      const key = header[i];
      const raw = cells[i] ?? "";
      if (key === "sharePercent") out[key] = Number(raw);
      else if (key === "priorMonth") out[key] = raw === "-" || raw === "" ? null : raw;
      else out[key] = raw;
    }
    return out;
  });
}
