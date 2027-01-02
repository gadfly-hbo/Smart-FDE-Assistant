# B03-2G-1（09B-1）验收侧隔离小样 · 一份计算、两个入口

**性质：仅验收侧使用（synthetic acceptance sample）。** 不随插件、Skill 或教学资料分发，不是场景 C 的解法、原料或预期，也不是企业口径。08B、08C 第二轮正式接入时，按下文“两入口用法”把各自产物换成输入即可；本小样不读取其他两单成果，也不读取 `expected/`。

## 目录

| 文件 | 作用 |
|---|---|
| `compute.mjs` | 唯一精确计算：先核请求/规则与事实 scope，再按获准范围投影事实并校验明细；请求门店内日期无法判明的事件受控拒绝且不回显其 ID/金额/日期；BigInt 精确累计并在超安全整数范围时明确拒绝；输出净额（带符号分）与退货展示（绝对值分） |
| `session.mjs` | 共享计算会话：先核许可与请求形状（拒绝前不读 facts、不算 batchKey），同批同有效许可只算一次，许可变化即使投影相同也重算；缓存深冻结、返回隔离副本；撤权使同 scope 跨请求/规则旧返回与旧凭据失效，恢复需重算 |
| `report.mjs` | 报告入口：消费同一返回，复用包内 10A `render.mjs` 渲染 HTML，不重算 |
| `ask.mjs` | 问答入口：消费同一返回，只组织文字，不重算 |
| `verify-shared.mjs` | 共享消费核验：核同会话实际消费凭据与日志、会话内冻结真值、问答可见行与排除 script JSON 后的报告可见 HTML（按固定展示表逐列核对，不在整行找子串），识别跨会话同值、空调用、篡改与弃用 |
| `cli.mjs` | 命令行入口，可换输入、可在包外运行；只在 `status==="ok"` 时原子写 `--out`/`--render-out`，核全部输入输出别名与两输出冲突（含不区分大小写卷上仅大小写不同的两个不存在目标），后项失败回滚，`limited`/拒绝/错误退出 2 且不动旧文件；大小写敏感性只做只读判定，空目录无法判定时保守拒绝，不创建瞬时探针 |
| `input/*.json` | 合成事实、规则、请求与许可变体（C1 形状） |
| `expected/*.json` | 独立手算预期与 T05 规则；只用于验证，不参与运行 |

## 两入口用法（供 08B/08C 产物与 09B-2 接入）

~~~sh
# 报告：事实对象 + 已确认规则 + 请求 + 当次许可 → JSON 与 HTML
node tests/b03-2g-1/lab/cli.mjs --consumer report \
  --facts tests/b03-2g-1/lab/input/facts-c1.json \
  --rule   tests/b03-2g-1/lab/input/rule-r1.json \
  --request tests/b03-2g-1/lab/input/request.json \
  --authorization tests/b03-2g-1/lab/input/auth-granted.json \
  --out build/b03-2g-1/evidence/report.json --render-out build/b03-2g-1/evidence/report.html

# 问答：同一输入 → 同一 callId / computeDigest
node tests/b03-2g-1/lab/cli.mjs --consumer ask \
  --facts tests/b03-2g-1/lab/input/facts-c1.json \
  --rule   tests/b03-2g-1/lab/input/rule-r1.json \
  --request tests/b03-2g-1/lab/input/request.json \
  --authorization tests/b03-2g-1/lab/input/auth-granted.json \
  --out build/b03-2g-1/evidence/ask.json
~~~

程序内接入：`createComputeSession()` 后分别调用 `runReport({ session, facts, rule, request, authorization, render })` 与 `runAsk({ session, facts, rule, request, authorization })`，再用 `verifySharedConsumption({ session, expectedCalls: 1, outputs: [report, ask] })` 核对同一返回。

## 输入形状（C1 约定，字段名与值大小写固定，附加元数据允许）

- 事实：`{scope:"C",batch:"C1",factVersion:"f1",currency:"CNY",events:[{id,revision,store,date,type:"sale"|"return",amountMinor,originalSaleDate}],issues:[]}`。金额为带符号安全整数分；退货为负；原销售日为 ISO 日期或 `null`；`issues` 非空表示受限，结果标 `limited`。
- 规则：`{scope,ruleVersion,status:"confirmed"|"pending"|"revoked",effectiveFrom,effectiveTo,netBasis:"eventDate",returnBasis:"eventDate"|"originalSaleDate"}`，闭区间；`pending`/`revoked` 不计算；范围、基准或日期不符均拒绝。
- 请求：`{scope,stores:[...],dates:[...]}`；显式空数组拒绝。
- 许可：`{status:"granted"|"denied"|"revoked",scope,purpose:"daily-net"}`，可选 `stores`/`dates` 覆盖；显式空数组拒绝。这是验收替身，不是授权平台。

## 输出约定

- `netMinor`：无已核事件为 `null`（`netState:"missing"`），不是 0；有事件即为带符号整数。
- `returnDisplayMinor`：无归集到当天的退货行为 `null`（`"empty"`，留空）；有零退货为 `0`（`"observed"`）；`originalSaleDate` 缺关联时该店展示为 `null`（`"incomplete"`），净额保留，`limitations` 记可归集局部金额与待核金额。
- 跨日归因缺权：`originalSaleDate` 下获准事件日期不能覆盖归因窗口时，相关行标 `"incomplete"` 且结果 `limited`（限用留空），不以截断局部值冒充完整，不返回未授权事件 ID/金额，不透传原始 `facts.issues` 文本。
- 报告计入与展示：净额已核且退货非 `incomplete` 的行计入 `eligibleCount`（`empty` 留空仍计入），其余进 `excluded`（互斥且互补）；可见 HTML 直接显示规则版本、限制、无退货留空、已核零与缺失。
- `unit:"minor"`、`currency`、`factVersion`、`ruleVersion` 随结果返回；换规则只改 `returnBasis` 相关展示，净额不变。
- 大小写卷取舍：`cli.mjs` 只读判定目录大小写敏感性（既有条目的翻转大小写），不创建瞬时探针。空目录或无可翻转条目时无法判定，两个仅大小写不同的初始不存在目标按同一目标保守拒绝，可能误拒大小写敏感卷上的合法独立目标；非空目录可准确判定。这样避免独占创建探针失败（EEXIST）后误删并发写入方文件。
