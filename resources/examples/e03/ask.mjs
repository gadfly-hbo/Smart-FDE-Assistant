// E03 隔离教学：问答入口。消费共享比较 E 的结果，只做展示层组织，不自行重算差值与排名。
import { consumeComparison, ConsumptionError } from "./consumer.mjs";

export function runAsk({ session, params, question, ...opts }) {
  let res;
  try {
    res = consumeComparison(session, params, { ...opts, consumer: "ask" });
  } catch (err) {
    if (err instanceof ConsumptionError) {
      return {
        kind: "ask",
        status: "error",
        code: err.code,
        message: err.message,
        teachingScope: "synthetic-teaching",
        provenance: null,
        answer: null,
      };
    }
    throw err;
  }
  if (res.status !== "ok") {
    return {
      kind: "ask",
      status: res.status,
      code: res.code,
      teachingScope: "synthetic-teaching",
      provenance: res.provenance,
      answer: null,
    };
  }
  const comparison = res.comparison;
  const top = comparison.top;
  const firstPeriod = comparison.periods[0];
  const lastPeriod = comparison.periods[comparison.periods.length - 1];
  const singlePeriod = comparison.periods.length < 2;
  return {
    kind: "ask",
    status: "ok",
    teachingScope: "synthetic-teaching",
    question,
    answer: singlePeriod
      ? `只有一个期间（${firstPeriod}），缺少比较期，不可比较。`
      : top
        ? `${top.storeName}，净增 ${top.net} 人（${firstPeriod} 到 ${lastPeriod}）。`
        : "没有可比门店。",
    value: top ? { storeCode: top.storeCode, storeName: top.storeName, net: top.net } : null,
    snapshotAt: res.provenance.asOf,
    rows: res.rows.map((r) => ({
      storeCode: r.storeCode,
      storeName: r.storeName,
      counts: r.counts,
    })),
    provenance: res.provenance,
    comparison,
  };
}
