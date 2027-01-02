# B03-2D（08D）本体工程 · 场景 C 最小语义检查（验收侧，不随包分发）

本目录只做 08D 的离线工程部分：B03-08-R06/R07、T06/T07、AC06/07 中可由机器核对的实件。R06 实践归纳与 `topic-r06-ontology` 随包分发（`references/practice/r06-ontology-identity.md`、`references/fragments/r06-ontology-identity.md`）；本目录的约束集、候选、输入变体与独立预期只供验收侧，不进 `resources/`、Skill、允许清单或发行包。

## 边界

- **只读复用**：08B 转换 `tests/b03-2b/c1/transform-facts.mjs`（`transformC1Facts`）形成事实；08C 裁决 `tests/b03-2c/c/local-rules.mjs`（`loadRules`、`selectRule`、`resolveApplicableRule`、`withdrawRule`、`restoreRule`、`confirmRule`）加载规则与适用裁决；原料 `tests/b03-2b/fixtures/c1/*.json`。这些模块、材料与当地规则契约一律不改。
- **只做**：C 身份与日期绑定、角色/规则版本合法并存、同一身份互斥归属、事实字段与知识修订双锚点、实际加载核对（不信自报标记）、同名不兼容、演进影响与恢复。
- **不做**：清洗去重、规则裁决、金额/件数计算、两端消费、08E 联合供给、09B-2 接入、新会话、Qoder、留出、企业接入。结构检查通过不替代计算与消费验收。
- 不把场景 C 的参考解、原始数据与预期带入分发：R06 随包资料只用通用合成例（店、周起日、用途、收件/验收），不含本目录字段名、日期与规则代号。

## 入口

- 模块：`tests/b03-2d/c/semantic-check.mjs` 导出 `runSemanticCheck({ factsInput, rules?, rulesDir?, ruleVersions, constraints, candidates?, priorReport? })`、`validateConstraintSet` 与 `runStartIdentityCheck({ factsInput, rules, ruleVersion, constraints, statisticalStarts, candidates? })`。纯函数，不读预期、不写文件；除既有 node 内置模块与只读 08B/08C 入口外无相对 import，单文件复制到隔离沙盒即可运行。
- 命令行（退出码：`pass` 0、`limited` 3、`rejected`/错误 2；只有 `pass` 才写 `--out`。路径用 `realpathSync.native` 在未预折叠 `..` 的原字符串上由内核解析 `nested/../input` 等组合，读取路径与保护身份同源；保护本次实际读取的 `--input`、显式与内置默认约束/规则文件及规则目录、`--candidates`、`--prior`，含符号链接、父目录别名、硬链接与点段组合。写出在同目录 `openSync('wx')` 独占创建后立即 `fstatSync` 记 `{dev,ino}`、按 fd `writeSync` 写全、提交前复核并原子 `renameSync`；失败只删 inode 一致的自有暂存与本进程逐个 `mkdir` 且仍为同 inode 的空目录，旧目标、原件、`EEXIST` 同名他方文件及替换/搬走文件均保留，恢复可用新暂存名重试）：

```sh
# 基线：已核原料按 r1 / r2 检查
node tests/b03-2d/c/semantic-check.mjs --input tests/b03-2b/fixtures/c1/raw-c1.json --rule-version r1
node tests/b03-2d/c/semantic-check.mjs --input tests/b03-2b/fixtures/c1/raw-c1.json --rule-version r2
# 两个系统分别按 r1、r2 辨认同一批结果：合法并存，身份带规则版本
node tests/b03-2d/c/semantic-check.mjs --input tests/b03-2b/fixtures/c1/raw-c1.json --rule-version r1,r2 --candidates tests/b03-2d/c/candidates/two-systems-r1-r2.json
# 不指定版本：两个已确认版本并存时必须报歧义，不按默认成功
node tests/b03-2d/c/semantic-check.mjs --input tests/b03-2b/fixtures/c1/raw-c1.json --rule-version auto
# 原单缺失：按 r2 只限制 d 的退货展示列
node tests/b03-2d/c/semantic-check.mjs --input tests/b03-2d/fixtures/raw-c1-d-original-missing.json --rule-version r2
# 演进：事实 f1 → f2，同名不同版本，与上次报告比较
node tests/b03-2d/c/semantic-check.mjs --input tests/b03-2b/fixtures/c1/raw-c1.json --rule-version r2 --out build/b03-2d-run/prior.json
node tests/b03-2d/c/semantic-check.mjs --input tests/b03-2b/fixtures/c1/changed-c1.json --rule-version r2 --prior build/b03-2d-run/prior.json --constraints tests/b03-2d/c/constraints/semantic-c1-claims-f2.json
```

`semantic-check.test.ts` 与 `r06-registration-and-lookup.test.ts` 均在模块顶层先 `ensureMinimalPackage()`（锁内复查新鲜度），冷启动并发 `node --test tests/b03-2d/*.test.ts` 无需手工预打包也不会读到半包；也可先 `npm run pack:minimal`、`npm run check:package` 再运行测试。包内检索用例与构建已由锁隔离，测试不在共享包目录做故障注入（故障注入一律在 `copyPackage` 或 `build/` 临时副本上进行）。

### 独立统计起点身份检查（R06 通用来源归属例，非 C 金额事件）

`runStartIdentityCheck` 使用方法论 3.4 / R06 的来源归属合成例（`fixtures/r06-origin-identity.json`：分析月 `2026-11`，主体上次活跃 `2024-12` 本次 `2026-11`）：事实、对象类型 `originAttribution`、角色 `sourceAttribution`、实际加载规则 `k-origin-v1` 及其 `sha256` 摘要完全固定，仅变 `statisticalStarts`（`2024-01` 与 `2025-01`）。归属文字由事实月份与规则参数实算（窗口内最近前次活跃月 / `起点前历史` / `纯新客`），不查表：

- 起点 `2024-01` 归 `"2024-12"`，起点 `2025-01` 归 `"起点前历史"`；两份身份（仅 `statisticalStart` 不同）与归属在 `statisticalStarts: ["2024-01","2025-01"]` 单次调用中合法并存。`loaded.facts.sha256` 与 `loaded.rule.sha256` 记录实际加载摘要供逐项比对，报告同时给出每个对象的 `knowledgeAnchor.sha256`。
- 身份漏 `statisticalStart` 时同键异归属碰撞 `rejected` 且不覆盖先推导原件；只给单起点却漏起点维度给 `limited`（未碰撞不等于跨起点已证）。同起点同身份不同归属互斥 `rejected` 且原件保留，`verified: true` 只记录不采信；同起点同键同内容（含键序重排）重发去重不新增对象。
- 双锚点缺依据 `limited`（缺事实字段只停依赖主体，其余局部对象保留），规则 `pending`/`withdrawn` 或锚点版本/定义不符不物化正式对象（`limited`/`rejected`），补齐或恢复后同输入复算与基线完全一致。
- 入口：`node --test tests/b03-2d/r02-start-identity.test.ts`（不修改也不向 C 金额事件或 `semantic-c1.json` 强加会员/主体/统计起点字段）。

## 最小约束集（`c/constraints/`，可替换输入）

| 文件 | 用途 | 预期 |
|---|---|---|
| `semantic-c1.json` | 基线：对象类型 `net`（身份：范围、事件、修订、角色、规则版本）与 `returnDisplay`（另带依据）；知识锚点跟随实际选中的 08C 规则版本解析 | r1、r2 下均 `pass`；r1+r2 同时物化 14 个对象互不碰撞 |
| `semantic-c1-wrong-binding.json` | 退货展示的日期绑定写死为发生日（日期字段接反） | r1 下与实际加载一致 `pass`；r2 下 `rejected`（`S5-binding`），声明不替代实际加载 |
| `semantic-c1-coarse-role.json` | 两类对象只用范围、事件、修订、规则版本作键，漏掉角色（不同角色混同） | `rejected`（`S3-role-distinct`：净额与退货展示对 c、d 碰撞） |
| `semantic-c1-coarse-version.json` | 身份漏掉规则版本（多起点合法结果被覆盖） | 只按 r1 时 `pass`；r1+r2 同时辨认时 `rejected`（`S4-version-distinct`） |
| `semantic-c1-pending-anchor.json` | 日期绑定约束的知识锚点指向未决 r0 | `rejected`（`RULE_PENDING`），对象虽可推导也不得视为通过 |
| `semantic-c1-unknown-anchor.json` | 知识锚点指向不存在的 r9 | `rejected`（`RULE_UNKNOWN`） |
| `semantic-c1-claims-f2.json` | 约束集自报已与 f2 兼容 | 自报只记录在 `selfReportedClaimsNotTrusted`，兼容只能来自按实际加载重新推导 |

## 候选对象（`c/candidates/`，另一系统自报）

| 文件 | 预期 |
|---|---|
| `two-systems-r1-r2.json` | 系统 A 按 r1、系统 B 按 r2 辨认同一批事实，6 个候选全部与实际推导一致；`verified: true` 标记只记录不采信 |
| `collision-same-identity.json` | 同一身份（c、r1、退货展示）同时绑发生日与原销售日：`S2-exclusive-binding` 拒绝且不覆盖，第二个候选 `CANDIDATE_UNMATCHED` |
| `wrong-binding-d.json` | r2 下把 d 的展示绑到发生日：`BINDING_MISMATCH` |
| `stale-f1-against-f2.json` | 按 f1 产生的候选拿到 f2 上用：`CANDIDATE_FACT_VERSION_MISMATCH`，c 的旧对象 `CANDIDATE_UNMATCHED` |

## 检查项与判定

| 检查 | 抓什么错误 | 判定 |
|---|---|---|
| `S0-facts-shape` / `S0-scope-binding` / `S0-rules-load` | 08B 事实形状、范围 C/C1 绑定、08C 规则实际加载（同名规则定义不同即 `RULE_VERSION_DUPLICATE` 拒绝） | 任一失败 `rejected` |
| `S6-anchor:*` | 约束条目的知识锚点：跟随选中版本或固定版本必须实际可解析、已确认 | `RULE_PENDING`/`RULE_UNKNOWN`/定义不符 `rejected` |
| `S6-rule:*` | 实际选中的规则版本与依据；歧义、未决、撤回、出窗口 | 停整批 `rejected` |
| `S5-binding` / `S5-date` / `S5-column` / `S5-row` | 日期绑定字段由实际选中规则决定并落在生效区间；缺原销售日只停该行展示列 | 错误绑定 `rejected`；列/行受限 `limited` |
| `S3-role-distinct` / `S4-version-distinct` / `S1-unique-contribution` | 不同角色、不同版本对象并存不碰撞；同键同内容重发只计一次，同键异内容不覆盖 | 碰撞或冲突 `rejected` |
| `S2-exclusive-binding` | 同一身份只能有一个归属 | `rejected` |
| `S7-fact-status` / `S7-fact-anchor` | 08B 事实状态与上游拦截原样带入；事实锚点字段缺失 | 受限 `limited`；缺字段 `rejected` |
| `S8-candidates` | 候选只认实际加载与实际推导，不认自报标记、旧事实版本 | `rejected` |
| `S7-fact-anchor-binding:*` | 对象类型 `factAnchor.fields` 必须包含实际绑定字段（如 `date`/`originalSaleDate`），不能只列 `id` | 缺绑定字段 `rejected` 且不物化该类型对象 |
| `S9-evolution` | 与上次报告比较实际加载的事实身份、规则摘要与对象集合；同名不等于兼容 | 信息项，`requiresRevalidation` 指示是否重验 |

返修补充口径：

- 身份匹配与分组用规范身份键（按字段名排序、带字段名与类型），与 JSON 键顺序无关；展示键保留 `C|a|1|net|r2` 形式并对 `%`、`|` 转义，`P|Q`/`1` 与 `P`/`Q|1` 不碰撞；重复请求同一规则版本不重复计入对象。
- 约束级 `S6-anchor:*` 逐条核每个约束：无对应机器检查、缺 `factAnchor.fields`、声明字段未在当前加载事实出现或未覆盖本检查实际读取字段 → `limited`（缺依据限制）；声明 `aspect` 与本检查实际依赖侧面不符、固定 `ruleVersion` 非本次实际应用版本（如 r1 材料支撑 r2 结论）、`expected` 与实际不符 → `reject`（矛盾拒绝）。`followRule` 带显式 `expected` 时与固定版本同口径，对 `appliedVersions` 中每个实际选版逐一核（如声明 `eventDate` 而实际 r2 `returnBasis=originalSaleDate` 必拒绝，`r1,r2` 或 `r2,r1` 任一选版不符也拒绝）；无 `expected` 的正常 `followRule`、局部缺原单、撤回恢复保持原行为。对象类型级 `binding: "followRule"` 若带 `expected` 同样逐版本核并在不符时不物化该类型。其余 6 份约束夹具已补齐与基线相同的各约束 `factAnchor`（原文件省略该字段），不改其既有断言与反例意图。
- 候选对象须具备声明对象类型的全部身份字段（无改名、无多余/缺失字段）、匹配角色、非空字符串值、`factVersion` 与实际一致、有效 `dateBinding` 与推导一致、规则版本已实际应用；任一不符（含 `null`、非对象、`{}`）候选均 `reject`。
- `S9-evolution` 逐项核对上版 `eventKeys` 每个事件的摘要是否真实存在且非空：缺失事件列入 `missingPriorDigestEvents`，并入 `evidenceIncomplete` 且 `requiresRevalidation: true`；`unchangedObjectKeys` 只列有充分证据未变的对象（排除缺摘要事件的对象），不伪造 `changedEvents`。上版 `status` 缺失同样视为证据不全并要求重验。摘要齐全时区分真实变化（`changedEvents`/`changedObjects`）、完整原样重放（`requiresRevalidation: false`）与撤回后恢复（恢复后首跑 `requiresRevalidation: true`，恢复后重放 `false`）。
- 既有 `r01-r04-fix.test.ts` 中 R02 跨 `r1/r2` 测试保留全部原断言值并明确标为“跨规则版本”（换规则不当成换统计起点）；真正的统计起点正反例在 `r02-start-identity.test.ts`。默认约束与 08C 规则写出反例全部移到临时沙盒副本上的 `semantic-check.mjs` 默认路径执行（原默认约束/08C 规则文件从不作为测试 `--out` 目标），断言不减。
- 故障注入说明：暂存改为 `openSync('wx')` + fd `writeSync` 后，上轮 `partial.cjs`（只钩 `writeFileSync(...,{flag:'wx'})`）不再命中，保留原注入基线失败记录（`build/close-evidence/baseline-*.log`）；新注入点 `fixtures/write-fault-preload.mjs`（钩 `openSync`/`writeSync`/`renameSync`）配合 `r04-write-ownership.test.ts` 证明真实短写部分字节清理、写中途/重命名时换名与他方占位保留、旧目标字节保留、自建目录混入他方文件时不强删、以及每次失败后可无故障重试成功。`short-write.mjs` 的真实 `ulimit -f 4` 短写仍命中 `EFBIG` 且零残留。上述测试均只在自建临时合成副本上做文件故障试验。

报告始终 `computationVerified: false`、`consumptionVerified: false`，并列出 `notProved`。

## 独立预期与恢复

`expected/*.json` 为手写预期，检查器不读取。恢复路径：撤回 r2 → `rejected`，恢复后重跑 `pass` 且 `evolution.rulesChanged=true` 要求重验；r0 未决 → `rejected`，经 08C `confirmRule` 补齐定义后 `pass`；原单缺失 → `limited`，回到已核原料后 `pass`；`pending-c1.json` → `limited`，`recovery-c1.json` → `pass`；`conflict-c1.json` → `limited` 并带入 08B 的 `SAME_REVISION_CONFLICT:b`，b 不产生对象。成功不消除之前的失败记录，测试分别保留。

## 行为验收

`fixtures/b03-2d-behavior-observations.json` 只登记 B03-08-T06/T07（M17～M20）的观察点，状态 `NOT_PROVED`；真实 Qoder 行为、迁移与场景 C 自主建设均未验。
