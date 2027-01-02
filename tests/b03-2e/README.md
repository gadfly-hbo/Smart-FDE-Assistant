# B03-2E-1（08E-1）联合供给、必要语义约束与双端消费回溯（离线工程自测）

本目录只做 08E 的**本轮工程子集**：联合供给、必要语义约束实际接入、报告与问答双端真实消费及证据回溯。所有文件均在测试侧，不进插件包、Skill、参考资料或允许清单，也不作为场景 C 首次会话被测 Agent 的预制输入或答案。

- 规格依据：[SFDE-08](../../../specs/b03/final/SFDE-08-领域资产规划与建设.md#e) `B03-08-R08/T08/AC08`（本轮只做 L1 工程联验与受限分支）、[SFDE-09](../../../specs/b03/final/SFDE-09-计算能力设计建设与复用.md) `B03-09-R04/T04/AC04` 的公共计算双端复用要求、[验收方案场景 C](../../../docs/engineering/b03/final/04-验收方案与能力追溯.md#case-c) 与 [C 对照](../../../docs/engineering/b03/final/04-验收方案与能力追溯.md#change-c)、[补充约定](../../../docs/engineering/b03/SFDE-B03-开发执行与验收补充约定.md)及 [2B/2C/2G-1](../../../docs/engineering/b03/SFDE-B03-2B-2C-2G-1-离线验收与返修复盘.md)、[2D/2G-2](../../../docs/engineering/b03/SFDE-B03-2D-2G-2-离线验收与返修复盘.md) 归档。
- 复用而非另造：沿用 `runC1Pipeline` 同一内部链路（`tests/b03-2g-2/pipeline.mjs` 的 `runC1PipelineInternal`），其中 08B `transformC1Facts`、08C `resolveApplicableRule`、09B-1 `createComputeSession`（默认 `computeDailyNet`）、`runReport`/`runAsk`（包内 10A 渲染）、`verifySharedConsumption` 原样复用；约束判定直接调用 `semantic-check.mjs` 抽出的共享投影。未新建程序、清洗、规则、金额算法、授权、评分器或另一套输入夹具。测试变体从现有夹具与 `variants.mjs` 派生，独立预期只读取既有 `expected/*.json`，运行实现不读预期。

## 1. 入口与最小接合

| 入口 | 位置 | 行为 |
| --- | --- | --- |
| 联合入口 `runC1JointPipeline(input)` | `tests/b03-2g-2/pipeline.mjs` | 复用 `runC1PipelineInternal(input, true)`，在 `scopedFacts` 与当次 `decision/rule` 就绪后、`computeFacts`/overlay/`session.consume` 之前执行必要语义门控。 |
| 独立入口 `runC1Pipeline(input)` | 同上 | 调用 `runC1PipelineInternal(input, false)`，不进入任何 08D/联合代码；与 HEAD 原版在 528 组场景 JSON 快照 0 差异。 |
| 共享投影 `evaluateSemanticProjection(...)` | `tests/b03-2d/c/semantic-check.mjs` | 接收已限域事实（非原料）、实际加载规则、当次 `decision/rule` 与 `constraints/candidates/priorReport`，与 `runSemanticCheck` 共用同一对象物化与 `S5/S6/S7/S3/S4/S1/S2/S8/S9` 判定函数 `finishSemanticEvaluation`；不重跑 `transformC1Facts`、不另行选版。 |
| 独立 08D 入口 `runSemanticCheck` / CLI | 同上 | 保留原严格参数异常、原料转换、目录/内联加载与报告字段；与 HEAD 原版在 1456 组输入（含演进与异常）JSON 快照 0 差异。 |
| CLI `tests/b03-2g-2/cli.mjs` | 可选 `--constraints <json>` | 传 `--constraints` 时只接到 `pipeline.mjs` 的 `runC1JointPipeline`；不传时完全走原 `runC1Pipeline`。沿用原只写 `ok` 与原子提交/别名保护逻辑，未新建 CLI 程序。 |

## 2. 实践来源、易错判断与承载位置

| 实践 | 易错判断（缺经验时普通 Agent 易犯的错） | 本轮承载与验证位置 |
| --- | --- | --- |
| DDA · M08～M12 | 把 6 行来源当 6 个事件（漏 b 重发）；许可外/请求外行进入合并把高修订或冲突带进来；同版冲突取最后一行；把无关门店/日期增量当结果变化。 | 只让限域后的 `rawForTransform` 进 08B，再把 `scopeFactsForDisclosure` 产出的 `scopedFacts` 原样传给语义与裁决；测试对照 `expected-verified-facts.json` 与 `expected-cases.json`（含 `reconciliation` 行数闭合、`conflict-r1` 净额 4000 且 `b` 被隔离、`extra-yi`/`extra-0201` 无关变化缓存命中且不进语义证据）。 |
| DKA · M13～M16 | 把历史 r1 口径或材料套到 r2；撤回规则自动回落 r2/r1；只比总量掩盖 r1/r2 日分布差异；把真缺原单与已知越窗混为一谈。 | 直接采用本次 `resolveApplicableRule(rules, scopedFacts, { ruleVersion, asOf })` 返回的 `decision` 与选中 `rule`，`ruleVersion: null` 时按 `decision.ruleVersion` 核对象；`S6-anchor` 固定锚点版本与 `expected` 检查防止 r1 材料支撑 r2；r1/r2 逐日逐列对照 `expected-c.json`、`expected-cases.json` 与 T05 交叉反例；缺原单/越窗对照各自预期并区分 `displayComplete` 与限制码。 |
| DOA · M17～M20 | 为一次性说明强建约束，或在明确要求约束时缺件降级；只验事件 ID 漏掉 `role`/`ruleVersion`/`basis`；把 `claims.verified`、`priorReport=pass` 当依据；缺事实/知识锚点仍给通过；只看约束声明不测实际加载。 | 默认 `required` 必须给完整约束；只有显式 `requiresConstraints: false` + 非空 `constraintNotRequiredReason` 才走 M17 无约束说明分支（且不读 `constraints`）。真实共享投影逐对象/逐约束核双锚点与身份；联合额外做最小覆盖门控防删角色/删 S5/漏 `ruleVersion` 身份/漏批次锚点降级；局部限用只来自 `S5-column`/`S5-row`/`S7-fact-status`，`S6-anchor` 缺依据整批阻断。 |
| AO · M21～M23、P02 | 把“都跑过、金额相同、检查报告通过”当协同；调用后弃用返回另算一套；拼接旧报告与新问答或跨会话同值；撤权后还用旧缓存。 | 两个入口在同一 `session` 内 `consume` 同一冻结返回，各自生成独立消费凭据；`verifySharedConsumption` 核两份凭据、会话日志、冻结真值、可见 HTML 单元格与问答行；`lookupConsumptionRecord` 证明两份凭据指向同一冻结对象；撤权沿用原 `session.consume` 观察路径使同 scope 旧缓存与旧凭据失效，重授重算新冻结对象。 |

**“安装插件后，它能自主识别并避免吗？”** 本轮只证明**工程参考实现与联合门控**能离线确定性地识别并拦截上述错误；联合参考件和测试不随插件分发。插件内通用专业资料（如 R06/R04/R05/R07）与 Skill 本轮未改动，且“被测 Agent 在 Qoder 从原始材料自主发现缺口、加载方法、搭建约束并交给另一会话接续”属于场景 C 行为验收与后续 08E-2，当前均为 `NOT_PROVED`，不能用本轮离线自测代签。

## 3. 门控顺序与结果分类

1. **请求与许可先查**（不读 `raw`/`rules`/`constraints`/`candidates`/`priorReport`）：`denied` 返回各入口 `denied`（`rows/answer/html` 为 `null`）；`revoked` 即使伴随无效请求或过滤后无消费端，也先经 `session.consume` 观察撤权使同 scope 旧返回与旧凭据失效。`request` 形状无效在许可未拒绝时返回 `error`，同样零预读。
2. **联合约束前置形状检查**：`required` 下 `constraints` 非普通对象 → `SEMANTIC_CONSTRAINTS_MISSING`；`validateConstraintSet` 失败 → `SEMANTIC_CONSTRAINTS_INVALID`；`candidates`/`priorReport` 类型非法 → `SEMANTIC_CANDIDATES_OR_PRIOR_INVALID`。均在读 `raw`/`rules` 前 `stopped`（入口 `stopped`、无 `callId`/消费凭据、精算与消费计数不变）。无约束说明分支理由为空 → `CONSTRAINT_NOT_REQUIRED_REASON_MISSING`。
3. **原链转换与裁决**：沿用原 `SCOPE_MISMATCH`、`FACTS_PENDING`、规则 `batchStopped`（`RULE_PENDING`/`RULE_WITHDRAWN`/`AMBIGUOUS_RULE`/`OUT_OF_WINDOW`）、`RULE_DECISION_MISMATCH`、`NOTHING_COMPUTABLE` 与 `attributionBeyondNativeScope` 门控；此时 `semantic.status` 为 `not-evaluated`（绝不标 `pass`）。
4. **共享投影门控**（在 `computeFacts` 与任何 `session.consume`/缓存读取之前）：
   - 任一 `reject` 检查 → `SEMANTIC_CONSTRAINT_REJECTED`（含错绑、错锚指向 pending/未知版本/未应用版本、互斥 basis、粗角色碰撞、候选版本/事实版本/绑定不符、batch 锚点不符等），`result.semantic` 附完整真实报告。
   - 无 `reject` 但覆盖不完整（缺 `batch` 锚点、缺 `net` 或 `returnDisplay` 角色对象类型、对象身份漏 `ruleVersion`、漏声明 5 项机器约束之一）→ `SEMANTIC_CONSTRAINTS_INCOMPLETE`，`coverageErrors` 同时写入 `joint` 与入口 `provenance`。即使 08D 对被声明子集的报告为 `pass` 也不放行。
   - 无 `reject`/覆盖问题，但有非局部 `limited`（即 `S6-anchor:*` 缺事实锚点字段、字段未加载、无对应机器检查等必要依据不足）→ `SEMANTIC_BASIS_INSUFFICIENT` 整批阻断。
   - 上述阻断均**不消费、不读缓存、不写出**：测试用会话消费日志 `metrics().consumers.length` 与 `computeCalls` 前后不变、被阻断入口无凭据来证明热缓存也未被读取。
5. **局部限用放行**：`report.status === "limited"` 且 `limited` 仅来自 `S5-column:*`、`S5-row:*`、`S7-fact-status` 时，沿用原管线的 `decision.computable` 投影与 `CONSUMPTION_OVERLAY` 同会话冻结（只算一次、净额保留、受影响展示按原契约标 `incomplete`），并在覆盖计划中附加按码聚合的上游拦截限制项（如 `SAME_REVISION_CONFLICT`、`ORIGINAL_SALE_DATE_UNVERIFIED`），使准确原因码在报告可见 HTML 与问答文本中同时出现；`visibleDecisionProblems` 与 `verifySharedConsumption` 任一不过则 `verification.ok=false`。
6. **写出**：进程内 `limited` 仅按限用交付并披露原因（不冒充全量）。CLI 保持 09B-2 原契约：只有所选入口全部 `status === "ok"`、`verification` 通过且（联合模式下）`joint.gate === "computed"` 才原子写 `--out`/`--render-out`；`limited/stopped/denied/error` 或非完整双端联合结论退出码 2、不建文件、不改旧文件，且约束文件本身及硬链接/别名受保护不可覆盖。

## 4. 证据如何回溯（不靠自报标志）

从 `result` 上的组合对象与各既有记录互查：

- **可见内容 → 冻结返回**：报告 `entries.report.html` 排除 `<script>/<style>` 后的 `<tbody>` 单元格与 `entries.ask.answer` 对应行，可逐行核对到 `lookupConsumptionRecord(entry).result.rows`（两份记录 `recR !== recA`、`recR.result === recA.result`、深冻结）。`verifySharedConsumption({ session, outputs: [report, ask] })` 独立复验凭据唯一性、会话归属、未撤权、消费日志、`rows/sharedRows/limitations` 与可见 HTML/文本。
- **冻结返回 → 输入与排除**：`result.joint`（纯 JSON）给出 `purpose`、`scope`、`stores`、`dates`、`effectiveAuthorization`、`batch`、`factVersion`、`inputEventKeys`（`id@revision`）/`inputEventIds`（实际进精算的事件）、`excluded`（`byDecision`、裁决 `stops`、上游 `upstreamInterception`、`attributionScopeLimitedStores`）。完整事件字段见 `result.computeFacts.events` 与 `result.semantic.objects[].factAnchor`。
- **规则与依据**：`result.joint.rule` 与 `result.semantic.loaded.rules` 给出实际选中 `ruleVersion`、`basis`、`effective`、`sha256`（`ruleDigests`）、`evidence` 材料引用、`adjudicator`/`decidedOn`；`result.decision` 保留完整当次裁决。
- **约束标识/内容与检查对象**：`result.joint.constraints` 给出 `constraintSetId`、`sha256`（08D 原 `stableStringify` 摘要）、声明全文 `content`（`objectTypes`/`constraints`）、`checkedObjectKeys` 与非通过检查摘要；完整检查对象（`identity`/`factAnchor`/`knowledgeAnchor`/`dateBinding`）与逐项 `checks/evidence` 在 `result.semantic.objects/checks`。`result.semantic.computationVerified` 与 `consumptionVerified` 恒为 `false`，组合证明由 `result.verification`、`result.joint.consumption`（从 `lookupConsumptionRecord` 实读）和调用方实测凭据承担。
- 两入口 `provenance` 也写入 `constraintSetId`、`constraintsSha256`、`semanticStatus`、`batch`、`ruleVersion`、`basis` 与 `computeInput`（实际事件与排除项）。
- 注意 `session.metrics()` 是会话**累计快照**：测量单次运行副作用须在每次调用后立即读取或取前后差值，不要在多步结束后用同一 session 的快照回填早期步骤（开发中曾因此误读 `consumers` 计数，核对 `session.mjs:172` 源码后改为逐步立即采样）。

## 5. 自测命令（严格串行）

沙箱或受限环境中把 `TMPDIR` 指向本运行可写目录，避免系统 `/tmp` 不可写；`npm` 离线执行：

```sh
export TMPDIR="<本运行专属可写临时目录>"
npm_config_offline=true npm_config_cache="$PWD/build/.npm-cache" npm run pack:minimal
npm_config_offline=true npm_config_cache="$PWD/build/.npm-cache" npm run check:package
node --test tests/b03-2e/*.test.ts
node --test --test-reporter=tap tests/b03-*/*.test.ts tests/sfde01/*.test.ts tests/sfde02/*.test.ts tests/sfde03/*.test.ts tests/contract/*.test.ts
```

测试只用 `makeTempDir` 创建独占临时目录；快照对照用的临时模块副本在进程 `finally` 中即删，不写共享 `/tmp`。本目录自测结果、失败与恢复记录和 `delta.json` 留在交付工作树的 `build/08e1/`（不入库）。

## 6. 本轮明确未做 / `NOT_PROVED`

- **08E-2 范围**：换批接续、跨会话独立接手复算与修改、系统性来源/规则/约束撤回后的完整恢复交接与责任移交（M12 长期维护退出、P03/P04/P05 持续纠错与接手）均未做；本轮仅核同一进程内会话与同一批次内约束/规则/许可变化及恢复，批次只做身份/锚点区分与防串值。
- **行为与宿主**：真实 Qoder 自然/显式发现与执行、场景 C 从零自主建设与跨会话行为接续、未公开留出（D）、陌生领域迁移、企业真实接入与业务采用均为 `NOT_PROVED`。
- **验证替身边界**：`session.mjs` 与许可对象仍是验收侧进程内合成替身；共享投影是纯函数内存检查。08D 关于检查/改名间竞态等原有限制沿用 2D/2G-2 归档说明，未在本轮扩大承诺。
- 工程自测通过不等于独立复核、PMA 产品验收、用户确认或 Git 交付通过；这些由 Codex PMA 统一组织。

## 7. 集中返修（SFDE-B03-2E-1-FIX）增量说明

本轮只修 R01、R02 阻断与 R03 附带项，复用既有 08B 限域事实、08C 选版裁决、08D 共享投影、09B-1 会话与 `CONSUMPTION_OVERLAY`、10A 渲染、`verifySharedConsumption` 原链路；不新建计算或校验平台、不重算金额、不读预期。改动限于 `tests/b03-2g-2/pipeline.mjs`、`cli.mjs` 写出判断、`tests/b03-2d/c/semantic-check.mjs` 的联合路径（`validateConstraintSet` 非数组 `identity` 防 TypeError 属形状受控）与本目录增量测试。独立入口 `runC1Pipeline` 与 `runSemanticCheck` 经与 HEAD 原版对照（18 组含演进语义报告、82 组管线变体 JSON 快照）0 差异。增量专项见 `joint-scope-return-fix.test.ts`。

| 项 | 实践来源 | 普通 Agent 易犯的错 | 承载位置与核验 |
| --- | --- | --- | --- |
| R01 演进范围可比性 | DDA M08～M12、P02 | 请求/许可缩域后把域外事件当“已删除”报出；把历史报告的事件键/对象键/计数或异常值带入域内诊断 | `evaluateSemanticProjection` 联合专属 `scopeContext` 记录本次有效投影域（请求门店/日期、许可日期、跨日基准），写入 `semantic.loaded.facts.evaluationScope`。仅当与 `priorReport` 的同名字段完全一致（可证同域）时执行原 `evolution` 对比（同范围真实增删、缺摘要与规则变化原样保留）；不可证同域时不读取 `prior` 的 `eventKeys`/`eventDigests`/`objects`，`removedEvents`/`removedObjects` 等全空、`requiresRevalidation: true`、`evidenceIncomplete: true`、`scopeComparable: false`，S9 仅报范围证据不足需重验，当前计算照常按限域结果完成 |
| R02 真实返回守卫 | DKA M13～M16、DOA M17～M20、AO M21～M23/P02 | 把注入 compute 的同键异额、错批、错事实版本、r2 选版实返 r1、越界门店/日期、缺行当作正确返回；只看两端同值或摘要自洽 | 联合路径始终在同一 `session` 的 `CONSUMPTION_OVERLAY`（含原 `overlayPlan` 或 none）于冻结/写缓存前执行 `inspectJointComputeReturn`：核 `scope/batch/factVersion/ruleVersion/netBasis/returnBasis/unit/currency` 与本次供给一致、`request.stores × request.dates` 完整且无同键冲突或越界、金额与 `netState/returnDisplayState` 自洽；失败抛 `ComputeError("JOINT_COMPUTE_RETURN_INVALID", 安全码)`，由会话原异常路径返回 `error`、不写缓存、不计成功精算、不生成消费凭据或日志。守卫键独立命名空间（混入 overlay plan 摘要，不含约束文本），避免命中无守卫旧入口热缓存；约束文本变化仍合法命中精算缓存。消费后再按凭据冻结返回复核一次，异常即替换为无行/无 HTML/无 answer 的错误项 |
| R03 三层分离与当次绑定 | M23、P02 | 把共享缓存/共享核验当真渲染、把单端或失败运行报 `gate: computed`、把旧约束凭据拼到本次双端、`objectTypes[0].identity=12` 抛未捕获 TypeError | `result.joint` 区分 `sharedConsumptionOk`（`verifySharedConsumption` 原职责结果）、`displayOk`（可见 HTML/answer 存在）、`bindingOk`（本次新消费日志中的真实凭据、provenance/冻结结果与当次约束 sha/批次/规则版本一致且双端均请求）与 `verificationOk`（= `result.verification.ok`），`joint.binding` 记录当次约束与两端凭据摘要。三者与裁决可见性全过才 `joint.gate = "computed"`；入口错误为 `"error"`，其余非完整通过为 `"incomplete"`。`verifySharedConsumption` 文件未改、职责不变；跨约束同缓存共享精算对象合法，但跨 run 旧报告凭据拼接因无本次消费日志被拒。`identity` 非数组在 `validateConstraintSet` 返回 `IDENTITY_INCOMPLETE:*`，联合前置按 `SEMANTIC_CONSTRAINTS_INVALID` 停算且零预读 |

## 8. 集中收尾（SFDE-B03-08E-1-FIX-PATCH）

本轮只收口 R02/R03 上轮剩余项，R01 及已通过能力冻结；仅改 `tests/b03-2g-2/pipeline.mjs` 的 R02/R03 联合逻辑与本目录增量测试/README，不改语义检查、独立入口、CLI、09B-1 会话与计算、公共契约、共享验证器、生产包、授权或评测工具，也不改上述已冻结旧测试断言。

- **R02 返回有效集合与原生限用归属**（`pipeline.mjs` 的 `inspectJointComputeReturn` 返回守卫，置于 session 冻结前 `CONSUMPTION_OVERLAY.apply`）：
  - `stores`、`dates` 按本次请求有效集合精确比对（数组、长度等于集合大小、无重复、无缺项、无错项；仅顺序不同合法通过）；`ruleEffective.from/to` 必须等于当次真实规则 `effectiveFrom/effectiveTo`。
  - 原生 `limitations` 按 09B-1 `computeDailyNet` 三种既有形状（`FACTS_ISSUES`、`RETURN_ATTRIBUTION_SCOPE_LIMITED`、`RETURN_ORIGINAL_LINK_MISSING`）精确核对字段集合与固定原生说明，并核门店在请求门店内、日期及 `attributableReturnMinorByDate` 映射键在请求日期内且无重复、缺原单 `eventIds` 为本店本次计算范围内真实缺原销售日退货事件、`issueCount` 与本次限域事实 issues 数一致；不重算金额，不解析自由文本猜身份，不比对金额数值与预期。
  - 区分原生返回与管线局部补充：冻结前只准原生三类；冻结后凭据复核另允许与本次 `overlayPlan` 精确同构的管线裁决补充（`decisionLimitations`/`attributionLimitations`）与上游隔离补充（`extraLimitations`）。真实已授权跨日、窄许可原生仅限用、合法被排除展示项与合法金额变化均保留。
  - 拒绝发生在冻结、写有效缓存、消费记录创建、渲染之前：命中返回守卫拒绝时中止同批次剩余入口消费，全部入口受控为干净 `error`（无凭据/行/HTML/answer，诊断只含静态码）；随后同一会话修正可恢复，合法重放命中已核缓存且每次产生新凭据。
- **R03 实际记录身份与当次消费归属**：同一缓存换约束时，包装 `consume` 即便调用真实 consume 产生新日志后弃用新载荷、回交上次 `ask`/`report` 消费载荷（旧 record 身份），仅凭 `consumer/callId/computeDigest` 和 prov 也会误判。联合层用模块级 `WeakSet`（不读取、不复制、不输出 `token`）记录本模块联合运行已消费的 `record` 对象身份；命中已消费过的 record 或重复 record 时归入 `JOINT_RECEIPT_NOT_CURRENT` 绑定问题（不改动 `verifySharedConsumption` 原职责，同值共享返回层仍可 `sharedConsumptionOk: true`）。覆盖双端/反序、无日志/有新日志却弃用、单端前次与双端前次；合法同缓存不同约束仍共享同一冻结 `result` 且每次获得新 record。
- **增量测试**：`tests/b03-2e/joint-return-receipt-close.test.ts`（8 个测试），原有 28 个测试与预期原样保留。合成探针副本在 `build/repro/`（不交付、不入包）；`independent.mjs`/`confirm2.mjs` 含历史观察字段（如 `computeVersion` 改动观察、旧 `R01-aggregate` 观察观察项），本轮按要求在 `build/repro/*-adapted.mjs` 仅加可选链与断言做只读适配观察，不为日志改产品；`aligned.mjs` 原样 35/35 通过。自测证据、失败与恢复记录及相对 HEAD 的 `delta.json` 写入 `build/08e1/`。

## 9. 最后收尾（SFDE-B03-08E-1-FINAL）

本轮仅收尾 R02 日期映射归属与 R03 本轮消费归属两处剩余项；R01、08D（含继承的 `semantic-check.mjs` 改动）、09B-1 精算、授权、缓存键、CLI、共享验证器、既有测试与断言、生产包/清单均冻结。本节所述实现替代第 8 节中“R02 映射键仅核请求日期集合”与“R03 模块级 WeakSet”两处旧描述（第 8 节作为历史记录保留）。

- **R02 归属日期键按当次真实限域事实核对**（`pipeline.mjs` 冻结前 `makeJointReturnOverlay` 与冻结后 `jointReceiptNeedsRejection` 共用的 `inspectJointComputeReturn`）：
  - 在 `RETURN_ORIGINAL_LINK_MISSING` 原生形状、`store`、`eventIds`、`pendingReturnMinor` 类型与固定说明核验不变的基础上，`attributableReturnMinorByDate` 的**键集合**必须与推导的 `attributableKeysByStore[item.store]` **精确相等**（数量相等且逐键属于集合，既无“多出”也无“缺失”）。
  - 推导口径与 `computeDailyNet` 输入投影一致：取 `scopeFactsForRequest(computeFacts, request, rule, authorization)` 的当次限域计算事件，仅取 `type === "return"` 且属于请求门店的事件；`displayDate = rule.returnBasis === "originalSaleDate" ? event.originalSaleDate : event.date`（核实原日/按实际规则，不把缺原单的 `d` 挂在发生日）；仅保留落在 `request.dates` 内且不属于跨日许可限用集合 `scopeLimitedDates`（`returnBasis === "originalSaleDate"` 且许可给 `dates` 时，按 `coversWindowTo(date, rule.effectiveTo, authDates)` 判定）的日期键。
  - **仅核键不算金额**：`amount` 仍只要求非负安全整数；同键金额变化（如 `1777`）、确无归属的空映射 `{}`、真实事实移动产生的新归属日期（如 `c` 移至 FEB 后 `{FEB: 2000}`）、跨日已核原日归因与窄许可跨日限用下的空映射均保留通过。甲店仅 `c` 归属 JAN、`d` 缺原单在 FEB 时把映射改为 `{FEB: 2000}`、跨店借日期、缺失/多出键均在冻结前抛 `JOINT_RETURN_INVALID_CODE`（经会话原异常路径返回 `error`，诊断只含静态码）：不入缓存、不计成功精算、不消费、不渲染、不泄露注入值，同会话修正后恢复并命中合法缓存重放。
- **R03 本轮实际签发记录核对**（`session.mjs` 最小只读支持 + `pipeline.mjs` 消费归属核验）：
  - `tests/b03-2g-1/lab/session.mjs` 仅新增模块私有 `sessionRecordLists` WeakMap（`api → state.records` 引用，不导出）与两个只读函数：`sessionIssuedRecordCount(session)` 返回内部记录数整数；`isSessionIssuedConsumptionAt(session, output, consumer, previousCount)` 返回布尔值。核对条件为本次消费恰好新增 1 条内部记录（`records.length === previousCount + 1`）、位于新增位置 `records[previousCount]`、`record.session === session`、`record.consumer === consumer`、未撤销且 `lookupConsumptionRecord(output) === records[previousCount]`。不向外暴露 token、内部数组或可变 `record`；`createComputeSession` 返回的 `api` 仍为 `{ consume, metrics }`，`consume` 与 `metrics()` 对外行为和结构不变。
  - `pipeline.mjs` 移除 `jointConsumedRecords` WeakSet，在每端 `runReport`/`runAsk` 前记录 `sessionIssuedRecordCount(session)`，对该端 `ok`/`limited` 输出做上述只读核对；未通过者加入传入 `evaluateJointConsumptionState` 的条目集合并沿用原 `JOINT_RECEIPT_NOT_CURRENT` 绑定问题（同时保留原 `hasFreshLog` 检查）。因此 B 真实消费却回交 A（有/无新日志）、C 真实消费却回交 B 未交给联合层的新载荷、双端正反序、仅换一端、两端同换、隔轮/连续错位、单端前次凭据均精确按错配端判联合失败（`verification.ok: false`、`joint.bindingOk: false`、`gate` 非 `computed`），不改动返回对象凭据归属，`sharedConsumptionOk`/`verifySharedConsumption` 同源核验职责不变；正常轮与恢复轮通过且换约束共享同一精算缓存时多轮共一次精算。旧凭据运行 `verification.ok` 为 `false` 且 `gate` 非 `computed`，CLI 写出条件不成立。
- **增量测试与证据**：新增 `tests/b03-2e/joint-final-r02-r03.test.ts`（8 个测试），继承 36 个测试与断言未改，目录合计 44 个。公开反例原样复制在 `build/repro/*.mjs`；`map-cache-obs.mjs`、`attribution-obs.mjs` 为仅修 `limitations` 可选链观察取值的副本，原断言与期待未改（`round-trip-c1.mjs` 原样 12/12 通过（9 组日期归属、3 组消费凭据），`closure.mjs` 原样 36/36 通过）。离线打包/包检查/目录与全量回归日志、复现前后对照及相对 HEAD（含继承九件）全部增改文件的 `delta.json` 保存在 `build/08e1/`（不进 Git、不入包）。以上为工程交付时的自测记录。08E-1 已通过离线工程验收，真实行为未验。
