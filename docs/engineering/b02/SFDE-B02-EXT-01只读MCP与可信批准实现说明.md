# SFDE-B02-EXT-01 第一阶段实现说明 · 可信批准与只读 MCP

第一阶段只开放工作空间检查。安装与操作步骤见[使用说明](../../../adapters/qoder/USER-GUIDE-MCP.md)，冻结版本及验证范围见[验收归档](SFDE-B02-EXT-01-验收归档.md)。

## 1. 组件与模块

| 模块 | 源码 / 包内产物 | 职责 |
|---|---|---|
| 原生批准与候选核验 | `tools/src/approval/native-dialog.ts` → `tools/lib/approval/native-dialog.mjs` | 用固定绝对路径 `/usr/bin/osascript`（无 shell、最小环境变量 `PATH=/usr/bin:/bin`）弹出原生 `display dialog` 与 `choose folder`；解析 `button returned:` 与 `gave up:`，仅严格匹配 `同意只读` 且 `gave up:false` 且退出码 0 才算用户同意；候选目录 `realpath` 与初始化身份读取（已初始化从 `.sfde/workspace.json` 取 `enterpriseRef`） |
| 内存上下文授权表 | `tools/src/approval/context.ts` → `tools/lib/approval/context.mjs` | `ApprovalContextStore` 纯内存持有按上下文键隔离的 `ContextGrant`（仅 `actions:["workspace.read"]`、单根 `allowedRoots`、固定 TTL `expiresAt`、单调 `generation` 与 `grantId`）；处理手动撤销、显式拒绝、冷却与过期状态 |
| 只读工具适配 | `tools/src/mcp/tool-adapter.ts` → `tools/lib/mcp/tool-adapter.mjs` | `workspace_inspect` 工具声明（Schema `additionalProperties:false`、空入参）、授权检查、`HostBindingBroker` → `createOperationResolver` → `requiredActionForOperation` → `runCliRequest`（`workspace.inspect`）调用链、临时 binding `finally` 撤销、异步返回时 `grantId` 仍有效性的迟到结果丢弃检查（E14），以及 `writable` 与只读授权区分的说明字段 |
| MCP stdio 服务端与控制通道 | `tools/src/mcp/server.ts` → `tools/lib/mcp/server.mjs` | 标准行分隔 JSON-RPC stdio（`initialize`/`ping`/`tools/list`/`tools/call`）；每个进程最多 1 个业务工具 `workspace_inspect`；首次无授权按需弹原生确认框（单飞去重）；本地每实例 Unix socket 控制通道（状态/批准请求/撤销）及退出清理 |
| 用户控制 CLI | `tools/src/mcp-control.ts` → `tools/mcp-control.mjs` | `list`/`status`/`approve`/`switch`/`revoke` 用户终端入口；连接正在运行的 MCP 实例 socket，只发起原生确认请求或撤销，本身不能签发任何授权 |

## 2. 信任边界与数据流

1. **批准来源**。MCP 服务端启动原生确认框，直接读取子进程返回的按钮结果。控制请求可以指定候选目录和目标上下文。工具参数、环境变量、策略文件和模型回复都不能授予权限。用户改选目录时，服务端按最终确认的目录及本次授权标识报告结果。
2. **身份核验**。批准前只获取候选目录和身份文件的文件系统元数据。用户同意后，服务端核对版本变化并检查完整受保护路径，再读取身份内容。授权绑定真实根目录、初始化状态、企业和工作空间标识。使用前与返回结果前再次检查绑定，发现身份变化即拒绝访问。
3. **只读调用**。每次调用通过 `HostBindingBroker` 建立临时绑定，交由 C04 的 `runCliRequest` 执行 `workspace.inspect`，完成后撤销临时绑定。普通 CLI 缺少可信绑定时返回 `SCOPE_DENIED` 和退出码 3。
4. **会话隔离**。有会话标识时使用 `sid:<sessionId>`，否则使用 `stdio:<serverPid>`。单会话在没有自身授权记录且未被明确拒绝或撤销时，可使用有效的进程预授权。多会话须独立批准。多个上下文并存时，查询逐项列出状态，批准和切换要求明确指定目标。
5. **定向失效与全部撤销**。指定进程上下文失效时，只有进程授权及依赖该授权的访问失效，独立授权的会话仍然有效。未指定上下文时，撤销所选实例的全部授权。控制通道失联时报告未确认，不能据此认定权限已经失效。
6. **在途请求**。每次新批准或撤销都会更新对应上下文的请求代次，失效的回调无法覆盖新授权。拒绝切换时保留仍然有效的原授权。异步检查结束后再次核对授权标识，已撤销、被替换或过期的结果均丢弃。

## 3. 打包与完整性设计

- 新增 5 个编译入口加入 `distribution/allowlist.json`（`kind:"compiled-typescript"`，包含 `tools/mcp-control.mjs` 由 `scripts/build.mjs` `ENTRY_OUTPUTS` 映射），用户说明 `adapters/qoder/USER-GUIDE-MCP.md` 以 `static-copy` 纳入双包共享清单。
- `.mcp.json` 为 Qoder 宿主专属文件，声明在 `allowlist.hostSpecific.qoder` 并只在 Qoder 包由 `pack-minimal.mjs` 生成（`.qoder-plugin/plugin.json` 设置 `"mcpServers": "./.mcp.json"`）。`release/release-record.json` 新增可选字段 `mcpManifest: {path, sha256}`，`schemas/v1/release-record.schema.json` 同步增加可选属性，`verifyPackage` 对 `.mcp.json` 做路径安全与 SHA-256 核验——因此 `plugin doctor` 的 `package_integrity` 自动覆盖 `.mcp.json` 与新增编译模块，包内篡改任一文件都会报 `DIGEST_MISMATCH`。
- 早期 Qoder CLI/TUI 集成验证使用 `qoderclicn 1.2.2`。配置将协议版本固定为 `2025-11-25`，通过 `initialize` 握手。服务端使用 `node` 和 `${CLAUDE_PLUGIN_ROOT}/tools/lib/mcp/server.mjs` 启动，避免绑定开发机路径。
- 跨包比较 `scripts/check-package.mjs` 与 `pack-minimal.mjs` 均以 `allowlist.hostSpecific` 为准，不维护第二套打包或白名单机制。

## 4. 明确安全边界与已知限制

- 本机批准只表示用户在本地已有合法使用权限前提下向本插件只读工具委托范围，**不证明企业身份或企业集中授权**；企业强身份/强隔离留给未来企业授权方。
- 约束范围限于“经本 MCP 工具的工程调用”。拥有相同 OS 用户权限的其他进程绕过 MCP 直接读写磁盘文件属于 OS 层边界；对具备 macOS Accessibility 权限的进程使用合成键盘/鼠标事件点击原生对话框的强对抗不在本阶段承诺内。默认按钮与取消按钮均设为“拒绝”，避免误按回车同意；120 秒无操作自动按未同意处理。
- `data.writable` 保持 C04 原义（文件系统可写状态），适配层通过工具描述与 `authorization.note` 明示其不等于写入权限，不改 C04 返回契约字段语义。
- 原生对话框要求 macOS 图形会话环境；无图形界面或对话框不可用（`unavailable`）时一律 fail-closed 拒绝，不退化为自动批准。
- 最终候选尚未验证 Qoder Desktop 的安装与弹窗表现。早期 CLI/TUI 验证仅覆盖对应版本。
