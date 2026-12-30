---
name: sfde-workspace
description: 用于在企业工作空间中先确认当前企业、项目、作用域与读写条件，再复用历史任务、成果、引用与修订关系，或在新会话/新位置接续原工程。当用户询问“继续上次的分析/找回原报告/现在是什么口径/换人接手”或需要登记任务、成果、对象、关系、修订、接管时使用，判定身份与权限、给出可核验的接续与未决项；不用于把工作空间建成领域资产库、知识库、统一产品数据库或通用计算平台，也不自行决定企业经营口径或业务派发。
when_to_use:
  - 新会话或新环境需要先确认企业、项目身份与读写条件再查找/接续历史工程
  - 需要按业务键检索原任务、成果、引用、验证、接管或工程经验
  - 需要登记新任务/成果/对象、建立关系、记录修订、查看影响或准备最小交接
exclude:
  - 仅查询一条现成业务定义且无需工作空间记录；不为此建库或新建项目
  - 企业正式领域资产仓库、正式产品数据库或业务工单系统替代
  - 未经授权的跨企业访问、业务派发、名单导出或对真实企业数据的写入
---

# sfde-workspace（企业工作空间与工程接续，S10）

## 适用场景

当用户要求继续以前的分析、找回旧任务/报告/引用、确认当前所在企业与项目、登记新的工程任务与成果、记录上游修订、追查已知影响，或在另一处隔离环境由新会话接手原工程时使用。工作空间只保存获准的最小引用、关系、修订和证据，不保存领域数据原件、原始凭证或整段对话。先判明身份和授权，再做任何检索与写入；身份或授权不清时先询问影响目标的歧义，不按同名项目猜测历史库。

## 排除场景

不用于企业正式领域资产库（DDA/DKA/DOA）、正式产品工作空间或统一业务数据平台；不替代原产品工单与权限；不把临时独立计算或教学样例固化为企业默认口径；不在仅需查阅一条既定定义时强行建库、创建项目或登记记录；不执行跨企业读取、绕行受限入口或未经授权的业务动作。

## 最少输入

用户原始目标或委托、当前获准的企业与项目范围（由 Host 受控绑定提供）、待查找或登记的业务键/用途/来源引用；接续场景还需原任务问题或成果业务键。若只有自然语言声明“我是某企业”“用某路径”，不得当作授权依据；缺少可信 Host 绑定时应说明受限操作无法执行并保留可独立完成的只读咨询或资料查阅。

## 专业判断

- 先核企业与项目身份，再查历史；同名项目、同名目录或同名成果不代表同一身份。
- 区分“已有成果可复用”“需在原处核验”“需补建最小增量”“因权限不足无法展开”四种情况，不用无依据的搜索结果填充缺口。
- 实际使用（used）与仅考虑过（candidate）不同；新修订不自动代表下游已采用，接管提议不改变原维护责任方。
- 关系与反查按对象版本展开，缺失端点区分“域内未知”与“越权范围”，不泄露其他项目或企业的名称、路径与数量。
- 四类工程对象（资源、验证、接管、经验）修订须给出完整属性与理由；旧修订和历史证据保留。
- 教学案例、合成样例与假设不能当作企业事实或已核口径；企业有效口径仍须回原端现行规则核实。

## 按需引用

先定位插件根（`PLUGIN_ROOT=<SKILL_DIR>/../..`，`SKILL_DIR` 为本文件所在目录），通过包内参考查询工具按需加载：

~~~text
node "<PLUGIN_ROOT>/tools/reference-cli.mjs" lookup --query "<用户问题>" --depth meta --json
node "<PLUGIN_ROOT>/tools/reference-cli.mjs" lookup --query "<用户问题>" --depth core --json
~~~

默认先 `meta` 再按需 `core`/`topic`，避免无必要的全量加载；读取返回的 `teachingScope`、`sources[].revision` 与限制说明，外部企业口径须标注未核。

## 工具调用

所有工具必须由本文件位置推导出的插件根绝对路径定位，只调用包内工具，禁止从当前工作目录（cwd）、PATH 同名脚本或作者路径调用：

~~~text
node "<PLUGIN_ROOT>/tools/sfde.mjs" workspace inspect --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" workspace init --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" workspace doctor --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" workspace backup --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" workspace migrate --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" workspace restore --json --input <请求JSON文件或 ->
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
node "<PLUGIN_ROOT>/tools/sfde.mjs" handoff prepare --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" handoff inspect --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" handoff restore --json --input <请求JSON文件或 ->
node "<PLUGIN_ROOT>/tools/sfde.mjs" handoff verify --json --input <请求JSON文件或 ->
~~~

请求采用 C04 信封（`contractVersion`、`requestId`、`input`，写入另带 `operationKey`，企业范围操作须由 Host 受控上下文提供 `bindingRef`），通过标准输入 `--input -` 或已授权输入路径传入。退出码 0=ok、2=partial、3=blocked、1=failed；`blocked` 且 `SCOPE_DENIED` 表示缺少可信宿主授权、绑定过期/撤销或范围越界，应如实说明未执行而不改用参数、环境变量、历史会话或自报 JSON 伪造身份；`REVISION_CONFLICT` 表示基于过期修订或冲突内容，应重新读取当前修订；`SOURCE_CHANGED`、`BACKUP_MISMATCH`、`SCHEMA_INCOMPATIBLE` 分别表示源库前进、备份身份/完整性/版本不符、库版本不兼容，不得绕过或覆盖。工作空间数据库由工具维护，不直接手写 SQLite；初始化前先 `inspect`（只读不建库），备份/迁移/恢复前确认已获相应授权动作。

## 反例

- 看到同名项目或目录就直接沿用旧结果或旧库，不核对当前企业与企业身份。
- 仅查询一条已给定义却先初始化工作空间、创建任务或扫描企业数据。
- 把只考虑过、未实际使用的候选成果在反查受影响范围时当作已采用；或把上游新修订自动宣称为下游已改用。
- 基于过期修订静默覆盖对象，或把交接提议当成正式接管并改变原维护责任方。
- 遇到 `SCOPE_DENIED` 时换用环境变量、历史会话或普通文件重试授权操作。
- 权限收缩或切换企业后仍展示、写入旧环境的迟到结果。

## 完成证据

说明当前企业与项目范围、实际调用的操作及请求事实、状态/退出码与关键返回字段（如 `identityMatch`、`revision`、`paths`、`items`、`conflicts`、`unresolved`），区分实际找回/复用、待原处核验、未决与未核范围；涉及修订或迁移时说明前后版本与保留的旧证据位置；不得声称未实际运行的核验已完成，也不得暴露未授权对象的名称、路径或数量。

## 停止条件

身份与职责已查明并给出可复验结果（或明确 `SCOPE_DENIED`、`REVISION_CONFLICT`、`SOURCE_CHANGED` 原因与下一步补证）时停止；仅只读查阅既定定义且无需持久记录时直接结束；遇身份不清、权限不足、企业口径未定或需要业务动作时暂停并交有权方裁决，不扩展无关登记或操作。

## 组合与交接

与其他能力组合时只传递：当前目标与范围、已核身份与授权条件、已有对象 ID 与修订/业务键、已验来源与未决缺口、下一项判断责任方。需要移交时用最少可导出引用形成清单（`handoff prepare`），新环境重新绑定并逐项复验（`handoff inspect/restore/verify`），不携带绝对路径、原始企业资料或凭证；交接不扩大权限，未确认接管不改变主责。
