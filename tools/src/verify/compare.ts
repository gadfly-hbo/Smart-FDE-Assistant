import { canonicalJson } from "../core/digest.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import type { Difference, OperationContext, OperationResult, UncheckedItem } from "../core/types.ts";
import {
  OperationError,
  describeValue,
  isPlainRecord,
  loadRules,
  readDatasetRef,
  refContextBaseDir,
  valueState,
} from "./io.ts";
import type { Dataset, NumericRules, RefContext, Rules } from "./io.ts";
import { indexByKeys, keyStringOf, validateRowsAgainstRules } from "./dataset.ts";
import { parseSideEffects } from "./side-effects.ts";

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function numbersEqual(expected: number, actual: number, numeric: NumericRules | undefined, field: string): boolean {
  if (!Number.isFinite(expected) || !Number.isFinite(actual)) return Object.is(expected, actual);
  const fieldRule = numeric?.fields?.[field];
  const precision = fieldRule?.precision ?? numeric?.precision;
  const tolerance = fieldRule?.tolerance ?? numeric?.tolerance;
  let a = expected;
  let b = actual;
  if (typeof precision === "number") {
    const factor = 10 ** precision;
    a = Math.round(a * factor) / factor;
    b = Math.round(b * factor) / factor;
    if (tolerance === undefined) return a === b;
  }
  if (typeof tolerance === "number") {
    return Math.abs(a - b) <= tolerance + 1e-12;
  }
  return expected === actual;
}

function deepExactEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function keyDisplay(keyFields: string[], row: Record<string, unknown>): Record<string, unknown> | string {
  if (keyFields.length === 1) {
    const v = row[keyFields[0]];
    if (typeof v === "string") return v;
  }
  const out: Record<string, unknown> = {};
  for (const f of keyFields) out[f] = describeValue(row[f], hasOwn(row, f));
  return out;
}

function compareRows(
  expectedRow: Record<string, unknown>,
  actualRow: Record<string, unknown>,
  keyLabel: unknown,
  rules: Rules,
): Difference[] {
  const diffs: Difference[] = [];
  const fields = new Set<string>([...Object.keys(expectedRow), ...Object.keys(actualRow)]);
  for (const field of [...fields].sort()) {
    const ePresent = hasOwn(expectedRow, field);
    const aPresent = hasOwn(actualRow, field);
    const eVal = expectedRow[field];
    const aVal = actualRow[field];
    if (!ePresent || !aPresent) {
      diffs.push({
        kind: !ePresent ? "extra_field" : "missing_field",
        level: "object",
        key: keyLabel as Difference["key"],
        field,
        expected: describeValue(eVal, ePresent),
        actual: describeValue(aVal, aPresent),
        expectedState: valueState(eVal, ePresent),
        actualState: valueState(aVal, aPresent),
        detail: !ePresent
          ? `实际结果多出字段 ${field}`
          : `实际结果缺少字段 ${field}（不能将缺失当作零或空串）`,
      });
      continue;
    }
    if (typeof eVal === "number" && typeof aVal === "number") {
      if (!numbersEqual(eVal, aVal, rules.numeric, field)) {
        diffs.push({
          kind: "value_mismatch",
          level: "field",
          key: keyLabel as Difference["key"],
          field,
          expected: eVal,
          actual: aVal,
          expectedState: "present",
          actualState: "present",
          detail: `字段 ${field} 数值不符（期望 ${eVal}，实际 ${aVal}）`,
        });
      }
      continue;
    }
    if (typeof eVal !== typeof aVal || (eVal === null) !== (aVal === null)) {
      diffs.push({
        kind: "value_mismatch",
        level: "field",
        key: keyLabel as Difference["key"],
        field,
        expected: eVal,
        actual: aVal,
        expectedState: valueState(eVal, true),
        actualState: valueState(aVal, true),
        detail: `字段 ${field} 类型或空值状态不符（期望 ${valueState(eVal, true)}:${JSON.stringify(eVal)}，实际 ${valueState(aVal, true)}:${JSON.stringify(aVal)}）`,
      });
      continue;
    }
    if (isPlainRecord(eVal) && isPlainRecord(aVal)) {
      compareNested(eVal, aVal, field, keyLabel, rules, diffs);
      continue;
    }
    if (!deepExactEqual(eVal, aVal)) {
      diffs.push({
        kind: "value_mismatch",
        level: "field",
        key: keyLabel as Difference["key"],
        field,
        expected: eVal,
        actual: aVal,
        expectedState: valueState(eVal, true),
        actualState: valueState(aVal, true),
        detail: `字段 ${field} 精确匹配不符，标识符按字符串精确身份比较`,
      });
    }
  }
  return diffs;
}

function compareNested(
  expectedObj: Record<string, unknown>,
  actualObj: Record<string, unknown>,
  prefix: string,
  keyLabel: unknown,
  rules: Rules,
  diffs: Difference[],
): void {
  const keys = new Set<string>([...Object.keys(expectedObj), ...Object.keys(actualObj)]);
  for (const k of [...keys].sort()) {
    const fieldPath = `${prefix}.${k}`;
    const ePresent = hasOwn(expectedObj, k);
    const aPresent = hasOwn(actualObj, k);
    const eVal = expectedObj[k];
    const aVal = actualObj[k];
    if (!ePresent || !aPresent) {
      diffs.push({
        kind: !ePresent ? "extra_field" : "missing_field",
        level: "object",
        key: keyLabel as Difference["key"],
        field: fieldPath,
        expected: describeValue(eVal, ePresent),
        actual: describeValue(aVal, aPresent),
        expectedState: valueState(eVal, ePresent),
        actualState: valueState(aVal, aPresent),
        detail: !ePresent ? `实际结果多出嵌套字段 ${fieldPath}` : `实际结果缺少嵌套字段 ${fieldPath}（缺失与零/空分别处理）`,
      });
      continue;
    }
    if (typeof eVal === "number" && typeof aVal === "number") {
      if (!numbersEqual(eVal, aVal, rules.numeric, fieldPath)) {
        diffs.push({
          kind: "value_mismatch",
          level: "field",
          key: keyLabel as Difference["key"],
          field: fieldPath,
          expected: eVal,
          actual: aVal,
          expectedState: "present",
          actualState: "present",
          detail: `嵌套字段 ${fieldPath} 数值不符`,
        });
      }
      continue;
    }
    if (isPlainRecord(eVal) && isPlainRecord(aVal)) {
      compareNested(eVal, aVal, fieldPath, keyLabel, rules, diffs);
      continue;
    }
    if (!deepExactEqual(eVal, aVal)) {
      diffs.push({
        kind: "value_mismatch",
        level: "field",
        key: keyLabel as Difference["key"],
        field: fieldPath,
        expected: eVal,
        actual: aVal,
        expectedState: valueState(eVal, true),
        actualState: valueState(aVal, true),
        detail: `嵌套字段 ${fieldPath} 精确匹配不符（状态、零与空值不可混同）`,
      });
    }
  }
}

function memberLabel(row: Record<string, unknown>, keyFields: string[]): string {
  if (keyFields.length === 1) {
    const v = row[keyFields[0]];
    if (typeof v === "string") return v;
  }
  return canonicalJson(keyFields.map((f) => describeValue(row[f], hasOwn(row, f))));
}

function summarizeDataset(dataset: Dataset, rules: Rules, keyFields: string[]): Record<string, unknown> {
  const sumFields = rules.summary?.sumFields ?? [];
  const groupBy = rules.summary?.groupBy ?? [];
  const missingCounts: Record<string, number> = {};
  const nullCounts: Record<string, number> = {};
  const sums: Record<string, number> = {};
  for (const field of sumFields) {
    let sum = 0;
    let missing = 0;
    let nulls = 0;
    let nonNumeric = 0;
    for (const row of dataset.rows) {
      if (!hasOwn(row, field)) {
        missing++;
      } else if (row[field] === null) {
        nulls++;
      } else if (typeof row[field] === "number") {
        sum += row[field] as number;
      } else {
        nonNumeric++;
      }
    }
    sums[field] = sum;
    missingCounts[field] = missing;
    nullCounts[field] = nulls;
    if (nonNumeric > 0) {
      missingCounts[`${field}:nonNumeric`] = nonNumeric;
    }
  }
  const groupCounts: Record<string, Record<string, number>> = {};
  const groupMembers: Record<string, Record<string, string[]>> = {};
  for (const field of groupBy) {
    const counts: Record<string, number> = {};
    const members: Record<string, string[]> = {};
    for (const row of dataset.rows) {
      const raw = hasOwn(row, field) ? row[field] : { __missing: true };
      const label = typeof raw === "string" ? raw : canonicalJson(raw);
      counts[label] = (counts[label] ?? 0) + 1;
      if (!members[label]) members[label] = [];
      members[label].push(memberLabel(row, keyFields));
    }
    for (const k of Object.keys(members)) members[k].sort();
    groupCounts[field] = counts;
    groupMembers[field] = members;
  }
  return {
    rowCount: dataset.rows.length,
    sumFields,
    sums,
    missingCounts,
    nullCounts,
    groupCounts,
    groupMembers,
  };
}

function sameValueForSummary(expected: unknown, actual: unknown, numeric: NumericRules | undefined, field: string): boolean {
  if (typeof expected === "number" && typeof actual === "number") {
    return numbersEqual(expected, actual, numeric, field);
  }
  return canonicalJson(expected) === canonicalJson(actual);
}

export interface InMemoryComparison {
  mismatchCount: number;
  differences: Difference[];
  differencesTruncated: boolean;
  unchecked: UncheckedItem[];
  summary: Record<string, unknown>;
}

export function compareDatasetsInMemory(expected: Dataset, actual: Dataset, keyFields: string[], rules: Rules, maxDifferences = 200): InMemoryComparison {
  const diffs: Difference[] = [];
  const unchecked: UncheckedItem[] = [];

  diffs.push(...validateRowsAgainstRules(expected, rules).map((d) => ({ ...d, detail: `[expected] ${d.detail ?? ""}` })));
  diffs.push(...validateRowsAgainstRules(actual, rules).map((d) => ({ ...d, detail: `[actual] ${d.detail ?? ""}` })));

  const expIdx = indexByKeys(expected, keyFields);
  const actIdx = indexByKeys(actual, keyFields);
  diffs.push(...expIdx.keyDiffs.map((d) => ({ ...d, detail: `[expected] ${d.detail ?? ""}` })));
  diffs.push(...actIdx.keyDiffs.map((d) => ({ ...d, detail: `[actual] ${d.detail ?? ""}` })));
  for (const dup of expIdx.duplicates) {
    diffs.push({
      kind: "duplicate_key",
      level: "dataset",
      key: dup.keyObject,
      expected: { unique: true },
      actual: { state: "duplicate", indices: dup.indices },
      detail: `期望结果中稳定键重复出现于行 ${dup.indices.join(", ")}`,
    });
  }
  for (const dup of actIdx.duplicates) {
    diffs.push({
      kind: "duplicate_key",
      level: "dataset",
      key: dup.keyObject,
      expected: { unique: true },
      actual: { indices: dup.indices },
      detail: `实际结果中稳定键重复出现于行 ${dup.indices.join(", ")}，不能静默去重`,
    });
  }

  for (const [k, entry] of expIdx.entries) {
    if (!actIdx.entries.has(k)) {
      diffs.push({
        kind: "missing_row",
        level: "set",
        key: keyDisplay(keyFields, entry.row),
        expected: entry.row,
        actual: { state: "missing" },
        detail: "实际结果缺少期望中的对象",
      });
    }
  }
  for (const [k, entry] of actIdx.entries) {
    if (!expIdx.entries.has(k)) {
      diffs.push({
        kind: "extra_row",
        level: "set",
        key: keyDisplay(keyFields, entry.row),
        expected: { state: "missing" },
        actual: entry.row,
        detail: "实际结果多出期望中不存在的对象",
      });
    }
  }
  for (const [k, eEntry] of expIdx.entries) {
    const aEntry = actIdx.entries.get(k);
    if (!aEntry) continue;
    const keyLabel = keyDisplay(keyFields, eEntry.row);
    diffs.push(...compareRows(eEntry.row, aEntry.row, keyLabel, rules));
  }

  if (rules.ordering === "ordered") {
    const expKeys = expected.rows.map((r) => keyStringOf(r, keyFields));
    const actKeys = actual.rows.map((r) => keyStringOf(r, keyFields));
    if (canonicalJson(expKeys) !== canonicalJson(actKeys)) {
      diffs.push({
        kind: "row_order_mismatch",
        level: "set",
        expected: expKeys,
        actual: actKeys,
        detail: "规则要求保持行顺序，实际与预期顺序不一致",
      });
    }
  }

  const expSummary = summarizeDataset(expected, rules, keyFields);
  const actSummary = summarizeDataset(actual, rules, keyFields);
  const expGroups = expSummary.groupMembers as Record<string, Record<string, string[]>>;
  const actGroups = actSummary.groupMembers as Record<string, Record<string, string[]>>;
  for (const field of rules.summary?.groupBy ?? []) {
    const expMap = expGroups[field] ?? {};
    const actMap = actGroups[field] ?? {};
    const categories = new Set([...Object.keys(expMap), ...Object.keys(actMap)]);
    for (const category of [...categories].sort()) {
      const e = expMap[category] ?? [];
      const a = actMap[category] ?? [];
      if (canonicalJson(e) !== canonicalJson(a)) {
        diffs.push({
          kind: "group_membership_mismatch",
          level: "set",
          key: category,
          field,
          expected: e,
          actual: a,
          detail: `分组 ${field}=${category} 的对象集合发生变化（即使总量/占比一致也须报告）`,
        });
      }
    }
  }
  for (const field of rules.summary?.sumFields ?? []) {
    const eVal = (expSummary.sums as Record<string, number>)[field] ?? 0;
    const aVal = (actSummary.sums as Record<string, number>)[field] ?? 0;
    if (!sameValueForSummary(eVal, aVal, rules.numeric, field)) {
      diffs.push({
        kind: "summary_mismatch",
        level: "summary",
        field,
        expected: eVal,
        actual: aVal,
        detail: `汇总字段 ${field} 合计不一致`,
      });
    }
    const eMissing = (expSummary.missingCounts as Record<string, number>)[field] ?? 0;
    const aMissing = (actSummary.missingCounts as Record<string, number>)[field] ?? 0;
    if (eMissing !== aMissing) {
      diffs.push({
        kind: "summary_mismatch",
        level: "summary",
        field: `${field}.missingCount`,
        expected: eMissing,
        actual: aMissing,
        detail: `汇总字段 ${field} 缺失值数量不一致`,
      });
    }
    const eNull = (expSummary.nullCounts as Record<string, number>)[field] ?? 0;
    const aNull = (actSummary.nullCounts as Record<string, number>)[field] ?? 0;
    if (eNull !== aNull) {
      diffs.push({
        kind: "summary_mismatch",
        level: "summary",
        field: `${field}.nullCount`,
        expected: eNull,
        actual: aNull,
        detail: `汇总字段 ${field} 显式 null 数量不一致`,
      });
    }
  }
  if (rules.summary?.groupBy && rules.summary.groupBy.length > 0) {
    const expCounts = expSummary.groupCounts as Record<string, Record<string, number>>;
    const actCounts = actSummary.groupCounts as Record<string, Record<string, number>>;
    for (const field of rules.summary.groupBy) {
      const eMap = expCounts[field] ?? {};
      const aMap = actCounts[field] ?? {};
      if (canonicalJson(eMap) !== canonicalJson(aMap)) {
        diffs.push({
          kind: "summary_mismatch",
          level: "summary",
          field: `${field}.groupCounts`,
          expected: eMap,
          actual: aMap,
          detail: `汇总分组计数不一致（总量一致不能证明对象分类正确）`,
        });
      }
    }
  }

  const sideEffectRequired =
    rules.sideEffectRule?.required === true || (rules.requiredChecks ?? []).includes("sideEffect");
  if (sideEffectRequired) {
    const parsed = parseSideEffects(actual.rows, rules.sideEffectRule ?? {});
    diffs.push(...parsed.violations);
    if (parsed.unverifiedReasons.length > 0) {
      unchecked.push({
        code: "SIDE_EFFECT_UNVERIFIED",
        scope: "actual",
        reason: `副作用证据不足或无法确认：${parsed.unverifiedReasons.join("；")}`,
      });
    }
  }

  const total = diffs.length;

  return { mismatchCount: total, differences: diffs.slice(0, maxDifferences), differencesTruncated: total > maxDifferences, unchecked, summary: {
      expected: {
        rowCount: expSummary.rowCount,
        sums: expSummary.sums,
        groupCounts: expSummary.groupCounts,
        missingCounts: expSummary.missingCounts,
        nullCounts: expSummary.nullCounts,
      },
      actual: {
        rowCount: actSummary.rowCount,
        sums: actSummary.sums,
        groupCounts: actSummary.groupCounts,
        missingCounts: actSummary.missingCounts,
        nullCounts: actSummary.nullCounts,
      },
      totalRowsEqual: expSummary.rowCount === actSummary.rowCount,
    },
  };
}

export function runVerifyCompare(ctx: OperationContext): OperationResult {
  const input = ctx.request.input as {
    expectedRef: string;
    actualRef: string;
    keyFields: string[];
    rulesRef: string;
    options?: { maxDifferences?: number };
  };

  const refCtx: RefContext = refContextBaseDir(ctx.packageRoot, ctx.hostContext);
  let expected: Dataset;
  try {
    expected = readDatasetRef(input.expectedRef, refCtx);
  } catch (err) {
    if (err instanceof OperationError && err.issue.code === ISSUE_CODES.REFERENCE_MISSING) {
      throw new OperationError("blocked", ISSUE_CODES.EXPECTATION_MISSING, "expectedRef", "独立预期缺失，不能默认通过");
    }
    throw err;
  }
  const actual = readDatasetRef(input.actualRef, refCtx);
  const { rules } = loadRules(input.rulesRef, refCtx);


  const maxDifferences = input.options?.maxDifferences ?? 200;
  const cmp = compareDatasetsInMemory(expected, actual, input.keyFields, rules, maxDifferences);
  const total = cmp.mismatchCount;
  const data = { mismatchCount: cmp.mismatchCount, totalDifferences: total, differences: cmp.differences, differencesTruncated: cmp.differencesTruncated, unchecked: cmp.unchecked, summary: cmp.summary, keyFields: input.keyFields };

  if (total > 0) {
    return {
      status: "failed",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.MISMATCH,
          "compare",
          "after_check",
          `独立预期与实际存在 ${total} 处差异，含对象、集合或汇总级差异；总量一致不代表对象分类正确`,
        ),
      ],
    };
  }
  if (cmp.unchecked.length > 0) {
    return {
      status: "blocked",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.EVIDENCE_INCOMPLETE,
          "compare",
          "after_check",
          "缺少必要副作用核查证据，不能给出完整通过结论",
        ),
      ],
    };
  }
  return { status: "ok", data };
}
