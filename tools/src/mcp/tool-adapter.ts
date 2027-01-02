import { HostBindingBroker, REFERENCE_CHECK_ACTION, REFERENCE_INSPECT_ACTION, REFERENCE_VERIFY_ACTION, requiredActionForOperation, type ReferenceOperation } from "../core/binding.ts";
import { runCliRequest } from "../core/contract.ts";
import { validateSchema } from "../core/json-schema.ts";
import { existsSync, lstatSync } from "node:fs";
import { WorkspaceIssueError, WORKSPACE_LAYOUT_VERSION, WORKSPACE_SCHEMA_VERSION, loadSqlite } from "../workspace/runtime.ts";
import { runWithCommitBoundary } from "../workspace/store.ts";
import { identityBindingMatches, readIdentityBinding } from "../approval/native-dialog.ts";
import {
  DAILY_WRITE_C04_OPS,
  GRANT_PRESET_SPECS,
  READ_HISTORY_C04_OPS,
  REFERENCE_CHECK_OPERATION,
  REFERENCE_INSPECT_OPERATION,
  REFERENCE_VERIFY_OPERATION,
  type ApprovalContextStore,
  type ContextGrant,
  type ReferenceApproval,
} from "../approval/context.ts";
import { ReferenceEndpointRegistry } from "../approval/reference-endpoint.ts";
import { parseReferenceBatch } from "../references/batch-op.ts";

export type McpOperationCategory = "inspect" | "history_read" | "daily_write" | "one_time_init" | "reference_inspect" | "reference_check" | "reference_verify";

export interface McpOperationSpec {
  mcpName: string;
  title: string;
  description: string;
  c04Operation: string;
  cli: [string, string];
  category: McpOperationCategory;
  requiredAction: string;
  supportsSessionGrant: boolean;
  perTimeApproval: boolean;
  takesProjectScope: boolean;
  defaultPresetHint: string;
}

export const MCP_OPERATION_SPECS: readonly McpOperationSpec[] = [
  {
    mcpName: "workspace_inspect",
    title: "工作空间只读检查",
    description:
      "默认只传空对象 {}：在已获得用户本机原生确认且处于有效期的当前上下文授权下，检查已批准企业工作空间的身份匹配、初始化、可读性、布局与 Schema 版本等真实状态；未获授权时可按默认“仅检查工作空间”弹出原生确认。{} 时不含任何项目参数，本调用授权动作仅为 workspace.read，返回 data.writable 仅表示底层文件系统可写状态，不代表允许写入，本工具自身不执行写入、初始化、备份或恢复。仅在用户明确委托历史查阅或持久化登记/修订时，可显式传且仅传 {requestAccess:\"history_read\"|\"project_write\", projectScope:\"单一具体项目\"} 发起一次 MCP 层项目授权申请（history_read 含检查与历史只读查询，project_write 另含日常登记与修订且覆盖 history_read；不用于 workspace.init）。该申请意图仅由 MCP 层解释，传给 C04 workspace.inspect 的 input 恒为 {}，不透传 requestAccess 或 projectScope。只接受单一具体项目（拒绝空、*、首尾空白、控制/换行、不可见或双向文本等危险显示歧义字符），拒绝任何额外字段（尤其目录路径、root、session/sessionId、context、身份或授权参数），不接受模型指定目录、企业或身份，确认前不读取受保护身份文件。候选目录取当前有效授权目录或初次会话目录，原生框内保留可信人工选择其他目录；同范围已有效（读写覆盖只读、已有范围覆盖申请项目）免对话框。仅明确申请且本人在 macOS 原生框批准才建立/扩权/切换该上下文持续授权；拒绝、取消、超时或被取代均返回 SCOPE_DENIED，不以旧权冒充本次成功，原有仍合法有效的授权保留。同会话相同级别与项目连续查询/登记/修订复用该授权不重复弹 S-FDE 框（宿主自身的工具菜单另属工具许可）。拒绝或撤销后的防重弹/冷却期间不自动重弹，可能须由用户在终端用 mcp-control 管理入口显式确认或开启新会话。普通咨询与现有材料分析不探测、不串行逐档申请、不因拒绝自动升级或重试；task_find、task_register 等业务工具授权不足时仍直接拒绝、不弹 S-FDE 授权框。宿主工具许可（如按精确工具名配置的 --allowed-tools）与本项目授权严格分开：YOLO、整服务放行、宿主普通权限或批准命令本身都不是项目授权，本工具也不修改任何宿主设置。",
    c04Operation: "workspace.inspect",
    cli: ["workspace", "inspect"],
    category: "inspect",
    requiredAction: "workspace.read",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: false,
    defaultPresetHint: "inspect",
  },
  {
    mcpName: "task_find",
    title: "检索历史任务",
    description: "按业务键/用途等关键字检索已批准工作空间指定项目范围内的历史任务。需已批准 history_read 或 project_write 对应项目范围；权限不足时本工具不自动弹 S-FDE 授权框。仅当用户明确需要查阅该项目历史且未处于防重弹/冷却限制时，Agent 可用 workspace_inspect({requestAccess:\"history_read\",projectScope:\"具体项目\"}) 申请一次对应项目级别并经本人原生确认（需日常写入则申请 project_write），拒绝或未获确认后不自动重试；mcp-control 仅为管理/应急入口。返回 C04 原契约 items/nextCursor/coverage，合法空结果与无权访问严格区分。",
    c04Operation: "task.find",
    cli: ["task", "find"],
    category: "history_read",
    requiredAction: "workspace.read",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: true,
    defaultPresetHint: "history-read",
  },
  {
    mcpName: "artifact_find",
    title: "检索已有成果",
    description: "按成果业务键、批次、用途等检索已批准项目范围内的已有成果，供 Agent 判断是否复用。需获批 history-read 或 write 范围；未初始化工作空间只读拒绝且不自动建库，不泄露未授权记录。",
    c04Operation: "artifact.find",
    cli: ["artifact", "find"],
    category: "history_read",
    requiredAction: "workspace.read",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: true,
    defaultPresetHint: "history-read",
  },
  {
    mcpName: "object_find",
    title: "检索工程对象与指定修订",
    description: "按类型（Resource/Verification/Handover/Experience）、objectKey 或 id 查找工程对象，可指定 revision 读取历史修订。需获批 history-read 或 write 范围及对应项目权限。",
    c04Operation: "object.find",
    cli: ["object", "find"],
    category: "history_read",
    requiredAction: "workspace.read",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: true,
    defaultPresetHint: "history-read",
  },
  {
    mcpName: "trace_show",
    title: "追溯上游来源与实际使用关系",
    description: "沿实际关系追溯指定目标对象（可指定 revision）的上游来源与依据。默认不沿 candidate 边扩散（candidate 不计实际使用），返回原 C04 paths/limitations。需获批 history-read 或 write 范围，且目标项目在当前批准项目范围内。",
    c04Operation: "trace.show",
    cli: ["trace", "show"],
    category: "history_read",
    requiredAction: "workspace.read",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: false,
    defaultPresetHint: "history-read",
  },
  {
    mcpName: "impact_show",
    title: "分析下游影响范围",
    description: "沿真实使用关系（默认 used，不含 candidate/supersedes）反查某对象指定修订的已知下游影响。新修订不会自动推定历史下游已采用新版本，返回 paths/limitations 供判断需重验范围。需获批 history-read 或 write 范围。",
    c04Operation: "impact.show",
    cli: ["impact", "show"],
    category: "history_read",
    requiredAction: "workspace.read",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: false,
    defaultPresetHint: "history-read",
  },
  {
    mcpName: "task_register",
    title: "登记任务",
    description: "在已批准的项目范围内登记任务（projectScope、taskKey、purpose、sourceRef）。必须提供 operationKey 用于幂等：同一写入意图重试保持相同 operationKey 与内容则返回原记录（created:false），同键不同内容报 REVISION_CONFLICT。需用户批准 write（日常工程写入）授权，单次批准范围内可连续登记，不逐条弹窗。",
    c04Operation: "task.register",
    cli: ["task", "register"],
    category: "daily_write",
    requiredAction: "workspace.write",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: true,
    defaultPresetHint: "write",
  },
  {
    mcpName: "artifact_register",
    title: "登记成果",
    description: "将已有任务关联的成果登记入库（taskId、artifactKey、batch、sourceRef、purpose）。taskId 必须真实存在且属于已批准项目范围；必须提供 operationKey 保证重试幂等，同键不同内容报冲突不覆盖。需 write 授权。",
    c04Operation: "artifact.register",
    cli: ["artifact", "register"],
    category: "daily_write",
    requiredAction: "workspace.write",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: false,
    defaultPresetHint: "write",
  },
  {
    mcpName: "object_register",
    title: "登记工程对象",
    description: "登记 Resource/Verification/Handover/Experience 四类工程对象（projectScope、type、objectKey、sourceRef、attributes，attributes 只放最小引用与属性不复制外部原件）。必须提供 operationKey 保证幂等。需 write 授权及匹配项目范围。",
    c04Operation: "object.register",
    cli: ["object", "register"],
    category: "daily_write",
    requiredAction: "workspace.write",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: true,
    defaultPresetHint: "write",
  },
  {
    mcpName: "relation_add",
    title: "建立实际关系",
    description: "建立带类型、ID、精确修订号的端点关系（from、kind、to、basisRef）。kind 取 used（实际采用）/candidate（仅考虑候选，不计实际影响）/supersedes/delivered/verified-by 等。未知端点、跨项目端点或超出批准项目范围的端点一律拒绝且无悬空关系。必须提供 operationKey。需 write 授权。",
    c04Operation: "relation.add",
    cli: ["relation", "add"],
    category: "daily_write",
    requiredAction: "workspace.write",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: false,
    defaultPresetHint: "write",
  },
  {
    mcpName: "revision_record",
    title: "记录修订并保留历史",
    description: "对已有任务/成果/工程对象记录新修订（target:{type,id,revision}、replacementRef、reason，四类工程对象另须完整 attributes），同时携带 expectedRevision 与 operationKey。基于过期修订的写入明确返回 REVISION_CONFLICT 绝不静默覆盖，历史修订保留。需 write 授权。",
    c04Operation: "revision.record",
    cli: ["revision", "record"],
    category: "daily_write",
    requiredAction: "workspace.write",
    supportsSessionGrant: true,
    perTimeApproval: false,
    takesProjectScope: false,
    defaultPresetHint: "write",
  },
  {
    mcpName: "workspace_init",
    title: "工作空间初始化（逐次单独批准）",
    description: "在已初始化或待初始化的候选目录创建/核验 .sfde、workspace.json 身份文件与 SQLite 工作空间库（input 为 layoutVersion 或省略默认 1，另须 operationKey）。即便已有日常工程写入授权也不能执行本工具：必须先由用户运行 mcp-control approve --preset init --root <目录> 在原生对话框对本次初始化单独批准（switch --preset init 不被允许；approve --preset init 不切换持续读写目标）。一次性令牌在请求开始处理（含预检）即被消费，预检或执行失败后不可复用，须重新批准。成功后原未初始化目录授权不自动升级，后续读写需另行批准。",
    c04Operation: "workspace.init",
    cli: ["workspace", "init"],
    category: "one_time_init",
    requiredAction: "workspace.write",
    supportsSessionGrant: false,
    perTimeApproval: true,
    takesProjectScope: false,
    defaultPresetHint: "init",
  },
  {
    mcpName: "reference_inspect",
    title: "核验一条受控引用（专项单独批准）",
    description:
      "在用户本机单独批准的 reference.inspect 专项授权下，核验一条受控引用当前的维护方、版本与限制（仅返回 entryRef、owner、version、limitations；版本未知明确标出；三项引用操作中只有本操作返回原始 version）。输入仅 ref 与 purpose；主体、企业、项目、原端、目标、操作、用途与期限全部由可信侧批准确定，参数不携带也不能自授任何权限字段。该批准与工作空间四类预设正交：仅检查、历史查阅、日常写入、一次性初始化以及通用 read 或通配动作都不包含它。专项批准限单一企业、具体项目（不支持 * 全部项目）和明确用途，且必须绑定可靠会话；同一会话同一时间只保留一个企业/项目范围，切换范围须先撤销既有专项批准（撤销后旧批准、在途调用与等待确认均失效，不自动恢复）。无可靠会话、未批准、错目标、错用途、过期或范围无效时在访问前拒绝（SCOPE_DENIED，零查询）。撤销（含在途撤权）后未开始的调用在访问前拒绝、零查询；已进入原端的在途调用可能已查询，但结果不予交付。每次调用的宿主绑定最长 60 秒，批准不延长它：绑定、批准、能力代次或执行状态在查询前、返回后、交付前任一失效即停止、不查后续项、不交付。只有已获准目标确实缺失才报 REFERENCE_MISSING。运行时没有可信受控原端时能力关闭，本工具不开放（CAPABILITY_NOT_AVAILABLE）。不产生任何业务写入；批准最长本会话 30 分钟，不跨会话继承。",
    c04Operation: REFERENCE_INSPECT_OPERATION,
    cli: ["reference", "inspect"],
    category: "reference_inspect",
    requiredAction: REFERENCE_INSPECT_ACTION,
    supportsSessionGrant: false,
    perTimeApproval: true,
    takesProjectScope: false,
    defaultPresetHint: "reference",
  },
  {
    mcpName: "reference_check",
    title: "整批检查受控引用是否可定位（专项单独批准）",
    description:
      "在用户本机单独批准的 reference.check 专项授权下，整批检查有限条受控引用当前在原端是否可定位（每项仅返回 ref、locationState、versionState、limitations，另返回总 limitations 与必要问题码；不返回原始 version，原值只有 reference.inspect 有权取得）。输入仅 references:[{ref, expectedVersion?}] 与可选 purpose；主体、企业、项目、原端、操作子集、目标集合与期限全部由可信侧批准确定，参数不携带也不能自授任何权限字段。整批先核权：有一条目标不在同一专项批准内即整批 SCOPE_DENIED、零查询、不透露已批准数量；批准须显式包含 reference.check（只含 reference.inspect 或 reference.verify 的批准不含本操作，三者互不包含、不拼接）；同一会话只保留一个企业/项目范围，不自动选取其他范围的批准。显式空白 expectedVersion 为 INVALID_INPUT 整批零查询。只有获准目标确实缺失或失效才报 REFERENCE_MISSING；未提供 expectedVersion 的项 versionState 为 unknown，不报 matched；提供时允许比较，不同为 changed 并报 VERSION_CHANGED 且不得 ok；原端版本空白按未知。全部定位为 ok/0，部分定位 partial/2，全部缺失或全部变化 blocked/3，原端不可达且无可用结果 failed/1。撤销（含在途撤权）后未开始的调用在访问前拒绝、零查询；批量执行中绑定（最长 60 秒，批准不延长）、批准、能力代次或执行状态失效则停止后续项、丢弃迟到结果且不交付任何结果。运行时没有可信受控原端时能力关闭，本工具不开放。不产生任何业务写入；批准最长本会话 30 分钟，不跨会话继承；不推断业务等价性。",
    c04Operation: REFERENCE_CHECK_OPERATION,
    cli: ["reference", "check"],
    category: "reference_check",
    requiredAction: REFERENCE_CHECK_ACTION,
    supportsSessionGrant: false,
    perTimeApproval: true,
    takesProjectScope: false,
    defaultPresetHint: "reference",
  },
  {
    mcpName: "reference_verify",
    title: "整批核验受控引用版本是否变化（专项单独批准）",
    description:
      "在用户本机单独批准的 reference.verify 专项授权下，整批比较有限条受控引用在原端的当前身份与预期版本（每项仅返回 ref、locationState、versionState、limitations，另返回总 limitations 与必要问题码；不返回原始 version，原值只有 reference.inspect 有权取得）。输入仅 references:[{ref, expectedVersion?}] 与可选 purpose；主体、企业、项目、原端、操作子集、目标集合与期限全部由可信侧批准确定，参数不携带也不能自授任何权限字段。整批先核权：有一条目标不在同一专项批准内即整批 SCOPE_DENIED、零查询、不透露已批准数量；批准须显式包含 reference.verify（只含 reference.inspect 或 reference.check 的批准不含本操作，三者互不包含、不拼接）；同一会话只保留一个企业/项目范围，不自动选取其他范围的批准。显式空白 expectedVersion 为 INVALID_INPUT 整批零查询。版本与预期不同为 changed 并报 VERSION_CHANGED；版本未知（null 或空白）或未给 expectedVersion 为 unknown，绝不报 matched；原端返回的身份与获准对象不一致时不认作同一对象。全部一致为 ok/0，部分一致 partial/2，全部变化或无有效证据 blocked/3，原端不可达且无可用结果 failed/1。撤销（含在途撤权）后未开始的调用在访问前拒绝、零查询；批量执行中绑定（最长 60 秒，批准不延长）、批准、能力代次或执行状态失效则停止后续项、丢弃迟到结果且不交付任何结果。运行时没有可信受控原端时能力关闭，本工具不开放。不产生任何业务写入；批准最长本会话 30 分钟，不跨会话继承；不推断业务等价性。",
    c04Operation: REFERENCE_VERIFY_OPERATION,
    cli: ["reference", "verify"],
    category: "reference_verify",
    requiredAction: REFERENCE_VERIFY_ACTION,
    supportsSessionGrant: false,
    perTimeApproval: true,
    takesProjectScope: false,
    defaultPresetHint: "reference",
  },
] as const;

const SPEC_BY_NAME = new Map<string, McpOperationSpec>(MCP_OPERATION_SPECS.map((s) => [s.mcpName, s]));

export function findMcpOperationSpec(mcpName: unknown): McpOperationSpec | undefined {
  return typeof mcpName === "string" ? SPEC_BY_NAME.get(mcpName) : undefined;
}

/** Tool names that exist only while the controlled reference capability is open (SFDE-07): the three T03 operations. */
export const REFERENCE_CAPABILITY_TOOLS: ReadonlySet<string> = new Set(["reference_inspect", "reference_check", "reference_verify"]);

/** The dedicated reference path (orthogonal approval; never consults workspace grants or presets). */
export function isReferenceCategory(category: McpOperationCategory): boolean {
  return category === "reference_inspect" || category === "reference_check" || category === "reference_verify";
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export type WorkspaceAccessRequestKind = "history_read" | "project_write";

export interface WorkspaceAccessRequestIntent {
  requestAccess: WorkspaceAccessRequestKind;
  projectScope: string;
}

export const WORKSPACE_INSPECT_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    requestAccess: {
      type: "string",
      enum: ["history_read", "project_write"],
      description:
        "可选显式授权申请级别：history_read 为指定单项目历史只读查阅（含检查），project_write 为指定单项目查询与日常登记/修订（含 history_read）。必须与 projectScope 成对出现；申请意图由 MCP 层解释，C04 workspace.inspect 收到的 input 恒为 {}。",
    },
    projectScope: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description:
        "申请目标单一具体项目标识（非目录路径；拒绝空、*、首尾空白、控制/换行、不可见分隔或双向文本等显示歧义字符）。目录、企业与身份由原生确认和批准后核验决定。",
    },
  },
  additionalProperties: false,
  oneOf: [
    { maxProperties: 0 },
    { required: ["requestAccess", "projectScope"], minProperties: 2, maxProperties: 2 },
  ],
};

export const WORKSPACE_INSPECT_TOOL = {
  name: "workspace_inspect",
  title: "工作空间只读检查",
  description: MCP_OPERATION_SPECS[0].description,
  inputSchema: deepClone(WORKSPACE_INSPECT_INPUT_SCHEMA),
  annotations: {
    title: "工作空间只读检查",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

/**
 * AUTH-UX-02: MCP-layer validation of workspace_inspect arguments. Accepts exactly `{}` (default
 * behavior unchanged) or `{requestAccess, projectScope}` with a single concrete project. Pure string
 * and key checks only: never touches store, filesystem or identity files, never opens a dialog.
 */
export function validateWorkspaceInspectMcpArgs(
  args: Record<string, unknown>,
): { ok: true; intent: WorkspaceAccessRequestIntent | null } | { ok: false; message: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, message: "workspace_inspect 参数必须是 JSON 对象（{} 或 {requestAccess, projectScope}）" };
  }
  const keys = Object.keys(args);
  if (keys.length === 0) return { ok: true, intent: null };
  if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(args, "requestAccess") || !Object.prototype.hasOwnProperty.call(args, "projectScope")) {
    const extra = keys.filter((k) => k !== "requestAccess" && k !== "projectScope");
    const detail = extra.length > 0 ? `（不允许的额外字段：${extra.map((k) => k.slice(0, 40)).join("、")}）` : "（requestAccess 与 projectScope 必须同时提供）";
    return {
      ok: false,
      message: `workspace_inspect 仅接受空对象 {} 或精确的 {requestAccess, projectScope} 两字段组合${detail}；不接受目录、路径、session、身份或权限参数，未发起确认`,
    };
  }
  const req = args.requestAccess;
  if (req !== "history_read" && req !== "project_write") {
    return {
      ok: false,
      message: "requestAccess 只接受精确字面量 history_read 或 project_write（不支持 inspect_only、one_time_init 或其他值），未发起确认",
    };
  }
  const ps = args.projectScope;
  if (typeof ps !== "string" || ps.length === 0 || ps.length > 256) {
    return { ok: false, message: "projectScope 必须是 1～256 字符的单一具体项目标识，不能为空或超长；未发起确认" };
  }
  if (ps !== ps.trim()) {
    return { ok: false, message: "projectScope 不能含首尾空白字符（存在显示歧义）；未发起确认、未改变现有授权" };
  }
  if (ps.includes("*")) {
    return { ok: false, message: "projectScope 只接受单一具体项目，拒绝 * 或含 * 的通配范围；未发起确认、未改变现有授权" };
  }
  if (
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(ps)
    || /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufdd0-\ufdef\ufffe\uffff]/i.test(ps)
    || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(ps)
  ) {
    return {
      ok: false,
      message: "projectScope 含控制/换行字符、不可见分隔符、双向文本控制符或其他危险显示歧义字符；未发起确认、未改变现有授权",
    };
  }
  return { ok: true, intent: { requestAccess: req, projectScope: ps } };
}

/** True when an active workspace grant genuinely covers the requested tier and project (never widens it). */
export function grantCoversAccessRequest(
  grant: ContextGrant | null | undefined,
  intent: WorkspaceAccessRequestIntent,
): boolean {
  if (!grant) return false;
  if (grant.projectScope !== "*" && grant.projectScope !== intent.projectScope) return false;
  const coversRead = grant.actions.includes("workspace.read")
    && READ_HISTORY_C04_OPS.every((op) => grant.approvedOperations.includes(op));
  if (!coversRead) return false;
  if (intent.requestAccess === "history_read") return true;
  return grant.actions.includes("workspace.write")
    && DAILY_WRITE_C04_OPS.every((op) => grant.approvedOperations.includes(op));
}

/**
 * Single source of truth for MCP tool list: derives schemas from C04 OperationRegistry and overlays
 * envelope-level write controls. The reference tool is listed only while the controlled capability is
 * open (`includeReference`); by default the capability is closed and the list stays the 12 workspace tools.
 */
export function buildMcpToolDefinitions(registry: any, opts: { includeReference?: boolean } = {}): Array<Record<string, unknown>> {
  const includeReference = opts.includeReference === true;
  return MCP_OPERATION_SPECS.filter((spec) => includeReference || !REFERENCE_CAPABILITY_TOOLS.has(spec.mcpName)).map((spec) => {
    const c04Def = typeof registry.getByCli === "function" ? registry.getByCli(spec.cli[0], spec.cli[1]) : undefined;
    let schema: Record<string, any> = c04Def?.inputSchema ? deepClone(c04Def.inputSchema) : { type: "object", properties: {} };
    if (spec.mcpName === "workspace_inspect") {
      schema = deepClone(WORKSPACE_INSPECT_INPUT_SCHEMA);
    } else if (spec.category === "one_time_init") {
      const props = { ...(schema.properties ?? {}), operationKey: { type: "string", minLength: 1, description: "本次初始化幂等键（重试保持不变）" } };
      if (props.layoutVersion) props.layoutVersion = { ...props.layoutVersion, default: WORKSPACE_LAYOUT_VERSION };
      schema = { ...schema, properties: props, required: ["operationKey"], additionalProperties: false };
    } else if (spec.category === "daily_write") {
      const props: Record<string, unknown> = {
        ...(schema.properties ?? {}),
        operationKey: { type: "string", minLength: 1, description: "幂等操作键：同一写入意图重试必须保持不变" },
      };
      const required = [...(Array.isArray(schema.required) ? schema.required : []), "operationKey"];
      if (spec.c04Operation === "revision.record") {
        props.expectedRevision = { type: "integer", minimum: 1, description: "预期当前修订号，过期则返回 REVISION_CONFLICT 拒绝覆盖" };
        required.push("expectedRevision");
      }
      schema = { ...schema, properties: props, required, additionalProperties: false };
    } else if (schema.properties?.target) {
      schema = {
        ...schema,
        properties: {
          ...schema.properties,
          target: { ...schema.properties.target, additionalProperties: false },
        },
      };
    }
    const readOnly = spec.category === "inspect" || spec.category === "history_read" || isReferenceCategory(spec.category);
    return {
      name: spec.mcpName,
      title: spec.title,
      description: spec.description,
      inputSchema: schema,
      annotations: {
        title: spec.title,
        readOnlyHint: readOnly,
        destructiveHint: false,
        idempotentHint: readOnly,
        openWorldHint: false,
      },
    };
  });
}

export interface McpTextToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

export const READ_SCOPE_NOTE =
  "当前已授予 workspace.read（仅限获批只读范围，具体以 approvedOperations 为准）；data.writable 为底层文件系统可写状态，不代表授权写入。";
export const INSPECT_SCOPE_NOTE =
  "当前已授予 workspace.read（仅限 workspace.inspect 只读检查）；data.writable 为底层文件系统可写状态，不代表授权写入。";
export const DENIED_AUTH_NOTE = "本次调用未获有效授权（未授予所请求业务操作权限或授权已失效），访问已拒绝。";

export function blockedEnvelope(
  code: "SCOPE_DENIED" | "INVALID_INPUT" | "CAPABILITY_NOT_AVAILABLE",
  message: string,
  operation = "workspace.inspect",
  exitCode = 3,
) {
  return {
    contractVersion: 1,
    requestId: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    operation,
    status: "blocked",
    exitCode,
    data: null,
    issues: [{ code, scope: operation, retry: "never", message }],
    evidenceRefs: [],
  };
}

export function wrapMcpEnvelope(
  c04Envelope: Record<string, unknown>,
  exitCode: number,
  isError: boolean,
  operation = "workspace.inspect",
  grantedScope: string | null = "workspace.read",
  extraAuthorization: Record<string, unknown> = {},
  extraBody: Record<string, unknown> = {},
): McpTextToolResult {
  const firstIssueCode = Array.isArray(c04Envelope.issues) && c04Envelope.issues[0] && typeof c04Envelope.issues[0] === "object"
    ? String((c04Envelope.issues[0] as Record<string, unknown>).code ?? "")
    : "";
  const executedWithPermission = extraAuthorization.executedWithPermission === true && firstIssueCode !== "SCOPE_DENIED";
  const { executedWithPermission: _omit, ...restAuth } = extraAuthorization;
  void _omit;
  const granted = (!isError && c04Envelope.status === "ok") || executedWithPermission;
  const baseNote = executedWithPermission && !(c04Envelope.status === "ok" && !isError)
    ? "本次调用已获准进入业务执行，授权本身有效；返回非 ok 由参数/冲突/存储等业务原因导致，详见 issues。"
    : operation === "workspace.inspect" ? INSPECT_SCOPE_NOTE : grantedScope === "workspace.write" ? "当前已授予本次调用的 workspace.write 写操作权限（仅限获批业务操作与项目范围）。" : READ_SCOPE_NOTE;
  const authorization = granted
    ? { granted: true, scope: grantedScope, operation, note: baseNote, ...restAuth }
    : { granted: false, scope: null, operation, note: DENIED_AUTH_NOTE, ...restAuth };
  const body = { ...c04Envelope, exitCode, ...extraBody, authorization };
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError };
}

function grantIdentityExpectation(grant: ContextGrant) {
  return {
    realRoot: grant.allowedRoots[0],
    initialized: grant.identityInitialized,
    enterpriseRef: grant.identityInitialized ? grant.enterpriseRef : null,
    workspaceId: grant.identityInitialized ? grant.workspaceId : null,
  };
}

/** Verify bound workspace identity still matches at a lifecycle checkpoint (R02); invalidate grant on mismatch. */
export function verifyGrantIdentityNow(grant: ContextGrant, store: ApprovalContextStore, contextKey: string): boolean {
  const cur = readIdentityBinding(grant.allowedRoots[0]);
  const ok = cur.ok && identityBindingMatches(grantIdentityExpectation(grant), cur.binding);
  if (!ok) store.invalidateContextGrant(contextKey);
  return ok;
}

function workspaceDbMetaMatches(rows: Array<{ key: string; value: string }>, enterpriseRef: string, workspaceId: string | null): boolean {
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return false;
  const meta = new Map(rows.map((r) => [r.key, r.value]));
  return meta.get("enterprise_ref") === enterpriseRef
    && meta.get("workspace_id") === workspaceId
    && Number(meta.get("schema_version")) === WORKSPACE_SCHEMA_VERSION;
}

/** Verify workspace_meta of the ACTUAL opened SQLite handle (the exact connection receiving writes). */
function verifyOpenedDbMetaNow(db: any, grant: ContextGrant, rootDir: string): boolean {
  try {
    const dbPath = `${rootDir}/.sfde/workspace.sqlite`;
    if (!existsSync(dbPath)) return false;
    const st = lstatSync(dbPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const rows = db.prepare("SELECT key, value FROM workspace_meta").all() as Array<{ key: string; value: string }>;
    return workspaceDbMetaMatches(rows, grant.enterpriseRef, grant.workspaceId);
  } catch {
    return false;
  }
}

/** Re-open current on-disk DB read-only (after commit before delivery) to verify actual stored workspace_meta identity. */
async function verifyDiskDbMetaNow(rootDir: string, enterpriseRef: string, workspaceId: string | null): Promise<boolean> {
  let db: any = null;
  try {
    const dbPath = `${rootDir}/.sfde/workspace.sqlite`;
    if (!existsSync(dbPath)) return false;
    const st = lstatSync(dbPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const sqlite = await loadSqlite();
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT key, value FROM workspace_meta").all() as Array<{ key: string; value: string }>;
    return workspaceDbMetaMatches(rows, enterpriseRef, workspaceId);
  } catch {
    return false;
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
}

const FORBIDDEN_MODEL_FIELDS = new Set([
  "bindingRef",
  "enterpriseRef",
  "allowedRoots",
  "allowedRoot",
  "actions",
  "expiresAt",
  "grantId",
  "contextKey",
  "sessionId",
  "approvedOperations",
  "preset",
  "workspaceRoot",
  "targetRoot",
]);

function findForbiddenModelField(args: Record<string, unknown>): string | null {
  for (const k of Object.keys(args)) if (FORBIDDEN_MODEL_FIELDS.has(k)) return k;
  for (const nest of ["target", "from", "to"]) {
    const sub = args[nest];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      for (const k of Object.keys(sub as Record<string, unknown>)) if (FORBIDDEN_MODEL_FIELDS.has(k)) return `${nest}.${k}`;
    }
  }
  return null;
}

function denialEnvelope(store: ApprovalContextStore, contextKey: string, operation: string, overrideReason?: string): McpTextToolResult {
  return wrapMcpEnvelope(blockedEnvelope("SCOPE_DENIED", overrideReason ?? store.denialReason(contextKey), operation), 3, true, operation);
}

async function runOneC04(opts: {
  registry: any;
  packageRoot: string;
  spec: McpOperationSpec;
  input: Record<string, unknown>;
  operationKey?: string;
  expectedRevision?: number;
  binding: { sessionId: string; projectScope: string; allowedRoots: string[]; actions: string[]; expiresAt: number; enterpriseRef: string };
  commitCheck?: (info?: { db?: any; stage?: string; workspaceId?: string }) => void;
  onCommitted?: () => void;
}): Promise<{ response: Record<string, unknown>; exitCode: number }> {
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const bindingRef = broker.addBinding({
    host: "qoder",
    sessionId: opts.binding.sessionId,
    projectScope: opts.binding.projectScope,
    allowedRoots: [...opts.binding.allowedRoots],
    actions: [...opts.binding.actions],
    expiresAt: opts.binding.expiresAt,
    enterpriseRef: opts.binding.enterpriseRef,
  });
  try {
    const envelope: Record<string, unknown> = {
      contractVersion: 1,
      requestId: `mcp-${opts.spec.c04Operation.replaceAll(".", "-")}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      bindingRef,
      input: opts.input,
    };
    if (opts.operationKey !== undefined) envelope.operationKey = opts.operationKey;
    if (opts.expectedRevision !== undefined) envelope.expectedRevision = opts.expectedRevision;
    const invoke = () =>
      runCliRequest({
        registry: opts.registry,
        argv: [...opts.spec.cli],
        rawInput: JSON.stringify(envelope),
        packageRoot: opts.packageRoot,
        bindingResolver: broker.createOperationResolver(requiredActionForOperation),
        hostContext: { baseDir: opts.binding.allowedRoots[0], allowedRoots: [...opts.binding.allowedRoots] },
      });
    const out = opts.commitCheck
      ? await runWithCommitBoundary({ check: opts.commitCheck, markCommitted: opts.onCommitted }, invoke)
      : await invoke();
    return { response: out.response as unknown as Record<string, unknown>, exitCode: out.exitCode };
  } finally {
    broker.revoke(bindingRef);
  }
}

/**
 * SFDE-07 (B03-1C-02-A / B1): the MCP path of the three reference tools (inspect, check, verify). It
 * never consults workspace grants or presets.
 * Order: capability open -> reliable session -> ONE dedicated approval of THIS context that covers the
 * WHOLE request (operation + every target; purpose must be named or unambiguous; no cross-session
 * fallback, no stitching of approvals) -> atomic claim -> validity before access -> C04 operation
 * with an exact-action binding (60 s, never extended by the approval) and the approval in the trusted
 * host context -> validity re-checked before delivery; a result that outlives its call binding or
 * approval is discarded, and a batch stops at the item it was reading when revoked. Denials never
 * echo the approval, its targets or their count.
 */
export async function runAuthorizedReferenceOperation(opts: {
  contextKey: string;
  store: ApprovalContextStore;
  registry: any;
  packageRoot: string;
  endpoints: ReferenceEndpointRegistry;
  args: Record<string, unknown>;
  spec: McpOperationSpec;
}): Promise<McpTextToolResult> {
  const { contextKey, store, endpoints, spec, args } = opts;
  const operation = spec.c04Operation as ReferenceOperation;
  const action = spec.requiredAction;
  const denied = (message: string) =>
    wrapMcpEnvelope(blockedEnvelope("SCOPE_DENIED", message, operation), 3, true, operation, null);

  const capability = endpoints.current;
  if (!capability) {
    return wrapMcpEnvelope(
      blockedEnvelope("CAPABILITY_NOT_AVAILABLE", `受控引用核验能力当前未开放：运行时没有可信受控原端，${spec.mcpName} 未开放且未查询任何资源；既有工作空间授权与数据不受影响。`, operation),
      3,
      true,
      operation,
      null,
    );
  }
  if (!contextKey.startsWith("sid:")) {
    return denied(
      "无可靠会话：无法把本次核验唯一对应到用户批准的原请求，已拒绝且未查询原端；引用专项批准只绑定可靠会话，不留下可由后续同参调用领取的授权。",
    );
  }

  // Request shape (already validated against the tool schema). Nothing here is authority.
  const isInspect = spec.category === "reference_inspect";
  const refs: string[] = isInspect ? [args.ref as string] : (args.references as Array<{ ref: string }>).map((r) => r.ref);
  const purpose: string | undefined = isInspect ? (args.purpose as string) : typeof args.purpose === "string" ? args.purpose : undefined;

  // ONE approval must cover the whole request; approvals are never combined.
  const selection = store.findActiveReferenceApprovalsCovering(contextKey, operation, refs, purpose);
  if (selection.kind === "none") {
    return denied(
      isInspect
        ? "当前会话没有覆盖该目标引用与用途的 reference.inspect 专项批准，未查询原端。请用户在本机运行 mcp-control approve --reference <ref> --purpose <purpose> --project <具体项目> --enterprise <企业> 并在原生确认框亲自核对；专项批准限单一企业、具体项目且须绑定可靠会话，工作空间预设、通用 read 与通配动作均不包含该批准。"
        : `当前会话没有一项同时覆盖本次全部目标、用途与 ${operation} 的引用专项批准，已整批拒绝且未查询原端（不透露已批准目标或数量）。请用户在本机运行 mcp-control approve --reference <ref> [--reference <ref> ...] --op ${operation.slice("reference.".length)} --purpose <purpose> --project <具体项目> --enterprise <企业> 并在原生确认框亲自核对整批范围；单项批准、其他操作（inspect/check/verify 互不包含）、工作空间预设与通配动作均不能拼接或代替。`,
    );
  }
  if (selection.kind === "ambiguous") {
    return denied("当前会话有多项用途不同的引用专项批准同时覆盖本次请求，用途无法唯一确定，已拒绝且未查询原端；请在参数中指定 purpose 以选择其中一项，不会自动选取或合并。");
  }
  // B1-FIX R02: one session holds ONE enterprise/project reference scope. Selection never switches
  // to another scope automatically; a context that somehow holds several is refused before any claim.
  if (selection.kind === "scope_conflict") {
    return denied("当前会话存在多个企业/项目范围的引用专项批准，无法唯一确定本次核验范围，已拒绝且未查询原端；请先撤销既有专项批准后重新批准，不会自动选取。");
  }
  const approval: ReferenceApproval = selection.approval;
  if (!approval.sessionBound || approval.projectScope === "*" || approval.enterpriseRef === "*" || !approval.projectScope || !approval.enterpriseRef) {
    return denied("该专项批准不是可靠会话下的单企业、具体项目批准，已拒绝核验（未查询原端）。");
  }
  if (approval.endpointId !== capability.provider.providerId || approval.capabilityGeneration !== capability.generation) {
    return denied("该专项批准对应的受控原端已关闭或重开，旧批准失效且不自动恢复，需重新批准。");
  }

  const claim = store.claimReferenceApproval(approval.referenceApprovalId);
  if (!claim) return denied("该专项批准已失效、已消费或已撤销，未查询原端。");
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  // B1-FIX R01: the binding of THIS call lives at most 60 s and is never extended by the approval.
  const bindingExpiresAt = Math.min(approval.expiresAt, Date.now() + 60_000);
  const bindingRef = broker.addBinding({
    host: "qoder",
    sessionId: contextKey,
    projectScope: approval.projectScope,
    allowedRoots: [],
    actions: [action],
    expiresAt: bindingExpiresAt,
    enterpriseRef: approval.enterpriseRef,
  });
  const stillCurrent = (): boolean => {
    const cur = endpoints.current;
    return bindingExpiresAt > Date.now()
      && store.isReferenceExecutionValid(claim.executionId)
      && Boolean(cur && cur.generation === capability.generation && cur.provider === capability.provider);
  };
  try {
    // Validity immediately before entering C04 execution.
    if (!stillCurrent()) {
      return denied("访问前本次调用绑定或专项批准已失效、撤销或过期，或受控原端能力已变化，本次未查询原端。");
    }
    const input = isInspect ? { ref: args.ref, purpose: args.purpose } : { references: args.references, ...(purpose !== undefined ? { purpose } : {}) };
    const out = await runCliRequest({
      registry: opts.registry,
      argv: spec.cli,
      rawInput: JSON.stringify({
        contractVersion: 1,
        requestId: `mcp-${operation.replace(".", "-")}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        bindingRef,
        input,
      }),
      packageRoot: opts.packageRoot,
      bindingResolver: broker.createOperationResolver(requiredActionForOperation),
      hostContext: {
        reference: {
          approval: claim.token,
          provider: capability.provider,
          capabilityGeneration: capability.generation,
          endpoints,
          isExecutionValid: () => store.isReferenceExecutionValid(claim.executionId),
        },
      },
    });
    // Validity re-checked before delivery: in-flight revocation, expiry or capability change discards the result.
    if (!stillCurrent()) {
      return denied("核验期间本次调用绑定或专项批准已失效、撤销或过期，或受控原端能力已变化，本次结果不予交付，需重新批准后再核验。");
    }
    const isOk = out.response.status === "ok";
    const firstCode = Array.isArray(out.response.issues) && out.response.issues[0] ? String((out.response.issues[0] as { code?: string }).code ?? "") : "";
    // A SCOPE_DENIED result from C04 is delivered like any other denial: no approval details are attached.
    const approvalAuth = firstCode === "SCOPE_DENIED" ? {} : {
      referenceApproval: {
        referenceApprovalId: approval.referenceApprovalId,
        operations: [...approval.operations],
        targetRefs: [...approval.targetRefs],
        targetRef: approval.targetRef,
        purpose: approval.purpose,
        enterpriseRef: approval.enterpriseRef,
        projectScope: approval.projectScope,
        endpointId: approval.endpointId,
        sessionBound: approval.sessionBound,
        singleUse: !approval.sessionBound,
      },
      executedWithPermission: true,
    };
    return wrapMcpEnvelope(
      out.response,
      out.exitCode,
      !isOk,
      operation,
      action,
      {
        ...approvalAuth,
        requiredAction: action,
        c04Operation: operation,
      },
    );
  } finally {
    store.releaseReferenceExecution(claim.executionId);
    broker.revoke(bindingRef);
  }
}

async function runOneTimeInit(opts: {
  contextKey: string;
  store: ApprovalContextStore;
  registry: any;
  packageRoot: string;
  spec: McpOperationSpec;
  args: Record<string, unknown>;
}): Promise<McpTextToolResult> {
  const { contextKey, store, spec, args } = opts;
  // R03: atomically claim BEFORE any precheck/IO. Removed from available pool permanently, so precheck failure,
  // concurrent callers or execution failure can never reuse this approval. Never touches session grants on failure.
  const token = store.claimInitApproval(contextKey);
  if (!token) {
    return wrapMcpEnvelope(
      blockedEnvelope(
        "SCOPE_DENIED",
        "本工具（workspace.init）需逐次单独批准（当前无有效未消费的一次性初始化批准，或批准已过期/已在处理中消费失效）：请先由用户在终端运行 mcp-control.mjs approve --preset init --root <目标目录> [--enterprise <企业标识>] 并亲自点击「同意初始化」。日常工程写入授权不包含初始化权限。",
        spec.c04Operation,
      ),
      3,
      true,
      spec.c04Operation,
      null,
      { oneTimeInit: true },
      { writeOutcome: { committed: false, oneTimeInitConsumed: false } },
    );
  }

  // Use directory identity bound AT USER APPROVAL (commitUserApprovedInit), NOT at request claim time.
  const rootDirUnchanged = (): boolean => {
    if (typeof token.dirDev !== "number" || typeof token.dirIno !== "number") return false;
    try { const st = lstatSync(token.realRoot); return st.isDirectory() && !st.isSymbolicLink() && st.dev === token.dirDev && st.ino === token.dirIno; } catch { return false; }
  };
  let guardRejected = false;
  let committedFlag = false;
  const approvalValid = () => store.isInitExecutionValid(token.initApprovalId) && rootDirUnchanged();
  const targetMatches = (stage?: string, expectedWsId?: string): boolean => {
    const cur = readIdentityBinding(token.realRoot);
    if (!cur.ok || !cur.binding) return false;
    const b = cur.binding;
    if (token.identityInitialized) {
      if (!(b.initialized && b.enterpriseRef === token.enterpriseRef && b.workspaceId === token.workspaceId)) return false;
      return expectedWsId ? b.workspaceId === expectedWsId : true;
    }
    // Approved while uninitialized. Before DB publish, identity file must carry THIS init's generated workspaceId (not a swapped same-enterprise file).
    if (stage === "init_before_db_publish") {
      return typeof expectedWsId === "string" && expectedWsId.length > 0
        && b.initialized === true && b.enterpriseRef === token.enterpriseRef && b.workspaceId === expectedWsId;
    }
    if (stage === "init_before_idempotent_result") {
      return b.initialized === true && b.enterpriseRef === token.enterpriseRef && (!expectedWsId || b.workspaceId === expectedWsId);
    }
    return b.initialized === false;
  };
  const guard = (info?: { db?: any; stage?: string; workspaceId?: string }) => {
    if (!approvalValid() || !targetMatches(info?.stage, info?.workspaceId)) {
      guardRejected = true;
      store.invalidateInitApproval(contextKey, token.initApprovalId);
      throw new WorkspaceIssueError(
        "blocked",
        "SCOPE_DENIED",
        spec.c04Operation,
        "本次初始化批准已过期、被撤销或目标身份/初始化状态已变化，终止本次初始化并仅清理本次自建资源",
      );
    }
  };

  try {
    // Initial pre-publish target + TTL + revocation check BEFORE precheck.
    guard({ stage: "init_entry" });
    const preInspect = await runOneC04({
      registry: opts.registry,
      packageRoot: opts.packageRoot,
      spec: MCP_OPERATION_SPECS[0],
      input: {},
      binding: {
        sessionId: contextKey,
        projectScope: "*",
        allowedRoots: [token.realRoot],
        actions: ["workspace.read"],
        expiresAt: Math.min(Date.now() + 30_000, token.expiresAt),
        enterpriseRef: token.enterpriseRef,
      },
    });
    guard({ stage: "init_after_precheck" });
    if (preInspect.response.status !== "ok") {
      const code = (preInspect.response.issues as Array<{ code?: string }> | undefined)?.[0]?.code;
      return wrapMcpEnvelope(preInspect.response, preInspect.exitCode, true, spec.c04Operation, null, {
        oneTimeInit: true,
        executedWithPermission: code !== "SCOPE_DENIED",
        note: "本次一次性初始化批准已消费（预检未通过即作废，不能换 operationKey 或重试复用）；未执行初始化，持续会话授权目标不受影响。",
      }, {
        initOutcome: { consumed: true, precheckPassed: false },
        writeOutcome: { committed: false, oneTimeInitConsumed: true },
        precheckIssueCode: code ?? null,
      });
    }

    const input = { layoutVersion: typeof args.layoutVersion === "number" ? args.layoutVersion : WORKSPACE_LAYOUT_VERSION };
    const out = await runOneC04({
      registry: opts.registry,
      packageRoot: opts.packageRoot,
      spec,
      input,
      operationKey: String(args.operationKey),
      binding: {
        sessionId: contextKey,
        projectScope: token.projectScope || "*",
        allowedRoots: [token.realRoot],
        actions: ["workspace.write"],
        expiresAt: Math.min(token.expiresAt, Date.now() + 30_000),
        enterpriseRef: token.enterpriseRef,
      },
      commitCheck: guard,
      onCommitted: () => { committedFlag = true; },
    });

    const didPublish = committedFlag || (out.response.status === "ok" && !guardRejected);
    // R02 delivery checkpoint: verify approval still valid AND actual on-disk identity matches BOTH approved enterprise
    // AND C04-returned workspaceId (and DB exists). Never deliver replacement target's identity.
    let deliveryIdentity: { initialized: boolean; enterpriseRef: string | null; workspaceId: string | null } | null = null;
    if (didPublish) {
      const after = readIdentityBinding(token.realRoot);
      const outWid = (out.response.data as Record<string, unknown> | null)?.workspaceId;
      const dbExists = existsSync(`${token.realRoot}/.sfde/workspace.sqlite`);
      if (after.ok && after.binding && after.binding.initialized && after.binding.enterpriseRef === token.enterpriseRef
        && dbExists && typeof outWid === "string" && after.binding.workspaceId === outWid) {
        if (await verifyDiskDbMetaNow(token.realRoot, token.enterpriseRef, outWid)) {
          deliveryIdentity = { initialized: true, enterpriseRef: after.binding.enterpriseRef, workspaceId: after.binding.workspaceId };
        }
      }
    }
    const canDeliver = approvalValid() && (didPublish ? deliveryIdentity !== null && !guardRejected : !guardRejected);

    if (!canDeliver) {
      const msg = didPublish
        ? "本次初始化已在目标位置完成发布（已提交事实保留，系统不会自动删除已提交的工作空间），但返回前批准已过期/被撤销或目标身份已变化：不予交付工作空间身份与受保护结果。请重新取得授权后用 workspace_inspect 核实实际状态，勿盲目重试。"
        : "本次初始化未正式发布成功（已按所有权清理本次自建临时资源，原数据未删除），且本次批准已失效或目标条件已变化；不予交付工作空间信息。请检查后重新取得初始化批准。";
      const body = {
        contractVersion: 1,
        requestId: (out.response.requestId as string) ?? null,
        operation: spec.c04Operation,
        status: "blocked",
        exitCode: 3,
        data: null,
        issues: [{ code: "SCOPE_DENIED", scope: spec.c04Operation, retry: "after_check", message: msg }],
        evidenceRefs: [],
      };
      return wrapMcpEnvelope(body, 3, true, spec.c04Operation, null, { oneTimeInit: true }, {
        writeOutcome: { committed: didPublish, created: didPublish ? Boolean((out.response.data as Record<string, unknown> | null)?.created) : false, oneTimeInitConsumed: true },
        initOutcome: { consumed: true, resultWithheld: true },
      });
    }

    const ok = out.response.status === "ok" && !guardRejected;
    return wrapMcpEnvelope(out.response, out.exitCode, !ok, spec.c04Operation, ok ? "workspace.write" : null, {
      oneTimeInit: true,
      executedWithPermission: true,
      note: ok
        ? "本次一次性初始化已执行且本次批准已消费；未切换也未授予持续查询或日常写入权限，后续持续工作须另行批准。"
        : "本次一次性初始化未成功建立新结构（既有幂等/冲突/边界规则生效），本次批准已消费，不能复用。",
    }, {
      initOutcome: { consumed: true, ...(ok && deliveryIdentity ? { identityVerified: deliveryIdentity } : {}) },
      writeOutcome: { committed: ok ? true : false, oneTimeInitConsumed: true },
    });
  } catch (err) {
    // Fail-closed envelope (never throw raw guard rejection out of MCP handler). Token was already claimed/consumed.
    const msg = guardRejected
      ? "本次初始化批准已过期、被撤销或目标目录/身份与批准不一致，已在进入业务执行前拒绝，未创建工作空间文件。请核对目录后重新批准。"
      : "初始化前置或边界核验未通过，本次未确认发布工作空间；为保护安全按拒绝处理（令牌已消费，请重新批准并先查询目录状态）。";
    const body = {
      contractVersion: 1,
      requestId: `mcp-init-rejected-${Date.now()}`,
      operation: spec.c04Operation,
      status: "blocked",
      exitCode: 3,
      data: null,
      issues: [{ code: "SCOPE_DENIED", scope: spec.c04Operation, retry: "never", message: msg }],
      evidenceRefs: [],
    };
    void err;
    return wrapMcpEnvelope(body, 3, true, spec.c04Operation, null, { oneTimeInit: true }, {
      writeOutcome: { committed: false, oneTimeInitConsumed: true },
      initOutcome: { consumed: true },
    });
  } finally {
    store.releaseInitExecution(token.initApprovalId);
  }
}

export async function runAuthorizedMcpOperation(opts: {
  mcpName: string;
  args: unknown;
  contextKey: string;
  store: ApprovalContextStore;
  registry: any;
  packageRoot: string;
  /** Controlled original-end capability; absent = closed (reference tool reports CAPABILITY_NOT_AVAILABLE). */
  referenceEndpoints?: ReferenceEndpointRegistry;
}): Promise<McpTextToolResult> {
  const spec = findMcpOperationSpec(opts.mcpName);
  if (!spec) {
    return wrapMcpEnvelope(
      blockedEnvelope("INVALID_INPUT", "未知或未开放的 MCP 工具；本插件不提供任意命令、SQL 或按名称调用任意 C04 操作的通用入口，备份/恢复/迁移/交接等操作未开放", typeof opts.mcpName === "string" ? opts.mcpName : "mcp.unknown"),
      3,
      true,
      typeof opts.mcpName === "string" ? opts.mcpName : "mcp.unknown",
      null,
    );
  }
  const { contextKey, store } = opts;
  const isPlain = Boolean(opts.args && typeof opts.args === "object" && !Array.isArray(opts.args));
  if (!isPlain) {
    return wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", "工具参数必须是 JSON 对象", spec.c04Operation), 3, true, spec.c04Operation, null);
  }
  const args = opts.args as Record<string, unknown>;
  let accessIntent: WorkspaceAccessRequestIntent | null = null;
  if (spec.mcpName === "workspace_inspect") {
    const checked = validateWorkspaceInspectMcpArgs(args);
    if (!checked.ok) {
      return wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", checked.message, spec.c04Operation), 3, true, spec.c04Operation, null);
    }
    accessIntent = checked.intent;
  }
  const forbidden = findForbiddenModelField(args);
  if (forbidden) {
    return denialEnvelope(store, contextKey, spec.c04Operation, `工具参数禁止携带身份、目录绑定或权限控制字段（${forbidden}）；企业、目录与项目边界只能由可信原生批准过程确定。`);
  }

  // Schema lookup for validation only; exposure of the reference tool is decided by tools/list (capability open).
  const tools = buildMcpToolDefinitions(opts.registry, { includeReference: true });
  const toolDef = tools.find((t) => t.name === spec.mcpName)!;
  const schemaRes = validateSchema(toolDef.inputSchema as Record<string, unknown>, args);
  if (!schemaRes.valid) {
    const summary = schemaRes.errors.slice(0, 5).map((e) => `${e.path}(${e.keyword})`).join(", ");
    return wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", `参数不符合工具 Schema：${summary}`, spec.c04Operation), 3, true, spec.c04Operation, null);
  }
  // B1: shape rules the schema cannot express (duplicated ref = ambiguous request) are refused as
  // plain input, before any approval is looked up or claimed.
  if (spec.category === "reference_check" || spec.category === "reference_verify") {
    const shape = parseReferenceBatch(args, spec.c04Operation);
    if (!shape.ok) return wrapMcpEnvelope(blockedEnvelope("INVALID_INPUT", shape.result.issues[0]?.message ?? "references 形状无效", spec.c04Operation), 3, true, spec.c04Operation, null);
  }

  // SFDE-07: the dedicated reference path never consults workspace grants or presets (orthogonal approval).
  if (isReferenceCategory(spec.category)) {
    return runAuthorizedReferenceOperation({
      contextKey,
      store,
      registry: opts.registry,
      packageRoot: opts.packageRoot,
      endpoints: opts.referenceEndpoints ?? new ReferenceEndpointRegistry(),
      args,
      spec,
    });
  }

  if (spec.category === "one_time_init") {
    return runOneTimeInit({
      contextKey,
      store,
      registry: opts.registry,
      packageRoot: opts.packageRoot,
      spec,
      args,
    });
  }

  const grant = store.getActiveGrant(contextKey);
  if (!grant) {
    if (spec.category === "history_read" || spec.category === "daily_write") {
      const reqHint = spec.category === "history_read"
        ? "若用户明确需要查阅该项目历史，可在未处于防重弹/冷却限制时用一次 workspace_inspect({requestAccess:\"history_read\",projectScope:\"具体项目\"}) 申请对应项目级别并由本人原生确认；"
        : "若用户明确需要该项目日常登记/修订，可在未处于防重弹/冷却限制时用一次 workspace_inspect({requestAccess:\"project_write\",projectScope:\"具体项目\"}) 申请对应项目级别并由本人原生确认；";
      return denialEnvelope(store, contextKey, spec.c04Operation, `${store.denialReason(contextKey)}。${reqHint}拒绝或未获确认后不自动重试，本工具不自动弹授权框；mcp-control 仅为管理/应急入口。`);
    }
    return denialEnvelope(store, contextKey, spec.c04Operation);
  }
  if (accessIntent && !grantCoversAccessRequest(grant, accessIntent)) {
    return denialEnvelope(
      store,
      contextKey,
      spec.c04Operation,
      "当前有效授权未覆盖本次明确申请的级别与具体项目，不以旧授权冒充申请成功；请经 MCP 申请流程由用户原生确认后再执行。",
    );
  }
  if (!grant.approvedOperations.includes(spec.c04Operation)) {
    const hint = spec.category === "history_read"
      ? "当前已批准的授权不包含历史工程记录查阅（例如仅批准了“仅检查工作空间”）。若用户明确需要查阅该项目历史且未处于防重弹/冷却限制，可由 Agent 用一次 workspace_inspect({requestAccess:\"history_read\",projectScope:\"具体项目\"}) 申请对应项目级别并经本人原生确认；拒绝或未获确认后不自动重试，原有仍合法有效的授权不会因本次扩权未获确认而失效。mcp-control 仅为管理/应急入口。"
      : "当前授权未批准该日常工程写操作（只读/历史查阅授权不能执行工程登记，初始化仍须逐次单独批准）。若用户明确需要该项目日常写入且未处于防重弹/冷却限制，可由 Agent 用一次 workspace_inspect({requestAccess:\"project_write\",projectScope:\"具体项目\"}) 申请对应项目级别并经本人原生确认；拒绝或未获确认后不自动重试，原有仍合法有效的授权保留。mcp-control 仅为管理/应急入口。";
    return denialEnvelope(store, contextKey, spec.c04Operation, hint);
  }
  if (!grant.actions.includes(spec.requiredAction)) {
    return denialEnvelope(store, contextKey, spec.c04Operation, "当前授权底层动作集不包含本操作所需动作，已拒绝。");
  }

  // AUTH-UX-02: requestAccess / projectScope are MCP-only intent fields and are NEVER sent to C04;
  // workspace.inspect always receives the exact C04 contract input `{}`.
  const input: Record<string, unknown> = spec.mcpName === "workspace_inspect" ? {} : { ...args };
  let operationKey: string | undefined;
  let expectedRevision: number | undefined;
  if (spec.category === "daily_write") {
    operationKey = String(input.operationKey);
    delete input.operationKey;
    if (spec.c04Operation === "revision.record") {
      expectedRevision = Number(input.expectedRevision);
      delete input.expectedRevision;
    }
  }
  if (typeof input.projectScope === "string" && grant.projectScope !== "*" && grant.projectScope !== input.projectScope) {
    return denialEnvelope(store, contextKey, spec.c04Operation, "请求的项目范围超出当前批准的项目边界，已拒绝跨项目访问。");
  }
  if (!verifyGrantIdentityNow(grant, store, contextKey)) {
    return denialEnvelope(store, contextKey, spec.c04Operation, "工作空间绑定身份已变化、无法核验或与授权不一致，已停止使用旧授权，需重新确认。");
  }
  // Phase 1: authorization must still be active immediately before entering C04 execution.
  if (!store.isGrantStillCurrent(contextKey, grant.grantId)) {
    return denialEnvelope(store, contextKey, spec.c04Operation, "执行前授权已失效、撤销或过期，本次未执行任何业务写入。");
  }

  const isWrite = spec.category === "daily_write";
  let committed = false;
  const out = await runOneC04({
    registry: opts.registry,
    packageRoot: opts.packageRoot,
    spec,
    input,
    operationKey,
    expectedRevision,
    binding: {
      sessionId: contextKey,
      projectScope: grant.projectScope,
      allowedRoots: [...grant.allowedRoots],
      actions: [spec.requiredAction],
      expiresAt: Math.min(grant.expiresAt, Date.now() + 60_000),
      enterpriseRef: grant.enterpriseRef,
    },
    commitCheck: (info) => {
      if (!store.isGrantStillCurrent(contextKey, grant.grantId)) {
        throw new WorkspaceIssueError(
          "blocked",
          "SCOPE_DENIED",
          spec.c04Operation,
          isWrite ? "写入前/提交前授权已失效、过期或被撤销，事务回滚且本次未产生业务写入" : "读取执行期间授权已失效，已终止读取",
        );
      }
      if (isWrite) {
        // R01: after lock acquired, after actual DB handle opened, and before COMMIT — re-verify identity file AND
        // workspace_meta (enterprise_ref + workspace_id) of the exact SQLite handle receiving the writes.
        if (!verifyGrantIdentityNow(grant, store, contextKey)) {
          throw new WorkspaceIssueError("blocked", "SCOPE_DENIED", spec.c04Operation, "写入目标目录身份在写入/提交前已变化，事务回滚并停止旧授权");
        }
        if (info?.db) {
          if (!verifyOpenedDbMetaNow(info.db, grant, grant.allowedRoots[0])) {
            store.invalidateContextGrant(contextKey);
            throw new WorkspaceIssueError("blocked", "SCOPE_DENIED", spec.c04Operation, "实际打开的数据库内部身份(workspace_meta)与批准工作空间不一致，事务已回滚并停止该错误目标授权");
          }
        }
      }
    },
    onCommitted: () => { committed = true; },
  });

  const curGrant = store.getActiveGrant(contextKey);
  let stillValid = Boolean(
    store.isGrantStillCurrent(contextKey, grant.grantId)
    && curGrant
    && verifyGrantIdentityNow(curGrant, store, contextKey),
  );
  if (stillValid && isWrite) {
    stillValid = await verifyDiskDbMetaNow(curGrant!.allowedRoots[0], curGrant!.enterpriseRef, curGrant!.workspaceId);
    if (!stillValid) store.invalidateContextGrant(contextKey);
  }
  const grantedScope = isWrite ? "workspace.write" : "workspace.read";
  const extraAuth = { preset: grant.preset, presetLabel: GRANT_PRESET_SPECS[grant.preset]?.label ?? grant.preset };

  if (!stillValid) {
    if (isWrite) {
      const didCommit = committed || out.response.status === "ok";
      const msg = didCommit
        ? "本次写操作已在事务提交边界完成持久化，但返回前授权已失效/撤销或身份已变化：受保护结果不予交付。已提交事实不会撤销；请重新取得授权后用相同 operationKey 与相同内容重放确认（或查询核对），切勿更换 operationKey 盲目重试。"
        : "本次写操作未提交（校验未通过或事务已回滚），且返回前授权已失效/撤销；受保护结果不予交付。请重新授权后再决定后续操作。";
      const body = {
        contractVersion: 1,
        requestId: (out.response.requestId as string) ?? null,
        operation: spec.c04Operation,
        status: "blocked",
        exitCode: 3,
        data: null,
        issues: [{ code: "SCOPE_DENIED", scope: spec.c04Operation, retry: "after_check", message: msg }],
        evidenceRefs: [],
      };
      return wrapMcpEnvelope(body, 3, true, spec.c04Operation, null, extraAuth, { writeOutcome: { committed: didCommit, operationKey: operationKey ?? null } });
    }
    return denialEnvelope(store, contextKey, spec.c04Operation, "本次只读执行期间授权或工作空间身份已发生变化，已丢弃本次结果，拒绝交付旧上下文数据。");
  }

  const isOk = out.response.status === "ok";
  return wrapMcpEnvelope(
    out.response,
    out.exitCode,
    !isOk,
    spec.c04Operation,
    grantedScope,
    { ...extraAuth, requiredAction: spec.requiredAction, c04Operation: spec.c04Operation, executedWithPermission: true },
    isWrite ? { writeOutcome: { committed: isOk, operationKey: operationKey ?? null } } : {},
  );
}

export async function runAuthorizedWorkspaceInspect(opts: {
  contextKey: string;
  store: ApprovalContextStore;
  registry: any;
  packageRoot: string;
}): Promise<McpTextToolResult> {
  return runAuthorizedMcpOperation({
    mcpName: "workspace_inspect",
    args: {},
    contextKey: opts.contextKey,
    store: opts.store,
    registry: opts.registry,
    packageRoot: opts.packageRoot,
  });
}
