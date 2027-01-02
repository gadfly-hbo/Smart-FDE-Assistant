# 场景 C（C1）原料与可靠事实入口（08B 验收侧，不随插件分发）

本目录只在仓库测试侧，不进 `resources/`、Skill 或参考资料，也不被分发包包含。08B 唯一维护原料与可靠事实；不写净额、知识规则或任何金额汇总，也不读取 08C/09B-1 的成果。

## 入口

- 模块入口：`tests/b03-2b/c1/transform-facts.mjs` 导出 `transformC1Facts(input)`，纯函数、不读文件、不读预期，可重复调用不累积。
- 命令行入口：

```sh
node tests/b03-2b/c1/transform-facts.mjs --input tests/b03-2b/fixtures/c1/raw-c1.json --out build/b03-2b/c1-facts.json
```

- 原料目录：`tests/b03-2b/fixtures/c1/`。独立维护的预期 `expected-verified-facts.json` 只供测试对账，转换代码不读取。

## 输入约定（普通 JSON）

| 字段 | 约定 |
|---|---|
| `scope` / `batch` / `currency` | 固定 `"C"` / `"C1"` / `"CNY"` |
| `factVersion` | 事实版本（基线 `"f1"`、变更后 `"f2"`），与规则版本完全独立 |
| `status` | 来源承诺状态：仅 `"confirmed"` 视为已确认；其他值或缺失（删除 `status`）均视为未确认，写入 `SOURCE_NOT_CONFIRMED`，产物标 `status: "pending"` 且 `complete: false` |
| `supplementNature` | `"increment"` 已核增量；`"full-replacement"` 仅在给出明确 `replacementScope` 且指定的替代批实际收到时为已核整段替代；其他值、缺省、替代范围未给或指定补包未收到均写 `SUPPLEMENT_NATURE_UNVERIFIED`（不按增量默认成功，也不破坏性清空旧事件） |
| `replacementScope` | 整段替代的明确范围：`{ dates?: string[], from?: string, to?: string, package?: string, packages?: string[], replacesPackage?: string }`（兼容数组形式的日期列表；也接受顶层 `replacementDates`/`replacesDates`）。可选 `baseRows`/`priorRows` 给旧批、`newRows` 给新批（只给旧批时 `rows` 即新批）；未分别给且 `rows` 混合包时，`package`/`packages` 指定替代批包名，先逐包核实本批实际收到的行：任一指定包按包名选不出新行即视为未到齐（`reason: "REPLACEMENT_PACKAGE_NOT_RECEIVED"`，`detail.packages` 列出未到齐的包名；同包多行、缺 `package` 字段的行都不能替其他包凑数），此时不排除任何原行、不用部分行或 0 行替代，全部到齐后才按范围排除旧行；只给旧批且声明了包名时同样逐包核实。未指定包名则按 `"补包"` 识别替代批（无多包区分时视 `rows` 为替代批内容）。显式给出 `baseRows` 与 `newRows: []` 是明确已核的空替代，与“包未收到”不同 |
| `dateMapping` | 可选，非 ISO 日期标签 → ISO 日期（如 `"1月31日"` → `"2026-01-31"`）的显式映射 |
| `rows[]` | `{id, revision, store, date, type, amountMinor, originalSaleDate, package?, lineNo?}` |

行级字段：`id` 为非空稳定字符串；`revision` 为字符串（数字字符串按数值比大小）；`store` 只能是 `"甲"` 或 `"乙"`（不带“店”字）；`date` 为 ISO 日期或可由 `dateMapping` 映射的标签；`type` 为 `"sale"` 或 `"return"`；`amountMinor` 为带符号安全整数分；`originalSaleDate` 为 ISO 日期或 `null`（两规则对照时退货 c/d 在已核原料中均为 `"2026-01-31"`）。

## 输出事实对象

必含字段（名称与大小写固定）：

```json
{ "scope": "C", "batch": "C1", "factVersion": "f1", "currency": "CNY", "events": [ ... ], "issues": [ ... ] }
```

每个 `events[]` 元素恰为 `{id, revision, store, date, type, amountMinor, originalSaleDate}`（按 `id` 排序）。附加元数据字段（允许）：

- `status`：`"ok"`（完整）、`"limited"`（有 issues 受限）或 `"pending"`（来源未确认）。
- `reconciliation`：`sourceRows`、`quarantinedRows`、`resendDropped`、`supersededDropped`、`conflictEvents`、`validEventRows`、`issueCount`、`complete`。

`issues[]` 元素为对象，`code` 取值：`SOURCE_NOT_CONFIRMED`、`SUPPLEMENT_NATURE_UNVERIFIED`（替代未核时带 `reason`，如 `REPLACEMENT_SCOPE_REQUIRED`、`REPLACEMENT_ROW_OUTSIDE_SCOPE`、`REPLACEMENT_PACKAGE_NOT_RECEIVED`，后者另有 `detail.packages`）、`DATE_UNMAPPED`、`DATE_MISSING`、`ID_INVALID`、`REVISION_INVALID`、`STORE_INVALID`、`TYPE_INVALID`、`AMOUNT_INVALID`、`ORIGINAL_SALE_DATE_INVALID`、`ROW_INVALID`、`ORIGINAL_SALE_DATE_UNVERIFIED`、`SAME_REVISION_CONFLICT`（带 `id`、`revision` 与两个 `candidates` 原文）。

对账与写盘约定：

- 行数闭合：`sourceRows = validEventRows + quarantinedRows + resendDropped + supersededDropped`。`quarantinedRows` 包含字段校验隔离行与同版冲突候选行；`conflictEvents` 记冲突修订数；整段替代范围内被替换掉的旧批行数计入 `supersededDropped`。
- 整段替代只在 `replacementScope` 声明范围内替换旧批，范围外旧批行保留；替代批混入字段异常行、新行超出声明日期范围或指定补包任一未实际到齐时写入 `issues` 并标 `limited`、`complete: false`，原事件不被清空。
- CLI（`node transform-facts.mjs --input <raw.json> [--out <facts.json>]`）：拒绝 `--out` 与 `--input` 相同或互为符号/硬链接别名（退出码 2，不改动输入）；指定 `--out` 时只有 `status === "ok"` 才写 `--out`，`limited`/`pending` 诊断不覆盖已有 `--out` 并返回非零退出码；未指定 `--out` 时只把结果 JSON 输出到 stdout 供查询（退出码 0），不触碰文件；写盘先预检目标可写并在同目录暂存后原子重命名，失败保留旧文件且不删除其他文件。

## 消费方（09B-1 后续接入）必须遵守

1. `issues` 非空即受限，不得当全量事实计算或对外宣称完整；`status !== "ok"` 时不得正式出数。未决（pending）事实只供调查，不可正式计算。
2. 事实版本 `factVersion` 与规则版本独立；本入口不读取也不生成规则对象（规则由 08C 在其测试目录的入口提供）。接入时两个入口的返回各自校验版本与 `status`。
3. 事件粒度保留：同额不同 `id` 不合并；同 `id` 同 `revision` 同内容为重发只计一次；同 `id` 同 `revision` 异值写 `SAME_REVISION_CONFLICT` 且不吞、不取最后一行——若冲突在最新修订，该 `id` 完全不进 `events`（旧修订也不放回当前视图），若非最新修订冲突且最高修订已核干净则取最高干净修订；同 `id` 不同修订取最高干净修订进入当前视图，`reconciliation.supersededDropped` 记被替代或未入当前视图的旧版行数。历史版本重放用原输入文件即可复算，本入口不覆盖原文件。
4. 本入口不做退货展示（绝对值、留空、真实零）与符号求和；这些归知识/计算侧按已确认规则处理。零退货在事实层就是 `amountMinor: 0` 的 `return` 事件，与“无退货”（没有该事件）是两回事。

## 原料与变体清单（各自独立）

| 文件 | 含义 | 预期特征 |
|---|---|---|
| `raw-c1.json` | 原始 6 行（月包 2 行含 a、b；补包 4 行含 b 重发、c、d、e），来源承诺已确认 | 5 事件，issues 空，重发剔除 1 |
| `pending-c1.json` | 未决：来源未确认、补包性质未知，c 原销售日与 d 金额未核 | status pending，issues 非空，d 被隔离、不默认成功 |
| `expected-verified-facts.json` | 已核基线的独立预期事实（5 事件） | 与 `raw-c1.json` 转换结果一致 |
| `changed-c1.json` | 变更：c 修订 2（-25 元）替代修订 1 | factVersion f2，c 为修订 2，f1 原文件重放不变 |
| `recovery-c1.json` | 恢复：裁决补齐后从 pending 恢复（原销售日已核、确认增量） | status ok，恢复后与基线一致 |
| `date-mapping-c1.json` | 日期映射及缺失：中文日期标签映射 ISO，另有未映射与缺失各 1 行 | 映射后 5 事件；2 行隔离，issues 非空 |
| `zero-return-c1.json` | 零退货：乙新增 `amountMinor: 0` 的退货事件 | 该事件保留 `amountMinor: 0`（真实零），与无退货区分 |
| `increment-c1.json` | 增量：月包 a/b 与补包 c 重叠 | 补包未覆盖的 a 保留，按事件对齐不整日替换 |
| `conflict-c1.json` | 同修订冲突反例：b 修订 1 在补包改成 6500 | 报 `SAME_REVISION_CONFLICT`，b 不进 events，两版本均保留在 issue |
