---
name: sfde-workspace
description: 用于在企业工作空间中先确认当前企业、项目、作用域与读写授权，再复用历史任务、成果、引用与修订关系，或在新会话/新位置接续原工程。当用户询问“继续上次的分析/找回原报告/现在是什么口径/换人接手/登记这次任务与成果/记录口径修订并查影响”或需要登记任务、成果、对象、关系、修订时使用，判定身份与权限、给出可核验的接续与未决项；不用于把工作空间建成领域资产库、知识库、统一产品数据库或通用计算平台，也不自行决定企业经营口径或业务派发。
when_to_use:
  - 新会话或新环境需要先确认企业、项目身份与读写授权再查找/接续历史工程
  - 需要按业务键检索原任务、成果、引用、验证、接管或工程经验
  - 在已获批准项目日常写入范围内需要登记新任务/成果/对象、建立关系或记录修订、查看影响
exclude:
  - 仅查询一条现成业务定义且无需工作空间记录；不为此建库或新建项目
  - 企业正式领域资产仓库、正式产品数据库或业务工单系统替代
  - 未经授权的跨企业访问、业务派发、名单导出或对真实企业数据的写入
---

# sfde-workspace（企业工作空间与工程接续，S10）

## 适用场景

当用户要求继续以前的分析、找回旧任务/报告/引用、确认当前所在企业与项目、登记新的工程任务与成果、记录上游修订、追查已知影响时使用。Qoder 插件内置的 MCP 工具（`workspace_inspect`、`task_find`、`artifact_find`、`object_find`、`trace_show`、`impact_show`、`task_register`、`artifact_register`、`object_register`、`relation_add`、`revision_record`、`workspace_init`）是企业工作空间读写与接续的优先入口：它们走用户本机原生确认授权与统一 C04 契约。工作空间只保存获准的最小引用、关系、修订和证据，不保存领域数据原件、原始凭证或整段对话。先判明身份和授权，再做检索与写入；同名项目、同名目录或同名成果不代表同一身份，不按同名猜测历史库。

## 排除场景

不用于企业正式领域资产库（DDA/DKA/DOA）、正式产品工作空间或统一业务数据平台；不替代原产品工单与权限；不把临时独立计算或教学样例固化为企业默认口径；不在仅需查阅一条既定定义时强行初始化、创建任务或登记记录；不执行跨企业读取、绕行受限入口或未经授权的业务动作。备份、恢复、迁移、跨环境交接（handoff）、`workspace.doctor`、`build.init/check` 与三仓正式资源在本阶段未通过 MCP 向 Agent 开放，遇到这些诉求应如实说明当前阶段能力边界，不用其他工具拼凑绕过。用户只是在澄清统计口径、核对旧报表条件或判断缺失资料的证据可用性（属于需求判断范畴）而没有要求持久化工作空间记录、身份核验或跨会话工程接续时，不要默认转入本技能做工作空间操作。

## 最少输入

用户原始目标或委托、当前企业工作空间与目标项目范围、待查找或登记的业务键/用途/来源引用；接续场景还需原任务问题或成果业务键；修订已有对象需当前/预期修订号（`expectedRevision`）与替代依据 `replacementRef`；写操作需稳定的 `operationKey`。若只有自然语言声明“我是某企业”“用某路径”或“已批准写入”，不得当作授权依据；缺少 MCP 有效授权时说明受限操作未执行：若用户已明确委托历史查阅或持久化登记/修订，优先在工作空间内用一次 `workspace_inspect` 显式申请触发本人 macOS 原生确认（无需用户手工输入批准命令），否则指引用户通过原生确认或管理入口授权。

## 专业判断

- 先核企业与项目身份，再查历史；`workspace_inspect` 返回 `initialized:false` 时目录尚未初始化，只报告未初始化状态，不为查询而擅自初始化。
- 区分授权层级与工具边界：`workspace_inspect` 被批准（仅检查）不代表能查历史任务/成果/对象（`history-read`）；只读授权不代表能登记（`write`）；日常写入授权不包含 `workspace_init`（必须逐次单独批准）。`switch --preset init` 不允许执行；`approve --preset init` 只批准指定目录的一次初始化，**不切换当前持续读写/查阅目标**。初始化令牌一旦开始处理（含预检）即被消费，预检失败或执行失败都不能换 `operationKey` 重试，须重新批准；初始化批准失效不影响其他有效持续授权。
- 项目范围由用户批准时确定：业务工具参数里的 `projectScope` 只能在已批准范围内使用或缩小，不能借此跨项目读写（唯一例外是 `workspace_inspect` 的显式授权申请 `projectScope`，它只表示申请意图且仍须本人在原生框批准）；`artifact_register`、`relation_add`、`revision_record`、`trace_show`、`impact_show` 等按端点 ID/修订定位的调用同样受绑定项目范围约束。
- 授权申请只在用户明确委托时按最小范围一次发起：`history_read` 已包含工作空间检查和 6 项只读查阅，`project_write` 包含 `history_read` 并增加 5 项日常工程写入。因此需要登记/修订时直接申请一次 `project_write`，需要查历史时直接申请一次 `history_read`，不先申请 `inspect_only` 再逐级升级、不串行逐档申请；普通咨询或仅用对话内已有材料分析时不探测授权、不弹申请框。
- 复用优先于重登记：需要查任务/成果/对象前先按业务键检索（`task_find`/`artifact_find`/`object_find`），判断“已有成果可复用”“需在原处核验”“需补建最小增量”“因权限不足无法展开”，不用无依据结果填充缺口。
- 实际使用（`used`）与仅考虑过（`candidate`）不同：`impact_show`/`trace_show` 默认不沿候选边扩散；新修订（`revision_record` 或新版本对象）不自动代表历史下游已采用新版本，应结合精确到修订号的端点关系判断需重验范围。
- 幂等与并发纪律：同一写入意图重试必须复用同一 `operationKey` 和相同业务内容；相同业务键内容不同、或 `expectedRevision` 与当前修订不一致会返回 `REVISION_CONFLICT`，此时先重新查询当前修订再判断是否修订，绝不盲目换键重复写或覆盖历史。关系端点必须带真实存在的 `type`、`id`、`revision` 与有依据的 `basisRef`。
- 四类工程对象（Resource、Verification、Handover、Experience）修订须给出完整 `attributes` 与理由；只登记必要引用与属性，不复制三仓资产原件或产品原始数据。
- 写入在途授权变化的返回语义：判断写入结果以 `writeOutcome.committed` 与授权状态共同为准：`writeOutcome.committed === false` 表示本次未提交或已回滚；`writeOutcome.committed === true` 且结果因授权失效被拦截（`data:null`）表示数据已提交但受保护结果未交付，需重新授权后用原 `operationKey` 核实；若无法确认实际提交状态，如实说明状态待核实，不得认定“未执行”或盲目换键重试。教学案例、合成样例与假设不能当作企业事实或已核口径。

## 按需引用

先定位插件根（`PLUGIN_ROOT=<SKILL_DIR>/../..`，`SKILL_DIR` 为本文件所在目录），通过包内参考查询工具按需加载：

~~~text
node "<PLUGIN_ROOT>/tools/reference-cli.mjs" lookup --query "<用户问题>" --depth meta --json
node "<PLUGIN_ROOT>/tools/reference-cli.mjs" lookup --query "<用户问题>" --depth core --json
~~~

默认先 `meta` 再按需 `core`/`topic`，避免无必要的全量加载；读取返回的 `teachingScope`、`sources[].revision` 与限制说明，外部企业口径须标注未核。

## 工具调用

MCP 工具由 Qoder 插件自动加载，直接按工具名调用（参数即各工具 Schema 声明的业务字段，写操作另带 `operationKey`/`expectedRevision`），不要传 `bindingRef`、`enterpriseRef`、`allowedRoots`、`actions`、`expiresAt` 等权限字段。Agent 不能自行批准授权，只能发起申请并由本人点击 macOS 原生确认框，不反复自动触发弹窗。

**工作空间内一次授权申请（优先入口，无需用户手工输入批准命令）**：`workspace_inspect` 接受两种入参：

- `{}`：默认行为完全不变，只检查工作空间；未授权时按既有规则可能弹出默认 `inspect_only` 确认。
- 精确两字段 `{ "requestAccess": "history_read" | "project_write", "projectScope": "具体项目" }`：仅由 MCP 层解释为一次项目授权申请，传给 C04 `workspace.inspect` 的输入恒为 `{}`，不透传 `requestAccess`/`projectScope`，公共 C04 契约不变；本次工具仍只执行只读检查，同时建立/确认对应持续授权供后续业务工具在同会话复用。

申请与结果纪律：

1. **只在用户明确委托历史查阅或持久化时按最小范围一次申请**（自然语言触发即可，如“找回 P1 项目之前的任务接着做”对应 `history_read`，“把这次结论登记到 P1 并修订口径”对应 `project_write`）。普通咨询与现有材料分析不探测；不串行逐档申请；拒绝后不自动升级、不换档重试、不循环重试。
2. **严格参数与身份边界**：只接受上述两字段，拒绝任何额外字段（尤其 `root`/`path`/`directory` 等路径参数、`session`/`sessionId`/`context`/`contextKey`、企业/身份参数、`bindingRef`/`preset`/`actions`/`allowedRoots`/TTL 等授权参数），也不传 `inspect_only`/`init` 等其他 `requestAccess` 值。`projectScope` 只写单一具体项目（非空、不含 `*`、无首尾空白、无控制/换行符、无零宽/双向文本等危险显示歧义字符），它不是在业务调用里自授范围。模型不能指定目录或身份；候选目录取当前已核工作空间（本上下文有效授权目录）或初次会话目录，本人在原生框核对真实路径，并可用框内“选择其他目录”人工选目录后再确认；点击同意前不读取受保护身份文件内容。
3. **复用、扩权与真实返回**：同范围已有效（如 `project_write` 覆盖 `history_read`、同级同项目或既有批准范围已覆盖申请项目）免对话框，返回的 `authorization.preset`、`projectScope`、`approvedOperations` 与 `accessOutcome` 如实写明**当前真实持有**的级别和范围（不会因降级申请把 `project_write` 虚报成 `history_read`）。扩权、换项目或切换目录必须本人明确请求并点原生框同意才生效；显式申请遇拒绝、取消、超时、身份变化或被更新的撤销/切换取代均返回 `blocked/SCOPE_DENIED`（`isError:true`、`authorization.granted:false`、`accessOutcome.granted:false`），**不以旧权冒充本次申请成功**，但原有仍合法有效的持续授权保留（`accessOutcome.currentGrant` 仅说明仍保留的旧授权，其范围外调用继续拒绝）。原生 `-128` 多为取消/关闭，属于未获确认，不必然等于本人明确点“拒绝”；按未获同意说明，拒绝或未获确认后都不自动重试。
4. **防重弹、并发与相邻边界**：无既有有效授权时未获确认/取消，或此前被显式撤销/身份文件异常失效后，既有防重弹会抑制自动弹窗：`requestAccess` 返回 `auto_prompt_suppressed`（`accessOutcome.reason`），`{}` 只返回 `SCOPE_DENIED` 且**不返回 `accessOutcome` 字段**（被撤销后调用 `{}` 亦如此），两者都不再自动弹 S-FDE 框；立即恢复可由用户在 Mac 终端用 `mcp-control approve`/`switch` 管理/应急入口显式确认或在新会话发起。已有有效授权下扩权/换项目未获确认或单次超时只进入短暂冷却（默认约 60 秒，`cooldown_active`）：冷却期内不重弹，用户可立即走 `mcp-control` 管理/应急入口，或冷却结束后再次明确委托。相同并发申请共享一次确认；不同并发申请不取消已在等待的确认、也不排队稍后补弹。本上下文有尚未领取的一次性初始化批准或等待中的引用专项确认时，申请会在改 epoch 前直接拒绝（`init_approval_pending`/`reference_confirmation_pending`），不消费/失效该初始化令牌、不取代引用确认。`requestAccess` 永远不能批准 `workspace_init`（初始化仍走下方 `approve --preset init` 单次批准）或 `reference_*`（引用专项仍须单独批准）。
5. **其余业务工具授权不足保持拒绝、不弹 S-FDE 授权框**：`task_find`、`task_register` 等收到 `SCOPE_DENIED` 时不自行弹窗。仅当用户明确委托了对应历史或持久化事项、且本次申请未刚被拒绝/未处于防重弹限制时，才可补发**一次**上述最小档 `requestAccess`；否则向用户说明缺口和上面给出的管理入口/新会话路径后停止。申请超时/中断导致不确定授权是否生效时，不要猜，可用一次 `{}` 或在业务调用返回中核对 `authorization.preset` 与 `approvedOperations`，仍不足即停。

**会话范围、回退与 mcp-control 管理/应急入口**：S-FDE 项目授权只保存在 MCP 进程内存中，绑定宿主提供的可信会话上下文（`_meta` 会话 ID 对应的 `sid:...`，模型参数不能自报），默认最长 4 小时，随撤销、身份变化、到期、会话 EOF 或 MCP 进程退出失效，**不写盘、不跨会话继承**，新会话须重新由本人确认；进程级回退严格沿用既有 B02 规则（本上下文无自身授权记录/撤销且符合既有进程回退条件时才可依赖进程授权，本上下文自身过期、被撤销/拒绝或身份失效后绝不回退到进程授权，也不因仅有 PID 或自报上下文扩大复用）。原有 `mcp-control.mjs` 命令全部保留，作为**管理与应急入口**（以及防重弹后恢复、状态核查、精确指定目录/多上下文管理和撤销的回退）：

~~~text
node "<PLUGIN_ROOT>/tools/mcp-control.mjs" status
node "<PLUGIN_ROOT>/tools/mcp-control.mjs" approve --root <工作空间目录>                       # 仅检查工作空间（inspect_only）
node "<PLUGIN_ROOT>/tools/mcp-control.mjs" approve --preset history-read --project <项目> --root <目录>
node "<PLUGIN_ROOT>/tools/mcp-control.mjs" approve --preset write --project <项目> --root <目录>
node "<PLUGIN_ROOT>/tools/mcp-control.mjs" approve --preset init --root <目录> --enterprise <企业标识>   # 单次初始化批准
node "<PLUGIN_ROOT>/tools/mcp-control.mjs" switch --preset write --project <新项目> --root <新目录>
node "<PLUGIN_ROOT>/tools/mcp-control.mjs" revoke --all
~~~

多实例或多会话上下文时需按提示加 `--pid <PID>` 和 `--context <contextKey或sessionId>`。切换持续查阅或写入目标须用 `switch --preset history-read` 或 `switch --preset write` 并指定新项目范围；`switch --preset init` 会被明确拒绝。`approve --preset init` 单次批准后仅能发起一次 `workspace_init`（含预检失败即消费），且不改变当前持续读写目标；要在初始化后的新工作空间工作须另行 `approve` 或 `switch` 批准其持续范围。

**宿主工具许可与项目授权严格分开**：Qoder 的 `--allowed-tools`（如 `--allowed-tools mcp__sfde-workspace__workspace_inspect`）或宿主会话内的工具权限菜单只决定宿主是否允许模型调用某个 MCP 工具而不弹宿主工具菜单。已在隔离 Qoder CN CLI 1.2.9 default 模式实测：仅配置 `--allowed-tools mcp__sfde-workspace__workspace_inspect` 时 `workspace_inspect` 连续两次检查成功，但未列入的 `task_find` 仍有宿主菜单——该菜单是**宿主工具许可**，不是 S-FDE 的项目授权框；反过来，宿主放行了 `task_find` 也不代表取得了项目历史查阅权限。用户如需在同一会话减少宿主工具菜单，应由用户本人按当前宿主 CLI 支持的形式用**精确工具名**（如 `mcp__sfde-workspace__workspace_inspect`、`mcp__sfde-workspace__task_find` 等逐项列出该会话实际需要的工具）配置 `--allowed-tools`，或使用宿主会话内按工具允许选项。其会话范围限于本次 CLI/宿主会话（`--allowed-tools` 随本次启动参数生效，宿主会话内选择按宿主会话规则生效）；新会话未再次携带或配置时不自动继承，S-FDE 项目授权本身也不跨会话继承。若已配置 `workspace_inspect` 但 `task_find` 未列入而出现宿主菜单（回退路径），用户可在宿主会话内对该精确工具点允许，或在下次启动时把所需精确工具名加入 `--allowed-tools`；这不改变已取得的 S-FDE 项目授权状态。插件与 Agent **绝不自动写宿主设置**（不写 `settings.json`、`.qoder` 配置、`.mcp.json`、环境变量或权限配置文件），也不建议用 YOLO、跳过权限确认标志或整服务放行来消除项目授权确认：**YOLO、整服务放行（如 `mcp__sfde-workspace` 或 `mcp__sfde-workspace__*` 通配）、宿主普通权限/工具菜单同意、普通磁盘权限（`writable`）以及命令文本本身都不是 S-FDE 项目批准**；`mcp-control approve` 之所以生效，是因为触发了原生确认框并由本人点击确认且通过 epoch 与身份核验，而不是因为输入了一条命令。

隔离 Qoder CN CLI 1.2.9 default 配置另已实测：`permissions.allow` 精确只列 `mcp__sfde-workspace__workspace_inspect` 与 `mcp__sfde-workspace__task_find` 时，`workspace_inspect` 申请 `history_read`（`p1`）经本人一次原生批准后，两次 `task_find` 均 `ok`、无额外宿主菜单。持久配置由用户本人合并进其 `settings.json` 的 `permissions.allow`（保留其它设置与条目，Agent 不代写）；撤回即由本人从该数组删除对应精确条目（保留其余配置）并重开/重启会话，撤回宿主放行不等于撤销 S-FDE 项目授权。仅这两个只读工具、该版本/default 配置已实测，不承诺其它工具/版本/模式；禁止整服务或通配放行代替逐工具许可，也不替代 S-FDE 原生项目批准。

**权限判断与控制入口分工**：Agent 判断“当前能做什么、缺什么授权”首先依据 MCP 业务工具返回中的 `authorization`（`granted`、`scope`、`preset`、`approvedOperations`）与 `status`/`issues`（如 `SCOPE_DENIED` 说明该操作未获批准或已失效），不能靠猜测或文件搜索推断权限。上面的 `mcp-control.mjs`（`status`/`approve`/`switch`/`revoke`）是**用户在 Mac 终端执行**的控制入口：Agent 需要确切了解当前企业、批准目录、项目范围、操作集，或遇到防重弹需管理入口恢复、需显式切换/撤销授权时，向用户说明用途并给出对应 `mcp-control` 命令请用户在终端运行并反馈结果（不要把 socket 直连当作 Agent 自己的执行通道）。若 Agent 在自身沙箱里查询状态遇到 `EPERM`、socket 不可达或状态不明，必须如实说明“当前环境内无法查询授权控制状态”并请求用户在终端执行 `status`；严禁扫描整个宿主运行根/临时目录、翻宿主会话日志、读取控制实例 `.json` 描述文件或 `.sock`、或用 `import` 加载插件内部模块调用底层 `sendControlRequest` 绕过正式 CLI 入口。判断当前有效目录一律以当前有效授权返回的 `allowedRoot`（或 `status` 中 active 状态的 `allowedRoot`）为准，进程启动 `cwd` 只是历史启动位置；**切换到新企业/项目或撤销后，陈述当前范围时只写当前有效范围，不要复述切换前或已失效工作空间的旧路径、名称或历史记录**（用户明确要求做合规对比且均在各自批准范围内时除外）。

普通 CLI 由本文件位置推导出的插件根绝对路径定位，只调用包内工具，禁止从当前工作目录（cwd）、PATH 同名脚本或作者路径调用。普通 CLI 无可信 Host 绑定时对企业范围操作一律 `SCOPE_DENIED`，不能作为绕过 MCP 授权的替代入口：

~~~text
node "<PLUGIN_ROOT>/tools/sfde.mjs" workspace inspect --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" task find --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" task register --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" artifact find --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" artifact register --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" object register --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" object find --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" relation add --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" revision record --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" trace show --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" impact show --json --input <请求JSON文件或 ->
~~~

MCP 的 `workspace_init` 已经开放，但每次初始化均须用户独立的一次性可信批准（`approve --preset init`），日常工程写入授权不包含初始化权限，初始化也不会自动切换持续读写授权目标。包内普通 CLI 仍保留 `workspace init`、备份/恢复/迁移、`handoff prepare` 等命令定义：普通 CLI 缺少可信绑定时不能执行受保护的企业操作；备份、恢复、迁移和交接仍未在本阶段 MCP 开放。C04 信封使用 `contractVersion`、`requestId`、`input`（写入另在信封顶层带 `operationKey`，修订带 `expectedRevision`，`bindingRef` 仅由可信宿主绑定注入）；退出码 0=ok、1=failed、2=partial、3=blocked。`blocked` 且 `SCOPE_DENIED` 应结合发生阶段与 `writeOutcome` 说明：执行前明确拒绝（含普通 CLI 缺少可信绑定）表示未执行；`writeOutcome.committed:false` 表示未提交或已回滚；`writeOutcome.committed:true` 且结果因授权失效被拦截表示已提交但受保护结果未交付、需重新授权核实；无法确认提交状态时表示状态待核实，不得盲目重试。`REVISION_CONFLICT` 表示幂等键内容冲突或预期修订过期，应重新读取当前修订；`ENDPOINT_UNKNOWN` 表示端点未登记、类型不符或指定修订不存在。工作空间数据库由工具维护，不直接手写 SQL。

## 反例

- 看到同名项目或目录就直接沿用旧结果或旧库，不核对当前企业与 `workspaceId`。
- 仅查询一条已给定义却先初始化工作空间、创建任务或扫描企业数据。
- 把只批准 `workspace_inspect` 的授权当成可查询全部历史，或把只读/日常写入授权当成可执行初始化、备份、恢复或交接恢复。
- 把只考虑过（`candidate`）的成果在影响反查时当作已采用（`used`）；或把上游新修订自动宣称为下游已改用。
- 每次重试生成新的 `operationKey` 导致重复登记；或基于过期 `expectedRevision` 静默覆盖对象。
- 遇到 `SCOPE_DENIED` 时改用环境变量、自报 JSON、普通 CLI 参数或通用入口伪造授权；或在权限收缩/切换后继续使用旧结果。
- 普通咨询或仅用现有材料分析时探测性调用 `requestAccess`；或为一次登记先 `inspect_only` 再 `history_read` 最后 `project_write` 串行逐档弹窗（应一次申请 `project_write`）；被拒后自动换档或自动重试。
- 把宿主 `--allowed-tools`、工具菜单点同意、YOLO 或整服务放行当成已获企业项目授权；或在 `requestAccess` 被拒后用旧授权冒充本次申请成功（应看 `accessOutcome.granted` 与真实 `preset`/`projectScope`）。
- 切换企业/项目后仍把进程启动目录或之前 `status` 里看到的旧工作空间路径当作当前范围复述给用户；或状态查询受阻时扫描目录、翻宿主日志、读控制实例文件、import 内部模块绕过 CLI 查询状态。
- 误把返回 `writeOutcome.committed:true` 的已提交写入当成未执行而换 `operationKey` 重写，产生重复业务记录。

## 完成证据

说明当前企业、`workspaceId` 与批准项目范围、实际批准类别（`preset`）与 `approvedOperations`、实际调用的工具与状态/退出码及关键返回字段（`initialized`、`identityMatch`、`items`、`coverage`、`revision`、`previousRevision`、`created`、`paths`、`limitations`、`writeOutcome`），区分实际找回/复用、待原处核验、未决与未核范围；涉及修订时说明新旧修订号、旧修订仍可按指定 revision 找回、哪些下游仍绑定旧修订需重验；不得声称未实际运行的核验已完成，也不得暴露未授权对象的名称、路径或数量。

## 停止条件

身份与授权已查明并给出可复验结果（或明确 `SCOPE_DENIED`、`REVISION_CONFLICT`、`ENDPOINT_UNKNOWN` 原因与需用户执行的授权/补证动作）时停止；仅只读查阅既定定义且无需持久记录时直接结束；遇身份不清、权限不足、需要备份/迁移/交接等未开放能力或需要业务动作时暂停并交用户/有权方裁决，不扩展无关登记或操作。

## 组合与交接

与其他 Skill 组合时只传递：当前目标与项目范围、已核企业/`workspaceId` 与授权类别、已有对象 ID 与精确修订号/业务键、已验来源与未决缺口、下一项判断责任方。跨环境交接与正式接管属于后续阶段能力（本阶段 MCP 未开放 `handoff prepare` 等交接操作），当前只能用普通可携带的业务键/来源引用与未决清单交接线索，不能导出整库、绝对路径、原始资料或凭证，也不能用未开放入口强行恢复。
