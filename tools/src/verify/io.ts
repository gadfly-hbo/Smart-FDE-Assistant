import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { validateSchema } from "../core/json-schema.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { PathBoundaryError, ResourceError, resolveInsideRoot } from "../core/paths.ts";
import type { Issue, JsonSchema } from "../core/types.ts";

export class OperationError extends Error {
  status: "blocked" | "failed";
  issue: Issue;
  constructor(status: "blocked" | "failed", code: string, scope: string, message: string, retry: Issue["retry"] = "never") {
    super(message);
    this.name = "OperationError";
    this.status = status;
    this.issue = makeIssue(code, scope, retry, message);
  }
}

export interface RefContext {
  packageRoot: string;
  baseDir: string;
  allowedRoots: string[];
}

function isInsideRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function safeRefLabel(ref: string): string {
  const base = basename(ref.split("?")[0]);
  return base.length > 0 && !base.includes("..") ? base : "reference";
}

export function resolveRefPath(ref: string, ctx: RefContext): { abs: string; real: string; label: string } {
  if (typeof ref !== "string" || ref.length === 0 || ref.includes("\0")) {
    throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, "ref", "资源引用为空或非法");
  }
  if (ref.startsWith("pkg:")) {
    try {
      const res = resolveInsideRoot(ctx.packageRoot, ref.slice(4), { scope: basename(ref.slice(4)) || "resource" });
      return { abs: res.absolutePath, real: res.realPath, label: res.relativePath };
    } catch (err) {
      if (err instanceof PathBoundaryError) {
        throw new OperationError("blocked", err.issue.code, err.issue.scope, err.issue.message);
      }
      if (err instanceof ResourceError) {
        throw new OperationError("blocked", ISSUE_CODES.REFERENCE_MISSING, err.scope, "包内引用缺失");
      }
      throw err;
    }
  }
  if (ref.startsWith("file://")) {
    throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, "ref", "不接受 file:// 引用，请使用本地路径或 pkg: 引用");
  }
  const label = safeRefLabel(ref);
  const allowedRoots = (ctx.allowedRoots ?? []).filter((r) => typeof r === "string" && r.length > 0);
  if (allowedRoots.length === 0) {
    throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, label, "缺少获准的输入根目录，拒绝访问普通文件");
  }
  const rootAbs = resolve(ctx.baseDir || process.cwd());
  const candidate = isAbsolute(ref) ? resolve(ref) : resolve(rootAbs, ref);
  const allowedRealRoots = allowedRoots.map((r) => {
    const abs = resolve(r);
    try {
      return existsSync(abs) ? realpathSync(abs) : abs;
    } catch {
      return abs;
    }
  });
  if (!existsSync(candidate)) {
    // Check nearest existing ancestor real target before reporting missing, so symlink escapes cannot be probed.
    let probe = candidate;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (existsSync(probe)) {
      let realAncestor: string;
      try {
        realAncestor = realpathSync(probe);
      } catch {
        throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, label, "引用路径无法安全解析，已拒绝访问");
      }
      if (!allowedRealRoots.some((r) => isInsideRoot(r, realAncestor))) {
        throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, label, "引用路径越出获准输入范围，已拒绝访问");
      }
    } else {
      throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, label, "引用路径越出获准输入范围，已拒绝访问");
    }
    throw new OperationError("blocked", ISSUE_CODES.REFERENCE_MISSING, label, "引用文件不存在");
  }
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, label, "引用路径无法安全解析，已拒绝访问");
  }
  const realAllowed = allowedRealRoots.some((r) => isInsideRoot(r, realCandidate));
  if (!realAllowed) {
    throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, label, "引用真实目标越出获准输入范围，已拒绝访问");
  }
  try {
    if (!statSync(realCandidate).isFile()) {
      throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, label, "引用目标不是普通文件");
    }
    readFileSync(realCandidate);
  } catch (err) {
    if (err instanceof OperationError) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EPERM") throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, label, "引用文件无读取权限，当前不可访问");
    throw new OperationError("blocked", ISSUE_CODES.REFERENCE_MISSING, label, "引用文件读取失败");
  }
  return { abs: candidate, real: realCandidate, label };
}

export function readTextRef(ref: string, ctx: RefContext): { text: string; label: string; abs: string } {
  const p = resolveRefPath(ref, ctx);
  try {
    return { text: readFileSync(p.real, "utf8"), label: p.label, abs: p.real };
  } catch {
    throw new OperationError("blocked", ISSUE_CODES.REFERENCE_MISSING, p.label, "引用文件不可读");
  }
}

export function readJsonRef(ref: string, ctx: RefContext, scopeLabel?: string): { value: unknown; label: string } {
  const { text, label } = readTextRef(ref, ctx);
  try {
    return { value: JSON.parse(text), label };
  } catch {
    throw new OperationError(
      "blocked",
      ISSUE_CODES.INVALID_INPUT,
      scopeLabel ?? label,
      "引用文件不是合法 JSON",
    );
  }
}

export function loadSchemaFile(packageRoot: string, relPath: string): JsonSchema {
  try {
    const res = resolveInsideRoot(packageRoot, relPath, { scope: basename(relPath) });
    return JSON.parse(readFileSync(res.realPath, "utf8")) as JsonSchema;
  } catch {
    throw new OperationError("failed", ISSUE_CODES.PACKAGE_INVALID, "schema", "包内机器 Schema 缺失或损坏");
  }
}

export interface Rules {
  rulesVersion?: number;
  fieldTypes?: Record<string, FieldTypeRule>;
  stringIdentity?: "exact";
  numeric?: NumericRules;
  ordering?: "unordered" | "ordered";
  summary?: { sumFields?: string[]; groupBy?: string[]; totalField?: string };
  nullRules?: { missingEqualsZero?: false; distinctStates?: true };
  requiredChecks?: string[];
  sideEffectRule?: { required?: boolean; expectedFileCount?: number };
}

export interface FieldTypeRule {
  type: string;
  required?: boolean;
  nullable?: boolean;
  enum?: unknown[];
  pattern?: string;
}

export interface NumericRules {
  tolerance?: number;
  precision?: number;
  fields?: Record<string, { tolerance?: number; precision?: number }>;
}

export function loadRules(ref: string, ctx: RefContext): { rules: Rules; label: string } {
  const { value, label } = readJsonRef(ref, ctx, "rulesRef");
  const schema = loadSchemaFile(ctx.packageRoot, "schemas/v1/verify-rules.schema.json");
  const check = validateSchema(schema, value);
  if (!check.valid) {
    const detail = check.errors
      .slice(0, 5)
      .map((e) => `${e.path} ${e.keyword}: ${e.message}`)
      .join("; ");
    throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, "rulesRef", `比较规则无效: ${detail}`);
  }
  return { rules: value as Rules, label };
}

export interface Dataset {
  rows: Record<string, unknown>[];
  columns?: string[];
  format: "json" | "csv" | "jsonl";
  label: string;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const src = text.replace(/^\uFEFF/, "");
  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

export function parseDatasetText(text: string, ref: string, label: string): Dataset {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (ref.toLowerCase().endsWith(".csv")) {
    const table = parseCsv(text);
    if (table.length === 0) return { rows: [], format: "csv", label };
    const header = table[0].map((h, idx) => (h.length > 0 ? h : `column_${idx + 1}`));
    const rows: Record<string, unknown>[] = [];
    for (let r = 1; r < table.length; r++) {
      const cells = table[r];
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < header.length; c++) {
        obj[header[c]] = c < cells.length ? cells[c] : "";
      }
      rows.push(obj);
    }
    return { rows, columns: header, format: "csv", label };
  }
  if (ref.toLowerCase().endsWith(".jsonl") || ref.toLowerCase().endsWith(".ndjson")) {
    const rows: Record<string, unknown>[] = [];
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    lines.forEach((line, idx) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, label, `JSONL 第 ${idx + 1} 行不是合法 JSON`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, label, `JSONL 第 ${idx + 1} 行必须是对象`);
      }
      rows.push(parsed as Record<string, unknown>);
    });
    return { rows, format: "jsonl", label };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, label, "数据集不是合法 JSON/CSV/JSONL");
  }
  if (Array.isArray(parsed)) {
    const rows: Record<string, unknown>[] = [];
    parsed.forEach((item, idx) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, label, `数据集第 ${idx} 项必须是对象`);
      }
      rows.push(item as Record<string, unknown>);
    });
    return { rows, format: "json", label };
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.rows)) {
      const rows: Record<string, unknown>[] = [];
      (obj.rows as unknown[]).forEach((item, idx) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, label, `rows 第 ${idx} 项必须是对象`);
        }
        rows.push(item as Record<string, unknown>);
      });
      const columns = Array.isArray(obj.columns) ? (obj.columns as unknown[]).map(String) : undefined;
      return { rows, columns, format: "json", label };
    }
    return { rows: [obj], format: "json", label };
  }
  throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, label, "数据集必须是对象或对象数组");
}

export function readDatasetRef(ref: string, ctx: RefContext, scopeLabel?: string): Dataset {
  const { text, label, abs } = readTextRef(ref, ctx);
  if (scopeLabel && label.length === 0) {
    return parseDatasetText(text, abs, scopeLabel);
  }
  return parseDatasetText(text, abs, label);
}

export function valueState(value: unknown, present: boolean): string {
  if (!present) return "missing";
  if (value === null) return "null";
  return "present";
}

export function describeValue(value: unknown, present: boolean): unknown {
  if (!present) return { state: "missing" };
  if (value === null) return { state: "null" };
  return value;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function refContextBaseDir(packageRoot: string, hostContext?: Record<string, unknown>): RefContext {
  const baseDirRaw = hostContext?.baseDir;
  const rawBase = typeof baseDirRaw === "string" && baseDirRaw.length > 0 ? resolve(baseDirRaw) : resolve(process.cwd());
  let baseDir = rawBase;
  try {
    if (existsSync(rawBase)) baseDir = realpathSync(rawBase);
  } catch {
    baseDir = rawBase;
  }
  const allowedRaw = hostContext?.allowedRoots;
  let allowedRoots: string[] = [];
  if (Array.isArray(allowedRaw)) {
    for (const r of allowedRaw) {
      if (typeof r !== "string" || r.length === 0) continue;
      const abs = isAbsolute(r) ? resolve(r) : resolve(baseDir, r);
      try {
        allowedRoots.push(existsSync(abs) ? realpathSync(abs) : abs);
      } catch {
        // ignore invalid root; empty/partial roots fail closed during resolution
      }
    }
  } else {
    allowedRoots = [baseDir];
  }
  return { packageRoot, baseDir, allowedRoots: [...new Set(allowedRoots)] };
}

export function safeBaseDirOfInputPath(inputPath: string | null): string {
  return inputPath ? dirname(resolve(inputPath)) : process.cwd();
}
