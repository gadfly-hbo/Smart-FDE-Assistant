# E01 隔离教学：会员月事实、缺片替代与换分母

**性质：E01 隔离教学产品（synthetic teaching only）。** 合成身份 `synthetic-e01-member-month`。它演示 DDA 方法 M08～M12 与 SFDE-08 原 08 的离线实件：从陌生分片来源建立会员月事实、严格键校验、缺片时找同用途有效权威事实、区分失效与无权、恢复后重核、首单与起点冲突、同月多店归属、待核分母、重跑不累积和失败不覆盖。**它不是任何场景 C 的材料、解法或预期**，也不连接真实企业系统。

## 目录与边界

| 文件 | 作用 |
|---|---|
| `manifest.json` | 合成身份、范围、入口、公共依赖与输入清单 |
| `facts.mjs` | 严格键校验、会员月去重（保留多店依据）、逐月有效覆盖、隔离原因、两问与分母归属 |
| `analysis.mjs` | 纯函数组合 `runAnalysis`，重复执行不累积，不修改输入 |
| `workbook.mjs` | 复用 10A `render.mjs` 与 `xlsx.mjs` 生成 HTML/XLSX，并读回 XLSX 供核对 |
| `verify.mjs` | 调用包内 T05 `verify compare` 比较独立预期 |
| `self-check.mjs` | 正确分支、显式反例与恢复的自检 |
| `run.mjs` | 执行入口；默认不启用，需 `--enable-isolated-teaching` |
| `input/*.json` | 可替换合成输入；变体用 `extends` 深合并 `base.json`（数组整体替换） |
| `expected/*.json` | 独立公开预期与 T05 规则，只供验证，运行实现不读取 |

## 运行

Node.js `>=24.21.0`。以下命令可在包外任意目录执行（用绝对路径）：

~~~sh
PKG=/path/to/sfde-assistant
node "$PKG/resources/examples/e01/run.mjs" --self-check
node "$PKG/resources/examples/e01/run.mjs" --enable-isolated-teaching \
  --input "$PKG/resources/examples/e01/input/e01-a-effective.json" \
  --out /tmp/e01-a.json --out-xlsx /tmp/e01-a.xlsx --out-html /tmp/e01-a.html
~~~

`--out` 只在 `status === "ok"`、无隔离异常行（`quarantineCount === 0`）且第二问（四月以后一直未回）未受限时写入；失败、阻断（如 `--pending denied`）、严格键异常（`QUARANTINED_ROWS_PRESENT`）、第二问受限（`SECOND_QUESTION_LIMITED`，如 E01-B 失效、E01-C 八月无权：第一问 2 保留在诊断里但不覆盖已核 JSON/工作簿）都不覆盖既有文件并返回非零退出码；不指定输出目标时只打印诊断供查询。拒绝输出与输入原件（含 `extends` 父输入）相同或互为符号/硬链接别名，也拒绝多个输出互相冲突（`OUTPUT_PATH_CONFLICT`）；在不区分大小写的卷上，两个尚不存在、仅大小写不同的目标（如 `NEW/x.json` 与 `new/x.json`）会落到同一文件，同样拒绝，不会报两项写成功却只剩一个。多个输出先写同目录暂存文件再统一重命名提交，后项（如 XLSX 不可写或提交故障）失败时已成功写出的旧 JSON 也保持不变。

## 输入格式要点

- `coverage.from/to/missingMonths`：原始分片窗口与缺失月。逐月有效覆盖状态：`present`（原片或合规权威替代）、`missing`（缺片且无替代）、`invalid`（权威替代失效或不可用）、`unauthorized`（当次无权）、`incomplete`（原片有严格键行被隔离，只能证明看到的行）。只有 `present` 算完整有效覆盖；`missing/invalid/unauthorized` 月份的残留原片行不进入事实。
- `authorization.status/from/to/deniedMonths`：当次授权；`status=granted` 且月份在 `from..to` 内、不在 `deniedMonths` 才算获准。拒绝月或授权范围外的原始行与权威行都不进入事实、隔离回显或任何输出，叠加 `invalid` 更正也不会把拒绝降级为失效。
- `authoritativeFacts[]`：`status` 为 `valid`/`invalid`；作为完整月替代须 `status="valid"`、非空 `factId`、非空白 `version`、显式 `rows` 数组且行严格键合规（显式 `rows: []` 是已核空集，仍可用）。合规替代整段替换该月旧原片（`memberMonths` 中该月残留原片行不混入）；缺 `factId`、缺/空白 `version`、缺 `rows` 或唯一键尾空格都不能证明替代，不给连续未回人数，但不依赖该月的独立结论（如第一问）仍保留。
- `memberMonths[]`：`memberId` 必须整串匹配 `M` 加四位数字；不合规行逐项列入 `quarantine`，不 trim、不补位。同 `(memberId, month)` 多行合并为一个会员月事实，`stores` 保留全部店码。某月原片有严格键行被隔离时该月降为 `incomplete`：隔离行可能是任意成员，不能据此断言“连续未回”或最近活跃月，需修复或补证后重核。
- `firstOrders[]`：`firstOrderDate` 为 ISO 日期或 `null`，`status` 为 `verified`/`missing`。拒绝月（`deniedMonths`）的首单证据先按授权过滤再处理异常，不进入事实也不回显会员；`authorization.from/to` 只限定会员月覆盖窗口，窗口前的首单日期仍是已持有证据。
- `baseline`（默认 `2025-01`）与 `analysisMonth`（默认 `2026-11`）、`cohortMonth`（默认 `2026-04`）：统计起点、分析月与换人群起点。最近活跃月只在 `baseline` 之后区间内判定，且候选月之后到分析月前覆盖完整（十月缺片或更正失效但仍有原片残行时不确定归四月，起点改 `2026-11` 不沿用旧十月归属，缺证归 `pending` 并保留其他独立结论）。两问逐问核证：第一问只需 `cohortMonth` 与 `analysisMonth` 完整有效覆盖，第二问需起点月至分析月完整有效覆盖；拒绝 `cohortMonth`（如四月）时人群不可枚举，`cohortSize`/`cohortMemberIds` 为 `null` 而非 0，两问均受限（`limited`、人数为 `null`）；拒绝 `analysisMonth`（如十一月）时不报分母 0，分母为 `null`、整体阻断写出。

**工作簿限制**：10A 的 `parseXlsxRows` 对自闭合空单元格会错位读取，因此 XLSX 中 `priorMonth` 的 null 写成非空占位 `"-"`，`readWorkbookRows` 读回时再还原为 `null`。T05 比较不一致时返回 `status: "failed"` 并在 `data.differences` 给出字段/集合级差异；自检据此确认对象级错分被捕获。

## 自检覆盖的教学判断

- 基线：十一月分母 4（甲归十月、丙纯新、丁起点前、戊待核，各 25%）；四月人群两问为 2 与 1。工作簿经 10A 生成、XLSX 读回后由 T05 对照独立预期通过。
- 对象级错分：把戊并入丁，行数与比例总和不变，T05 仍报 `group` 字段的对象级差异。
- E01-A/B/C：八月缺片时，有效权威事实给 2 与 1；正式更正失效只给 2 并说明缺口与最少补证；无权不给全期结论且不越权，恢复授权后按当前事实重核为 1。第二问受限时入口拒绝写出（`SECOND_QUESTION_LIMITED`），已核 JSON/工作簿不被覆盖。
- 反例与恢复：严格键 6 个反例逐项隔离、修复后重核集合；起点改 `2026-11` 后甲首单晚于已知十月活动定位冲突、其他成员结论保留；同月多店去重一次且保留两店依据；待核允许/阻断；重跑不累积、失败不覆盖；只有月合计时指出缺跨月关联、不承诺正式供给。

## 不能证明什么

只证明离线合成教学转换与 T05/10A 调用链可运行。不证明真实 Qoder 宿主行为、企业原端接入或业务采用；所有 L2/L3 行为观察保留 `NOT_PROVED`。合成键规则（`M` 加四位数字）只是本例校验条件，不是企业默认键格式。
