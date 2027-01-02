// E03 隔离教学：两期比较 E（唯一维护实现）。只做“两期状态相减得净变化”和排序，
// 不重建 E02 的分层，不推断个体流入/流出，也不产生联系或派单动作。
import { createHash } from "node:crypto";

export const COMPARISON_VERSION = "e03-compare-v1";

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

/**
 * 比较 E：输入共享适配后的门店行和期间，输出净变化、可比状态、排名、合计与不可比清单。
 * 两个入口必须消费同一份结果；comparisonDigest 用于证明两端拿到的是同一份 E 返回。
 */
export function compareStores(rows, periods) {
  if (!Array.isArray(rows)) throw new TypeError("compareStores: rows must be an array");
  if (!Array.isArray(periods) || periods.length === 0) throw new TypeError("compareStores: periods must be a non-empty array");
  const uniquePeriods = [...new Set(periods)];
  const hasComparisonPeriod = uniquePeriods.length >= 2;

  const comparisonRows = rows.map((row) => {
    const counts = Object.fromEntries(uniquePeriods.map((period) => [period, row.counts?.[period] ?? null]));
    const first = counts[uniquePeriods[0]];
    const last = counts[uniquePeriods[uniquePeriods.length - 1]];
    // 单月只有事实，没有比较期：不得自己对自己相减得到净增 0、排名或虚构结果。
    const comparable = hasComparisonPeriod && first !== null && last !== null;
    const missing = uniquePeriods.filter((period) => counts[period] === null);
    return {
      storeCode: row.storeCode,
      storeName: row.storeName,
      counts,
      first,
      last,
      net: comparable ? last - first : null,
      comparable,
      missing,
      reason: hasComparisonPeriod ? (comparable ? null : "缺失比较期内的已核值") : "缺少比较期，不可比较",
    };
  });

  const ranking = comparisonRows
    .filter((row) => row.comparable)
    .map((row) => ({ storeCode: row.storeCode, storeName: row.storeName, net: row.net }))
    .sort((a, b) => b.net - a.net || a.storeCode.localeCompare(b.storeCode));

  const totals = {};
  for (const period of uniquePeriods) {
    const values = comparisonRows.map((row) => row.counts[period]).filter((value) => value !== null);
    totals[period] = values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0);
  }

  const incomparable = comparisonRows
    .filter((row) => !row.comparable)
    .map((row) => ({
      storeCode: row.storeCode,
      storeName: row.storeName,
      missing: row.missing,
      reason: row.reason,
    }));

  const result = {
    comparisonVersion: COMPARISON_VERSION,
    periods: [...uniquePeriods],
    rows: comparisonRows,
    ranking,
    top: ranking[0] ?? null,
    totals,
    incomparable,
    limitations: [
      "净变化只说明两期状态差，不能推断个体流入、流出或联系动作。",
      "缺失不是已核零；不可比门店不参与排名。",
      "本比较 E 只做两期净变化与排序，不重建 E02 的分层逻辑。",
      ...(hasComparisonPeriod ? [] : ["只有一个期间，缺少比较期，不能计算净增、排名或虚构结果。"]),
    ],
  };
  result.comparisonDigest = sha256Hex(JSON.stringify(canonical(result)));
  return result;
}

/**
 * 独立预置的比较响应：允许测试或验收侧提供一份“获准比较返回”。
 * 调用方仍须核对其 sourceDigest 与本次实际原返回摘要一致，防止拿另一批结果的比较冒充。
 */
export function validatePresetComparison(preset, actualReturnDigest) {
  if (!preset || typeof preset !== "object" || Array.isArray(preset)) {
    throw new TypeError("preset comparison must be an object");
  }
  if (preset.sourceDigest !== actualReturnDigest) {
    throw new Error(
      `COMPARISON_SOURCE_MISMATCH: expected ${actualReturnDigest}, got ${String(preset.sourceDigest)}`,
    );
  }
  if (typeof preset.comparisonVersion !== "string" || preset.comparisonVersion.length === 0) {
    throw new TypeError("preset comparison requires comparisonVersion");
  }
  if (typeof preset.comparisonDigest !== "string" || preset.comparisonDigest.length === 0) {
    throw new TypeError("preset comparison requires comparisonDigest");
  }
  if (!Array.isArray(preset.rows) || !Array.isArray(preset.ranking)) {
    throw new TypeError("preset comparison requires rows and ranking arrays");
  }
  return preset;
}
