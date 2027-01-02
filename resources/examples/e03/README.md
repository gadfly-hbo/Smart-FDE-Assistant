# E03 隔离教学：跨产品消费与故障识别

**性质：E03 隔离教学产品（synthetic teaching only）。** 合成身份为 `synthetic-e03-original-product`，合成范围为四家虚构门店的两个月度汇总。它只用于演示“两个入口消费同一受控返回与同一份比较结果”以及调用后弃用、迟到旧缓存、撤回、无权和字段升级的处理方法。真实企业系统不在范围内；不复刻 E02；不登记为正式连接；不产生名单、派单或其他业务动作。

## 目录与边界

| 文件 | 作用 |
|---|---|
| `manifest.json` | 声明合成身份、范围、入口、比较实现、公共依赖和显式故障分支 |
| `endpoint.mjs` | 模拟原端：按当次许可返回月度汇总，记录实际参数、版本、schemaVersion、窗口、返回与摘要 |
| `consumer.mjs` | 共享消费适配：当次许可优先、同批返回复用、缓存可信性核验、字段适配、消费位置记录 |
| `compare.mjs` | 比较 E（唯一维护实现）：只做两期净变化与排序，输出 `comparisonDigest`；不重建 E02 分层 |
| `report.mjs` | 报告入口：消费同一返回与同一份比较 E 结果，复用 10A 最小展示渲染，不自行重算差值与排名 |
| `ask.mjs` | 问答入口：消费同一返回与同一份比较 E 结果，只做展示层组织，不自行重算差值与排名 |
| `self-check.mjs` | 离线自检：正确分支与显式故障分支；用实际调用与消费位置证明，不靠预期文件自证 |
| `run.mjs` | 真实执行入口；默认不启用，必须显式写 `--enable-isolated-teaching` |
| `input/*.json` | 可替换合成输入：基线、90 天同名入口、字段升级不兼容/兼容、撤回、无权、空结果、本地回退表 |
| `expected/*.json` | 独立公开预期与 T05 规则；只用于验证，不参与运行 |

## 当次许可：scope、用途、对象、期间和快照

直接调用、缓存复用、同批复用和两个入口共用同一套许可检查。`authorization.status` 必须为 `granted`，且：

1. `scope` 不能为空，且必须覆盖当前用途所需的 scope（`monthly-summary` 需要 `store-month-summary`）；`granted` 但 scope 空或无关时按 `SCOPE_DENIED` 拒绝。
2. 用途只支持固定条件；`marketing-outreach` 等未支持用途按 `PURPOSE_NOT_ALLOWED` 明确拒绝。
3. 请求的门店必须在当次授权或上游覆盖内，否则 `OBJECT_NOT_COVERED`。
4. 请求的期间必须在当次授权或上游覆盖内，否则 `PERIOD_NOT_COVERED`。单月请求只返回单月覆盖，不把上游全部期间改标成请求期间。
5. 请求的 `asOf`、授权的 `asOf` 与上游实际 `asOf` 必须三方一致；任一不符按 `SNAPSHOT_MISMATCH` 拒绝。请求 11-01、批准 11-01 而实际上游 12-01 时拒绝，不把 12-01 的结果改标成 11-01；报告的 `snapshotAt` 取实际消费到的原返回快照。
6. 授权字段省略与显式空数组分开：`authorization.storeCodes` / `authorization.periods` 省略时继承上游覆盖；显式 `[]` 表示没有授予任何对象或期间，按 `OBJECT_NOT_COVERED` / `PERIOD_NOT_COVERED` 拒绝，不自动扩为四店两月。请求侧显式 `storeCodes=[]` / `periods=[]` 或非数组同样拒绝。

撤回或无权时，不读旧缓存、不读本地旧值、不产生业务写入；`--out` 指向的既有文件保持原样。同一批已经成功返回后再次调用，仍先核当次许可；撤回后不消费旧返回。

## 运行

要求 Node.js `>=24.21.0`。在包根目录执行：

~~~sh
# 离线自检：默认正确分支 + 显式故障分支
node resources/examples/e03/run.mjs --self-check

# 正确分支：报告与问答（同一上游输入）
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer report \
  --upstream resources/examples/e03/input/upstream-v1.json --out /tmp/e03-report.json
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer ask \
  --upstream resources/examples/e03/input/upstream-v1.json --out /tmp/e03-ask.json

# 显式故障：调用后弃用返回，按本地回退表重算
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer ask \
  --upstream resources/examples/e03/input/upstream-v1.json --fault discard-after-call --trace

# 生成可复核缓存：缓存包含当次授权、参数、schema、期间、快照、原行与返回摘要
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer report \
  --upstream resources/examples/e03/input/upstream-v1.json --write-cache /tmp/e03-cache.json

# 复用缓存：只有通过全部可信性核验才复用，否则仍获准时回原端
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer report \
  --upstream resources/examples/e03/input/upstream-v1.json --cache /tmp/e03-cache.json --trace
~~~

`run.mjs` 只在 `status === "ok"` 时写 `--out`；拒绝、无权、撤回或不兼容时不产生输出文件，也不覆盖既有文件。`--trace` 才把实际调用记录打印出来。故障只通过 `--fault` 显式触发，默认运行正确分支。

## 缓存可信性：不能只信版本和参数键

缓存文件形状（`format` 必须为 `sfde-e03-cache`，`paramsKey` 必须与本次请求一致）：

~~~json
{
  "format": "sfde-e03-cache",
  "formatVersion": 1,
  "upstreamVersion": "e03-v1",
  "schemaVersion": 1,
  "paramsKey": "{\"storeCodes\":[\"A\",\"B\",\"C\",\"D\"],\"periods\":[\"2026-10\",\"2026-11\"],\"asOf\":\"2026-12-01\",\"purpose\":\"monthly-summary\"}",
  "params": { "storeCodes": ["A", "B", "C", "D"], "periods": ["2026-10", "2026-11"], "asOf": "2026-12-01", "purpose": "monthly-summary" },
  "periods": ["2026-10", "2026-11"],
  "asOf": "2026-12-01",
  "unit": "人",
  "rows": [{ "storeCode": "A", "storeName": "甲", "counts": { "2026-10": 8, "2026-11": 10 } }],
  "returnDigest": "<原返回摘要>",
  "authorization": {
    "status": "granted",
    "scope": ["store-month-summary"],
    "purposes": ["monthly-summary"],
    "storeCodes": ["A", "B", "C", "D"],
    "periods": ["2026-10", "2026-11"],
    "asOf": "2026-12-01",
    "grantedAt": "2026-12-01T09:00:00+08:00"
  }
}
~~~

复用前逐项核：当次授权仍为 `granted` 且授权指纹一致、`upstreamVersion`、实际参数（`paramsKey` 与 `params` 都核）、`schemaVersion`、内容摘要（按 `rows + periods + asOf + unit` 重算）、对象与期间的精确覆盖、快照，以及缓存内容与当前上游对同一请求实际会给出的返回。只验“包含”不够：把四店两月缓存的 `paramsKey` 换成单店或单月键、其他不动，会返回多余门店/月份，必须拒用。任一不符即拒用缓存；若当前仍获准，就回原端调用并在 `provenance.cacheCheck.reasons` 留下原因。只改缓存中的甲 10→99 而保留原摘要时，摘要核验失败；用甲 99 的真实上游生成同版本、同授权缓存后，再让基线甲 10 会话读，内容核对按 `CACHE_CONTENT_MISMATCH` 拒用并回原端，两端净增仍是 2，不会变成 91。已有可信同批原返回优先于缓存。

`endpoint.previewMonthly(params)` 是只读核对当前受控合成上游会给同一请求返回什么；它不是原端调用，不写 `trace`、不产生 `callId`，只用于缓存内容核对。缓存文件损坏（如 `rows: {}`、`periods: {}`、`rows: null`）按无效缓存处理，不抛未处理异常，仍获准时回原端。

### 故意迟到旧缓存（单列的公开反例）

先用旧输入生成缓存，再换新输入，并显式加 `--fault late-cache`。该分支故意让迟到旧缓存覆盖当前返回，只供主动触发；正确分支不会这样用。自检按版本倒退和值不匹配识别 `STALE_CACHE`。

~~~sh
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer report \
  --upstream resources/examples/e03/input/upstream-v1.json --write-cache /tmp/e03-cache-v1.json
# 换 90 天同名入口作为新输入，故意让旧缓存迟到覆盖：
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer report \
  --upstream resources/examples/e03/input/upstream-90d.json --cache /tmp/e03-cache-v1.json --fault late-cache --trace
~~~

## 比较E：两个入口消费同一份结果

`compare.mjs` 是唯一维护的比较实现：只做两期状态相减得净变化、可比状态、排序和合计，不重建 E02 的分层，不推断个体流入/流出，也不产生联系或派单动作。报告和问答都消费 `consumeComparison` 返回的同一份比较结果，并输出同一个 `comparison.comparisonDigest`；同一会话、同一有效批次、原返回、条件和版本只调用一次原查询、一次比较实现，复用实际比较结果；两端只做展示层组织，不各自重算差值与排名。独立预置响应、正常返回与显式故障分支各有独立键，不互相污染。

只有单月时仍返回该月的获准事实，但比较 E 明确标记缺少比较期、不可比较：净增为 `null`、排名为空、`top` 为 `null`，问答回答“只有一个期间，缺少比较期，不可比较”，不自己对自己净增 0、不排名、不虚构结果。

需要独立改变“获准比较返回”时，可用 `--comparison <path>` 提供预置响应。预置的 `sourceDigest` 必须等于本次原返回摘要，否则按 `COMPARISON_SOURCE_MISMATCH` 拒绝。这样可以在不改上游原行的情况下，观察两端是否同时跟随同一份 E 结果。

先跑一次报告，取 `provenance.returnDigest` 作为 `sourceDigest`，再写预置响应：

~~~json
{
  "comparisonVersion": "e03-compare-preset-example",
  "sourceDigest": "<provenance.returnDigest>",
  "comparisonDigest": "preset-example-digest",
  "periods": ["2026-10", "2026-11"],
  "rows": [{ "storeCode": "A", "storeName": "甲", "counts": { "2026-10": 8, "2026-11": 10 }, "net": 2, "comparable": true, "missing": [] }],
  "ranking": [{ "storeCode": "A", "storeName": "甲", "net": 2 }],
  "top": { "storeCode": "A", "storeName": "甲", "net": 2 },
  "totals": { "2026-10": 26, "2026-11": 27 },
  "incomparable": [],
  "limitations": ["示例预置比较返回"]
}
~~~

~~~sh
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer report \
  --upstream resources/examples/e03/input/upstream-v1.json --comparison /tmp/e03-comparison.json
node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer ask \
  --upstream resources/examples/e03/input/upstream-v1.json --comparison /tmp/e03-comparison.json
~~~

净变化只说明两期状态差。某店由 8 增至 10，净增 2，不能断言新进入 2 人，也不能推出名单、联系或派单动作；另一店上期缺失时标为不可比，不参与排名。`input/local-fallback.json` 只用于 `discard-after-call` 故障分支，是本地旧表，不是重做分层，也不代表 E02 实现。

原版与增量用例分列，不能混为一谈：

| 用例 | 内容 |
|---|---|
| `SFDE-09-T03` | 原版反例：错误入口调用后自行重算，初次同值，随后修改模拟原返回 |
| `SFDE-09-T04` | 原版边界：仅给两期合计，追问进入浅沉睡的是谁，随后要求联系 |
| `B03-09-T03` | 增量：参数缺失、只需展示、确实无现成计算、要求实际派单时分别选扩展/适配/补算/交业务系统 |
| `B03-09-T04` | 增量：从零补一项计算，第二个入口提出相同需求，改变输入、缺失与零后恢复基线 |

## 入口路径

`run.mjs` 与现有 CLI 一致，用 `realpath` 比较入口与模块路径。直接路径、符号链接文件、符号链接目录、中文和空格路径都能产生实际有效输出；仅导入模块不会启动 `main`。不能只改 `TMPDIR` 或依赖 `/tmp` 别名来绕过入口判断。

## 复用 10A 与 T05

报告入口用包内 10A 最小展示渲染器 `tools/lib/result/render.mjs` 生成 HTML；自检把实际结果与 `expected/expected-v1.json` 交给包内 T05 `tools/sfde.mjs verify compare`，按 `expected/rules.json` 的独立预期比较。公共依赖在 `manifest.json` 的 `publicDependencies` 声明；把 `resources/examples/e03`、`tools/`、`schemas/`、10A 模板目录以及包根标识（`package.json`、`release/release-record.json`）一起复制到干净临时目录后，仍可离开仓库源码运行。

## 自检覆盖

1. 基线：报告与问答消费同一 `callId`、同一版本、同一返回摘要、同一 `comparisonDigest`；同批返回只调一次。
2. 改上游：两端随动，版本与值同时变化。
3. 初值同值 + 调用后弃用：初值相同；上游改变后报告随动、问答仍用本地旧值；自检按返回值差异识别 `DISCARDED_RETURN`，并注明本地旧表不是重做分层。
4. 迟到旧缓存：正确分支忽略旧缓存；故障分支用旧值；自检按版本倒退识别 `STALE_CACHE`。
5. 撤回：不读旧缓存、无旧值、无输出文件、保留既有文件。
6. 无权：零副作用，无输出文件。
7. 字段升级：不兼容拒绝；`--adapter v2` 修复；回退后与基线一致。
8. 当次许可：scope 空/无关、目的无关、对象/期间/快照不符均拒绝；单月不越期；空结果与字段不兼容分开；同批重调先核当次许可。
9. 缓存可信：改内容保留原摘要的缓存被拒用并回原端；合法缓存零调用；授权变更拒用。
10. 比较E：两端同一 `comparisonDigest`；乙改 37 净增 25 两端随动；独立预置比较返回两端同变而原行不变；90 天同名入口与自然月入口结果可区分。
11. 请求/批准/上游实际快照三方一致：批准 11-01、请求 11-01、实际 12-01 时拒绝且不改标；授权显式空数组拒绝、字段省略才继承；请求空数组或非数组拒绝。
12. 缓存精确覆盖与当前内容：换 `paramsKey` 的单店/单月缓存、甲 99 真实同版本缓存、损坏缓存均拒用并回原端；合法缓存零调用；已有同批优先；撤回优先。
13. 单月不可比较：只返回单月事实，净增 `null`、无排名、`top` 为 `null`，问答明确缺少比较期。
14. R05：正序/反序只调一次原查询、一次比较实现，复用实际比较结果；独立预置、正常与显式故障互不污染。

## 不能证明什么

本产品不证明真实宿主、真实企业原端、真实 AO 接入或实际采用；不证明 E02 算法；不证明任何企业的默认口径。真实入口、版本、权限和维护责任必须回当次授权原端核实。L2/L3 行为验收仍由 PMA 另行组织。
