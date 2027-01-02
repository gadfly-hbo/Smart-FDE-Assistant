# SFDE-B03-2C（08C）测试与场景 C 当地裁决实件说明

> 验收侧材料，仅供本工作树测试、09B-1 后续接入与 PMA 复核使用。`distribution/allowlist.json` 不含本目录任何文件，不随插件分发。

## 责任边界

- **08C 唯一维护当地裁决**：`c/rules/` 下的规则实件、按轮材料、适用裁决与撤回/恢复逻辑。不清洗事实、不去重、不算金额。
- **08B 唯一维护原料与可靠事实**：事实对象由 08B 在 `tests/b03-2b/`（第二轮组合后）提供。本目录测试中的事实输入均为按统一约定构造的最小输入小样，不是第二份事实资产。
- **09B-1 维护公共计算与两入口**：09B-1 第一轮只用隔离内存小样，禁止读取本目录；第二轮正式接入时才读取本入口。
- **S04 单一入口归 08B**：本单不改 `skills/sfde-assets/SKILL.md`、不改 S04 的 `topicId` 引用。08B 接入 R05 时使用固定专题 ID `topic-r05-knowledge`。

## 本地裁决入口：`c/local-rules.mjs`

纯 ESM（`.mjs`，无外部依赖），可从 Node 或测试直接 `import`。导出的 API：

| 导出 | 作用 |
|---|---|
| `loadRules(dir?)` | 默认读 `c/rules/`，逐个校验，返回 `[r0, r1, r2]`。任一文件不兼容即抛 `RULE_SHAPE_INVALID`，不跳过坏文件。 |
| `buildRule(input)` / `validateRule(obj)` | 构造并校验规则对象。字段名与取值大小写固定：核心字段 `scope, ruleVersion, status, effectiveFrom, effectiveTo, netBasis, returnBasis`；附加元数据 `currency, adjudicator, decidedOn, evidence, display, note, history`。未决 `pending` 的区间与口径必须为 `null`；`confirmed`/`withdrawn` 必须有非空裁决者、真实日历日期 `decidedOn`（`YYYY-MM-DD`）、有效显示约定与有效证据。`evidence` 必须是非空字符串数组且每项去空白后非空（空白项报 `EVIDENCE_MISSING`）；去空白、去前导 `./` 后每项都必须是本目录已知合成材料，虚构路径、带锚点引用和验收侧预期文件报 `EVIDENCE_UNKNOWN_MATERIAL`；已知第一轮未决材料（`rounds/round-1-unadjudicated.md`、`rules/r0-pending.json`）只作背景，全部为未决材料时报 `EVIDENCE_ONLY_PENDING_MATERIAL`，无任何裁决材料报 `EVIDENCE_NOT_ADJUDICATION`；至少一份被引用的裁决材料须与当前规则的 `scope`、币种、生效区间、`netBasis`、`returnBasis` 一致，否则报 `EVIDENCE_DEFINITIONS_MISMATCH`（材料内版本名不要求与规则版本同名，故未决规则可引用匹配裁决确认）。校验只做已知材料白名单比对，不读取任意证据路径、不接企业验证；`note`（若给）与 `history` 条目形状、日期也须合法。 |
| `selectRule(rules, {scope, ruleVersion, asOf})` | 选规则：显式 `ruleVersion` 优先；不传时要求该时点唯一已确认规则，零个（`NO_CONFIRMED_RULE`）或多个（`AMBIGUOUS_RULE`）都拒绝。`asOf` 非 `null` 时必须是真实日历日期，否则返回 `AS_OF_INVALID`（拒绝 `2026-01-32` 等字典序伪日期）；同范围重复 `ruleVersion` 返回 `RULE_VERSION_DUPLICATE`；规则未过 `validateRule` 或显式规则状态非 `confirmed`（未决/撤回之外也不再默认放行）返回 `RULE_SHAPE_INVALID`。有效 `asOf` 不在规则窗口内返回 `OUT_OF_WINDOW`。 |
| `resolveApplicableRule(rules, fact, {ruleVersion, asOf})` | 适用裁决，返回决定记录（不含金额）：`{ok, status, ruleVersion, ruleStatus, basis:{net, returnDisplay}|null, effective, computable:{net:[id], returnDisplay:[id]}, stopped:[{scope, code, column?, eventIds, message}], issues, limited, batchStopped, displayComplete}`。选择规则阶段的 `selectRule` 错误码同样在本入口形成 `scope: "rule"` 的整批停止。 |
| `withdrawRule` / `restoreRule` / `confirmRule` | 撤回（`confirmed → withdrawn`）、恢复（`withdrawn → confirmed`）、未决确认（`pending → confirmed`，须给完整定义）。三者统一校验 `meta.by`/`meta.reason` 去空白非空、`meta.at` 为真实日历日期（缺失/空白抛 `TRANSITION_META_MISSING`，非法日期如 `2026-02-30` 抛 `TRANSITION_DATE_INVALID`），操作日期 `at` 不得早于规则 `decidedOn` 或已有 `history` 最大日期，恢复不得早于撤回（同日允许，逆序抛 `INVALID_TRANSITION`）。`confirmRule` 还要求 `definition` 为对象、`definition.ruleVersion`（若给）等于目标版本（否则 `RULE_VERSION_CONFLICT`）、`definition.scope`（若给）等于规则范围（否则 `SCOPE_MISMATCH`），并走完整 `buildRule` 形状与证据校验。数组内同一 `ruleVersion` 多份时三个入口均拒绝（`RULE_VERSION_DUPLICATE`），不静默取第一条。均返回新数组、不改输入数组与磁盘实件，在 `history` 末尾追加 `{from,to,by,at,reason}` 保留历史与原因。`confirmRule` 当前说明 `note` 取 `definition.note`（若给须非空字符串）；未给时由确认元数据生成 `由 <by> 于 <at> 确认：<reason>`，绝不沿用 `pending` 的“未决/不得正式计算”旧说明，撤回/恢复保留已确认定义说明。 |

### `resolveApplicableRule` 的消费约定（供 09B-1 接入）

1. 先调 `loadRules()` 拿到规则；调用方必须显式传 `ruleVersion`（基线传 `"r1"`，当地对照传 `"r2"`）。因为 `r1` 与 `r2` 同时已确认且窗口相同，不传 `ruleVersion` 会得到 `AMBIGUOUS_RULE` 停止——这是设计行为，不是缺陷。
2. 先判 `batchStopped` 与 `status`，并按 `stopped[].scope` 区分整批/行/列（不要只看 `stopped.length` 或 `code`）：
   - `"stopped"`：整批停止。`ok=false`、`batchStopped=true`、`limited=false`、`computable` 两列均为空、`basis=null`，`stopped` 全部为 `scope === "rule"`。如 `RULE_PENDING`（未决不算）、`RULE_WITHDRAWN`、`AMBIGUOUS_RULE`、`SCOPE_MISMATCH`、`CURRENCY_MISMATCH`、`FACT_SHAPE_INCOMPATIBLE`、`AS_OF_INVALID`、`RULE_VERSION_DUPLICATE`、`RULE_SHAPE_INVALID`，以及 `asOf` 超出规则窗口导致的规则级 `OUT_OF_WINDOW`。整批不得正式计算。
   - `"limited"`：局部限用（与 `issues` 受限一致）。`ok=false`、`limited=true`、`batchStopped=false`。触发条件为 `fact.issues` 非空、行级停止或列级停止的任意组合（`issues` 原样保留在返回的 `issues` 字段）。`computable` 中列出的行/列仍可在披露限制下试算，但**不得声称全量或整批完整**。
   - `"applicable"`：`ok=true`、`limited=false`、`batchStopped=false`、`displayComplete=true`、`stopped=[]` 且 `issues` 为空，适用范围内两列均可算。
   - `displayComplete` 表示退货展示完整性是否已核：`fact.issues` 非空或存在 `scope === "column"` 的展示列停止时为 `false`（**展示完整性待核**，不是展示为 0、也不是留空）。仅缺已核原销售日时 `displayComplete=false`，补齐后重新适用即恢复。
3. 按 `basis` 与 `computable` 驱动你自己的公共计算（08C 不提供算法）：
   - `basis.net`（恒为 `"eventDate"`）：按发生日统计净额；`basis` 为 `null` 时不得使用任何口径。
   - `basis.returnDisplay`（`"eventDate"` 或 `"originalSaleDate"`）：决定退货展示列归集日期；`basis.net` 不受其影响。
   - `stopped` 中 `scope === "row"`（事件级 `OUT_OF_WINDOW`）：只停该行，该行不进 `computable.net` 与 `computable.returnDisplay`，其余在窗口行仍留在 `computable` 中。
   - `stopped` 中 `scope === "column"`（`MISSING_ORIGINAL_SALE_DATE` / `ORIGINAL_SALE_DATE_OUT_OF_WINDOW`，`column: "returnDisplay"`）：只停该行退货展示列，不进 `computable.returnDisplay`，但**该行仍保留在 `computable.net`**。缺 `originalSaleDate` 不会把 `status` 变成 `"stopped"`；补齐已核原销售日后恢复 `status: "applicable"`、`displayComplete: true`。
   - 展示约定见规则 `display`：退货取绝对值、无退货 `blank`（留空，不是 0）、真实零为 `0`。“留空”是已核无退货时的正常展示，与 `displayComplete=false` 的“展示完整性待核”严格区分。撤回的规则**不自动回落**到其他已确认版本；确认/撤回/恢复只改变当前适用状态，`history` 与已发布历史视图不回写。
4. 事实与规则版本独立：`factVersion` 变化不需要改规则版本；`r1` 与 `r2` 切换不需要重建事实。

## 目录清单

- `c/rules/r0-pending.json`、`r1-confirmed.json`、`r2-confirmed.json`：场景 C 未决与两套已确认当地规则实件。`buildRule` 解析结果与文件逐字段相等。
- `c/rounds/round-1-unadjudicated.md`、`round-2-confirmed-r1.md`、`round-3-local-variant-r2.md`：按轮材料。第一轮材料不含预期数值；后两轮含裁决记录与生效条件。
- `c/expected/expected-c.json`：验收侧独立预期（金额分、展示 null=留空、决策预期）。运行实现不读取本文件；测试仅做一致性与差异面核对，不从事实反算金额。
- `ensure-package.ts`：打包守卫（强制刷新最小包，防止用旧包充数）。
- `r05-registration-and-lookup.test.ts`、`local-rules.test.ts`：自动化自测。

## 自测命令

```sh
npm run pack:minimal
npm run check:package
node --test --test-reporter=tap tests/b03-2c/*.test.ts tests/sfde02/*.test.ts tests/b03-2a/*.test.ts
```
