// SFDE-10A C08 adapters: CSV/JSON/XLSX -> shared normalized result preserving identity, units, missing vs zero, comparability.
import { parseXlsxRows } from "./xlsx.ts";

export interface ColumnSpec {
  name: string;
  type: "string" | "number" | "integer";
  unit?: string | null;
  nullable?: boolean;
  key?: boolean;
  semantic?: string;
}

export interface InputSpec {
  columns: ColumnSpec[];
  scope?: string | null;
  periods?: string[];
  sourceRefs?: string[];
  comparisonBasis?: Record<string, unknown>;
  snapshotAt?: string | null;
}

export interface InputMeta {
  scope?: string | null;
  periods?: string[];
  sourceRefs?: string[];
  snapshotAt?: string | null;
  comparisonBasis?: Record<string, unknown>;
}

export interface ValidationIssue {
  code: string;
  scope: string;
  message: string;
  row?: number;
  column?: string;
}

export interface NormalizedResult {
  schemaVersion: 1;
  scope: string | null;
  periods: string[];
  sourceRefs: string[];
  snapshotAt: string | null;
  columns: Array<{ name: string; type: string; unit: string | null; nullable: boolean; key: boolean; semantic: string }>;
  rows: Array<{ rowIndex: number; key: Record<string, string>; values: Record<string, unknown>; states: Record<string, "observed" | "missing"> }>;
  comparisonBasis: Record<string, unknown>;
  eligibleCount: number;
  excluded: Array<{ rowIndex: number; key: Record<string, string> | null; reasons: string[] }>;
  issues: ValidationIssue[];
  limitations: string[];
}

export function parseCsv(text: string): string[][] {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let inQuote = false;
  let i = 0;
  const pushCell = () => { row.push(cur); cur = ""; };
  const pushRow = () => { pushCell(); rows.push(row); row = []; };
  while (i < src.length) {
    const ch = src[i];
    if (inQuote) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cur += '"'; i += 2; continue; }
        inQuote = false; i += 1; continue;
      }
      cur += ch; i += 1; continue;
    }
    if (ch === '"' && cur.length === 0) { inQuote = true; i += 1; continue; }
    if (ch === ",") { pushCell(); i += 1; continue; }
    if (ch === "\r" && src[i + 1] === "\n") { pushRow(); i += 2; continue; }
    if (ch === "\n" || ch === "\r") { pushRow(); i += 1; continue; }
    cur += ch; i += 1;
  }
  if (cur.length > 0 || row.length > 0) pushRow();
  while (rows.length > 0 && rows[rows.length - 1].every((c) => c === "")) rows.pop();
  return rows;
}

export function tableToMatrix(format: "csv" | "json" | "xlsx", content: string | Buffer): { header: string[]; rows: string[][]; limitations: string[] } {
  const limitations: string[] = [];
  if (format === "csv") {
    const m = parseCsv(String(content));
    if (m.length === 0) return { header: [], rows: [], limitations };
    return { header: m[0], rows: m.slice(1), limitations };
  }
  if (format === "json") {
    const parsed = JSON.parse(String(content));
    const records: Array<Record<string, unknown>> = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.rows) ? parsed.rows : null as never;
    if (!Array.isArray(records)) throw new Error("JSON 输入必须为对象数组或 {rows: []}");
    const header: string[] = [];
    for (const rec of records) if (rec && typeof rec === "object") for (const k of Object.keys(rec)) if (!header.includes(k)) header.push(k);
    const rows = records.map((rec) => header.map((h) => {
      const v = rec?.[h];
      if (v === null || v === undefined) return "";
      if (typeof v === "string") return v;
      return String(v);
    }));
    limitations.push("json_values_stringified_preserving_identity");
    return { header, rows, limitations };
  }
  const mat = parseXlsxRows(content as Buffer);
  if (mat.length === 0) return { header: [], rows: [], limitations };
  const width = Math.max(...mat.map((r) => r.length));
  const pad = (r: string[]) => { const c = r.slice(); while (c.length < width) c.push(""); return c; };
  return { header: pad(mat[0]), rows: mat.slice(1).map(pad), limitations };
}

export function adaptTabular(format: "csv" | "json" | "xlsx", content: string | Buffer, spec: InputSpec, inputMeta?: InputMeta): { result: NormalizedResult; valid: boolean; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  let matrix: { header: string[]; rows: string[][]; limitations: string[] };
  try {
    matrix = tableToMatrix(format, content);
  } catch (err) {
    issues.push({ code: "FORMAT_PARSE_ERROR", scope: "input", message: err instanceof Error ? err.message.slice(0, 200) : "无法解析输入" });
    return { valid: false, issues, result: emptyResult(spec, issues, []) };
  }
  if (!Array.isArray(spec.columns) || spec.columns.length === 0) {
    issues.push({ code: "COLUMNS_SPEC_MISSING", scope: "inputSpec", message: "模板未声明 columns" });
    return { valid: false, issues, result: emptyResult(spec, issues, matrix.limitations) };
  }
  const colIndex = new Map<string, number>();
  matrix.header.forEach((h, i) => { if (!colIndex.has(h)) colIndex.set(h, i); });
  for (const c of spec.columns) {
    if (!colIndex.has(c.name)) issues.push({ code: "MISSING_COLUMN", scope: `column:${c.name}`, message: `输入缺少列 ${c.name}`, column: c.name });
  }
  const extra = matrix.header.filter((h) => !spec.columns.some((c) => c.name === h));
  if (extra.length > 0) matrix.limitations.push("extra_columns_ignored");
  if (issues.some((i) => i.code === "MISSING_COLUMN")) return { valid: false, issues, result: emptyResult(spec, issues, matrix.limitations) };
  const keyCols = spec.columns.filter((c) => c.key === true);
  const rows: NormalizedResult["rows"] = [];
  const excluded: NormalizedResult["excluded"] = [];
  const seenKeys = new Map<string, number>();
  let formulaTextCount = 0;
  matrix.rows.forEach((raw, idx) => {
    const rowIndex = idx + 1;
    const key: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const states: Record<string, "observed" | "missing"> = {};
    const rowReasons: string[] = [];
    for (const c of spec.columns) {
      const rawVal = raw[colIndex.get(c.name)!] ?? "";
      if (c.type === "string") {
        const s = String(rawVal);
        if (c.key === true) key[c.name] = s; // exact string identity: never trim, never numericize leading zeros
        if (s.startsWith("=")) formulaTextCount += 1;
        if (s === "" && c.nullable === true) { values[c.name] = null; states[c.name] = "missing"; }
        else if (s === "" && c.key !== true && c.nullable !== true) {
          if (c.key === true) { rowReasons.push(`KEY_MISSING:${c.name}`); values[c.name] = null; states[c.name] = "missing"; }
          else { values[c.name] = ""; states[c.name] = "observed"; }
        } else { values[c.name] = s; states[c.name] = "observed"; }
      } else {
        const s = String(rawVal);
        if (s === "" || s === "null" || s === "NA") {
          values[c.name] = null; states[c.name] = "missing";
          if (c.nullable === false) rowReasons.push(`MISSING_REQUIRED_VALUE:${c.name}`);
        } else {
          if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s.trim())) {
            issues.push({ code: "INVALID_VALUE", scope: `row:${rowIndex}:${c.name}`, message: `行 ${rowIndex} 列 ${c.name} 不是有效数值`, row: rowIndex, column: c.name });
            values[c.name] = null; states[c.name] = "missing"; rowReasons.push(`INVALID_VALUE:${c.name}`);
          } else if (c.type === "integer" && !/^[+-]?\d+$/.test(s.trim())) {
            issues.push({ code: "INVALID_INTEGER", scope: `row:${rowIndex}:${c.name}`, message: `行 ${rowIndex} 列 ${c.name} 不是整数`, row: rowIndex, column: c.name });
            values[c.name] = null; states[c.name] = "missing"; rowReasons.push(`INVALID_INTEGER:${c.name}`);
          } else {
            values[c.name] = Number(s.trim()); states[c.name] = "observed";
          }
        }
      }
    }
    if (keyCols.length > 0) {
      let keyComplete = true;
      for (const kc of keyCols) {
        if (states[kc.name] !== "observed" || key[kc.name] === undefined || key[kc.name] === "") {
          keyComplete = false;
          if (!rowReasons.some((r) => r.includes(kc.name))) rowReasons.push(`KEY_MISSING:${kc.name}`);
        }
      }
      const composite = keyCols.map((kc) => `${kc.name}=${raw[colIndex.get(kc.name)!] ?? ""}`).join("\u0001");
      if (keyComplete) {
        if (seenKeys.has(composite)) {
          issues.push({ code: "DUPLICATE_KEY", scope: `row:${rowIndex}`, message: `行 ${rowIndex} 与行 ${seenKeys.get(composite)} 存在重复精确键`, row: rowIndex });
          rowReasons.push("DUPLICATE_KEY");
        } else seenKeys.set(composite, rowIndex);
      }
    }
    const rowObj = { rowIndex, key, values, states };
    if (rowReasons.length > 0) excluded.push({ rowIndex, key: keyCols.length ? { ...key } : null, reasons: rowReasons });
    rows.push(rowObj);
  });
  if (formulaTextCount > 0) matrix.limitations.push("formula_like_text_kept_literal_not_executed");
  const eligibleCount = rows.length - excluded.length;
  let envelopeMeta: Record<string, unknown> | null = null;
  if (format === "json") {
    try {
      const parsed = JSON.parse(String(content));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.rows)) envelopeMeta = parsed as Record<string, unknown>;
    } catch { /* parse error already reported */ }
  }
  const facts = resolveFacts(spec, inputMeta, envelopeMeta, spec.columns.filter((c) => c.key === true).map((c) => c.name), rows);
  for (const lim of facts.limitations) matrix.limitations.push(lim);
  const result: NormalizedResult = {
    schemaVersion: 1,
    scope: facts.scope,
    periods: facts.periods,
    sourceRefs: facts.sourceRefs,
    snapshotAt: facts.snapshotAt,
    columns: spec.columns.map((c) => ({ name: c.name, type: c.type, unit: c.unit ?? null, nullable: c.nullable === true, key: c.key === true, semantic: c.semantic ?? c.name })),
    rows,
    comparisonBasis: facts.comparisonBasis,
    eligibleCount,
    excluded,
    issues,
    limitations: [...new Set(matrix.limitations)],
  };
  return { result, valid: issues.length === 0 && excluded.length === 0, issues };
}

function emptyResult(spec: InputSpec, issues: ValidationIssue[], limitations: string[]): NormalizedResult {
  return {
    schemaVersion: 1, scope: spec?.scope ?? null, periods: Array.isArray(spec?.periods) ? [...spec.periods] : [],
    sourceRefs: Array.isArray(spec?.sourceRefs) ? [...spec.sourceRefs] : [], snapshotAt: spec?.snapshotAt ?? null,
    columns: Array.isArray(spec?.columns) ? spec.columns.map((c) => ({ name: c.name, type: c.type, unit: c.unit ?? null, nullable: c.nullable === true, key: c.key === true, semantic: c.semantic ?? c.name })) : [],
    rows: [], comparisonBasis: spec?.comparisonBasis ?? { mode: "declared-input" }, eligibleCount: 0, excluded: [], issues, limitations,
  };
}

function firstString(vals: unknown[]): string | null {
  for (const v of vals) if (typeof v === "string" && v.length > 0) return v;
  return null;
}
function firstStringArray(vals: unknown[]): string[] {
  for (const v of vals) if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string")) return [...(v as string[])];
  return [];
}
function firstObject(vals: unknown[]): Record<string, unknown> | null {
  for (const v of vals) if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return null;
}

function resolveFacts(spec: InputSpec, inputMeta: InputMeta | undefined, envelope: Record<string, unknown> | null, keyFields: string[], rows: NormalizedResult["rows"]): {
  scope: string | null; periods: string[]; sourceRefs: string[]; snapshotAt: string | null; comparisonBasis: Record<string, unknown>; limitations: string[];
} {
  const limitations: string[] = [];
  const scope = firstString([inputMeta?.scope, envelope?.scope, spec?.scope]);
  const snapshotAt = firstString([inputMeta?.snapshotAt, envelope?.snapshotAt, spec?.snapshotAt]);
  const sourceRefs = firstStringArray([inputMeta?.sourceRefs, envelope?.sourceRefs, spec?.sourceRefs]);
  let periods = firstStringArray([inputMeta?.periods, envelope?.periods, spec?.periods]);
  if (periods.length === 0) {
    const hasPeriodCol = Array.isArray(spec?.columns) && spec.columns.some((c) => c.name === "period");
    if (hasPeriodCol) {
      const derived = [...new Set(rows.filter((r) => r.states?.period === "observed" && typeof r.values?.period === "string").map((r) => r.values.period as string))].sort();
      if (derived.length > 0) { periods = derived; limitations.push("periods_derived_from_period_column"); }
    }
  }
  if (scope === null) limitations.push("scope_not_provided");
  if (snapshotAt === null) limitations.push("snapshot_at_not_provided");
  if (sourceRefs.length === 0) limitations.push("source_refs_not_provided");
  const providedBasis = firstObject([inputMeta?.comparisonBasis, envelope?.comparisonBasis, spec?.comparisonBasis]) ?? {};
  const comparisonBasis = { mode: "declared-input", missingDistinctFromZero: true, ...providedBasis, keyFields: Array.isArray(providedBasis.keyFields) ? providedBasis.keyFields : keyFields };
  return { scope, periods, sourceRefs, snapshotAt, comparisonBasis, limitations };
}
