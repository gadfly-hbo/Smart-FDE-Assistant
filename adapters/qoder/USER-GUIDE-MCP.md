# Qoder 工作空间分级授权与日常工程操作（第二阶段）使用说明

本说明面向个人 FDE：安装 S-FDE Assistant 插件后，你可以让 Qoder 中的 Agent 在**你本人亲自确认的范围与项目边界内**查询、接续并维护企业工程工作空间。本阶段 MCP 开放 **12 项业务工具**（6 项只读、5 项日常工程写入、1 项需逐次单独批准的工作空间初始化），底层全部复用 B02-A / C04 工程模块与契约。

| 分级类别 | 内部名称（代码标识） | 包含的 MCP 工具 | 对应 C04 操作 | 批准方式 |
|---|---|---|---|---|
| 仅检查工作空间（默认只读） | `inspect_only` | `workspace_inspect` | `workspace.inspect` | 原生确认（`同意只读`），会话内有效 |
| 查阅历史工程记录 | `history_read` | `workspace_inspect`、`task_find`、`artifact_find`、`object_find`、`trace_show`、`impact_show` | `workspace.inspect`、`task.find`、`artifact.find`、`object.find`、`trace.show`、`impact.show` | 按指定 `--project` 原生确认（`同意只读`），会话内有效 |
| 项目日常工程查询与写入 | `project_write` | 上述 6 项只读 + `task_register`、`artifact_register`、`object_register`、`relation_add`、`revision_record` | 对应 6 项只读 + 5 项日常写 C04 操作 | 按指定 `--project` 原生确认（`同意读写`），框内分列读写清单；会话内连续登记不逐条弹窗 |
| 一次性工作空间初始化 | `one_time_init` | `workspace_init` | `workspace.init` | **每次单独批准**（`同意初始化`），令牌仅本次单次有效 |

**明确不通过 MCP 开放**：`workspace.doctor`、`workspace.backup`、`workspace.restore`、`workspace.migrate`、`handoff.prepare/inspect/restore/verify`、`build.init`、`build.check`、`reference.*`、三仓与企业正式产品资源，以及任意命令/SQL/按名称调用任意 C04 的通用入口。`plugin.doctor`、`verify.*`、`build.list/inspect` 等 L0 本地普通能力继续走原有机制，不要求建立企业授权，也无需重新包装为 MCP 工具。

## 1. 如何安装插件（已验证 CLI 目录安装方式）

**运行基线：macOS、Node.js `>=24.21.0`**。请通过 Qoder 已验证的**插件目录安装**方式安装（在 Qoder 扩展管理中导入**解压后的插件目录**，或用官方 CLI 命令安装目录）：

- 如果你拿到的是插件 ZIP 文件：**请先解压**，并确认解压后的目标目录根部直接包含 `.qoder-plugin/plugin.json` 与 `.mcp.json`（不要把整个外层压缩包目录再套一层同名目录）。当前 Qoder CLI 子命令 `plugins install <zip路径>` 会直接报错 `Not a directory`（已实测），因此必须传入解压后的插件目录路径。
- CLI 安装与校验命令（`<插件目录>` 指上面包含 `.qoder-plugin/plugin.json` 的实际插件根目录）：

  ```text
  qoderclicn plugins validate <插件目录> --json
  qoderclicn plugins install <插件目录> --json
  qoderclicn plugins list --json
  ```

安装并启用后，插件自带的 `.mcp.json` 会让 Qoder 在会话中自动拉起本地 MCP 服务，**无需你手动启动后台服务，也无需配置 URL、端口或访问令牌**。工具列表出现 `workspace_inspect` 等 12 个工具即表示已加载。Qoder Desktop 图形界面直接导入 ZIP 的体验本轮未做隔离验证，标记为 `NOT_PROVED`；请优先使用上面已验证的插件目录安装路径。

## 2. 如何批准授权（统一控制入口 `mcp-control.mjs`）

在 Mac“终端”运行插件包内入口（`<插件目录>` 可在 Qoder 插件详情或 `qoderclicn plugins list --json` 的 `installPath` 查到）：

```text
# 1) 仅批准“检查工作空间”（保持第一阶段默认体验；也可直接让 Agent 调 workspace_inspect 触发首次原生确认）
node <插件目录>/tools/mcp-control.mjs approve --root <工作空间目录>

# 2) 批准查阅指定项目的历史工程记录（只读，不能写入）
node <插件目录>/tools/mcp-control.mjs approve --preset history-read --project <项目范围> --root <工作空间目录>

# 3) 批准指定项目的日常工程查询与登记（一次批准后，Agent 在该项目内连续登记不再逐条弹窗）
node <插件目录>/tools/mcp-control.mjs approve --preset write --project <项目范围> --root <工作空间目录>

# 4) 单独批准一次“工作空间初始化”（逐次单次有效，即使已有 write 授权也必须单独批准）
node <插件目录>/tools/mcp-control.mjs approve --preset init --root <候选目录> --enterprise <目标企业标识>
```

- **`--project` 是历史查阅和日常写入的必填项**：未提供时命令明确返回 `PROJECT_SCOPE_REQUIRED` 且不弹窗、不改动原有授权，避免默认把全企业所有项目开放出去。确需整个工作空间全部项目时，必须显式传 `--project "*"` 并在确认框中核对“全部项目”字样。
- **项目范围由批准过程确定**：模型工具参数里的 `projectScope` 只能等于或缩小已批准项目（即批准具体项目时不能传入其他项目；`--project "*"` 时才可查询/登记任一项目，但仍受同项目关系约束）。`bindingRef`、`enterpriseRef`、`allowedRoots`、`actions`、`expiresAt` 等权限字段模型一律不能传，传入即拒绝。
- **多实例/多会话上下文**：同时开着多个 Qoder 会话时，先用 `list` 或 `status` 查 PID 并加 `--pid <PID>`；同一 MCP 实例内存在多个会话上下文时再加 `--context <contextKey或sessionId>` 指定目标，否则命令明确拒绝而不会批给别的会话。
- **切换项目或工作空间**：使用 `switch --root <新目录> --preset write --project <新项目>`（或历史查阅 `switch --preset history-read --project <新项目>`，仅检查场景 `switch --root <新目录>`）。用户在原生框点“同意”才替换该上下文原范围；若点“拒绝/取消”，**原有仍合法有效的授权保持不变**（只进入短暂自动弹窗冷却），拒绝扩大写权限不会弄丢原有只读权限。
- **`switch --preset init` 明确不允许**：初始化不是工作范围切换方式，CLI 和服务端都会拒绝（返回 `INVALID_SWITCH_PRESET`，不弹窗、不建令牌、不改现有授权）。`approve --preset init` 只是独立批准一次初始化，**不会切换当前持续读写目标**；初始化成功后如果要在新工作空间工作，必须显式 `switch --preset write`（或 `history-read`）批准新目录的持续范围。
- **身份读取时机**：在你点击同意之前，插件只看候选目录的目录名、真实路径与文件状态，**批准前不读取** `.sfde/workspace.json` 身份文件内容、SQLite 数据库或任何业务文件；只有你点击同意后才读取身份元数据完成绑定。
- 原生确认框默认按钮与取消按钮均为 **“拒绝”**（误按回车等同拒绝），120 秒无操作自动超时按未同意处理。批准后模型无法替你点击或伪造结果；其他已有授权也不能继承给独立会话。

## 3. 初始化 `workspace_init` 的完整流程与边界

1. 可先让 Agent 调用 `workspace_inspect({})`（走 `inspect_only` 只读）查看候选目录当前是否未初始化；只读检查**绝不创建** `.sfde`、身份文件或数据库。
2. 你在终端运行 `approve --preset init --root <目录> --enterprise <企业标识>`（目录已初始化时以身份文件中的真实企业为准，可省略 `--enterprise`）。原生框会明确列出将创建的 `.sfde` 目录、`workspace.json` 身份文件、`workspace.sqlite`（SQLite 数据库），以及本次确认编号、目录真实路径和有效时间（初始化令牌最长 15 分钟）。
3. 你点击 **“同意初始化”** 后，服务端发放绑定该上下文、该目录、该企业标识和原身份状态的一次性令牌（最长 15 分钟有效）；令牌**不构成持续读写授权**，也不能被换目录或其他请求复用。
4. 让 Agent 调用 `workspace_init`（参数如 `{ "operationKey": "init-唯一键" }`，`layoutVersion` 可省略默认 1）。**请求一开始处理就原子认领并消费令牌**（仅这一个请求能拿到执行资格，并发第二个请求立即拒绝）；随后服务端先用 C04 `workspace.inspect` 复核目录与身份无变化，再执行 C04 `workspace.init`。**无论预检失败还是执行失败，本次批准都已消耗，不能换 `operationKey` 重试，必须重新运行 `approve --preset init` 批准**。即使令牌已消费，执行过程中仍会核验其有效期、目标身份和撤销状态；该令牌失效或被撤销**不会影响你原有的持续读写/查阅授权**。
5. 初始化成功后，服务端核验实际生成的身份；原针对“未初始化目录”的授权因身份状态改变而自动失效，**不会自动升级成正式写入授权**。后续查询和登记请按初始化后的真实身份重新运行 `approve --preset history-read` 或 `--preset write`。
6. 同一已初始化工作空间再次执行初始化：需重新逐次批准一次初始化，既有 C04 幂等契约保证返回 `created:false`、不覆盖原有数据。初始化中途失败由既有模块按资源所有权清理本次自建临时文件，不删除非本次拥有的文件。

## 4. 日常工程操作与幂等、冲突、关系约定

- **只读工具（6 项）**：未初始化工作空间执行历史查询会被拒绝且不自动建库。合法查询无匹配时返回 `status:"ok"` 且 `items:[]`；无权访问返回 `blocked / SCOPE_DENIED` 且 `data:null`（不泄露其他项目/企业的名称、ID、路径或数量）；无法完整核验时保留 C04 原 `issues`/`limitations`/`coverage`。
- **写工具（5 项）全部要求顶层 `operationKey`**：它与 `input` 业务字段同级传给适配层，服务端放入 C04 信封 `operationKey`：
  - 同一写入意图重试：**保持同一 `operationKey` 与完全相同的业务内容**，底层回执机制返回原记录（`created:false`），不产生重复记录。
  - 同一 `operationKey` 换了业务内容：返回 `REVISION_CONFLICT`，拒绝覆盖原记录。
  - `revision_record` 还必须提供 `expectedRevision`（正整数）与 `target.revision` 一致；若期间已有新修订导致 `expectedRevision` 过期，返回 `REVISION_CONFLICT`，不静默覆盖，历史修订完整保留可按版本找回。
  - `relation_add` 端点（`type`+`id`+`revision`）必须真实存在且属于同一项目、且不超出批准项目范围；未知端点返回 `ENDPOINT_UNKNOWN`、跨项目/越界返回 `SCOPE_DENIED`，失败无悬空关系。`kind:"used"` 表示实际采用，`kind:"candidate"` 仅表示考虑过，不计入 `trace_show`/`impact_show` 默认影响扩散。
- **如何判断写入结果（含授权变化时）**：系统在整个写入过程核对目录身份文件、实际打开的 SQLite `workspace_meta`（`enterprise_ref` 与 `workspace_id`）与事务提交边界，确保只写进获批工作空间：

  | 返回事实 | 含义与正确处理 |
  |---|---|
  | `writeOutcome.committed: false` | 本次未提交或事务已回滚（未产生业务写入）。若是因授权失效被拒，请重新批准后再决定操作。 |
  | `writeOutcome.committed: true` 且 `status:"blocked"`（结果因授权失效/身份变化被拦截，`data:null`） | 数据已提交到数据库，但受保护结果未交付（已提交事实不会删除）。请重新授权后用**相同 `operationKey` 与相同内容**重放确认（或查询核对），**切勿当成“未执行”换键重写**。 |
  | 无法确认实际提交状态（如控制通道超时/断连未收到结果） | 状态尚未确认，不得擅自认定“未执行”或“已成功”，也不得盲目换键重试；先用 `status` 查状态并重新授权后查询或按原键核对。 |

## 5. 查询状态、撤销授权与恢复

```text
node <插件目录>/tools/mcp-control.mjs status [--pid <PID>] [--context <key或sessionId>] [--json]
node <插件目录>/tools/mcp-control.mjs revoke [--pid <PID>|--all] [--context <key或sessionId>]
```

- **状态输出最小化与查询方式**：`status`（CLI 文本/JSON 与控制响应）只返回实例 `pid`、上下文 `contextKey`、当前有效授权范围（`allowedRoot` 仅在该上下文有当前有效授权时出现）、项目、操作集与有效期等必要信息，**不返回进程启动时的 `cwd` 目录**；切换、撤销、过期或身份失效后，旧工作空间路径不再出现在状态返回中。`list` 只列出实例 `pid` 与启动时间供定位目标，请用 `status --pid <PID>` 查当前有效范围。
- **Agent 使用建议**：Agent 判断当前权限应优先依据 MCP 工具返回的 `authorization` 与 `SCOPE_DENIED` 等状态码；需要查询状态详情时请用户在终端运行本节的 `mcp-control status`。Agent 在自身沙箱内遇到 `EPERM` 或通道不可达时应如实说明并请用户在终端查询，不应扫描运行目录、翻宿主日志或直连 socket/导入内部模块绕过 CLI。
- `status` 逐上下文显示**当前持续授权目标**与实际状态、授权类别（`preset`）、企业、`workspaceId`、目录、批准项目范围、具体获批 C04 操作 `approvedOperations`、底层动作 `actions`、剩余有效期，并单独列出**待执行的一次性初始化批准目标**（标明“独立目标，不改变上方持续授权目标”）。命令行报告成功时文本与 JSON 一致；查询失败、超时或通道不可达时明确显示 **“状态未知”**。查询失败、超时或通道不可达时明确显示 **“状态未知”** 并返回非零退出码，绝不误报成“无授权”或“已正常”。
- `revoke` 不加 `--context` 时撤销该实例全部上下文（含会话授权与未消费初始化批准）；加 `--context` 只撤销指定上下文。只有服务端复核确认无残留有效授权后才报告“已确认”。
- 定向撤销或进程级身份失效只影响依赖它的上下文，不会误伤持有独立授权的 `sid:...` 会话（保持 EXT-01 已验收语义）；整个实例撤销后所有上下文全部拒绝，单独重批只恢复目标上下文。
- 若撤销返回“未确认”（实例失联、通道断开或超时），命令行返回非零退出码并提示可靠路径：控制恢复后重新撤销；或核实该 PID 为本插件 MCP 进程后执行 `kill <PID>`（进程退出立即清空全部内存授权），或执行 `qoder plugins disable sfde-assistant@local` 禁用插件。
- 普通 CLI `tools/sfde.mjs` 不经过 MCP 可信授权，没有宿主受控绑定时对所有企业范围操作继续返回 `SCOPE_DENIED`（退出码 3）。

## 6. 当前能力限制与安全边界（务必了解）

1. **只读与 `writable` 的区别**：返回里的 `data.writable` 只是文件系统可写状态，不代表授权写入；每次调用临时建立的宿主绑定只携带该业务操作所需的单一底层动作，且服务端先核验具体获批 C04 业务操作名，因此批准了日常写入也不能调用初始化、备份或交接恢复。
2. **本机委托授权 ≠ 企业强认证**：本机批准表示你在本机已有合法权限的前提下，向当前 Qoder 会话委托限定范围；不证明真实企业身份或企业集中授权，也不替代未来企业 OAuth/IdP 准入。
3. **工具边界 vs 操作系统边界**：本授权约束经本插件 MCP 工具的调用；同系统账号其他进程绕过 MCP 直接读写磁盘属于 OS 层边界。
4. **macOS 原生对话框依赖**：批准依赖 macOS 图形会话的 `/usr/bin/osascript`；无图形界面或对话框不可用时安全失败拒绝（`SCOPE_DENIED`），绝不退化为自动批准。
5. **内存授权与会话生命周期**：授权仅保存在 MCP 进程内存（默认 4 小时 TTL，初始化令牌 15 分钟 TTL），关闭会话 stdin EOF 即退出并清空授权，但**工作空间 SQLite 中的业务记录持久保留**；新会话或重启后必须重新取得原生批准，可凭业务键找回既有记录接续工作。
