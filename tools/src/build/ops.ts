// SFDE-10A T04: build list / inspect / init / check (C08 shared result adapter + minimal replaceable display).
import { existsSync, lstatSync, readdirSync, readFileSync, mkdirSync, writeFileSync, unlinkSync, rmdirSync, realpathSync } from "node:fs";
import { extname, join, relative, isAbsolute } from "node:path";
import type { OperationContext, OperationResult } from "../core/types.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { resolveInsideRoot } from "../core/paths.ts";
import { validateSchema } from "../core/json-schema.ts";
import { resolveRefPath, OperationError, type Rules, type Dataset } from "../verify/io.ts";
import { compareDatasetsInMemory } from "../verify/compare.ts";
import { adaptTabular, type InputSpec, type InputMeta, type NormalizedResult } from "../result/adapters.ts";
import { renderReportHtml, TEMPLATE_RENDER_MJS } from "../result/render.ts";
import { WorkspaceIssueError, requireOperationKey, resolveWithinRoot, ensureParentDirInsideRoot, sha256Hex, stableStringify, issueResult, openEnterpriseRootForOp } from "../workspace/runtime.ts";
import { withWorkspaceLock } from "../workspace/store.ts";

type BuildInitTestHook = (stage: string, info: { operationKey?: string; fileName?: string }) => void | Promise<void>;
let buildInitTestHook: BuildInitTestHook | null = null;

export function setBuildInitTestHookForTests(hook: BuildInitTestHook | null): void {
  buildInitTestHook = hook;
}

const TEMPLATE_ROOT = "resources/build-templates";
const TEMPLATE_REF_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

function templateIdFromRef(ref: unknown): string | null {
  if (typeof ref !== "string" || !ref) return null;
  const id = ref.startsWith("template:") ? ref.slice("template:".length) : ref;
  return TEMPLATE_REF_RE.test(id) ? id : null;
}

function readTemplate(packageRoot: string, templateId: string): Record<string, any> {
  const res = resolveInsideRoot(packageRoot, `${TEMPLATE_ROOT}/${templateId}/template.json`, { scope: "build.inspect" });
  let json: any;
  try { json = JSON.parse(readFileSync(res.absolutePath, "utf8")); } catch { throw new WorkspaceIssueError("blocked", ISSUE_CODES.PACKAGE_INVALID, "build", "构建模板清单无法解析"); }
  if (json?.format !== "sfde-build-template" || json?.formatVersion !== 1 || json?.templateId !== templateId || !json.inputSpec) {
    throw new WorkspaceIssueError("blocked", ISSUE_CODES.PACKAGE_INVALID, "build", "构建模板清单格式无效");
  }
  return json;
}

export async function runBuildList(ctx: OperationContext): Promise<OperationResult> {
  const scope = "build.list";
  try {
    const input = ctx.request.input as { purpose?: unknown };
    const root = resolveInsideRoot(ctx.packageRoot, TEMPLATE_ROOT, { scope });
    const items: Array<Record<string, unknown>> = [];
    for (const entry of readdirSync(root.absolutePath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !TEMPLATE_REF_RE.test(entry.name)) continue;
      try {
        const tpl = readTemplate(ctx.packageRoot, entry.name);
        if (typeof input.purpose === "string" && input.purpose.length > 0 && tpl.purpose !== input.purpose) continue;
        items.push({ templateRef: `template:${entry.name}`, name: tpl.name, purpose: tpl.purpose, summary: tpl.summary, inputFormats: tpl.inputSpec?.allowedFormats ?? [], limitations: tpl.limitations ?? [] });
      } catch { /* skip invalid template entries */ }
    }
    return { status: "ok", data: { items, limitations: [] }, issues: [] };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.PACKAGE_INVALID, scope, "never", "无法读取包内构建模板清单")] };
  }
}

export async function runBuildInspect(ctx: OperationContext): Promise<OperationResult> {
  const scope = "build.inspect";
  try {
    const input = ctx.request.input as { templateRef?: unknown };
    const id = templateIdFromRef(input.templateRef);
    if (!id) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "templateRef 无效")] };
    let tpl: Record<string, any>;
    try { tpl = readTemplate(ctx.packageRoot, id); } catch (err) {
      if (err instanceof WorkspaceIssueError) {
        const code = err.issue.scope === "build.inspect" && /缺失/.test(err.issue.message) ? ISSUE_CODES.REFERENCE_MISSING : err.issue.code;
        return { status: "blocked", data: null, issues: [makeIssue(code, scope, "never", "模板不存在或包内缺失")] };
      }
      throw err;
    }
    return {
      status: "ok",
      data: { templateRef: `template:${id}`, inputSpec: tpl.inputSpec, runtimeRequirements: tpl.runtimeRequirements, exampleRef: tpl.inputSpec?.exampleRef ?? null, limitations: tpl.limitations ?? [] },
      issues: [],
    };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.REFERENCE_MISSING, scope, "never", "模板引用无法定位")] };
  }
}

function isWithinRoots(targetReal: string, roots: string[]): boolean {
  return roots.some((r) => {
    try {
      const rr = existsSync(r) ? realpathSync(r) : r;
      const rel = relative(rr, targetReal);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    } catch { return false; }
  });
}

function readInputAndAdapt(ctx: OperationContext, template: Record<string, any>, input: Record<string, unknown>, binding: { allowedRoots: string[] }, root: string) {
  try {
    const inputRef = input.inputRef;
    if (typeof inputRef !== "string" || !inputRef) {
      return { ok: false as const, status: "blocked" as const, code: ISSUE_CODES.INVALID_INPUT, message: "inputRef 必填" };
    }
    const refRes = resolveRefPath(inputRef, { packageRoot: ctx.packageRoot, baseDir: root, allowedRoots: binding.allowedRoots });
    if (!refRes.abs.startsWith(`${ctx.packageRoot}/`) || !inputRef.startsWith("pkg:")) {
      if (!isWithinRoots(refRes.real, binding.allowedRoots)) {
        return { ok: false as const, status: "blocked" as const, code: ISSUE_CODES.SCOPE_DENIED, message: "输入文件越出当前绑定获准范围" };
      }
      const hc = (ctx.hostContext ?? {}) as { allowedRoots?: string[] };
      if (Array.isArray(hc.allowedRoots) && hc.allowedRoots.length > 0 && !isWithinRoots(refRes.real, hc.allowedRoots)) {
        return { ok: false as const, status: "blocked" as const, code: ISSUE_CODES.SCOPE_DENIED, message: "输入文件不在当前宿主会话允许根内" };
      }
    }
    const ext = extname(refRes.abs).toLowerCase();
    const format = ext === ".csv" ? "csv" : ext === ".json" ? "json" : ext === ".xlsx" ? "xlsx" : null;
    if (!format) {
      return { ok: false as const, status: "blocked" as const, code: ISSUE_CODES.INVALID_INPUT, message: "仅支持 .csv/.json/.xlsx 输入" };
    }
    const allowedFormats: string[] = Array.isArray(template.inputSpec?.allowedFormats) ? template.inputSpec.allowedFormats : ["csv", "json", "xlsx"];
    if (!allowedFormats.includes(format)) {
      return { ok: false as const, status: "blocked" as const, code: ISSUE_CODES.INVALID_INPUT, message: `模板不支持输入格式 ${format}` };
    }
    const bytes = readFileSync(refRes.real);
    const spec = template.inputSpec as InputSpec;
    const meta: InputMeta = {};
    if (input.scope !== undefined) meta.scope = input.scope as string;
    if (input.periods !== undefined) meta.periods = input.periods as string[];
    if (input.sourceRefs !== undefined) meta.sourceRefs = input.sourceRefs as string[];
    if (input.snapshotAt !== undefined) meta.snapshotAt = input.snapshotAt as string;
    if (input.comparisonBasis !== undefined) meta.comparisonBasis = input.comparisonBasis as Record<string, unknown>;
    const adapted = adaptTabular(format, format === "xlsx" ? bytes : bytes.toString("utf8"), spec, meta);
    return { ok: true as const, format, ref: refRes.label, adapted, inputSha256: sha256Hex(bytes) };
  } catch (err) {
    if (err instanceof OperationError) return { ok: false as const, status: "blocked" as const, code: err.issue.code, message: err.issue.message };
    if (err instanceof WorkspaceIssueError) return { ok: false as const, status: err.status, code: err.issue.code, message: err.issue.message };
    return { ok: false as const, status: "blocked" as const, code: ISSUE_CODES.INVALID_INPUT, message: "输入文件无法读取或解析" };
  }
}

const NORMALIZED_RESULT_SCHEMA = {
  type: "object",
  required: ["schemaVersion", "scope", "periods", "sourceRefs", "snapshotAt", "columns", "rows", "comparisonBasis", "eligibleCount", "excluded", "issues", "limitations"],
  properties: {
    schemaVersion: { type: "number" },
    scope: { type: ["string", "null"] },
    periods: { type: "array", items: { type: "string" } },
    sourceRefs: { type: "array", items: { type: "string" } },
    snapshotAt: { type: ["string", "null"] },
    columns: { type: "array" },
    rows: { type: "array", items: { type: "object", required: ["rowIndex", "key", "values", "states"], properties: { rowIndex: { type: "number" }, key: { type: "object" }, values: { type: "object" }, states: { type: "object" } } } },
    comparisonBasis: { type: "object" },
    eligibleCount: { type: "number" },
    excluded: { type: "array" },
    issues: { type: "array" },
    limitations: { type: "array" },
  },
  additionalProperties: true,
};

function toDataset(result: NormalizedResult, label: string): Dataset {
  const rows = result.rows.map((r) => ({ ...r.values, __states: r.states }));
  return { rows, format: "json", label };
}

function rulesFromTemplate(tpl: Record<string, any>): { rules: Rules; keyFields: string[] } {
  const cols = Array.isArray(tpl.inputSpec?.columns) ? tpl.inputSpec.columns : [];
  const keyFields = cols.filter((c: any) => c.key === true).map((c: any) => c.name);
  const fieldTypes: NonNullable<Rules["fieldTypes"]> = {};
  const sumFields: string[] = [];
  for (const c of cols) {
    fieldTypes[c.name] = { type: c.type === "string" ? "string-or-null" : `${c.type}-or-null`, required: true, nullable: true };
    if ((c.type === "number" || c.type === "integer") && c.key !== true) sumFields.push(c.name);
  }
  return {
    keyFields: keyFields.length > 0 ? keyFields : ["rowIndex"],
    rules: { stringIdentity: "exact", fieldTypes, numeric: {}, ordering: "unordered", summary: { groupBy: keyFields.length > 0 ? keyFields : ["rowIndex"], sumFields } },
  };
}

function readTargetFileIfSafe(targetDir: string, name: string): Buffer | null {
  const p = join(targetDir, name);
  if (!existsSync(p)) return null;
  const st = lstatSync(p);
  if (!st.isFile() || st.isSymbolicLink()) return null;
  return readFileSync(p);
}

/** Shared business-fact comparison used by BOTH input vs data.json and data.json vs report.html embedded result. */
function compareNormalizedFacts(expected: NormalizedResult, actual: Record<string, unknown>, keyFields: string[], rules: Rules, actualLabel: string) {
  const differences: Array<Record<string, unknown>> = [];
  let mismatchCount = 0;
  const schemaRes = validateSchema(NORMALIZED_RESULT_SCHEMA, actual);
  const schemaOk = Boolean(actual && typeof actual === "object" && !Array.isArray(actual) && schemaRes.valid);
  if (actual?.schemaVersion !== expected.schemaVersion) {
    mismatchCount += 1;
    differences.push({ kind: "schema_version_mismatch", field: "schemaVersion", expected: expected.schemaVersion, actual: actual?.schemaVersion, detail: `${actualLabel} 结构版本 schemaVersion 不一致` });
  }
  if (!schemaOk) {
    mismatchCount += 1;
    differences.push({ kind: "normalized_schema_mismatch", field: "schema", expected: "valid NormalizedResult schema", actualErrors: (schemaRes as { errors?: unknown }).errors ?? null, detail: `${actualLabel} 不符合公共标准化结果结构` });
  }
  if (schemaOk && Array.isArray(actual.rows)) {
    const cmp = compareDatasetsInMemory(toDataset(expected, "expected"), toDataset(actual as unknown as NormalizedResult, actualLabel), keyFields, rules, 100);
    mismatchCount += cmp.mismatchCount;
    differences.push(...(cmp.differences as Array<Record<string, unknown>>));
  }
  if (stableStringify(actual?.columns) !== stableStringify(expected.columns)) {
    mismatchCount += 1;
    differences.push({ kind: "columns_declared_mismatch", field: "columns", expected: expected.columns, actual: actual?.columns, detail: `字段定义（名称/类型/单位/语义）与 ${actualLabel} 不一致` });
  }
  if (Array.isArray(actual?.rows)) {
    const expectedIdentities = expected.rows.map((r) => stableStringify({ rowIndex: r.rowIndex, key: r.key })).sort();
    const actualIdentities = (actual.rows as Array<Record<string, unknown>>).map((r) => stableStringify({ rowIndex: r?.rowIndex, key: r?.key })).sort();
    if (stableStringify(expectedIdentities) !== stableStringify(actualIdentities)) {
      mismatchCount += 1;
      differences.push({ kind: "row_identity_mismatch", field: "rows.key/rowIndex", detail: `对象行身份字段（key/rowIndex）与 ${actualLabel} 不一致` });
    }
  }
  if (actual?.eligibleCount !== expected.eligibleCount) {
    mismatchCount += 1;
    differences.push({ kind: "eligible_count_mismatch", field: "eligibleCount", expected: expected.eligibleCount, actual: actual?.eligibleCount, detail: `可比数量与 ${actualLabel} 不一致` });
  }
  const metaDiffs: Array<Record<string, unknown>> = [];
  for (const field of ["scope", "periods", "sourceRefs", "snapshotAt", "comparisonBasis", "excluded"] as const) {
    if (stableStringify(actual?.[field]) !== stableStringify(expected[field])) {
      metaDiffs.push({ kind: "metadata_mismatch", field, expected: expected[field], actual: actual?.[field], detail: `公共结果字段 ${field} 与 ${actualLabel} 不一致` });
    }
  }
  if (metaDiffs.length > 0) {
    mismatchCount += metaDiffs.length;
    differences.push(...metaDiffs);
  }
  return { mismatchCount, differences: differences.slice(0, 200), metadataMismatchCount: metaDiffs.length };
}

function evaluateTarget(tpl: Record<string, any>, targetDir: string, adapted: NormalizedResult, inputMetaFacts: { scope: string | null; periods: string[] }) {
  const expectedFiles = ["template.json", "data.json", "render.mjs", "report.html"];
  const missing: string[] = [];
  const outputs: Array<Record<string, unknown>> = [];
  const buffers: Record<string, Buffer> = {};
  for (const name of expectedFiles) {
    const buf = readTargetFileIfSafe(targetDir, name);
    if (!buf) { missing.push(name); outputs.push({ path: name, exists: false, sha256: null }); }
    else { buffers[name] = buf; outputs.push({ path: name, exists: true, sha256: sha256Hex(buf), bytes: buf.length }); }
  }

  let storedData: NormalizedResult | null = null;
  let dataReadable = Boolean(buffers["data.json"]);
  let schemaOk = false;
  if (buffers["data.json"]) {
    try {
      storedData = JSON.parse(buffers["data.json"].toString("utf8"));
      schemaOk = validateSchema(NORMALIZED_RESULT_SCHEMA, storedData).valid;
    } catch { dataReadable = false; }
    if (!schemaOk) storedData = null;
  }

  const { rules, keyFields } = rulesFromTemplate(tpl);
  let differences: Array<Record<string, unknown>> = [];
  let mismatchCount = 0;
  let inputMatchesResult = false;
  let metadataMatches = false;
  if (storedData) {
    const cmpA = compareNormalizedFacts(adapted, storedData, keyFields, rules, "data.json");
    mismatchCount = cmpA.mismatchCount;
    differences = cmpA.differences;
    metadataMatches = cmpA.metadataMismatchCount === 0;
    inputMatchesResult = mismatchCount === 0;
  }

  // Display check: inspect embedded normalized result only; never execute user scripts.
  let displayConsistent: "matched" | "mismatch" | "unverified" = "unverified";
  let displayModified: boolean | null = null;
  if (buffers["report.html"]) {
    const html = buffers["report.html"].toString("utf8");
    const marker = '<script type="application/json" id="sfde-result">';
    const start = html.indexOf(marker);
    if (start >= 0 && storedData) {
      const end = html.indexOf("</script>", start + marker.length);
      if (end > start) {
        try {
          const embedded = JSON.parse(html.slice(start + marker.length, end)) as Record<string, unknown>;
          const cmpB = compareNormalizedFacts(storedData, embedded, keyFields, rules, "report.html");
          displayConsistent = cmpB.mismatchCount === 0 ? "matched" : "mismatch";
          if (displayConsistent === "mismatch") {
            mismatchCount += cmpB.mismatchCount;
            differences = [...differences, ...cmpB.differences.map((d) => ({ ...d, scope: "report.html_vs_data.json" }))].slice(0, 200);
          }
        } catch {
          displayConsistent = "mismatch";
          mismatchCount += 1;
          differences = [...differences, { kind: "embedded_result_parse_error", scope: "report.html_vs_data.json", field: "sfde-result", detail: "report.html 内嵌 sfde-result JSON 无法解析" }].slice(0, 200);
        }
      }
    } else if (start < 0) {
      displayConsistent = "unverified";
    }
  }
  try {
    const rcPath = join(targetDir, ".sfde-build-receipt.json");
    if (existsSync(rcPath) && !lstatSync(rcPath).isSymbolicLink()) {
      const rc = JSON.parse(readFileSync(rcPath, "utf8"));
      if (typeof rc.initialReportSha256 === "string" && buffers["report.html"]) displayModified = sha256Hex(buffers["report.html"]) !== rc.initialReportSha256;
    }
  } catch { /* optional metadata */ }

  const resultComplete = Boolean(storedData && schemaOk);
  const valid = missing.length === 0 && dataReadable && resultComplete && inputMatchesResult && displayConsistent === "matched";
  let status: OperationResult["status"] = "ok";
  const issues: ReturnType<typeof makeIssue>[] = [];
  if (missing.length > 0 || !dataReadable || !resultComplete) {
    status = "failed";
    if (missing.length > 0) issues.push(makeIssue(ISSUE_CODES.RESOURCE_MISSING, "target", "after_check", `目标缺少构建产物：${missing.join(",")}`));
    if (!dataReadable || !resultComplete) issues.push(makeIssue(ISSUE_CODES.MISMATCH, "data.json", "after_check", "data.json 无法读取或不符合公共结果结构，不能视为有效构建结果"));
  } else if (!inputMatchesResult || displayConsistent === "mismatch") {
    status = "failed";
    issues.push(makeIssue(ISSUE_CODES.MISMATCH, "result", "after_check", `输入、标准结果与展示之间存在 ${mismatchCount} 处差异，旧结果已失效或内容不一致`));
  } else if (displayConsistent === "unverified") {
    status = "partial";
    issues.push(makeIssue(ISSUE_CODES.EVIDENCE_INCOMPLETE, "report.html", "after_check", "展示文件已被修改且不含可核内嵌业务结果，无法确认展示与标准结果一致"));
  }
  const validation = {
    valid,
    inputValid: true,
    resultComplete,
    inputMatchesResult,
    metadataMatches: storedData ? metadataMatches : false,
    resultUpToDate: inputMatchesResult,
    outputsReadable: missing.length === 0,
    displayConsistent,
    displayModified,
    issues: adapted.issues,
    targetPresent: true,
    missingOutputs: missing,
    inputRowCount: adapted.rows.length,
    inputEligibleCount: adapted.eligibleCount,
    mismatchCount,
    differences,
  };
  const limitations = [...new Set([
    ...adapted.limitations,
    "display_check_scope_embedded_normalized_result_only",
    ...(displayConsistent === "unverified" ? ["display_business_payload_unverified_user_modified"] : []),
    ...(displayConsistent === "matched" && displayModified ? ["user_modified_display_preserved_embedded_result_matches"] : []),
  ])];
  return { status, data: { outputs, validation, limitations }, issues, businessConsistent: missing.length === 0 && resultComplete && inputMatchesResult && displayConsistent === "matched" };
}

interface OwnedDirProof { absPath: string; relPath: string; dev: number; ino: number; }
interface OwnedFileProof { name: string; dev: number; ino: number; sha256: string; }
interface BuildCleanupReport {
  targetDirectoryRemoved: boolean; removedFiles: string[]; retainedItems: Array<{ path: string; reason: string }>;
  residual: boolean; note: string;
}

/** Conservative cleanup: only unlinks own unmodified inode-identical files and non-recursively rmdir's own unchanged empty dir. */
function cleanupBuildInitOwnedResources(dir: OwnedDirProof, files: OwnedFileProof[]): BuildCleanupReport {
  const removedFiles: string[] = [];
  const retainedItems: Array<{ path: string; reason: string }> = [];
  const sameDir = (st: ReturnType<typeof lstatSync>) => st.isDirectory() && !st.isSymbolicLink() && st.dev === dir.dev && st.ino === dir.ino;
  let st0: ReturnType<typeof lstatSync> | null = null;
  try { st0 = lstatSync(dir.absPath); } catch { st0 = null; }
  if (!st0) {
    retainedItems.push({ path: dir.relPath, reason: "目标路径目录已不存在（可能被外部移动或删除），未追踪清理异地原目录" });
    return { targetDirectoryRemoved: false, removedFiles, retainedItems, residual: true, note: "原目标路径目录已被外部移动或删除，未自行追踪清理原目录内容，残留状态需检查" };
  }
  if (!sameDir(st0)) {
    retainedItems.push({ path: dir.relPath, reason: "目标路径目录身份已变更（被替换），未清理该目录及其内部任何文件" });
    return { targetDirectoryRemoved: false, removedFiles, retainedItems, residual: true, note: "目标路径对应目录身份已变更或被替换，已完整保留该目录及其内部全部文件，原目录如需处理请核查移动位置" };
  }
  for (const f of files) {
    const fp = join(dir.absPath, f.name);
    try {
      const st = lstatSync(fp);
      if (!st.isFile() || st.isSymbolicLink() || st.dev !== f.dev || st.ino !== f.ino) {
        retainedItems.push({ path: `${dir.relPath}/${f.name}`, reason: "文件已被替换或不是原普通文件，保留" });
        continue;
      }
      if (sha256Hex(readFileSync(fp)) !== f.sha256) {
        retainedItems.push({ path: `${dir.relPath}/${f.name}`, reason: "文件内容已被修改，保留" });
        continue;
      }
      const st2 = lstatSync(fp);
      if (!st2.isFile() || st2.isSymbolicLink() || st2.dev !== f.dev || st2.ino !== f.ino) {
        retainedItems.push({ path: `${dir.relPath}/${f.name}`, reason: "文件身份在清理前再次变化，保留" });
        continue;
      }
      unlinkSync(fp);
      removedFiles.push(f.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
      retainedItems.push({ path: `${dir.relPath}/${f.name}`, reason: "清理文件失败，保守保留" });
    }
  }
  let dirRemoved = false;
  try {
    const stNow = lstatSync(dir.absPath);
    if (!sameDir(stNow)) {
      retainedItems.push({ path: dir.relPath, reason: "清理前目标目录身份再次变化，停止清理并保留现场" });
    } else {
      rmdirSync(dir.absPath);
      dirRemoved = true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return { targetDirectoryRemoved: false, removedFiles, retainedItems, residual: true, note: "清理过程中原目标路径目录被外部移动或移除；仅清理了此前确认的自身未修改文件，未追踪异地目录" };
    }
    if (code === "ENOTEMPTY" || code === "EEXIST") retainedItems.push({ path: dir.relPath, reason: "目录内存在其他操作新增或已保留的文件/子目录，目录保留未删" });
    else retainedItems.push({ path: dir.relPath, reason: "目录移除未成功，保守保留现场" });
  }
  const residual = existsSync(dir.absPath) || retainedItems.length > 0 || !dirRemoved;
  return {
    targetDirectoryRemoved: dirRemoved, removedFiles, retainedItems, residual,
    note: dirRemoved ? "本次请求新建且未修改的目录与文件已安全清理" : "构建失败；为保护其他操作新增或用户已修改的资源，已保留相关文件及目录现场，残留内容需人工核查",
  };
}

export async function runBuildInit(ctx: OperationContext): Promise<OperationResult> {
  const scope = "build.init";
  let ownedDir: OwnedDirProof | null = null;
  const ownedFiles: OwnedFileProof[] = [];
  let cleanupDone = false;
  try {
    const input = ctx.request.input as { templateRef?: unknown; inputRef?: unknown; targetRef?: unknown; projectScope?: unknown };
    if (input.projectScope !== undefined && typeof input.projectScope !== "string") {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "projectScope 必须为字符串")] };
    }
    const { binding, root } = await openEnterpriseRootForOp(ctx, "build.write", {
      projectScope: typeof input.projectScope === "string" ? input.projectScope : undefined,
      allowIndependentDir: true,
    });
    requireOperationKey(ctx);
    const id = templateIdFromRef(input.templateRef);
    if (!id) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "templateRef 无效")] };
    let tpl: Record<string, any>;
    try { tpl = readTemplate(ctx.packageRoot, id); } catch { return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.REFERENCE_MISSING, scope, "never", "模板不存在")] }; }
    const target = resolveWithinRoot(root, input.targetRef, scope);
    if (target.rel === ".sfde" || target.rel.startsWith(".sfde/") || target.rel.startsWith(".sfde-")) {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "构建目标不得位于工作空间 .sfde 主数据目录或锁路径")] };
    }
    const digest = sha256Hex(stableStringify({ input: ctx.request.input, expectedRevision: ctx.request.expectedRevision ?? null }));
    const receiptPath = join(target.abs, ".sfde-build-receipt.json");
    const targetExistsBlocked = (): OperationResult => ({
      status: "blocked", data: { outputs: [], validation: { valid: true, issues: ["TARGET_EXISTS"] }, limitations: ["target_already_exists_not_overwritten"] },
      issues: [makeIssue(ISSUE_CODES.TARGET_EXISTS, scope, "after_check", "目标已存在，拒绝覆盖用户副本")],
    });
    const checkExistingTarget = (): OperationResult | null => {
      if (!existsSync(target.abs)) return null;
      try {
        if (lstatSync(target.abs).isDirectory() && !lstatSync(target.abs).isSymbolicLink() && existsSync(receiptPath) && !lstatSync(receiptPath).isSymbolicLink()) {
          const rc = JSON.parse(readFileSync(receiptPath, "utf8"));
          if (rc.operationKey === ctx.request.operationKey && rc.requestDigest === digest && rc.operation === "build.init") {
            const stored = rc.result as OperationResult;
            const preparedForReplay = readInputAndAdapt(ctx, tpl, input as unknown as Record<string, unknown>, binding, root);
            if (preparedForReplay.ok && preparedForReplay.adapted.valid) {
              const evalRes = evaluateTarget(tpl, target.abs, preparedForReplay.adapted.result, { scope: preparedForReplay.adapted.result.scope, periods: preparedForReplay.adapted.result.periods });
              if (evalRes.businessConsistent && evalRes.status === "ok") {
                return { ...stored, data: { ...(stored.data as Record<string, unknown>), created: false, outputs: evalRes.data.outputs, validation: evalRes.data.validation }, issues: [] };
              }
              return {
                status: "failed",
                data: { ...((stored.data ?? {}) as Record<string, unknown>), created: false, outputs: evalRes.data.outputs, validation: { ...evalRes.data.validation, issues: [...(evalRes.data.validation.issues as unknown[]), "stale_or_incomplete_on_replay"] } },
                issues: [makeIssue(ISSUE_CODES.RESOURCE_MISSING, scope, "after_check", "原成功回执存在，但当前关键产物缺失、损坏或已与输入不一致，不能视为当前产物完整")],
              };
            }
            return {
              status: "failed",
              data: { ...((stored.data ?? {}) as Record<string, unknown>), created: false, validation: { valid: false, inputMatchesResult: false, resultComplete: false } },
              issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "after_check", "重放时当前输入已不可用或无效，无法证明现有产物仍有效")],
            };
          }
        }
      } catch { /* fallthrough to TARGET_EXISTS */ }
      return targetExistsBlocked();
    };

    const prepared = readInputAndAdapt(ctx, tpl, input as unknown as Record<string, unknown>, binding, root);
    if (!prepared.ok) {
      return { status: "blocked", data: { outputs: [], validation: { valid: false, issues: [{ code: prepared.code, scope: "inputRef", message: prepared.message }] }, limitations: [] }, issues: [makeIssue(prepared.code, scope, "never", prepared.message)] };
    }
    const { adapted } = prepared;
    if (!adapted.valid) {
      return { status: "blocked", data: { outputs: [], validation: { valid: false, issues: adapted.issues }, limitations: adapted.result.limitations }, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "输入数据校验未通过，未生成任何文件")] };
    }
    ensureParentDirInsideRoot(root, target.abs, scope);
    if (buildInitTestHook) await buildInitTestHook("before_lock", { operationKey: ctx.request.operationKey });

    return await withWorkspaceLock(root, scope, async () => {
      const existing = checkExistingTarget();
      if (existing) return existing;
      try {
        mkdirSync(target.abs, { mode: 0o755 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") return targetExistsBlocked();
        throw err;
      }
      // Directory ownership is established ONLY by our own exclusive non-recursive mkdirSync success, proven by inode identity.
      const dirSt = lstatSync(target.abs);
      ownedDir = { absPath: target.abs, relPath: target.rel, dev: dirSt.dev, ino: dirSt.ino };
      if (buildInitTestHook) await buildInitTestHook("after_dir_created", { operationKey: ctx.request.operationKey });
      const tplFile = resolveInsideRoot(ctx.packageRoot, `${TEMPLATE_ROOT}/${id}/template.json`, { scope });
      const files: Record<string, Buffer | string> = {
        "template.json": readFileSync(tplFile.absolutePath),
        "data.json": `${JSON.stringify(adapted.result, null, 2)}\n`,
        "render.mjs": TEMPLATE_RENDER_MJS,
        "report.html": renderReportHtml(adapted.result),
      };
      const outputs: Array<Record<string, unknown>> = [];
      for (const [name, content] of Object.entries(files)) {
        const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
        const filePath = join(target.abs, name);
        writeFileSync(filePath, buf, { flag: "wx", mode: 0o644 });
        const fst = lstatSync(filePath);
        ownedFiles.push({ name, dev: fst.dev, ino: fst.ino, sha256: sha256Hex(buf) });
        outputs.push({ path: name, sha256: sha256Hex(buf), bytes: buf.length });
        if (buildInitTestHook) await buildInitTestHook("after_file_written", { operationKey: ctx.request.operationKey, fileName: name });
      }
      const result: OperationResult = {
        status: "ok",
        data: { outputs, validation: { valid: true, issues: [], eligibleCount: adapted.result.eligibleCount, rowCount: adapted.result.rows.length, inputRowCount: adapted.result.rows.length }, limitations: adapted.result.limitations, created: true },
        issues: [],
      };
      if (buildInitTestHook) await buildInitTestHook("after_files_written", { operationKey: ctx.request.operationKey });
      writeFileSync(receiptPath, `${JSON.stringify({ operation: "build.init", operationKey: ctx.request.operationKey, requestDigest: digest, initialReportSha256: sha256Hex(Buffer.from(files["report.html"] as string, "utf8")), inputSha256: prepared.inputSha256, result, createdAt: new Date().toISOString() }, null, 2)}\n`, { flag: "wx", mode: 0o644 });
      ownedDir = null;
      ownedFiles.length = 0;
      return result;
    });
  } catch (err) {
    let cleanup: BuildCleanupReport | null = null;
    if (ownedDir && !cleanupDone) {
      cleanupDone = true;
      const d = ownedDir;
      ownedDir = null;
      cleanup = cleanupBuildInitOwnedResources(d, ownedFiles.splice(0));
    }
    const base: OperationResult = err instanceof WorkspaceIssueError
      ? issueResult(err)
      : { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.WRITE_FAILED, scope, "after_check", "初始化构建目标失败")] };
    if (cleanup) {
      const prevData = base.data && typeof base.data === "object" ? base.data as Record<string, unknown> : {};
      const issues = base.issues.map((it, idx) => {
        if (idx !== base.issues.length - 1) return it;
        const detail = cleanup.retainedItems.length > 0 ? `（保留/说明：${cleanup.retainedItems.slice(0, 10).map((x) => `${x.path}：${x.reason}`).join("；")}）` : "";
        return { ...it, message: `${it.message.replace(/，?未留下部分产物/g, "")}；${cleanup.note}${detail}` };
      });
      return { ...base, data: { ...prevData, cleanup }, issues };
    }
    return base;
  }
}

export async function runBuildCheck(ctx: OperationContext): Promise<OperationResult> {
  const scope = "build.check";
  try {
    const input = ctx.request.input as { templateRef?: unknown; inputRef?: unknown; targetRef?: unknown; projectScope?: unknown };
    if (input.projectScope !== undefined && typeof input.projectScope !== "string") {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "projectScope 必须为字符串")] };
    }
    const { binding, root } = await openEnterpriseRootForOp(ctx, "build.read", {
      projectScope: typeof input.projectScope === "string" ? input.projectScope : undefined,
      allowIndependentDir: true,
    });
    const id = templateIdFromRef(input.templateRef);
    if (!id) return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "templateRef 无效")] };
    let tpl: Record<string, any>;
    try { tpl = readTemplate(ctx.packageRoot, id); } catch { return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.REFERENCE_MISSING, scope, "never", "模板不存在")] }; }
    const target = resolveWithinRoot(root, input.targetRef, scope);
    if (target.rel === ".sfde" || target.rel.startsWith(".sfde/") || target.rel.startsWith(".sfde-")) {
      return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "never", "拒绝检查工作空间主数据目录或锁路径")] };
    }
    const prepared = readInputAndAdapt(ctx, tpl, input as unknown as Record<string, unknown>, binding, root);
    if (!prepared.ok) {
      return { status: "blocked", data: { outputs: [], validation: { valid: false, issues: [{ code: prepared.code, scope: "inputRef", message: prepared.message }] }, limitations: [] }, issues: [makeIssue(prepared.code, scope, "never", prepared.message)] };
    }
    const { adapted } = prepared;
    if (!adapted.valid) {
      return { status: "blocked", data: { outputs: [], validation: { valid: false, issues: adapted.issues }, limitations: adapted.result.limitations }, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", "输入数据校验未通过")] };
    }
    if (!existsSync(target.abs) || !lstatSync(target.abs).isDirectory()) {
      return { status: "failed", data: { outputs: [], validation: { valid: false, inputMatchesResult: false, resultComplete: false, issues: [], targetPresent: false, missingOutputs: ["template.json", "data.json", "render.mjs", "report.html"], inputRowCount: adapted.result.rows.length, inputEligibleCount: adapted.result.eligibleCount }, limitations: ["target_missing"] }, issues: [makeIssue(ISSUE_CODES.RESOURCE_MISSING, scope, "after_check", "目标目录不存在，无法检查输出")] };
    }
    const evalRes = evaluateTarget(tpl, target.abs, adapted.result, { scope: adapted.result.scope, periods: adapted.result.periods });
    return { status: evalRes.status, data: evalRes.data, issues: evalRes.issues };
  } catch (err) {
    if (err instanceof WorkspaceIssueError) return issueResult(err);
    return { status: "failed", data: null, issues: [makeIssue(ISSUE_CODES.RESOURCE_MISSING, scope, "after_check", "构建检查失败")] };
  }
}
