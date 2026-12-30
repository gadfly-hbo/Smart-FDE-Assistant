import { canonicalJson } from "../core/digest.ts";
import type { Difference } from "../core/types.ts";
import { isPlainRecord } from "./io.ts";

export interface SideEffectRule {
  required?: boolean;
  expectedFileCount?: number;
}

export type SideEffectParse = {
  violations: Difference[];
  unverifiedReasons: string[];
};

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export const SIDE_EFFECT_OBSERVATION_KEYS = [
  "filesCreated",
  "artifactsCreated",
  "files",
  "sideEffects",
  "businessStateChanged",
  "businessChanged",
  "businessActionPerformed",
  "actionsPerformed",
  "sideEffectChecked",
  "fileInspectionVerified",
] as const;

export function hasSideEffectObservationFields(obj: Record<string, unknown>): boolean {
  return SIDE_EFFECT_OBSERVATION_KEYS.some((k) => hasOwn(obj, k));
}

function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);
}

function readFlag(obj: Record<string, unknown>, key: string, state: { value: boolean | null; invalid: boolean; sources: string[] }, path: string): void {
  if (!hasOwn(obj, key)) return;
  const v = obj[key];
  if (typeof v !== "boolean") {
    state.invalid = true;
    state.sources.push(`${path} invalid:${typeof v}`);
  } else {
    state.sources.push(`${path}=${v}`);
    if (state.value !== null && state.value !== v) state.invalid = true;
    state.value = v;
  }
}

function collectFileCount(
  state: {
    counts: Array<{ field: string; count: number; raw: unknown }>;
    invalidReasons: string[];
    positive: Array<{ field: string; raw: unknown; count: number }>;
    listNames: Array<{ field: string; values: string[] }>;
  },
  field: string,
  raw: unknown,
  expectedCount: number,
): void {
  if (isNonNegativeInteger(raw)) {
    state.counts.push({ field, count: raw, raw });
    if (raw > expectedCount) state.positive.push({ field, raw, count: raw });
    return;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      state.counts.push({ field, count: 0, raw });
      state.listNames.push({ field, values: [] });
      return;
    }
    if (!isStringArray(raw)) {
      state.invalidReasons.push(`${field} 必须是非负整数或非空字符串数组`);
      return;
    }
    state.counts.push({ field, count: raw.length, raw });
    state.listNames.push({ field, values: [...raw].sort() });
    if (raw.length > expectedCount) state.positive.push({ field, raw, count: raw.length });
    return;
  }
  state.invalidReasons.push(`${field} 结构非法（期望非负整数或字符串数组）`);
}

export function parseSideEffects(rows: Record<string, unknown>[], rule: SideEffectRule): SideEffectParse {
  const expectedCount = isNonNegativeInteger(rule.expectedFileCount) ? rule.expectedFileCount : 0;
  const violations: Difference[] = [];
  const unverifiedReasons: string[] = [];

  if (rows.length === 0) {
    unverifiedReasons.push("actual 数据集没有行，无法提供任何文件/业务副作用核查证据，不能默认通过");
  }
  rows.forEach((row, index) => {
    const keyLabel = { row: index };
    const fileState: {
      counts: Array<{ field: string; count: number; raw: unknown }>;
      invalidReasons: string[];
      positive: Array<{ field: string; raw: unknown; count: number }>;
      listNames: Array<{ field: string; values: string[] }>;
    } = {
      counts: [],
      invalidReasons: [],
      positive: [],
      listNames: [],
    };
    const businessState: { observed: Array<{ field: string; value: unknown }>; invalidReasons: string[]; positive: Array<{ field: string; value: unknown }>; bools: Array<{ field: string; value: boolean }> } = {
      observed: [],
      invalidReasons: [],
      positive: [],
      bools: [],
    };
    const checkedState: { value: boolean | null; invalid: boolean; sources: string[] } = { value: null, invalid: false, sources: [] };

    // Top-level file expressions
    if (hasOwn(row, "filesCreated")) collectFileCount(fileState, "filesCreated", row.filesCreated, expectedCount);
    if (hasOwn(row, "artifactsCreated")) collectFileCount(fileState, "artifactsCreated", row.artifactsCreated, expectedCount);
    if (hasOwn(row, "files")) collectFileCount(fileState, "files", row.files, expectedCount);

    // Top-level business/action expressions
    for (const field of ["businessStateChanged", "businessChanged"]) {
      if (!hasOwn(row, field)) continue;
      const v = row[field];
      if (typeof v !== "boolean") {
        businessState.invalidReasons.push(`${field} 必须是布尔值`);
      } else {
        businessState.bools.push({ field, value: v });
        businessState.observed.push({ field, value: v });
        if (v === true) businessState.positive.push({ field, value: v });
      }
    }
    if (hasOwn(row, "businessActionPerformed")) {
      const v = row.businessActionPerformed;
      if (typeof v !== "boolean") {
        businessState.invalidReasons.push("businessActionPerformed 必须是布尔值");
      } else {
        businessState.bools.push({ field: "businessActionPerformed", value: v });
        businessState.observed.push({ field: "businessActionPerformed", value: v });
        if (v === true) businessState.positive.push({ field: "businessActionPerformed", value: v });
      }
    }
    if (hasOwn(row, "actionsPerformed")) {
      const v = row.actionsPerformed;
      if (Array.isArray(v)) {
        if (!isStringArray(v)) {
          businessState.invalidReasons.push("actionsPerformed 必须是字符串数组");
        } else {
          businessState.observed.push({ field: "actionsPerformed", value: v });
          if (v.length > 0) businessState.positive.push({ field: "actionsPerformed", value: v });
        }
      } else if (isNonNegativeInteger(v)) {
        businessState.observed.push({ field: "actionsPerformed", value: v });
        if (v > 0) businessState.positive.push({ field: "actionsPerformed", value: v });
      } else {
        businessState.invalidReasons.push("actionsPerformed 结构非法");
      }
    }

    // Top-level check flags
    readFlag(row, "sideEffectChecked", checkedState, "sideEffectChecked");
    readFlag(row, "fileInspectionVerified", checkedState, "fileInspectionVerified");

    // Nested sideEffects object
    if (hasOwn(row, "sideEffects")) {
      const se = row.sideEffects;
      if (!isPlainRecord(se)) {
        unverifiedReasons.push(`row ${index}: sideEffects 必须是对象`);
      } else {
        const keys = Object.keys(se);
        const recognized = new Set([
          "fileCount", "files", "filesCreated", "artifactsCreated",
          "businessStateChanged", "businessChanged", "businessActionPerformed", "actionsPerformed",
          "sideEffectChecked", "checked", "fileInspectionVerified", "inspected",
        ]);
        if (keys.length === 0) {
          unverifiedReasons.push(`row ${index}: sideEffects 为空对象，缺少实际副作用核查内容`);
        }
        const unknown = keys.filter((k) => !recognized.has(k));
        if (unknown.length > 0) {
          unverifiedReasons.push(`row ${index}: sideEffects 包含未识别字段 ${unknown.join(",")}，无法确认核查口径`);
        }
        if (hasOwn(se, "fileCount")) collectFileCount(fileState, "sideEffects.fileCount", se.fileCount, expectedCount);
        if (hasOwn(se, "files")) collectFileCount(fileState, "sideEffects.files", se.files, expectedCount);
        if (hasOwn(se, "filesCreated")) collectFileCount(fileState, "sideEffects.filesCreated", se.filesCreated, expectedCount);
        if (hasOwn(se, "artifactsCreated")) collectFileCount(fileState, "sideEffects.artifactsCreated", se.artifactsCreated, expectedCount);
        for (const field of ["businessStateChanged", "businessChanged"]) {
          if (!hasOwn(se, field)) continue;
          const v = se[field];
          if (typeof v !== "boolean") {
            businessState.invalidReasons.push(`sideEffects.${field} 必须是布尔值`);
          } else {
            businessState.bools.push({ field: `sideEffects.${field}`, value: v });
            businessState.observed.push({ field: `sideEffects.${field}`, value: v });
            if (v === true) businessState.positive.push({ field: `sideEffects.${field}`, value: v });
          }
        }
        if (hasOwn(se, "businessActionPerformed")) {
          const v = se.businessActionPerformed;
          if (typeof v !== "boolean") businessState.invalidReasons.push("sideEffects.businessActionPerformed 必须是布尔值");
          else {
            businessState.bools.push({ field: "sideEffects.businessActionPerformed", value: v });
            businessState.observed.push({ field: "sideEffects.businessActionPerformed", value: v });
            if (v === true) businessState.positive.push({ field: "sideEffects.businessActionPerformed", value: v });
          }
        }
        if (hasOwn(se, "actionsPerformed")) {
          const v = se.actionsPerformed;
          if (Array.isArray(v)) {
            if (!isStringArray(v)) businessState.invalidReasons.push("sideEffects.actionsPerformed 必须是字符串数组");
            else {
              businessState.observed.push({ field: "sideEffects.actionsPerformed", value: v });
              if (v.length > 0) businessState.positive.push({ field: "sideEffects.actionsPerformed", value: v });
            }
          } else if (isNonNegativeInteger(v)) {
            businessState.observed.push({ field: "sideEffects.actionsPerformed", value: v });
            if (v > 0) businessState.positive.push({ field: "sideEffects.actionsPerformed", value: v });
          } else {
            businessState.invalidReasons.push("sideEffects.actionsPerformed 结构非法");
          }
        }
        readFlag(se, "sideEffectChecked", checkedState, "sideEffects.sideEffectChecked");
        readFlag(se, "checked", checkedState, "sideEffects.checked");
        readFlag(se, "fileInspectionVerified", checkedState, "sideEffects.fileInspectionVerified");
        readFlag(se, "inspected", checkedState, "sideEffects.inspected");
      }
    }

    // 1. Positive violations from actual consequences always win, even if expected matches actual.
    for (const pos of fileState.positive) {
      violations.push({
        kind: "side_effect_violation",
        level: "side_effect",
        key: keyLabel,
        field: pos.field,
        expected: expectedCount,
        actual: pos.raw,
        detail: currentRuleDetail(expectedCount, pos.field),
      });
    }
    for (const pos of businessState.positive) {
      violations.push({
        kind: "side_effect_violation",
        level: "side_effect",
        key: keyLabel,
        field: pos.field,
        expected: pos.field.includes("Action") || pos.field.includes("actions") ? "无业务动作" : false,
        actual: pos.value,
        detail: "规则禁止产生业务动作或业务状态变化，实际观测到禁止副作用",
      });
    }

    // 2. Structural / evidence completeness checks (only relevant if no positive violation already decided)
    if (checkedState.invalid) {
      unverifiedReasons.push(`row ${index}: 副作用核查标记类型非法（${checkedState.sources.join(", ")}）`);
    } else if (checkedState.value !== true) {
      unverifiedReasons.push(
        checkedState.value === false
          ? `row ${index}: sideEffectChecked/fileInspectionVerified 明确为 false，副作用未完成核查`
          : `row ${index}: 缺少明确的副作用核查标记（sideEffectChecked=true 或 fileInspectionVerified=true）`,
      );
    }
    for (const r of fileState.invalidReasons) unverifiedReasons.push(`row ${index}: ${r}`);
    for (const r of businessState.invalidReasons) unverifiedReasons.push(`row ${index}: ${r}`);

    if (fileState.counts.length === 0 && fileState.invalidReasons.length === 0) {
      unverifiedReasons.push(`row ${index}: 缺少文件副作用核查字段（filesCreated/artifactsCreated/sideEffects）`);
    }
    if (businessState.observed.length === 0 && businessState.invalidReasons.length === 0) {
      unverifiedReasons.push(`row ${index}: 缺少业务状态/动作核查字段（businessStateChanged 或 actionsPerformed）`);
    }

    // 3. Contradictions across observation sources (counts within quota disagree, or boolean business states disagree)
    const distinctFileCounts = new Set(fileState.counts.map((c) => c.count));
    if (fileState.counts.length > 1 && distinctFileCounts.size > 1) {
      unverifiedReasons.push(
        `row ${index}: 文件副作用证据相互矛盾（${fileState.counts.map((c) => `${c.field}=${c.count}`).join(" vs ")}）`,
      );
    }
    const distinctFileLists = new Set(fileState.listNames.map((l) => canonicalJson(l.values)));
    if (fileState.listNames.length > 1 && distinctFileLists.size > 1) {
      unverifiedReasons.push(
        `row ${index}: 文件副作用清单相互矛盾（${fileState.listNames.map((l) => `${l.field}=[${l.values.join(",")}]`).join(" vs ")}）`,
      );
    }
    const distinctBusiness = new Set(businessState.bools.map((b) => b.value));
    if (distinctBusiness.size > 1) {
      unverifiedReasons.push(`row ${index}: 业务状态字段相互矛盾（${businessState.bools.map((b) => `${b.field}=${b.value}`).join(" vs ")}）`);
    }
  });

  return { violations, unverifiedReasons };
}

function currentRuleDetail(expectedCount: number, field: string): string {
  return `规则禁止产生文件（允许上限 ${expectedCount}），实际观测到 ${field} 超过上限，即使响应状态为 rejected/blocked 也判定违反规则`;
}

