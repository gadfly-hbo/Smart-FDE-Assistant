import { canonicalJson } from "../core/digest.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import type { Difference, OperationContext, OperationResult, UncheckedItem } from "../core/types.ts";
import {
  loadRules,
  readDatasetRef,
  refContextBaseDir,
} from "./io.ts";
import type { Dataset, FieldTypeRule, RefContext, Rules } from "./io.ts";

/** Check types verify.dataset can complete on a single dataset when their execution conditions are present (see datasetCoverage). */
export const DATASET_COVERED_CHECKS = ["schema", "keys", "fields"] as const;

/** Checks that need an independent expectation or evidence and therefore belong to verify.compare; never silently counted as done. */
export const DATASET_UNCOVERED_CHECKS: Record<string, string> = {
  set: "当前操作只校验单份数据的行、字段与稳定键，未执行与独立预期之间的对象集合比较；集合比较需提供独立预期并使用 verify.compare",
  summary: "当前操作未执行汇总差异比较；汇总比较需提供独立预期并使用 verify.compare，不能用实际数据自身计算的汇总充当预期",
  sideEffect: "当前操作未执行副作用核查；副作用核查需独立副作用证据并使用 verify.compare 的 sideEffectRule",
};

export interface DatasetCoverage {
  requested: string[];
  covered: string[];
  unchecked: UncheckedItem[];
}

/** Check types that depend on declared field rules; without executable field rules they cannot actually run. */
export const DATASET_FIELD_RULE_CHECKS = ["schema", "fields"] as const;

export const DATASET_FIELD_RULES_MISSING_REASON = "当前操作缺少可执行的字段规则（rules.fieldTypes 未提供或为空），无法执行该检查；请在规则文件中补充 fieldTypes 后重试";

/** Coverage is driven by the explicit request (requiredChecks, or sideEffectRule.required), not by rules merely being configured.
 *  A requested check counts as covered only when this call actually had the conditions to execute it. */
export function datasetCoverage(rules: Rules): DatasetCoverage {
  const requested = [...new Set(rules.requiredChecks ?? [])];
  if (rules.sideEffectRule?.required === true && !requested.includes("sideEffect")) requested.push("sideEffect");
  const hasFieldRules = rules.fieldTypes !== undefined && Object.keys(rules.fieldTypes).length > 0;
  const covered: string[] = [];
  const unchecked: UncheckedItem[] = [];
  for (const c of requested) {
    if ((DATASET_FIELD_RULE_CHECKS as readonly string[]).includes(c)) {
      if (hasFieldRules) covered.push(c);
      else unchecked.push({ code: "EVIDENCE_INCOMPLETE", scope: c, reason: DATASET_FIELD_RULES_MISSING_REASON });
    } else if (c === "keys") {
      covered.push(c);
    } else if (c in DATASET_UNCOVERED_CHECKS) {
      unchecked.push({ code: "EVIDENCE_INCOMPLETE", scope: c, reason: DATASET_UNCOVERED_CHECKS[c] });
    }
  }
  return { requested, covered, unchecked };
}

export interface KeyEntry {
  keyString: string;
  keyObject: Record<string, unknown>;
  index: number;
  row: Record<string, unknown>;
}

export function keyObjectOf(row: Record<string, unknown>, keyFields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of keyFields) out[f] = Object.prototype.hasOwnProperty.call(row, f) ? row[f] : undefined;
  return out;
}

export function keyStringOf(row: Record<string, unknown>, keyFields: string[]): string {
  return canonicalJson(keyFields.map((f) => (Object.prototype.hasOwnProperty.call(row, f) ? row[f] : { __missing: true })));
}

export function checkTypeRule(value: unknown, present: boolean, rule: FieldTypeRule, field: string, keyLabel: unknown, index: number): Difference[] {
  const diffs: Difference[] = [];
  if (!present) {
    if (rule.required) {
      diffs.push({
        kind: "missing_field",
        level: "field",
        key: keyLabel as Difference["key"],
        field,
        expected: { state: "present", type: rule.type },
        actual: { state: "missing" },
        detail: `必填字段 ${field} 缺失`,
        rowIndex: index,
      });
    }
    return diffs;
  }
  if (value === null) {
    const maybeNull = rule.type === "null" || rule.type.endsWith("-or-null") || rule.nullable === true;
    if (!maybeNull) {
      diffs.push({
        kind: "null_not_allowed",
        level: "field",
        key: keyLabel as Difference["key"],
        field,
        expected: { state: "present", type: rule.type },
        actual: { state: "null" },
        detail: `字段 ${field} 不允许为 null（与缺失、零值分别处理）`,
        rowIndex: index,
      });
    }
    return diffs;
  }
  const base = rule.type.endsWith("-or-null") ? rule.type.slice(0, -"-or-null".length) : rule.type;
  let ok = true;
  if (base === "string") ok = typeof value === "string";
  else if (base === "integer") ok = typeof value === "number" && Number.isInteger(value);
  else if (base === "number") ok = typeof value === "number" && Number.isFinite(value);
  else if (base === "boolean") ok = typeof value === "boolean";
  else if (base === "object") ok = typeof value === "object" && value !== null && !Array.isArray(value);
  else if (base === "array") ok = Array.isArray(value);
  else if (base === "null") ok = value === null;
  if (!ok) {
    diffs.push({
      kind: "type_mismatch",
      level: "field",
      key: keyLabel as Difference["key"],
      field,
      expected: { type: rule.type },
      actual: value,
      detail: `字段 ${field} 期望 ${rule.type}，实际为 ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`,
      rowIndex: index,
    });
    return diffs;
  }
  if (Array.isArray(rule.enum) && !rule.enum.some((e) => e === value)) {
    diffs.push({
      kind: "enum_mismatch",
      level: "field",
      key: keyLabel as Difference["key"],
      field,
      expected: rule.enum,
      actual: value,
      detail: `字段 ${field} 不在允许枚举内`,
      rowIndex: index,
    });
  }
  if (typeof rule.pattern === "string" && typeof value === "string") {
    if (!new RegExp(rule.pattern, "u").test(value)) {
      diffs.push({
        kind: "pattern_mismatch",
        level: "field",
        key: keyLabel as Difference["key"],
        field,
        expected: { pattern: rule.pattern },
        actual: value,
        detail: `字段 ${field} 不匹配约定格式`,
        rowIndex: index,
      });
    }
  }
  return diffs;
}

export function validateRowsAgainstRules(
  dataset: Dataset,
  rules: ReturnType<typeof loadRules>["rules"],
): Difference[] {
  const diffs: Difference[] = [];
  if (!rules.fieldTypes) return diffs;
  dataset.rows.forEach((row, index) => {
    for (const [field, rule] of Object.entries(rules.fieldTypes!)) {
      const present = Object.prototype.hasOwnProperty.call(row, field);
      const value = row[field];
      const keyLabel = { row: index, label: dataset.label };
      diffs.push(...checkTypeRule(value, present, rule, field, keyLabel, index));
    }
  });
  return diffs;
}

export interface IndexedKeys {
  entries: Map<string, KeyEntry>;
  duplicates: Array<{ keyString: string; keyObject: Record<string, unknown>; indices: number[] }>;
  keyDiffs: Difference[];
}

export function indexByKeys(dataset: Dataset, keyFields: string[]): IndexedKeys {
  const entries = new Map<string, KeyEntry>();
  const dupMap = new Map<string, { keyObject: Record<string, unknown>; indices: number[] }>();
  const keyDiffs: Difference[] = [];
  dataset.rows.forEach((row, index) => {
    let invalid = false;
    const keyObject: Record<string, unknown> = {};
    for (const f of keyFields) {
      const present = Object.prototype.hasOwnProperty.call(row, f);
      const val = row[f];
      if (!present) {
        keyDiffs.push({
          kind: "missing_key",
          level: "dataset",
          key: { row: index },
          field: f,
          expected: { type: "string" },
          actual: { state: "missing" },
          detail: `稳定键字段 ${f} 缺失`,
          rowIndex: index,
        });
        invalid = true;
      } else if (val === null) {
        keyDiffs.push({
          kind: "null_key",
          level: "dataset",
          key: { row: index },
          field: f,
          expected: { type: "string" },
          actual: { state: "null" },
          detail: `稳定键字段 ${f} 为 null`,
          rowIndex: index,
        });
        invalid = true;
      } else if (typeof val !== "string") {
        keyDiffs.push({
          kind: "key_not_string",
          level: "dataset",
          key: { row: index },
          field: f,
          expected: { type: "string" },
          actual: val,
          detail: `稳定键字段 ${f} 必须按字符串身份精确匹配，不做数值化`,
          rowIndex: index,
        });
        invalid = true;
      } else if (val.length === 0) {
        keyDiffs.push({
          kind: "empty_key",
          level: "dataset",
          key: { row: index },
          field: f,
          expected: { type: "string", minLength: 1 },
          actual: "",
          detail: `稳定键字段 ${f} 为空字符串`,
          rowIndex: index,
        });
        invalid = true;
      }
      keyObject[f] = Object.prototype.hasOwnProperty.call(row, f) ? val : { __missing: true };
    }
    if (invalid) return;
    const keyString = keyStringOf(row, keyFields);
    if (entries.has(keyString)) {
      const existing = dupMap.get(keyString);
      if (existing) {
        existing.indices.push(index);
      } else {
        dupMap.set(keyString, {
          keyObject,
          indices: [entries.get(keyString)!.index, index],
        });
      }
      return;
    }
    entries.set(keyString, { keyString, keyObject, index, row });
  });
  const duplicates = [...dupMap.entries()].map(([keyString, v]) => ({
    keyString,
    keyObject: v.keyObject,
    indices: v.indices,
  }));
  return { entries, duplicates, keyDiffs };
}

export function runVerifyDataset(ctx: OperationContext): OperationResult {
  const input = ctx.request.input as {
    actualRef: string;
    keyFields: string[];
    rulesRef: string;
    options?: { maxDifferences?: number };
  };
  const refCtx: RefContext = refContextBaseDir(ctx.packageRoot, ctx.hostContext);
  const actual = readDatasetRef(input.actualRef, refCtx);
  const { rules } = loadRules(input.rulesRef, refCtx);
  const maxDifferences = input.options?.maxDifferences ?? 200;
  const coverage = datasetCoverage(rules);
  const allDiffs: Difference[] = [];
  allDiffs.push(...validateRowsAgainstRules(actual, rules));
  const indexed = indexByKeys(actual, input.keyFields);
  allDiffs.push(...indexed.keyDiffs);
  for (const dup of indexed.duplicates) {
    allDiffs.push({
      kind: "duplicate_key",
      level: "dataset",
      key: dup.keyObject,
      expected: { unique: true },
      actual: { indices: dup.indices },
      detail: `稳定键重复出现于行 ${dup.indices.join(", ")}，不能静默去重`,
    });
  }
  const total = allDiffs.length;
  const data = {
    mismatchCount: total,
    totalDifferences: total,
    differences: allDiffs.slice(0, maxDifferences),
    differencesTruncated: total > maxDifferences,
    checks: coverage.covered,
    unchecked: coverage.unchecked,
    rowCount: actual.rows.length,
    keyFields: input.keyFields,
  };
  if (total > 0) {
    return {
      status: "failed",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.MISMATCH,
          "dataset",
          "after_check",
          `数据集检查发现 ${total} 处差异（结构、键或重复键）${coverage.unchecked.length > 0 ? `；另有 ${coverage.unchecked.length} 项必要检查未在当前操作执行：${coverage.unchecked.map((u) => u.scope).join("、")}` : ""}`,
        ),
      ],
    };
  }
  if (coverage.unchecked.length > 0) {
    return {
      status: "blocked",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.EVIDENCE_INCOMPLETE,
          "dataset",
          "after_check",
          `已完成的检查（${coverage.covered.join("、") || "无"}）未发现差异，但有 ${coverage.unchecked.length} 项必要检查未在当前操作执行：${describeUnchecked(coverage.unchecked)}；不能据此判定全部验证通过`,
        ),
      ],
    };
  }
  return { status: "ok", data };
}

/** Per-scope hint: missing field rules ask for fieldTypes; expectation/evidence-bound checks point to verify.compare. */
function describeUnchecked(unchecked: UncheckedItem[]): string {
  return unchecked
    .map((u) => (u.scope === "schema" || u.scope === "fields" ? `${u.scope}（缺少可执行的字段规则，请补充 rules.fieldTypes 后重试）` : u.scope === "sideEffect" ? `${u.scope}（需独立副作用证据并使用 verify.compare 的 sideEffectRule）` : `${u.scope}（需独立预期并使用 verify.compare）`))
    .join("、");
}
