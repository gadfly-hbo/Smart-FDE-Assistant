// B03-2G-1（09B-1）验收侧 · 问答入口。只消费共享会话的同一份计算返回，只组织展示文字；不重算、不读预期。
import { attachConsumptionReceipt } from "./session.mjs";
export function formatRow(row) {
  const net = row.netState === "observed" ? `净额 ${row.netMinor} 分${row.netMinor === 0 ? "（已核零）" : ""}` : "净额缺失（无已核事件，不是已核零）";
  let display;
  if (row.returnDisplayState === "observed") display = `退货展示 ${row.returnDisplayMinor} 分${row.returnDisplayMinor === 0 ? "（已核零）" : ""}`;
  else if (row.returnDisplayState === "incomplete") display = "退货展示限制：完整性待核（留空，不以局部值冒充完整）";
  else display = "无退货展示（留空，非缺失）";
  return `${row.store}店 ${row.date}：${net}，${display}`;
}
export function formatAnswer(result) {
  return [
    `按规则 ${result.ruleVersion}（净额按 ${result.netBasis}，退货展示按 ${result.returnBasis}），单位 ${result.unit}（分），币种 ${result.currency}，事实版本 ${result.factVersion}。`,
    ...result.rows.map(formatRow),
    ...(result.limitations.length ? [`限制：${result.limitations.map((item) => `${item.code}（${item.message}）`).join("；")}`] : []),
  ].join("\n");
}
export function runAsk({ session, facts, rule, request, authorization, question }) {
  const consumed = session.consume({ facts, rule, request, authorization, consumer: "ask" });
  const base = {
    kind: "ask",
    status: consumed.status,
    code: consumed.code ?? null,
    message: consumed.message ?? null,
    teachingScope: "synthetic-acceptance-sample",
    question: question ?? null,
    callId: consumed.callId,
    computeDigest: consumed.computeDigest,
  };
  if (consumed.status !== "ok" && consumed.status !== "limited") {
    return { ...base, answer: null, rows: null };
  }
  const { result } = consumed;
  const answer = formatAnswer(result);
  const output = {
    ...base,
    answer,
    rows: structuredClone(result.rows),
    sharedRows: structuredClone(result.rows),
    limitations: structuredClone(result.limitations),
  };
  return attachConsumptionReceipt(output, consumed);
}
