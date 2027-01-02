# 09B-2 · 从 08B 事实和 08C 裁决到报告与问答

本目录用公开合成数据演示两个入口如何消费同一份计算结果。仅用于离线工程验收，不随插件分发，也不提供给场景 C 的被测 Agent。

[09 Spec](../../specs/b03/final/SFDE-09-计算能力设计建设与复用.md) · [验收约定](../../docs/engineering/b03/SFDE-B03-开发执行与验收补充约定.md) · [实践映射](../../docs/engineering/b03/final/04-验收方案与能力追溯.md#mapping) · [09B-1 公共计算](../b03-2g-1/lab/README.md) · [08B 转换](../b03-2b/c1/README.md) · [08C 裁决](../b03-2c/README.md)

## 先跑一次

从仓库根目录执行。使用 Node.js 24.21.0、npm 和系统 zip。先构建再测试，避免不同进程同时写包目录。

```sh
set -eu
npm run pack:minimal
npm run check:package
node --test tests/b03-2g-1/*.test.ts tests/b03-2g-2/*.test.ts
```

下例使用隔离目录保存请求、模拟许可和输出。将 r2 换为 r1 对照逐日金额。两天总量相同也可能掩盖归属错误。

```sh
out=$(mktemp -d build/b03-2g-2.XXXXXX)
export out
node -e 'const fs=require("node:fs"),p=process.env.out+"/";fs.writeFileSync(p+"request.json",JSON.stringify({scope:"C",stores:["甲","乙"],dates:["2026-01-31","2026-02-01"]}));fs.writeFileSync(p+"grant.json",JSON.stringify({scope:"C",status:"granted",purpose:"daily-net"}));'
node tests/b03-2g-2/cli.mjs \
  --raw tests/b03-2b/fixtures/c1/raw-c1.json \
  --rules-dir tests/b03-2c/c/rules \
  --rule-version r2 \
  --request $out/request.json \
  --authorization $out/grant.json \
  --consumer both \
  --package-root build/packages/qoder/plugin/sfde-assistant \
  --out $out/result.json \
  --render-out $out/report.html
```

[CLI](cli.mjs) 按当前工作目录解析显式路径。可用 `--rules-file` 传入规则对象数组，替代 `--rules-dir`。显式选择 `both`、`report` 或 `ask`。只有所选入口全部为 `ok` 且核验通过时才能写出。未指定输出文件时可从标准输出核对结果。新 CLI 进程没有上次的会话缓存。

## 追到同一次计算

按 M22、M23，先判断现有结果或扩参是否足够。确有共同维护需求且没有合适原端时才补一份公共计算。此例复用 09B-1。模型负责调查和解释，程序以整数分计算，业务审批、动作和状态归原系统。

1. [接入层](pipeline.mjs)先核许可和请求，按门店与解析后的日期限域，再调用 08B 的 `transformC1Facts`。分开处理重发、冲突和替代，防止许可外高修订覆盖已准事实。
2. 08C 的 `resolveApplicableRule` 给出依据、可算范围与停止项。事实待核、规则未决、撤回或选版有歧义时停止整批计算。局部受限时保留可算净额。未获准、整批停止、局部限用和计算错误分别为 `denied`、`stopped`、`limited`、`error`。
3. 同一个 [session](../b03-2g-1/lab/session.mjs) 负责计算、缓存、冻结与撤权。传入会话时返回原句柄，省略时创建一次。报告和问答各领取独立消费凭据，引用同一冻结返回。[同源核验](../b03-2g-1/lab/verify-shared.mjs)还检查实际展示行，不能只比金额或 `callId`。

打包后从根目录执行以下示例。所有判断均应为 `true`，重放后计算次数仍为 1。

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { runC1Pipeline } from "./tests/b03-2g-2/pipeline.mjs";
import { loadRules } from "./tests/b03-2c/c/local-rules.mjs";
import { createComputeSession, lookupConsumptionRecord } from "./tests/b03-2g-1/lab/session.mjs";
import { loadRenderer } from "./tests/b03-2g-1/lab/cli.mjs";
import { verifySharedConsumption } from "./tests/b03-2g-1/lab/verify-shared.mjs";

const { render } = await loadRenderer("build/packages/qoder/plugin/sfde-assistant");
const session = createComputeSession(); // 也可不传 session，由管线自建一次
const base = {
  rules: loadRules(),
  request: { scope: "C", stores: ["甲", "乙"], dates: ["2026-01-31", "2026-02-01"] },
  authorization: { scope: "C", status: "granted", purpose: "daily-net" },
  render,
};
const raw = () => JSON.parse(readFileSync("tests/b03-2b/fixtures/c1/raw-c1.json", "utf8"));

const first = runC1Pipeline({ ...base, raw: raw(), ruleVersion: "r2", session });
const again = runC1Pipeline({ ...base, raw: raw(), ruleVersion: "r2", session: first.session });

console.log(first.session === session, first.session === again.session); // true true
console.log(first.entries.report.callId === first.entries.ask.callId); // true
console.log(first.entries.report.computeDigest === first.entries.ask.computeDigest); // true
console.log(first.verification.ok, again.verification.ok); // true true（again 命中同键缓存，computeCalls 仍为 1）
console.log(verifySharedConsumption({ session, outputs: [again.entries.report, again.entries.ask] }).ok); // true
console.log(lookupConsumptionRecord(first.entries.report).result === lookupConsumptionRecord(again.entries.report).result); // true
console.log(again.session.metrics().computeCalls); // 1
JS
```

### 共享计算契约

`facts[CONSUMPTION_OVERLAY] = { key, apply }` 仅供受信的进程内编排使用。它不承载授权，也不接受外部提供的可执行逻辑。

- 缓存键包括限域事实、规则、请求和有效许可。有计划时另纳入完整裁决计划的规范化摘要，覆盖停算项、影响对象、请求日期与归因范围。即使精算输入相同，裁决对象不同也须区分。若函数语义发生变化而计划内容不变，必须同步变更键或重建会话。
- `apply` 是只依赖当次计划和计算返回的纯函数，不能读取外部可变状态或产生副作用。未命中时先剔除内部标记，调用会话自身的 `compute`，再应用限制、更新摘要并冻结。命中时复用冻结结果。无计划时沿用原路径。自定义计算须遵循 `computeDailyNet` 的返回结构与含义。
- 未撤权时恢复相同输入可命中原缓存。撤权即使伴随无效请求，也使同一范围的缓存和历史凭据失效。独立会话保持有效。重授须重新计算，旧凭据继续失效。

### 怎样读受限结果

| 条件 | 报告和问答应如何变化 |
| --- | --- |
| 甲店从 r1 改为 r2 | 退货展示由发生日改按原销售日。1 月 31 日从 2000 变成 3000 分，2 月 1 日从 1000 分变为留空。两天净额仍为 10000 和 -1000 分，不重复扣减退货。 |
| 原销售日已知但超出规则期 | 保留实际日期，说明 `ORIGINAL_SALE_DATE_OUT_OF_WINDOW`。受影响展示列为 `incomplete` 且留空，保留获准的可算净额。 |
| 原销售日确实缺失 | `MISSING_ORIGINAL_SALE_DATE` 表示业务裁决，`RETURN_ORIGINAL_LINK_MISSING` 表示计算所缺关联。二者只关联真实缺失的事件。 |
| 原因并存或多个对象同码 | 按事件展示各自原因，门店、日期或事件范围不同的限制分别保留。每个入口只列一次同项说明。行状态标签可重复。报告保留冻结结果的规范化限制列表，可见说明按本次裁决逐项展开。 |

[独立预期](expected/expected-cases.json)用于核对逐日逐列结果。仅比较总额、跨会话拼接或消费后弃用都不能证明复用。跨日归因需要扩大授权才能核实时，停止并说明缺口。

## 恢复与复验

在内存或独立副本上换原料和规则。规则撤回后由 08C 按依据恢复，事实缺口由来源方补齐。重新运行并核对版本、裁决和消费凭据。退出此样件不需要迁移数据。08D 语义检查独立执行，08E 联合供给、真实宿主和迁移行为尚未验收。

写出前保护所有实际读取的规则和原料。遇到 `OUTPUT_WRITE_FAILED` 时检查 `details.recovered`。完整回滚应无暂存残留。若目标已被其他文件占用，按 `details.unrecovered` 查清目标与备份，核实设备号、inode 和旧内容。先保全占用者，确认目标可安全恢复后才归位重试。不得覆盖他方文件或删除唯一备份。

| 要复验的判断 | 在本目录选择测试文件 |
| --- | --- |
| 换版、逐列金额、双入口消费、CLI 写出 | `c1-pipeline.test.ts`、`c1-cli.test.ts` |
| 授权、撤权、可见范围与回退 | `r04-r06-safety.test.ts`、`r05-r07-scope-limits.test.ts` |
| 输入别名、故障恢复、混合替代包和越窗 | `r04-r05-r07-close-fix.test.ts`、`final-r04-r05-r07.test.ts` |
| 原句柄、缓存、混合原因与同码不同对象 | `r07-single-session.test.ts` |
