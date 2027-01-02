# AUTH-UX-02 项目一次授权验收与剩余风险

2027-01-02，用户正式确认 **AUTH-UX-02 通过工程验收**。在已有工作空间中，用户可直接委托查历史或登记成果。Agent 申请具体项目所需的最低权限，用户在本机核对并批准。有效范围内的后续操作无需重复批准，也无需手输日常授权命令。宿主仍可对未列入许可的工具显示菜单。

[第三批导航](../../../README.md#b03) · [Qoder 使用指南](../../../adapters/qoder/USER-GUIDE-MCP.md) · [专项测试](../../../tests/auth-ux-02/workspace-access-request.test.ts) · [剩余风险](#limits) · [独立检出](#checkout)

## 一、交付范围

- [工作空间 Skill](../../../skills/sfde-workspace/SKILL.md) 按任务选择授权级别。普通咨询不要求访问工作空间。已有项目授权足够时直接复用，查询不足以授权登记。
- [工具适配](../../../tools/src/mcp/tool-adapter.ts)在 `workspace_inspect` 上接收明确的 `requestAccess` 和单个 `projectScope`。空参数检查保留原行为。申请信息只用于 MCP 层，底层 C04 检查仍使用空输入。调用方不能指定授权目录、有效期或绑定身份。
- [MCP 服务](../../../tools/src/mcp/server.ts)复用既有本机确认和项目核验。`history_read` 覆盖检查及五类查询，`project_write` 再覆盖五类日常写入。切换项目或扩权须明确批准。拒绝时本次申请失败，仍合法的原权限可继续使用。初始化逐次单独批准，受控引用须由专项批准覆盖。
- 维持 32 项 CLI 操作、12 项默认 MCP 工具与 3 项有条件开放的引用工具。未引入新服务、常驻权限库或自动修改宿主设置的逻辑。沿用最小包版本 `0.1.0`，以提交定位版本。

| 追溯项 | 提交或 SHA-256 |
| --- | --- |
| 前置基线 | `b3a50e6c509bc96e95b355cce4ba2e66b3dac84a` |
| 最终验收候选五件清单 | `79d9ea27b2c8a3e3e1108d93ab152d3bd32183fdd53c769d7c77f0bc4ac31c93` |
| [工程提交](https://github.com/gadfly-hbo/Smart-FDE-Assistant/commit/8fa23bec968f9f90d294da7d7fd7764a43d91b74) | `8fa23bec968f9f90d294da7d7fd7764a43d91b74` |
| 产品输入 | `04f6c3bd6bc2b8c3239cf40a16cb01b04132b4c97d828ab7e2c61b067f6a9892` |
| 共享内容 | `539364574185a2fd671dd3f44f7912ca9c775408533df04e131ac3b93709bf1f` |

验收候选为前置基线加 `candidate.04f6c3bd6bc2b8c3`。工程提交中的指南、Skill、两份源码和专项测试与候选逐件一致。独立检出重建后，产品输入及共享内容摘要相同，Qoder 包 202 件中仅自动生成的发行记录和共享清单随提交变化。统一交付基线另含本归档和 README。

## 二、用户实际看到的确认

在隔离的 Qoder CN CLI 1.2.9 默认权限模式下使用合成工作空间，未启用全局免确认。宿主管理工具调用，FDE 核验访问范围。技术探针指定了调用步骤，尚未测量自然语言任务的自主发现和选择。

| 技术路径 | 目录信任 | 宿主工具菜单 | FDE 确认 | 可见合计 | 用户手输批准命令 | PMA 代办批准命令 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| UX-01 检查与恢复 | 1 | 2 | 1 | 4 | 0 | 1 |
| UX-02 对照，只许可工作空间检查 | 1 | 1 | 1 | 3 | 0 | 0 |
| UX-02 工程初版，许可检查和任务查询 | 1 | 0 | 1 | 2 | 0 | 0 |

- 对照中两次检查成功。未预先许可的 `task_find` 出现菜单，服务端仍收到调用，因只有检查权限而拒绝读取历史。该拒绝由 FDE 执行。
- 工程初版 `candidate.691c3980d4a3a6f8` 在隔离设置中仅许可 `workspace_inspect` 和 `task_find`。本人一次确认指定项目历史只读，两次不同查询均成功返回空集合。目录信任单计。首次配置、试验协调不计作弹窗，各轮条件不同，不推算节省比例。
- 两轮隔离运行结束后业务库和工作空间身份未变，日常配置与认证保护检查通过。最终返修包通过离线入口重放，未将初版真人结果算作最终包实机验证。

## 三、复验与返修

1. 初版方法级验证通过，但独立复验从已打包的标准输入输出入口发现，第一项目等待确认期间收到第二项目申请，后者会排队再弹框。没有未经批准的写入。
2. 一轮收尾后，仅有效的显式申请按到达时的状态判定。同一上下文、同范围共用一次确认，不同范围立即返回 `request_in_flight`，普通业务继续串行。同步纠正仍要求日常使用终端命令的提示。独立入口复验通过。
3. 使用真实包、合成库和确认替身验证五读五写、非空查询、重复登记、过期修订拒绝、换项目取消、到期、撤权和重批，并核对库状态。真人读写和企业接入另行验收。
4. 工程提交独立检出后，打包与包检查通过，授权及相关回归 **120/120**，第三批和公共契约组合回归 **400/400**，均无跳过。两组有交集，分别计数。未运行依赖私有历史档案的全仓回归。

V3 两次委托共 25 分 51 秒，含一次返修，不含 PMA 复核。两单均在暂时故障后沿用原会话自动接续，无人工切换模型。真人参与两轮隔离探针。初次委托环境限制本地套接字，独立副本补验通过。两次中间测试的同名日志被覆盖，保留原因，不作通过依据。后续同类测试从首轮检查实际进程入口，按尝试保留记录。

<a id="limits"></a>
## 四、剩余风险与回退

| 条件 | 处理与证据边界 |
| --- | --- |
| 宿主未提供可识别的会话标识 | 本次未见现有代码识别的会话字段。[上下文实现](../../../tools/src/approval/context.ts)回退到独立 stdio 进程。指南中的会话复用以可区分的上下文为前提。共享进程跨任务隔离未证实，不据此扩大授权或部署范围。 |
| 初始化确认尚待点击 | 日常申请可能使旧请求以 `SUPERSEDED` 结束，未执行初始化。避免同时发起。已经批准且尚未使用的初始化许可另有保护。 |
| 在确认框中改选失效目录 | 实际拒绝并保留原授权，但可能误报没有弹框。作为文案偏差保留。 |
| 拒绝、撤权或身份异常 | 保留防重弹限制，不自动重试或扩权。必要时通过新会话或原管理入口重新确认。 |
| 其他工具或使用方式 | 未证明其他工具免菜单、真实写入、桌面宿主、共享进程、专业任务自主执行或跨域迁移。第三批正式真实行为和 08E-2 未启动。 |

如需退出，撤下本次新增的具体工具许可，撤销相应项目批准并结束目标会话。需要版本回退时使用前置基线，重新核权，不恢复旧授权，不回滚企业工程记录。版本化交付不自动安装或改变日常配置。

<a id="checkout"></a>
## 五、独立检出与离线复验

在新目录使用 macOS、Node.js 24.21.0、npm 和系统 zip。以本归档首次加入的提交锁定统一基线。无需安装插件、启动宿主、复制认证或运行记录。

```sh
set -eu
git clone --single-branch --branch feat/sfde-b03 https://github.com/gadfly-hbo/Smart-FDE-Assistant.git sfde-auth-ux02
cd sfde-auth-ux02
baseline=$(git log -1 --diff-filter=A --format=%H -- docs/engineering/b03/SFDE-AUTH-UX-02-项目一次授权验收与剩余风险.md)
test -n "$baseline"
git switch --detach "$baseline"
git rev-parse HEAD
export npm_config_offline=true
npm run pack:minimal
npm run check:package
node --test --test-reporter=tap tests/auth-ux-02/*.test.ts tests/b02-ext01/*.test.ts tests/b02-ext02/*.test.ts tests/b02-b-fix/*.test.ts tests/b02/skills-and-matrix.test.ts tests/b03-1c-01/*.test.ts tests/b03-1c-02/*.test.ts
node --test --test-reporter=tap tests/b03-*/*.test.ts tests/sfde01/*.test.ts tests/sfde02/*.test.ts tests/sfde03/*.test.ts tests/contract/*.test.ts
git status --short
```
