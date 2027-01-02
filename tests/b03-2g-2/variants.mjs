// B03-2G-2（09B-2）验收侧测试变体构造器（仅供测试与 CLI 测试输入，不参与运行实现，不随包分发）。
// 从 08B 公开合成原料 raw-c1.json 出发派生：+15 接续、缺原单、窗口外跨日退货、无关门店/无关日期增量。
// 不改 08B 夹具文件，不带预期数值；预期见 expected/expected-cases.json。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const RAW_C1_PATH = join(here, "../b03-2b/fixtures/c1/raw-c1.json");

function baseRaw() {
  return JSON.parse(readFileSync(RAW_C1_PATH, "utf8"));
}

const BUILDERS = {
  // 接续变体：甲 2 月 1 日新增独立销售事件 +15 元（1500 分），不带冲突、零退货等其他变化。
  "plus15": (raw) => ({
    ...raw,
    factVersion: "f3",
    sourceNote: "接续变体：在已核基线上新增甲 2 月 1 日独立销售事件 f（+1500 分）；事实版本 f3，与规则版本独立。",
    rows: [
      ...raw.rows,
      { id: "f", revision: "1", store: "甲", date: "2026-02-01", type: "sale", amountMinor: 1500, originalSaleDate: null, package: "补包", lineNo: 7 },
    ],
  }),
  // 缺原单变体：抽掉 d 的可靠原单关联，其余不变；净额仍可算，退货展示完整性待核。
  "missing-link": (raw) => ({
    ...raw,
    factVersion: "f4",
    sourceNote: "缺原单变体：d 的原销售日尚未核实（null）；来源与增量性质已确认。",
    rows: raw.rows.map((row) => (row.id === "d" ? { ...row, originalSaleDate: null } : row)),
  }),
  // 窗口外变体：g 为 2 月 2 日发生的退货（原销售日 1 月 31 日），超出规则生效闭区间，08C 应行级停止，不得归集进 1 月 31 日展示。
  "out-of-window": (raw) => ({
    ...raw,
    factVersion: "f5",
    sourceNote: "窗口外变体：g 在 2 月 2 日关账后发生，原销售日 1 月 31 日；不在本次两日管理视图内。",
    rows: [
      ...raw.rows,
      { id: "g", revision: "1", store: "甲", date: "2026-02-02", type: "return", amountMinor: -700, originalSaleDate: "2026-01-31", package: "补包", lineNo: 7 },
    ],
  }),
  // 无关门店增量：请求只含甲时，乙的新增事件不得进入投影、摘要或可见结果（事实版本保持 f1 以便摘要可比）。
  "extra-yi": (raw) => ({
    ...raw,
    rows: [...raw.rows, { id: "yi-extra", revision: "1", store: "乙", date: "2026-01-31", type: "sale", amountMinor: 999, originalSaleDate: null, package: "补包", lineNo: 7 }],
  }),
  // 无关日期增量：请求只含 1 月 31 日时，2 月 1 日的新增销售不得进入投影、摘要或可见结果。
  "extra-0201": (raw) => ({
    ...raw,
    rows: [...raw.rows, { id: "extra-0201", revision: "1", store: "甲", date: "2026-02-01", type: "sale", amountMinor: 777, originalSaleDate: null, package: "补包", lineNo: 7 }],
  }),
};

export function rawVariant(name) {
  const builder = BUILDERS[name];
  if (!builder) throw new Error(`UNKNOWN_RAW_VARIANT: ${name}`);
  return builder(baseRaw());
}

export const RAW_VARIANT_NAMES = Object.keys(BUILDERS);
