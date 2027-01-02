# Qoder 工作空间分级授权与日常工程操作（第二阶段）使用说明

本说明面向个人 FDE：安装 S-FDE Assistant 插件后，你可以让 Qoder 中的 Agent 在**你本人亲自确认的范围与项目边界内**查询、接续并维护企业工程工作空间。本阶段 MCP 开放 **12 项业务工具**（6 项只读、5 项日常工程写入、1 项需逐次单独批准的工作空间初始化），底层全部复用 B02-A / C04 工程模块与契约。

| 分级类别 | 内部名称（代码标识） | 包含的 MCP 工具 | 对应 C04 操作 | 批准方式 |
|---|---|---|---|---|
| 仅检查工作空间（默认只读） | `inspect_only` | `workspace_inspect` | `workspace.inspect` | 原生确认（`同意只读`），会话内有效 |
| 查阅历史工程记录 | `history_read` | `workspace_inspect`、`task_find`、`artifact_find`、`object_find`、`trace_show`、`impact_show` | `workspace.inspect`、`task.find`、`artifact.find`、`object.find`、`trace.show`、`impact.show` | 工作空间内自然语言委托一次申请（推荐）或 `mcp-control approve --preset history-read --project <项目>`，原生确认（`同意只读`），会话内有效 |
| 项目日常工程查询与写入 | `project_write` | 上述 6 项只读 + `task_register`、`artifact_register`、`object_register`、`relation_add`、`revision_record` | 对应 6 项只读 + 5 项日常写 C04 操作 | 工作空间内自然语言委托一次申请（推荐）或 `mcp-control approve --preset write --project <项目>`，原生确认（`同意读写`），框内分列读写清单；会话内连续查询/登记/修订不逐条弹 S-FDE 框 |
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

## 2. 如何批准授权

普通 FDE 日常使用优先走 **2.1 工作空间内一次申请**：你在 Qoder 工作空间对话里用自然语言提出明确的历史查阅或登记/修订需求，Agent 发起一次明确项目的授权申请，你只需在弹出的 **macOS 原生确认框**核对范围并点击同意，**不用手工输入任何批准命令**。`mcp-control.mjs`（见 **2.3**）作为管理与应急入口完整保留，命令、参数与原权限边界不变。

### 2.1 推荐：工作空间内一次申请（无需终端批准命令）

`workspace_inspect` 现有两种调用形式：

1. **`{}`（默认不变）**：只做工作空间只读检查；当前上下文没有可用授权时，仍按原规则弹出默认“仅检查工作空间”（`inspect_only`）原生确认。`{}` 返回普通检查信封，**不含 `accessOutcome` 字段**（该字段只属于显式两字段申请）。
2. **`{ "requestAccess": "history_read" | "project_write", "projectScope": "具体项目" }`（新增显式申请）**：只在 MCP 层解释为你的项目授权申请意图，**绝不透传给 C04**（C04 `workspace.inspect` 实际收到的 `input` 恒为 `{}`，C04 公共契约、Schema 与 32 项操作完全不变）。本次 `workspace_inspect` 自身仍只执行 `workspace.read` 检查；确认通过后建立的是对应级别的会话持续授权，供后续业务工具在同一上下文内直接调用。

#### 什么时候会申请、申请哪一档

| 你的自然语言意图（明确委托） | Agent 一次申请参数示例 | 原生框按钮 | 覆盖范围 |
|---|---|---|---|
| “找回 P1 项目之前的分析任务/成果/口径，接着做” | `{"requestAccess":"history_read","projectScope":"P1"}` | `同意只读` | `workspace.inspect` + `task_find`/`artifact_find`/`object_find`/`trace_show`/`impact_show` 共 6 项只读（同一具体项目） |
| “把这次结论登记到 P1 项目并修订相关口径” | `{"requestAccess":"project_write","projectScope":"P1"}` | `同意读写` | `history_read` 全部 6 项只读 + `task_register`/`artifact_register`/`object_register`/`relation_add`/`revision_record` 共 5 项日常写（同一具体项目） |

- **不探测、不逐档升级、不拒绝重试**：只有你明确委托了历史查阅或持久化登记/修订时才发起上述一次申请；普通咨询、仅用对话中已有材料做分析时不探测工作空间授权。因为 `project_write` 已覆盖 `history_read` 和检查、历史查阅已含检查，Agent 一次直接申请所需最小档，不先申请 `inspect_only`/`history_read` 再逐级弹框；拒绝或未获确认后 Agent 不自动换档、升级或重试。
- **严格参数白名单**：`requestAccess` 只接受字面量 `history_read` 或 `project_write`（不接受 `inspect_only`、`init`、别名或大小写变体）；`projectScope` 只接受**单一具体项目**（拒绝空串、纯空白、首尾空白、`*` 或含 `*` 通配、换行/控制字符，以及零宽字符、双向文本控制符、Unicode 行列分隔符、孤立代理项等危险显示歧义字符）。除这两个字段外拒绝**任何额外字段**（尤其 `root`/`path`/`directory` 等路径字段、`session`/`sessionId`/`context`/`contextKey`、企业或身份字段、`bindingRef`/`preset`/`actions`/`allowedRoots`/`expiresAt`/TTL 等授权参数）。错误输入在弹窗前以 `INVALID_INPUT`（退出码 3、`isError:true`、`authorization.granted:false`）拒绝，零弹窗、不改 epoch、不动现有授权。
- **目录与企业身份由可信侧和本人确定**：模型不能传目录或身份。候选目录取自当前已核工作空间（本上下文已有有效持续授权时取其已核目录）或初次会话目录；原生框显示批准类别、项目范围、真实路径、有效期、确认编号和完整操作清单，你也可在框内点 **“选择其他目录”** 通过系统选目录器人工选择候选目录，随后核对更新后的确认框再决定。点击同意之前，系统只做目录 lstat 元数据检查，**不读取 `.sfde/workspace.json` 受保护身份文件内容**；点击同意后才读取身份元数据并绑定真实企业与 `workspaceId`。
- **不含初始化与引用专项**：`requestAccess` 不能批准 `workspace_init`（初始化仍须每次单独 `approve --preset init`），也不授予或替代 `reference_inspect`/`reference_check`/`reference_verify` 的专项批准（开放受控原端能力时共 12+3 项 MCP 工具，专项边界与既有测试完全不变）。

#### 同会话复用、扩权/换项目与防重弹回退

- **同范围已有效免对话框**：当前上下文已有有效授权覆盖申请级别和项目时（例如已有 `project_write` 再申请 `history_read` 或再次申请 `project_write`），**不弹对话框**，直接复核身份并执行检查。返回的 `authorization.preset`、`projectScope`、`approvedOperations` 和 `accessOutcome` 如实写明**当前真实持有**的级别与范围（例如实际仍持有 `project_write` 就返回 `project_write`，不虚报成刚申请的 `history_read`；若既有批准项目范围是 `*` 覆盖了你的具体项目，也如实返回 `projectScope:"*"`）。此后在该批准的项目与操作范围内连续查、登记、修订都不再弹 S-FDE 授权框。
- **扩权/换项目/切目录只在明确请求且本人批准后生效**：如从 `history_read` 升到 `project_write`、改申请另一项目，或你在原生框内人工选了另一个目录并点击同意，才会替换本上下文目标授权。**拒绝、取消、超时、身份变化或被更新的撤销/切换取代时**，本次调用返回 `status:"blocked"`、`exitCode:3`、`isError:true`、`SCOPE_DENIED`、`authorization.granted:false`、`accessOutcome.granted:false`，**绝不拿旧授权冒充本次申请成功**；同时原有仍合法有效的授权保持不变（`accessOutcome.currentGrant` 只列出仍保留的旧授权信息供核对，其原有范围外调用仍被拒绝，原有范围内查询继续可用）。
- **拒绝/撤销/身份异常后的防重弹与恢复路径**（与既有保护一致）：
  - **持续防重弹抑制**：本上下文在无有效授权时确认未获同意/取消，或你执行过 `revoke`（显式撤销），或绑定身份文件异常导致授权失效后，既有防重弹规则会抑制自动弹窗（状态 `revoked_or_denied`）。此后 `requestAccess` 和 `{}` 都**不会再自动弹 S-FDE 框**：显式 `requestAccess` 返回 `accessOutcome.reason:"auto_prompt_suppressed"` 并附说明；默认 `{}`（含被撤销后调用 `{}`）返回 `SCOPE_DENIED`，**不返回 `accessOutcome` 字段**。如需立即恢复，可由你在 Mac 终端用 `mcp-control approve` 或 `switch` 管理/应急入口显式确认，或开启新会话重新发起；Agent 不会自动重试弹窗。
  - **短暂冷却期**：若原本已有有效授权而扩权/换项目被拒（旧授权保留），或本次确认超时/环境异常，系统只设默认约 60 秒的冷却期（`accessOutcome.reason:"cooldown_active"`），冷却期内不重复弹窗。你可以**立即在终端用 `mcp-control` 管理入口手动确认**，或等冷却结束后**再次明确提出需求**；Agent 不自行定时重试。
- **并发、等待中撤权/切换及相邻保护**：同一上下文相同的并发申请共享同一次原生确认（只弹一次框，全部返回同一真实结果）；等待期间到达的不同范围并发申请直接拒绝且不取消已在展示的确认。等待确认期间你执行了 `revoke` 或 `mcp-control` 切换，迟到点击不会提交旧申请（`reason:"superseded"`），也不会覆盖新范围。若本上下文有**尚未领取的一次性初始化批准**或**正在等待确认的引用专项批准**，新申请会在改变 epoch 之前直接拒绝（`init_approval_pending` / `reference_confirmation_pending`），绝不因新申请把未领取初始化令牌意外作废/消费或取代引用确认；已领取在途初始化执行与已批准的引用专项授权也不受持续工作空间授权更新影响。

#### 授权会话范围与回退（项目授权侧）

- **绑定同一上下文、仅内存保存**：授权只保存在当前 MCP 服务进程内存，绑定宿主注入的可信会话上下文（消息 `_meta` 中的会话 ID 对应 `sid:...`，模型无法通过工具参数自报 `sessionId`/`contextKey` 切换上下文），默认最长 **4 小时** TTL。撤销、工作空间身份变化、到期、Qoder 会话 stdin EOF 或 MCP 进程退出即失效；**不写入磁盘、不跨会话继承**。新开会话必须重新经你本人确认（业务记录本身保留在工作空间 SQLite 中，重新授权后可按业务键找回）。
- **进程级回退严格沿用既有 B02 规则**：仅在上下文自身没有授权记录或撤销/拒绝/身份失效标记、且满足既有进程回退条件时，才可依赖进程级授权；本上下文一旦自身过期、被显式撤销/拒绝或身份失效，**绝不回退继承进程授权**。按上下文撤销不影响其他持有独立授权的会话；整个实例撤销则全部失效。不会因仅有 PID 或自报上下文扩大复用。
- **普通业务工具永不自行弹 S-FDE 授权框**：`task_find`、`task_register` 等工具权限不足时保持 `SCOPE_DENIED` 拒绝。只有当你已明确委托对应历史或持久化事项、且刚未因此被拒绝/未被防重弹抑制时，Agent 才可用一次最小档 `requestAccess` 发起申请；否则如实告知未执行，并给你上述 `mcp-control` 管理命令或新会话路径。普通 CLI（`tools/sfde.mjs`）没有可信宿主绑定仍然一律 `SCOPE_DENIED`（退出码 3），不能作为绕过入口。

### 2.2 宿主工具许可 vs 项目授权（按工具精确配置的会话范围和回退）

这是两套彼此独立的许可，**缺一不可时按各自边界处理，互相不能替代**：

| 层级 | 谁控制、在哪确认 | 作用 | 不代表什么 |
|---|---|---|---|
| **宿主工具许可** | Qoder CLI `--allowed-tools`、Qoder 会话内工具权限菜单/按工具允许设置 | 允许 Qoder 调用某个 MCP 工具而不弹宿主工具菜单 | 不代表 S-FDE 已授予企业、项目或历史/写入权限 |
| **S-FDE 项目授权** | 插件 MCP 服务端弹出 **macOS 原生确认框**（或 `mcp-control` 触发的原生框），由你本人点击确认 | 在服务端内存建立绑定具体企业身份、真实目录、具体项目、固定操作集、TTL 与 epoch 的持续授权，C04 每次执行前后核验 | 不会替你免除未配置工具的宿主工具菜单；也不修改宿主设置 |

- **实测事实**：PMA 已在隔离 **Qoder CN CLI 1.2.9 default 模式**以 `--allowed-tools mcp__sfde-workspace__workspace_inspect` 实测：`workspace_inspect` 连续两次检查成功、不弹宿主工具菜单；但未列入的 `task_find` **仍有宿主菜单**。因此你看到 `task_find` 等工具弹出菜单时，那是 **Qoder 的工具许可菜单**，不是本插件的项目授权框（本插件的框标题与按钮为“同意只读 / 同意读写”，并列出企业/目录/项目与 C04 操作清单）。
- **已实测的 `permissions.allow` 精确配置（仅限下述范围，由你本人操作）**：PMA 已在隔离 **Qoder CN CLI 1.2.9** 的 **default 配置**下，将 `permissions.allow` 精确设为只列以下两个只读工具名后实测：`workspace_inspect({requestAccess:"history_read",projectScope:"p1"})` 由你本人完成一次项目原生批准，随后两次 `task_find` 均返回 `ok`，**无额外宿主菜单、无需手工命令**。配置片段如下：

  ```json
  {
    "permissions": {
      "allow": [
        "mcp__sfde-workspace__workspace_inspect",
        "mcp__sfde-workspace__task_find"
      ]
    }
  }
  ```

  - **保留其它设置、由本人合并**：上面只是片段；如需持久保存，请你本人把它合并进你所用 Qoder 设置（`settings.json`）的 `permissions.allow` 数组，**保留其它已有设置与已有 allow 条目**，不要用片段覆盖整个文件。插件和 Agent **不替你改配置、不写宿主设置**。
  - **撤回方法**：由你本人从该设置的 `permissions.allow` 数组中删除上述一个或两个精确工具名（保留其余设置和条目），保存后按宿主规则新开/重启 CLI 会话使配置生效。撤回宿主免菜单项**不等于撤销已建立的 S-FDE 项目授权**；如需同时收回项目权限，另按 **2.3 节 / 第 5 节** 的 `mcp-control revoke` 管理/应急入口或开启新会话处理。
  - **不允许整服务免审、不扩大实测承诺**：不要配置 `mcp__sfde-workspace` 或 `mcp__sfde-workspace__*` 等整服务/通配放行，也不允许借免菜单配置绕过 S-FDE 项目授权与原生确认。上述实测**只覆盖隔离 Qoder CN CLI 1.2.9 default 配置下的这两个只读工具**，不承诺其它工具、写工具、初始化或其它版本/模式也不弹宿主菜单；未列入工具仍可能出现宿主菜单。
- **按工具精确配置的会话范围**：若你希望某个 Qoder 会话内调用指定工具时不反复出现宿主工具菜单，由你本人按当前 Qoder CLI 版本支持的参数形式，在启动时用 `--allowed-tools` **逐项精确列出工具全名**（例如只读会话只列 `mcp__sfde-workspace__workspace_inspect`、`mcp__sfde-workspace__task_find`、`mcp__sfde-workspace__artifact_find`、`mcp__sfde-workspace__object_find`、`mcp__sfde-workspace__trace_show`、`mcp__sfde-workspace__impact_show`；确需宿主也不弹写工具菜单时，再显式加 `mcp__sfde-workspace__task_register`、`mcp__sfde-workspace__artifact_register`、`mcp__sfde-workspace__object_register`、`mcp__sfde-workspace__relation_add`、`mcp__sfde-workspace__revision_record`），或在宿主会话权限设置中**按单个精确工具**选择会话内允许。只列你确实打算让模型调用的精确工具名，不要图省事放行整服务。
  - **会话范围**：命令行 `--allowed-tools` 作用于本次 CLI 启动的会话；宿主会话内“本次会话允许”按宿主会话规则作用于该会话。**新开 CLI 会话若未再次携带该参数（且你未自行保存宿主配置）不会自动继承**；S-FDE 项目授权同样不跨会话继承。
- **回退方式**：
  - 若只把 `workspace_inspect` 放进了 `--allowed-tools`，对话内的一次项目申请和 macOS 原生确认照常可用；随后 Agent 调用 `task_find`/`task_register` 时可能出现 **Qoder 宿主菜单**——你可以在该菜单里对这一个精确工具选择会话内允许（若宿主提供该选项），或下次启动把所需精确工具名一并列入 `--allowed-tools`。这只是放行宿主工具调用，S-FDE 已批准的项目授权本身继续有效，不需重复点 S-FDE 框。
  - 若 S-FDE 项目授权未获批准、被拒后处于防重弹或已撤销，即使工具已在 `--allowed-tools` 里或你点了宿主菜单同意，业务工具仍返回 `SCOPE_DENIED`、不执行、不读未授权数据；回退路径是 **2.3 节的 `mcp-control` 管理命令**或按 S-FDE 提示开启新会话重新确认。
- **不自动写宿主设置，也不把放行/权限/命令当批准**：插件和 Skill **不会写入或修改任何宿主设置**（不改 `settings.json`、`.qoder` 配置、`.mcp.json`、环境变量或宿主权限文件），所有 `--allowed-tools` 或会话工具权限变更都由你本人显式操作。**YOLO 模式、跳过权限确认类标志、整服务放行（如 `mcp__sfde-workspace` 或 `mcp__sfde-workspace__*` 通配）、宿主普通文件权限（`data.writable`）、宿主工具菜单点击同意、运行一条命令或输入命令文本本身，都不是 S-FDE 项目批准**：它们不会在服务端创建任何 `ContextGrant`，也绕不过 C04 的动作、操作名、项目范围与身份核验。`mcp-control` 命令能建立授权，唯一原因仍是它调起了原生确认框且你本人点击了确认按钮并通过了服务端 epoch 与身份核验。

### 2.3 管理与应急：终端控制入口 `mcp-control.mjs`（原命令保留）

在 Mac“终端”运行插件包内入口（`<插件目录>` 可在 Qoder 插件详情或 `qoderclicn plugins list --json` 的 `installPath` 查到）。适用于：查询当前精确状态、跨目录/多实例精确管理、显式切换或撤销、以及 **2.1** 所述防重弹抑制后需要立即恢复授权的场景：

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
- **项目范围由批准过程确定**：业务工具参数里的 `projectScope` 只能等于或缩小已批准项目（即批准具体项目时不能传入其他项目；`--project "*"` 时才可查询/登记任一项目，但仍受同项目关系约束）。唯一例外是 2.1 的 `workspace_inspect` 显式申请参数 `projectScope`：它表示申请哪个具体项目，必须经你本人原生确认后才写入授权，绝不会直接传给 C04 或自授权限。`bindingRef`、`enterpriseRef`、`allowedRoots`、`actions`、`expiresAt` 等权限字段模型一律不能传，传入即拒绝。
- **多实例/多会话上下文**：同时开着多个 Qoder 会话时，先用 `list` 或 `status` 查 PID 并加 `--pid <PID>`；同一 MCP 实例内存在多个会话上下文时再加 `--context <contextKey或sessionId>` 指定目标，否则命令明确拒绝而不会批给别的会话。
- **切换项目或工作空间**：使用 `switch --root <新目录> --preset write --project <新项目>`（或历史查阅 `switch --preset history-read --project <新项目>`，仅检查场景 `switch --root <新目录>`）。用户在原生框点“同意”才替换该上下文原范围；若点“拒绝/取消”，**原有仍合法有效的授权保持不变**（只进入短暂自动弹窗冷却），拒绝扩大写权限不会弄丢原有只读权限。
- **`switch --preset init` 明确不允许**：初始化不是工作范围切换方式，CLI 和服务端都会拒绝（返回 `INVALID_SWITCH_PRESET`，不弹窗、不建令牌、不改现有授权）。`approve --preset init` 只是独立批准一次初始化，**不会切换当前持续读写目标**；初始化成功后如果要在新工作空间工作，必须显式 `switch --preset write`（或 `history-read`）批准新目录的持续范围。
- **身份读取时机**：在你点击同意之前，插件只看候选目录的目录名、真实路径与文件状态，**批准前不读取** `.sfde/workspace.json` 身份文件内容、SQLite 数据库或任何业务文件；只有你点击同意后才读取身份元数据完成绑定。
- 原生确认框默认按钮与取消按钮均为 **“拒绝”**（误按回车会触发默认“拒绝”），120 秒无操作自动超时按未同意处理；按 Esc、关闭或取消（AppleScript 常见返回 `-128`）属于**未获确认**，不必然等于你本人明确点击了“拒绝”按钮，插件与 Agent 按“本次未获同意”说明和处理，不把它断言为本人明确拒绝。批准后模型无法替你点击或伪造结果；其他已有授权也不能继承给独立会话。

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
