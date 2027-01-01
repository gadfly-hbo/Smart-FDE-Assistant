# SFDE-B03-1C-02-A 离线工程验收归档与授权边界

**2027-01-01，用户正式确认 A 阶段离线工程验收通过，剩余阻断 0 项。** 在单一企业、具体项目和可靠会话下，FDE 可以为一条引用的指定用途授予限时核验权限，撤销批准后停止交付，再次批准后重新读取。验收使用合成原端，结论仅覆盖 [SFDE-07](../../../specs/b03/final/SFDE-07-资源发现与引用核验.md#access) 的这部分工程能力。

[返回第三批导航](../../../README.md#b03) · [授权与保留限制](#limits) · [独立检出与复验](#checkout) · [第三批补充约定](SFDE-B03-开发执行与验收补充约定.md#plan)

## 一、交付内容与版本

沿用旧报告的查询时，[S03](../../../skills/sfde-discovery/SKILL.md) 可以先找回历史引用，再按批准范围核对原端当前信息。核验结果仅含引用、维护方、版本和限制。版本未知时返回 `null` 并说明限制。即使版本明确，仍须另外判断它能否满足新需求。

| 追溯项 | 值 |
| --- | --- |
| [1B 与 07A 组合基线](SFDE-B03-1B-1C-01-验收归档与并行委托复盘.md) | `89c99c3dcf7f0555ea584193d174f4640b139bd4` |
| A 阶段验收候选 | `89c99c3dcf7f0555ea584193d174f4640b139bd4+candidate.acd35d54a972520d` |
| 工程提交 | [`271060c20a88d8c675d8d176caa1e9dfca031fb9`](https://github.com/gadfly-hbo/Smart-FDE-Assistant/commit/271060c20a88d8c675d8d176caa1e9dfca031fb9)，修改 16 项，新增 4 项 |
| 产品输入 SHA-256 | `acd35d54a972520d207825aae92166915948efa07bd8bd06d0ec2a29593b6f0e` |
| 最小包共享内容 SHA-256 | `fd8cc408ba00a8a28ffd024bcf41436bbdb1ec90d714b3dc9cfc69e613ab236d`，版本 `0.1.0`，该摘要不用于比较 ZIP 字节 |

工程提交与工程交付、PMA 复验和独立复验的 20 个文件逐一核对，覆盖产品摘要之外的测试。其后的 README 和本归档提交构成统一检出基线。原始日志、私有材料、认证环境和构建产物均留在版本库之外。

<a id="limits"></a>

## 二、授权与保留限制

| 场景 | 已验证的行为 |
| --- | --- |
| 默认状态 | [受控原端](../../../tools/src/approval/reference-endpoint.ts)默认关闭。原有 12 项工作空间工具保持可用，可信宿主在进程内接入原端后才增加 `reference_inspect`。关闭后回退，重开不恢复旧批准 |
| 申请与执行 | [专项批准](../../../tools/src/approval/context.ts)绑定会话、企业、具体项目、目标、用途、操作和原端，本会话最长 30 分钟。拒绝通配项目和不可靠会话。[请求](../../../schemas/v1/reference-inspect-input.schema.json)只提供 `ref` 和 `purpose`，普通读写、通配动作和工作空间四类预设均不授予此权限 |
| 拒绝与缺失 | [核验操作](../../../tools/src/references/inspect-op.ts)在授权不匹配时返回 `SCOPE_DENIED`，不查询原端。能力关闭时区分 `CAPABILITY_NOT_AVAILABLE`。仅在匹配批准并查得原件缺失或失效后返回 `REFERENCE_MISSING` |
| 撤权与恢复 | [MCP 服务](../../../tools/src/mcp/server.ts)取消待确认请求，迟到的批准无效。对同一批准下的多个在途调用，撤权后均不交付结果，后续请求不再查询。重新批准后重新取值 |
| 多用途与状态 | [控制命令](../../../tools/src/mcp-control.ts)按目标遇到多个用途时返回 `REFERENCE_APPROVAL_AMBIGUOUS`，保留原状态，按批准 ID 可定向撤销。未匹配返回 `REFERENCE_APPROVAL_NOT_FOUND`。无运行实例时专项撤销报告 `NO_RUNNING_INSTANCE`，三种情况均以非零状态退出 |
| 工作空间 | 专项批准不扩大或切换持续读写范围。发起新的批准请求会推进同一上下文的授权代次，即使最终拒绝，也可能使尚未领取的一次性初始化批准失效。不会执行初始化，必要时须重新申请 |

**同会话内跨项目续批可能一并撤销。** 同目标、同用途按目标撤权时，旧批准和待确认的续批一起失效。独立对照发现，仅改变新请求的项目也会触发这一行为。影响是需要重新申请，未观察到扩大读取、受限结果交付或业务数据损坏。当前按单项目范围接受，跨项目请分开会话，对已批准项优先按批准 ID 操作。支持跨项目并行批准前须区分项目切换与同范围续批，范围不一致时应拒绝模糊选择。

`reference.check` 和 `reference.verify` 仍仅声明。B1、B2、真实 Qoder 行为、真人原生确认、企业原端及本批独立留出均未启动。完整 07B 和 SFDE-07 仍待验收。

## 三、复验依据

- 初版 `1e234c7c739f0c39` 暴露待确认与在途撤权、项目范围问题。集中返修 `6a0c57881eeaa712` 修正 R01、R02，处理初始化提示和 S03 表述，复核仍发现按目标可能误撤多个用途、无实例可能误报成功。
- 单点收尾保留上述失败记录。新增断言在前版的 07B-10、07B-12 上复现失败。最终候选 [A 专项](../../../tests/b03-1c-02/reference-inspect-trusted-loop.test.ts) 12/12。工程侧关联回归 36/38，两个本机套接字场景受环境限制。
- PMA 隔离重建并补验受限路径。A 专项 12、[07A](../../../tests/b03-1c-01) 12、[EXT-02](../../../tests/b02-ext02) 26，合计 **50/50，跳过 0**。离线检包通过，Qoder ZIP 内 149 个文件与打包目录逐项一致。未重跑全量历史测试。
- 独立授权复验确认不同用途歧义时状态不变，单项撤权后同一批准下的三个在途结果均未交付。业务文件、SQLite 六张表、合成原端和持续授权前后保持一致。

<a id="checkout"></a>

## 四、独立检出与复验

使用 Node.js 24.21.0 或更高版本，在允许本机 Unix 套接字的短路径下检出。以下命令定位首次加入本归档的提交，即使分支继续推进也可复现 A 阶段。无需工程 Agent 的工作树、个人宿主配置或私有运行材料。

```sh
git clone --single-branch --branch feat/sfde-b03 https://github.com/gadfly-hbo/Smart-FDE-Assistant.git sfde-07b-a
cd sfde-07b-a
baseline=$(git log -1 --diff-filter=A --format=%H -- docs/engineering/b03/SFDE-B03-1C-02-A-验收归档与授权边界.md)
git switch --detach "$baseline"
git rev-parse HEAD
npm run pack:minimal
npm run check:package
node --test --test-reporter=tap tests/b02-ext02/*.test.ts tests/b03-1c-01/*.test.ts tests/b03-1c-02/*.test.ts
```

后续 Codex CLI 派单使用上面输出的完整提交 ID 创建独立工作树。重建时 `sourceRevision` 前缀随检出提交改变，核对 `build/build-record.json` 的 `candidateDigest` 和检包输出的 `packageDigest` 应与第一节一致。离线检包不启动真实宿主。
