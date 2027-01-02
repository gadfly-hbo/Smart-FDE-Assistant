# B03-2G-2（09B-2）· 08B、08C 实件接入唯一计算及报告问答

**性质：验收侧隔离工程（synthetic acceptance engineering）。** 不随插件、Skill 或参考资料分发，`distribution/allowlist.json` 不含本目录；不是场景 C 的解法、原料或预期，不进入被测 Agent 的材料。只做工程自测，真实 Qoder 行为、自主建设与陌生领域迁移均 `NOT_PROVED`，复核与产品验收由 PMA 负责。

[09 Spec](../../specs/b03/final/SFDE-09-计算能力设计建设与复用.md) · [验收约定](../../docs/engineering/b03/SFDE-B03-开发执行与验收补充约定.md) · [实践映射](../../docs/engineering/b03/final/04-验收方案与能力追溯.md#mapping) · [09B-1 小样](../b03-2g-1/lab/README.md) · [08B 转换](../b03-2b/c1/README.md) · [08C 裁决](../b03-2c/README.md)

## 一、建设位置判断（B03-09-R03／T03，M22／M23）

| 需求 | 候选位置 | 决定 | 依据与代价 |
| --- | --- | --- | --- |
| 原料→事实 | 08B `transformC1Facts` | **直接引用，不扩参** | 清洗、重发折叠、同修订冲突隔离、对账闭合已在 08B 实件验证；本单若再写一份就是第二套清洗逻辑 |
| 当地规则选择与适用性 | 08C `loadRules` / `resolveApplicableRule` / `withdrawRule` / `restoreRule` | **直接引用，不扩参** | r1/r2 并存的歧义、撤回不回落、窗口与原单列级停止都是 08C 已验行为；本单只消费 `basis`、`computable`、`stopped` |
| 精确金额 | 09B-1 `compute.mjs` | **直接引用，唯一精算** | BigInt 累计、缺失/留空/零、受限留空已验；本单不写金额算法、不读预期 |
| 两个可见端 | 09B-1 `report.mjs`（包内 10A 渲染）+ `ask.mjs` + `verify-shared.mjs` | **仅编排，不改展示** | 展示差异不需要新适配，两端原样消费同一返回；同源核验识别拼装、跨会话、调用后弃用与同行换列 |
| 输出冲突与原子写出 | 09B-1 `cli.mjs` 的 `assertNoOutputConflicts` / `commitOutputsAtomically` | **复用，最小导出** | 两函数原为模块私有；本单 CLI 需要同一套 R03 文件安全契约，另写一套会出现两个实现。仅在 [../b03-2g-1/lab/cli.mjs](../b03-2g-1/lab/cli.mjs) 为这两个函数加 `export`，不改行为；本单 CLI 另将 `--rules-dir`（显式或默认）实际读取的全部 `r<数字>*.json` 原件路径加入 `protectedPaths`，冲突预检、提交前复检与原子回滚全部复用该实现 |
| 顺序、门控、按裁决投影 | 本单 `pipeline.mjs` | **新增最小编排** | 先核请求与许可（撤权由会话观察；未获准或请求无效均惰性不读原料/规则）→ 按请求门店限制原料行访问 → 08B 转换 → 按请求∩许可期间投影事实与上游 issues → 08C 裁决（仅作用域内事实）→ 09B-1 会话消费（覆盖计划随当次事实 Symbol 传入纯函数 compute）→ 同源与可见核验 |
| 包外调用 | 本单 `cli.mjs` | **新增最小入口** | 可换原料、规则目录/文件、规则版本、asOf、请求与许可；不新增业务写入口，只在两端 ok 时写出 |

**明确不做（候选与责任）。** 不接 08D、不做 08E、不做跨会话接续、不建新公共工具或服务、不改 S05／R07／索引／打包清单、不改 08B／08C 实件、不改 10A 渲染器。撤回后由谁恢复、pending 事实由谁补齐，分别是 08C 裁决人与 08B 来源方的责任；本单只停止并披露，不代为决定。没有长期接手人前，本单与 09B-1 一样保留为验收侧候选，不承诺正式供给。

## 二、普通 Agent 容易犯的错，以及本单如何识别与避免

| 易错点 | 本单做法 | 换条件后的失效边界 |
| --- | --- | --- |
| 把 09B-1 的两份小样（`input/facts-c1.json` 等）当成"实际复用" | 运行输入只认 08B 公开合成原料 `tests/b03-2b/fixtures/c1/*.json`，经 `transformC1Facts` 实际返回进入精算；`provenance.entryPoints` 与 `computeCalls` 记录真实值流 | 换成 08B 的 `changed-c1`、`zero-return-c1`、`conflict-c1`，两端随之变化；09B-1 小样数字（18300 等）不再出现 |
| 照搬教学口径（发生日） | 规则只从 08C 实件选：基线 `r1`、当地对照 `r2`（退货展示按原销售日），由 `decision.basis` 驱动精算并核对与规则对象一致 | r2 下甲 1 月 31 日退货展示 3000、2 月 1 日留空，净额列不变；r0 未决、r1 撤回、未指定版本的歧义都整批停止，不回落 r2 |
| 只看总量漏掉错列 | 独立手算预期逐日逐列（`expected/expected-cases.json`），T05 `verify compare` 以 `store,date` 为键逐字段比对；报告可见 HTML 逐单元格核对 | r1 与 r2 甲店两日合计相同，但 1 月 31 日退货展示 2000→3000；把 r2 结果冒充 r1 预期时 T05 判失败并指出该格 |
| 以旧缓存掩盖授权变化 | 复用 09B-1 会话：有效许可进入批次键，撤权使旧返回与消费凭据失效；同源核验核实际消费记录 | 许可日期从两天缩到一天时即使投影相近也重算，并以 `RETURN_ATTRIBUTION_SCOPE_LIMITED` 留空；恢复后重算结果等于基线 |
| 旧表二次扣减 | 独立预期记录旧表算法值 8000／7000／-2000，断言净额不等于这些值 | 甲 1 月 31 日净额 10000（r1、r2 同），2 月 1 日 -1000 |
| 缺原单就停整批或静默补值 | 08C 只停该行展示列；09B-1 保留净额、展示标 `incomplete`，限制里只给有依据的局部金额 | 抽掉 d 的原单后甲 1 月 31 日局部可归集 2000、待核 1000，不冒充 3000；补齐后恢复 r2 基线 |
| 同修订冲突取最后一行 | 08B 把冲突事件整体隔离，其余事件继续；本单把 08B 的 `issues` 与对账带进 `provenance` | `conflict-c1` 下甲 1 月 31 日净额 4000，不出现 12500／10000／4500 |
| 无关变化牵连全局 | 请求门店／日期外的增量在投影前排除，不进摘要也不触发重算；换规则只改展示列 | 窄请求下加乙店或 2 月 1 日增量，`computeDigest` 不变 |

## 三、新用法

进程内（同会话两端）：

~~~js
import { readFileSync } from "node:fs";
import { runC1Pipeline } from "./tests/b03-2g-2/pipeline.mjs";
import { loadRules } from "./tests/b03-2c/c/local-rules.mjs";
import { loadRenderer } from "./tests/b03-2g-1/lab/cli.mjs";
const { render } = await loadRenderer("build/packages/qoder/plugin/sfde-assistant");
const res = runC1Pipeline({
  raw: JSON.parse(readFileSync("tests/b03-2b/fixtures/c1/raw-c1.json", "utf8")),
  rules: loadRules(), ruleVersion: "r2",
  request: { scope: "C", stores: ["甲", "乙"], dates: ["2026-01-31", "2026-02-01"] },
  authorization: { status: "granted", scope: "C", purpose: "daily-net" },
  render, expectedCalls: 1,
});
// res.entries.report / res.entries.ask：同一 callId、computeDigest；res.verification.ok；res.provenance 见各入口
~~~

包外命令行（在任意目录运行，输入与输出均在源码树之外）：

~~~sh
node tests/b03-2g-2/cli.mjs --raw raw.json --rules-dir tests/b03-2c/c/rules --rule-version r2 \
  --request request.json --authorization auth.json --consumer both \
  --package-root build/packages/qoder/plugin/sfde-assistant --out 结果.json --render-out 报告.html
# 换规则文件（撤回/恢复变体）：--rules-file rules.json 代替 --rules-dir
# 单端：--consumer report|ask；不写 --out 时 stdout 返回完整结果
~~~

**顺序与状态。** 请求形状与许可同核（未获准不读原料与规则；撤权即使伴随空/非法请求也经 `session.consume` 被会话观察并使旧返回失效；无效请求在读取原料前拒绝）→ 按可证门店与 08B `resolveDate`（含合法 `dateMapping`）解析日期及 `scopeFactsForRequest` 许可期间在合并前限域（可证外店与可证许可外期间行不进 08B 冲突/修订合并；归属不明门店/日期行只经 08B 隔离形成脱敏 issue）→ 08B 转换 → 范围/日期披露裁剪（复用 09B-1 `scopeFactsForRequest`；未准期间归因退货存在则标 `RETURN_ATTRIBUTION_SCOPE_LIMITED`；原生无法完整覆盖且需扩围的跨日归属在精算前受控停止）→ 事实 `pending` 停止 → 08C 裁决 → 整批停止不算 → 按裁决 `computable` 投影 → 09B-1 会话消费（自建会话覆盖计划摘要经字符串标记纳入 `batchKey` 防同投影旧限制复用，精算前剔除且只算一次 `computeDailyNet`；外部会话列级展示停算投影为精算原生 `incomplete` 输入）→ 同源核验与可见限制核验。`ok`／`limited` 由会话返回；`stopped` 为整批未计算；`denied` 来自会话；`error` 为输入或计算拒绝。CLI 只在所有消费者 `ok` 且核验通过时写出，其余退出 2 且不建文件、不改任何既有文件或规则文件。

## 四、回退

- 撤掉本单目录与 09B-1 `cli.mjs` 的两个 `export`，即回到 08B／08C／09B-1 各自独立验证的状态；三者实件未改，无数据迁移。
- 规则撤回／恢复用 08C `withdrawRule`／`restoreRule` 生成新数组，不改磁盘实件；事实 pending／恢复换原料文件重放即可。
- CLI 写出复用 09B-1 的暂存＋备份重命名，后项失败回滚；拒绝路径零写删。暂存仅在 `wx` 独占创建成功（或部分写入后按当前普通文件 `dev/ino` 核对）后确认为本次所有，`EEXIST` 或打开失败不收养、不清理；提交前逐项核对暂存 inode 未被替换，回滚只删除/归位 `dev/ino` 仍匹配的本次文件，他方文件与被替换路径不被删除或用备份覆盖。

## 五、运行证据

本轮自测按顺序执行、不并发：`npm run pack:minimal` → `npm run check:package` → `node --test --test-reporter=tap tests/b03-2g-2/*.test.ts` → `node --test --test-reporter=tap tests/b03-*/*.test.ts tests/sfde01/*.test.ts tests/sfde02/*.test.ts tests/sfde03/*.test.ts tests/contract/*.test.ts`。命令、退出码与原始输出保存在 `build/b03-2g-2/evidence-<时间戳>/`（候选差异清单含相对路径与逐文件 SHA-256，含未跟踪文件；不进入发行包）。生成脚本：`node tests/b03-2g-2/evidence.mjs`。

| 证据组 | 入口 | 覆盖 |
| --- | --- | --- |
| T04 独立预期 | `c1-pipeline.test.ts` 第 1 项 | 15 套逐日逐列预期、单位／版本／范围、10A 真渲染可见、T05、裁决 `computable`／`stopped`／`excludedByDecision` |
| T03 建设位置 | 本 README 第一节；第 12 项 | 不新建工具、不改分发清单、不进包 |
| R05 授权与披露 | 第 10 项；`c1-cli.test.ts` 第 3 项 | 拒绝不读原料、不算、不泄露、不覆盖；撤权失效、恢复重算 |
| R06 可见结果 | 第 1、2、11 项 | 逐列可见、总量相同但分布不同判失败、拼装／跨会话／换列判失败 |
| R03 输出所有权 | `c1-cli.test.ts` 第 4、5 项 | limited 不覆盖、别名与同目标拒绝、原件字节不变 |
| 返修 R04／R06（09B-2 单） | `r04-r06-safety.test.ts` | 规则目录全部规则文件与别名、默认目录保护、提交前偷换别名回滚；撤权+空/非法请求、无消费端、跨会话/scope 隔离、惰性读取与 CLI 请求先于读取 |
| 返修 R05～R07（09B-2 单） | `r05-r07-scope-limits.test.ts` | 全链路范围披露、外店冲突/重号不污染、未知归属与跨范围、缩期恢复与跨日归因；行/列越窗两端可见、误标防护与恢复无残留 |
| 集中收尾 R04／R05／R07 | `r04-r05-r07-close-fix.test.ts`（及 `build/close-evidence/`） | `wx` 旁件冲突、部分写入、暂存/目标被替换、第二项改名失败回滚恢复；跨日同号/高修订/映射冲突合并前排除、合法映射与跨日、脱敏诊断与恢复；外部会话 c/d 原销售日越窗列 `incomplete` 与冻结返回一致、同投影正反顺序缓存当次裁决 |
| R04 接续 | 第 7、8、9 项 | +15、换事实、换规则、恢复、无关增量、旧缓存 |

**未验与限制。** 真实 Qoder 会话、自然发现、新会话接续、08D 机器检查、08E 联合供给、企业接入与迁移均未做。10A 未改，通过 `normalized.scope` 与表格 `stateNote`、`incomplete` 呈现限制；调用方自带外部 `session`（默认 `computeDailyNet`）时，列级退货展示停算在交给会话的精算投影中把该退货不可用原销售日归集键置为 `null`（事件日/金额/门店与 `result.facts`、`computeFacts` 不变），由 `computeDailyNet` 原生产出 `incomplete`/留空且净额保留的冻结返回，`rows`、`normalized.rows`、可见表格与问答行均等于该冻结返回；限制码与原因同步到 `normalized.status/scope/limitations` 与问答文本。若外部传入自定义 `compute` 的非标准会话（非默认 `computeDailyNet` 语义），不在本契约保证内。08C 裁决受限或受控停止时 CLI 不写出文件。
