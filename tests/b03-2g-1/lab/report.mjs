// B03-2G-1（09B-1）验收侧 · 报告入口。只消费共享会话的同一份计算返回，用包内 10A 最小展示渲染；不重算、不读预期。
// 不修改公共 10A 渲染器：通过 normalized 的文本列与非 missing 状态标签让 10A 自身在可见 HTML 中区分各状态与限制。
import { UNIT } from "./compute.mjs";
import { attachConsumptionReceipt } from "./session.mjs";
export function normalizeForRender(result) {
  const columns = [
    { name: "store", type: "string", unit: null, nullable: false, key: true, semantic: "门店" },
    { name: "date", type: "string", unit: null, nullable: false, key: true, semantic: "当地日" },
    { name: "netMinor", type: "integer", unit: "分", nullable: true, key: false, semantic: "净额（带符号，分；缺失显示缺失，已核零为0）" },
    { name: "returnDisplayMinor", type: "integer", unit: "分", nullable: true, key: false, semantic: "退货展示（绝对值，分；无退货留空或限制留空显示文字）" },
    { name: "ruleVersion", type: "string", unit: null, nullable: false, key: false, semantic: "规则版本" },
    { name: "stateNote", type: "string", unit: null, nullable: false, key: false, semantic: "状态与限制说明" },
  ];
  const rows = [];
  const excluded = [];
  const eligibleRowIndexes = [];
  result.rows.forEach((row, index) => {
    const rowIndex = index + 1;
    const netMissing = row.netState === "missing";
    const netLabel = netMissing ? "净额缺失（无已核事件，不是已核零）" : row.netMinor === 0 ? "净额已核零" : "净额已核";
    const returnLabel =
      row.returnDisplayState === "observed"
        ? row.returnDisplayMinor === 0
          ? "退货已核零"
          : "退货展示已核"
        : row.returnDisplayState === "empty"
          ? "无退货留空（非缺失）"
          : "限制：退货展示完整性待核（留空）";
    const returnValue =
      row.returnDisplayState === "observed"
        ? row.returnDisplayMinor
        : row.returnDisplayState === "empty"
          ? "留空（无退货）"
          : "限制：展示留空（完整性待核）";
    const rowLimitCodes = [...new Set(result.limitations.filter((l) => !l.store || l.store === row.store).map((l) => l.code))];
    const limitLabel = rowLimitCodes.length ? `限制：${rowLimitCodes.join("、")}` : "";
    const stateNote = [netLabel, returnLabel, limitLabel].filter(Boolean).join("；");
    rows.push({
      rowIndex,
      key: { store: row.store, date: row.date },
      values: {
        store: row.store,
        date: row.date,
        netMinor: row.netMinor,
        returnDisplayMinor: returnValue,
        ruleVersion: result.ruleVersion,
        stateNote,
      },
      states: {
        store: "observed",
        date: "observed",
        netMinor: netMissing ? "missing" : "observed",
        returnDisplayMinor: row.returnDisplayState,
        ruleVersion: "observed",
        stateNote: "observed",
      },
    });
    // 计入规则唯一：净额已核且退货展示非 incomplete 才计入；empty（无退货留空）是已知业务状态，计入可比范围。
    if (netMissing || row.returnDisplayState === "incomplete") {
      const reasons = [];
      if (netMissing) reasons.push("净额缺失（无已核事件，非已核零）：不计入可比范围");
      if (row.returnDisplayState === "incomplete") reasons.push("退货展示受限待核（留空，不以局部值冒充完整）：不计入可比范围");
      excluded.push({ rowIndex, reasons });
    } else {
      eligibleRowIndexes.push(rowIndex);
    }
  });
  const statusText = result.status === "limited" ? "受限（limited）" : result.status;
  return {
    schemaVersion: 1,
    status: result.status,
    scope: `synthetic-c1-daily-net:${result.scope}/${result.batch}｜规则版本：${result.ruleVersion}｜状态：${statusText}`,
    periods: [...result.dates],
    sourceRefs: [`synthetic:${result.factVersion}`, `synthetic-rule:${result.ruleVersion}`],
    snapshotAt: null,
    columns,
    rows,
    eligibleCount: eligibleRowIndexes.length,
    eligibleRowIndexes,
    excluded,
    computeBasis: {
      computeVersion: result.computeVersion,
      computeDigest: result.computeDigest,
      factVersion: result.factVersion,
      ruleVersion: result.ruleVersion,
      unit: result.unit,
      currency: result.currency,
      netBasis: result.netBasis,
      returnBasis: result.returnBasis,
    },
    issues: [],
    limitations: [
      "B03-2G-1 验收侧合成小样：金额单位为分，不是企业口径；缺失、留空、已核零与限制分别显示。",
      ...result.limitations.map((item) => `${item.code}：${item.message}`),
    ],
  };
}
export function runReport({ session, facts, rule, request, authorization, render }) {
  const consumed = session.consume({ facts, rule, request, authorization, consumer: "report" });
  const base = {
    kind: "report",
    status: consumed.status,
    code: consumed.code ?? null,
    message: consumed.message ?? null,
    teachingScope: "synthetic-acceptance-sample",
    callId: consumed.callId,
    computeDigest: consumed.computeDigest,
  };
  if (consumed.status !== "ok" && consumed.status !== "limited") {
    return { ...base, rows: null, normalized: null, html: null };
  }
  const { result } = consumed;
  const normalized = normalizeForRender(result);
  const html = typeof render === "function" ? render(normalized) : null;
  const output = {
    ...base,
    unit: UNIT,
    currency: result.currency,
    factVersion: result.factVersion,
    ruleVersion: result.ruleVersion,
    returnBasis: result.returnBasis,
    rows: structuredClone(result.rows),
    sharedRows: structuredClone(result.rows),
    limitations: structuredClone(result.limitations),
    normalized,
    html,
  };
  return attachConsumptionReceipt(output, consumed);
}
