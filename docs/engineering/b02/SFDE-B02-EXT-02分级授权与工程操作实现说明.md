# SFDE-B02-EXT-02 分级授权与工程操作实现说明（第二阶段）

本说明对应 `SFDE-B02-EXT-02` 工程变更，基线为 EXT-01 已验收提交 `4d663dcd32b2084033cb9d0304a1e9f2c2de72f0`。第一阶段只读闭环见 [SFDE-B02-EXT-01只读MCP与可信批准实现说明](SFDE-B02-EXT-01只读MCP与可信批准实现说明.md)，用户说明见 [USER-GUIDE-MCP.md](../../../adapters/qoder/USER-GUIDE-MCP.md)。

## 1. 复用与改动边界

- 完全复用 EXT-01 的 Qoder stdio MCP（`.mcp.json`、协议 `2025-11-25`、`${CLAUDE_PLUGIN_ROOT}`）、`/usr/bin/osascript` 原生确认、内存 `ApprovalContextStore`、请求代次 `epoch`、批准前后身份核验（`readIdentityBinding` + `statIdentityVersionMeta` + `identityBindingMatches`）、Unix socket 控制通道与 `mcp-control.mjs`、临时 `HostBindingBroker` + `runCliRequest`、打包白名单/完整性/冻结机制。
- 完全复用 B02-A 的 `workspace.inspect`、`workspace.init`、`task.find/register`、`artifact.find/register`、`object.find/register`、`relation.add`、`revision.record`、`trace.show`、`impact.show` 业务实现、Schema、SQLite 存储、跨进程工作空间锁、`operation_receipts` 幂等回执与 `expectedRevision` 冲突检查。在既有 `runWorkspaceInit` 中增加发布前、幂等返回前的身份核验和提交标记，沿用原有数据库、索引与工具执行引擎。
- 最小改动点：在 `workspace/store.ts` 的现有锁与事务提交边界增加基于 `AsyncLocalStorage` 的可选守卫钩子（`runWithCommitBoundary`），由 MCP 适配层注入授权检查与提交完成标记；工作空间写事务在打开数据库前也会检查文件是否存在，缺失时拒绝写入，避免新建空库。

## 2. 单一操作清单与 12 项映射（EXT02-01）

`tools/src/mcp/tool-adapter.ts` 中 `MCP_OPERATION_SPECS` 是唯一 MCP 工具映射表（`server.ts` 的 `tools/list`、`tools/call` 与控制说明均复用，MCP 工具 Schema 由 `registry.getByCli()` 的 C04 `inputSchema` 深拷贝派生，不手工维护第二份业务字段表）：

| MCP 工具 | C04 操作 | 类别 `category` | 单次调用 broker 动作 | 会话授权 | 逐次批准 |
|---|---|---|---|---|---|
| `workspace_inspect` | `workspace.inspect` | `inspect` | `workspace.read` | 是 | 否 |
| `task_find` / `artifact_find` / `object_find` | `task.find` / `artifact.find` / `object.find` | `history_read` | `workspace.read` | 是 | 否 |
| `trace_show` / `impact_show` | `trace.show` / `impact.show` | `history_read` | `workspace.read` | 是 | 否 |
| `task_register` / `artifact_register` / `object_register` | 对应 `.register` | `daily_write` | `workspace.write` | 是 | 否（需 `operationKey`） |
| `relation_add` / `revision_record` | `relation.add` / `revision.record` | `daily_write` | `workspace.write` | 是 | 否（需 `operationKey`；后者另需 `expectedRevision`） |
| `workspace_init` | `workspace.init` | `one_time_init` | `workspace.write` | **否（不写入会话 grant）** | **是（一次性令牌）** |

Schema 与信封处理：
- 所有工具 `additionalProperties: false`（含 `trace`/`impact` 的 `target` 对象内部补齐 `additionalProperties:false`）。
- 写工具的 `operationKey` 与 `revision_record` 的 `expectedRevision` 作为 MCP 顶层参数暴露给模型，适配层将其提取到 C04 请求信封顶层 `operationKey`/`expectedRevision` 字段，其余字段作为 `input` 传给 `runCliRequest`，因此 C04 `input` 的 `additionalProperties:false` 与既有回执摘要计算逻辑原样生效。
- 拒绝模型参数中任何位置（顶层或 `target/from/to`）出现 `bindingRef`、`enterpriseRef`、`allowedRoots`、`actions`、`expiresAt`、`projectScope` 越界等权限控制字段（`SCOPE_DENIED` 且 `data:null`）；`runCliRequest` 内部再次按 C04 Schema 校验 `input`。

## 3. 分级授权模型与防混淆机制（EXT02-02、§五、§六）

### 3.1 会话级预设（写入 `ContextGrant`）

`GRANT_PRESET_SPECS`（位于 `tools/src/approval/context.ts`）固定定义四个预设。`commitUserApprovedGrant` 只认 `preset` 名称，并由 store 自己从 `GRANT_PRESET_SPECS` 取固定的 `approvedOperations` 与 `actions`（外部传入的 `actions`、`approvedOperations` 被忽略），保证：

- `inspect_only`（默认）：`approvedOperations=["workspace.inspect"]`、`actions=["workspace.read"]`。保留第一阶段体验：直接调用 `workspace_inspect({})` 无授权时仍可懒弹窗；`mcp-control approve` 默认也是它。
- `history_read`（CLI `--preset history-read`）：`approvedOperations` 为 6 项只读 C04 操作，`actions=["workspace.read"]`。
- `project_write`（CLI `--preset write`）：`approvedOperations` 为 6 项只读 + 5 项日常写 C04 操作（**不含 `workspace.init`**），`actions=["workspace.read","workspace.write"]`。原生框分别展示“其中只读范围”和“其中写入范围”及写入边界说明。
- `history_read` 与 `project_write` 必须提供显式 `projectScope`（控制入口 `--project`）：缺失时在弹窗前返回 `PROJECT_SCOPE_REQUIRED`，不递增请求代次、不触发冷却、不触碰原有授权。确需全部项目必须显式传 `--project "*"` 并在框内确认。

### 3.2 双重核验（业务操作名 + 底层动作）与项目边界

每次非初始化工具调用按顺序核验：
1. `store.getActiveGrant(contextKey)` 存在且未过期/未撤销（含进程回退与 P03/V01～V06 定向隔离规则，未改动回退判定代码）。
2. `grant.approvedOperations` 明确包含该工具对应的 **C04 业务操作名**（因此批准了 `workspace.read` 动作不代表开放 `handoff.inspect` 等其他同动作操作；`project_write` 也不含 `workspace.init`）。
3. `grant.actions` 包含该操作所需的底层动作（`requiredAction`）。
4. 若模型传了 `input.projectScope`，须满足 `grant.projectScope === "*" || grant.projectScope === input.projectScope`。对不带 `projectScope` 参数的 `artifact.register`、`relation.add`、`revision.record`、`trace.show`、`impact.show`，临时 broker 绑定的 `projectScope` 设为 `grant.projectScope`，由 C04 原生 `projectAllowed`/`requireBinding` 对目标实体与关系端点的 `project_scope` 做强制核验并拒绝跨项目。
5. `verifyGrantIdentityNow` 核验磁盘 `realRoot`/`initialized`/`enterpriseRef`/`workspaceId` 未变。
6. 为本次单次调用新建 `HostBindingBroker` binding，`actions` **只放该次 C04 所需的单一动作**（例如只读调用只给 `workspace.read`，登记调用只给 `workspace.write`），用完 `finally` 立即 `revoke`。

### 3.3 不自动扩权与原授权保留（A02/A03/A04）

- 只有 `workspace_inspect` 在参数严格为 `{}` 且当前上下文无有效授权（状态 `none`/`cooldown`）且 `canAutoPrompt` 时触发懒弹窗（预设固定 `inspect_only`）。
- 其他工具在无授权或已有授权不含该操作时，一律返回 `blocked/SCOPE_DENIED` 并提示用户运行哪个 `mcp-control approve --preset ...` 命令，**不自动弹窗申请扩权**。
- 用户通过控制入口申请扩权（例如从 `inspect_only` 升 `project_write`）时若点“拒绝/取消/超时”，`recordApprovalFailure` 检测到 `findActiveEntry` 仍有有效旧授权，只设置短暂冷却，**不撤销、不覆盖原授权**。

## 4. 一次性初始化（§5.4）

- `one_time_init` 使用独立的 `initApprovals` 内存表与 `OneTimeInitApproval` 令牌，**不写入 `grants` 表、不改变现有会话 `actions`**。
- 令牌绑定：`contextKey`、`realRoot`、`enterpriseRef`（已初始化取身份文件真实值；未初始化取用户 `--enterprise` 或候选标签并在原生框明确显示“将写入该标识”）、`identityInitialized`、原 `workspaceId`（已初始化时）、`requestEpoch`、最长 15 分钟 TTL、`initApprovalId`。
- `beginApprovalRequest`、切换批准、`invalidateContextGrant`（含定向撤销/身份失效）和 `revokeProcess`（全撤）都会通过递增代次或删除记录使旧初始化令牌失效。
- `workspace_init` 执行顺序：
  1. 立即通过 `claimInitApproval` **原子认领消费**当前上下文可用的一次性令牌（在任何预检与 IO 前移出可取池、转入独立 `activeInitExecutions` 执行表并标记 `consumed`）。此后令牌从可取池消失：并发第二个请求立即拒绝，预检失败或执行失败后换 `operationKey` 重试同样拒绝，必须重新批准。
  2. 通过 C04 `workspace.inspect` 做初始化前只读检查（未初始化返回 `initialized:false`，身份不符直接拒绝）。
  3. 执行全过程通过 `store.isInitExecutionValid(initApprovalId)` 核验（不依赖 `consumed=false`，而是核验未显式撤销且未超过原批准 `expiresAt`）以及用户批准提交时（`commitUserApprovedInit`）记录的目标目录 `dev/ino`（非认领时记录）、`readIdentityBinding` 身份/初始化状态不变（`init_before_db_publish` 额外核对当前身份文件 `workspaceId` 等于本次初始化生成的 `workspaceId`）。仅初始化令牌自身的失效使用 `invalidateInitApproval(contextKey, initApprovalId)` 作废令牌，**绝不调用 `revokeContext` 误伤该上下文原有持续会话授权**。只有显式 `revokeContext`/`invalidateContextGrant`/`revokeProcess` 才同时终止持续授权与一次性令牌（含已认领执行）。执行结束在 `finally` 中 `releaseInitExecution` 清理执行记录。
  4. 调用 C04 `workspace.init`（`input.layoutVersion` 默认 1，顶层 `operationKey` 由模型提供用于既有幂等契约）。已初始化目录重复初始化经逐次批准后返回 `created:false`。
  5. 返回前核验本次执行未撤销且未过期，确认目录实体未变化，并核对磁盘身份文件、SQLite 元数据与 C04 返回的工作空间身份。原针对未初始化目录的会话授权因 `initialized` 变化在下次使用时自动失效，不会升级为正式写入授权。
  6. 初始化失败由 `runWorkspaceInit` 既有按所有权清理逻辑处理，只清理本次自建临时文件/身份文件与空的自建 `.sfde`，不删外部文件。

## 5. 写入与读取在途授权变化（EXT02-05）

三阶段处理：
1. **执行前**：工具前置核验通过后、进入 `runCliRequest` 前再查 `isGrantStillCurrent(contextKey, grantId)`；失败直接 `SCOPE_DENIED` 不进入 C04。
2. **执行期间/提交前**：`runOneC04` 用 `runWithCommitBoundary` 包裹 `runCliRequest`（基于 `AsyncLocalStorage`，多上下文并发互不干扰）。
   - `workspace/store.ts` 的 `withWorkspaceLock` 在获得工作空间锁后（含等锁结束）调用 `check({stage:"lock_acquired"})`（覆盖等锁期间授权被撤销或目标被替换的窗口）；`withinWriteTransaction` 在打开实际 `db` 后、`BEGIN IMMEDIATE` 后及 `COMMIT` 前分别调用 `check({db, stage})`，检查器直接查询**该实际写入句柄**的 `workspace_meta`（`enterprise_ref`、`workspace_id`）并与批准身份核对，不符则 `ROLLBACK` 并使错误目标授权失效；写库前若 `dbPath` 消失直接拒绝绝不新建空库。`markCommitted` 仅在 `COMMIT` 成功后调用。
3. **提交后、返回结果前**：
   - 再次核验 `isGrantStillCurrent` 与 `verifyGrantIdentityNow`。
   - 只读工具：若已失效则丢弃结果返回 `data:null`（与 EXT-01 E14 一致）。
   - 日常写工具：若已失效则返回 `status:"blocked"`、`data:null`、`exitCode:3`、issue `SCOPE_DENIED`（`retry:"after_check"`），同时附 `writeOutcome:{committed, operationKey}`。初始化同样在发布身份文件前、发布数据库前经 `runCommitBoundaryCheck` 核验，发布成功调用 `runCommitBoundaryMarkCommitted`；返回前再核对磁盘身份文件与 C04 返回 `workspaceId` 一致、实际磁盘 DB `workspace_meta`（`verifyDiskDbMetaNow`）与批准企业及该 `workspaceId` 一致且执行未撤销未过期，不一致则 `data:null`、`writeOutcome.committed:true` 且不删除已提交工作空间。
   - `switch --preset init` 在 `mcp-control.ts` 与 `server.ts` 均于弹窗/改 epoch 前拒绝（`INVALID_SWITCH_PRESET`）；`mcp-control` 成功状态展示传入 `transportOk:true`（S01），原生确认框按预设精确生成文案（S02）。`committed = markCommitted 被调用 || out.response.status === "ok"`（C04 写入在单一事务内原子提交，返回 ok 即已提交或为已存在回执）。消息明确区分“已持久化但未交付结果，请重新授权后用相同 operationKey 重放确认”与“未提交”，绝不把已提交写入伪报为未执行。

## 6. 包装与兼容

- 无新增 `tools/src` 源文件，原有编译入口和 `distribution/allowlist.json` 编译清单不变；`scripts/pack-minimal.mjs` 的 Qoder 描述更新为分级授权，`plugin.json` 仍通过 `mcpServers: "./.mcp.json"` 引用，`verifyPackage` 继续核验所有文件摘要。
- 普通 CLI（`tools/sfde.mjs`）的 `resolveRequestBinding` 未改动，外部 CLI 调用企业范围操作继续一律 `SCOPE_DENIED`（退出码 3）。测试替身仅通过进程内构造 `WorkspaceMcpServer({ dialogRunner })` 注入，不存在任何环境变量、JSON 文件或 CLI 参数绕过原生确认的生产路径。
