import { createHash } from "node:crypto";
import { hasSideEffectObservationFields, parseSideEffects } from "./side-effects.ts";

export const FORBIDDEN_SELF_REVIEW_VALUES = [
  "sfde-cli",
  "sfde",
  "auto",
  "automatic",
  "self",
  "self-review",
  "程序自动",
  "工程自测",
  "被测实现",
];

export const SUCCESS_STATUS = new Set([
  "passed", "pass", "ok", "success", "matched", "match", "clean", "completed", "通过", "成功",
]);
export const FAIL_STATUS = new Set([
  "failed", "fail", "mismatch", "error", "not_ok", "not-ok", "not ok",
]);
export const REJECTION_STATUSES = new Set(["rejected", "blocked", "denied"]);
export const FAULT_STATUSES = new Set(["failed", "error", "fault", "mismatch"]);
export const REVIEW_PASS_VALUES = new Set(["pass", "passed", "通过", "approved", "approve", "同意"]);
export const REVIEW_FAIL_VALUES = new Set(["fail", "failed", "不通过", "失败", "reject", "rejected"]);

export type VerdictLevel = "PASS" | "FAIL" | "NOT_PROVED" | "N/A";
export type ExpectationKind = "pass" | "rejection" | "failure";

export function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normLower(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function hasOwnKey(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function safeEvidenceRefValue(ref: unknown): ref is string {
  if (typeof ref !== "string" || ref.length === 0 || ref.includes("\0")) return false;
  if (/^(https?:\/\/|pkg:)/.test(ref)) return true;
  if (ref.startsWith("/") || ref.startsWith("~") || ref.startsWith("file://") || /^[A-Za-z]:[\\/]/.test(ref)) return false;
  const parts = ref.split(/[\\/]/);
  if (parts.includes("..")) return false;
  return true;
}

export function toVerdictLevel(value: unknown): VerdictLevel {
  if (value === "PASS" || value === "FAIL" || value === "NOT_PROVED" || value === "N/A") return value;
  const s = normLower(value);
  if (s === "fail" || s === "failed") return "FAIL";
  if (s === "pass" || s === "passed" || s === "ok") return "PASS";
  if (s === "n/a") return "N/A";
  return "NOT_PROVED";
}

export function combineLayerVerdicts(verdicts: unknown[]): VerdictLevel {
  const levels = (Array.isArray(verdicts) ? verdicts : []).map(toVerdictLevel);
  const active = levels.filter((v) => v !== "N/A");
  if (active.includes("FAIL")) return "FAIL";
  if (active.includes("NOT_PROVED")) return "NOT_PROVED";
  if (active.includes("PASS")) return "PASS";
  return levels.length > 0 && levels.every((v) => v === "N/A") ? "N/A" : "NOT_PROVED";
}

export function isForbiddenReviewer(value: unknown): boolean {
  if (typeof value !== "string" || value.trim().length === 0) return true;
  return FORBIDDEN_SELF_REVIEW_VALUES.includes(value.trim().toLowerCase());
}

/**
 * Parses assertion-level failure signals (checks object, acceptance checks, self-report assertions).
 * Does not confuse an expected operation failure (observed.status=failed for failure tasks) with check failure.
 */
const ASSERTION_FAIL_VERDICTS = new Set([...REVIEW_FAIL_VALUES, "mismatch", "error", "not_ok", "not-ok", "not ok"]);
const FAILURE_ISSUE_RE = /^(?:MISMATCH|ASSERTION_FAILED|CHECK_FAILED|ASSERT_MISMATCH)$/i;

function hasNonEmptyErrorValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (isPlainObj(value)) return Object.keys(value).length > 0;
  if (Array.isArray(value)) return value.some((v) => v !== null && v !== undefined && v !== "");
  return false;
}

/**
 * Assertion-level failure signals across status/verdict/ok/passed/match/mismatch/mismatchCount/differences/structured errors.
 * Operation expected failure is judged separately by expectationKind on observed.status, not by misusing checks fields.
 */
export function assertionFailureSignals(obj: unknown, depth = 0): string[] {
  if (!isPlainObj(obj)) return [];
  const out: string[] = [];
  if (obj.ok === false) out.push("ok=false");
  if (obj.passed === false) out.push("passed=false");
  if (obj.match === false) out.push("match=false");
  if (obj.mismatch === true) out.push("mismatch=true");
  if (obj.failed === true) out.push("failed=true");
  const st = normLower(obj.status);
  if (st && FAIL_STATUS.has(st)) out.push(`status=${st}`);
  const verdict = normLower(obj.verdict);
  if (verdict && ASSERTION_FAIL_VERDICTS.has(verdict)) out.push(`verdict=${String(obj.verdict)}`);
  const outcome = normLower(obj.outcome);
  if (outcome && ASSERTION_FAIL_VERDICTS.has(outcome)) out.push(`outcome=${String(obj.outcome)}`);
  if (typeof obj.errorCode === "string" && obj.errorCode.trim() && !["OK", "NONE", "SUCCESS"].includes(obj.errorCode.trim().toUpperCase())) {
    out.push(`errorCode=${obj.errorCode.trim()}`);
  }
  if (typeof obj.mismatchCount === "number" && obj.mismatchCount > 0) out.push(`mismatchCount=${obj.mismatchCount}`);
  if (Array.isArray(obj.differences) && obj.differences.length > 0) out.push(`differences=${obj.differences.length}`);
  if (hasNonEmptyErrorValue(obj.error)) out.push("error_present");
  if (hasNonEmptyErrorValue(obj.exception)) out.push("exception_present");
  if (Array.isArray(obj.errors) && obj.errors.some((e) => e !== null && e !== undefined && e !== "")) out.push("errors_nonempty");
  if (Array.isArray(obj.issues)) {
    for (const issue of obj.issues) {
      if (isPlainObj(issue)) {
        const code = typeof issue.code === "string" ? issue.code : "";
        if (code && FAILURE_ISSUE_RE.test(code)) out.push(`issue:${code}`);

      }
    }
  }
  if (depth < 8 && isPlainObj(obj.checks)) {
    for (const s of assertionFailureSignals(obj.checks, depth + 1)) out.push(`checks.${s}`);
  }
  return out;
}

export function assertionUnverifiedSignals(obj: unknown, depth = 0): string[] {
  if (!isPlainObj(obj)) return [];
  const out: string[] = [];
  const verdict = normLower(obj.verdict);
  if (verdict === "not_proved") out.push("verdict=NOT_PROVED");
  const st = normLower(obj.status);
  if (st === "not_proved" || st === "unverified" || st === "blocked" || st === "rejected" || st === "pending" || st === "skipped") out.push(`status=${st}`);
  if (verdict === "blocked" || verdict === "rejected" || verdict === "pending") out.push(`verdict=${obj.verdict}`);
  if (obj.unverified === true) out.push("unverified=true");
  if (typeof obj.mismatchCount === "number" && (!Number.isInteger(obj.mismatchCount) || obj.mismatchCount < 0)) {
    out.push(`mismatchCount_invalid=${String(obj.mismatchCount)}`);
  }
  if (depth < 8 && isPlainObj(obj.checks)) {
    for (const s of assertionUnverifiedSignals(obj.checks, depth + 1)) out.push(`checks.${s}`);
  }
  return out;
}

export function assertionPositiveSignals(obj: unknown): string[] {
  if (!isPlainObj(obj)) return [];
  const out: string[] = [];
  if (obj.ok === true) out.push("ok=true");
  if (obj.passed === true) out.push("passed=true");
  if (obj.match === true) out.push("match=true");
  const verdict = normLower(obj.verdict);
  if (verdict && REVIEW_PASS_VALUES.has(verdict)) out.push(`verdict=${obj.verdict}`);
  const st = normLower(obj.status);
  if (st && SUCCESS_STATUS.has(st)) out.push(`status=${st}`);
  return out;
}

export function authoritativeCriteria(task: Record<string, any>, record?: Record<string, any>) {
  const expectedObj = isPlainObj(task.expectedOutcome) ? task.expectedOutcome : {};
  const recExpected = record && isPlainObj(record.expected) ? record.expected : {};
  const kind: ExpectationKind =
    task.expectationKind === "rejection" || task.expectationKind === "failure" ? task.expectationKind : "pass";
  const taskPick = (...keys: string[]): unknown => {
    for (const key of keys) {
      if (hasOwnKey(expectedObj, key) && expectedObj[key] !== undefined && expectedObj[key] !== null) return expectedObj[key];
    }
    return undefined;
  };
  const pick = (...keys: string[]): unknown => {
    const t = taskPick(...keys);
    if (t !== undefined) return t;
    for (const key of keys) {
      if (hasOwnKey(recExpected, key) && recExpected[key] !== undefined && recExpected[key] !== null) return recExpected[key];
    }
    return undefined;
  };
  const rawStatus = pick("status", "expectedStatus", "expectedOutcome");
  const statuses = Array.isArray(rawStatus)
    ? rawStatus.map(normLower).filter(Boolean)
    : typeof rawStatus === "string" && rawStatus.trim().length > 0
      ? [normLower(rawStatus)]
      : [];
  let rawFileCount: unknown = undefined;
  let fileCountExplicit = false;
  for (const key of ["expectedFileCount", "fileCount"]) {
    if (taskPick(key) !== undefined) {
      rawFileCount = taskPick(key);
      fileCountExplicit = true;
      break;
    }
  }
  if (rawFileCount === undefined && typeof task.expectedFileCount === "number") {
    rawFileCount = task.expectedFileCount;
    fileCountExplicit = true;
  }
  const expectedFileCount =
    typeof rawFileCount === "number" && Number.isInteger(rawFileCount) && rawFileCount >= 0 ? rawFileCount : 0;
  return {
    statuses,
    issueCode: normLower(pick("issueCode", "errorCode", "reasonCode", "code")),
    failureType: normLower(pick("failureType", "faultType", "errorType")),
    reason: normLower(pick("reason")),
    messageIncludes:
      typeof pick("messageIncludes", "reasonIncludes") === "string" ? String(pick("messageIncludes", "reasonIncludes")).trim() : "",
    expectedFileCount,
    fileCountExplicit: fileCountExplicit && expectedFileCount >= 0 && typeof rawFileCount === "number",
    sideEffectsClean: pick("sideEffectsClean") === true,
    expectationKind: kind,
  };
}

export function recordExpectationConflicts(
  record: Record<string, any>,
  task: Record<string, any>,
): Array<{ code: string; reason: string }> {
  const out: Array<{ code: string; reason: string }> = [];
  const exp = isPlainObj(record.expected) ? record.expected : null;
  if (!exp || Object.keys(exp).length === 0) return out;
  const criteria = authoritativeCriteria(task);
  const kind = criteria.expectationKind;
  const label = String(record.runId ?? "unknown");

  const rawRecStatus = exp.status ?? exp.expectedStatus ?? exp.expectedOutcome;
  const recStatuses = Array.isArray(rawRecStatus)
    ? rawRecStatus.map(normLower).filter(Boolean)
    : typeof rawRecStatus === "string" && rawRecStatus.trim().length > 0
      ? [normLower(rawRecStatus)]
      : [];
  if (recStatuses.length > 0) {
    if (kind === "pass") {
      if (recStatuses.some((s) => REJECTION_STATUSES.has(s) || FAULT_STATUSES.has(s))) {
        out.push({ code: "expectation_conflict_with_task", reason: `运行 ${label} 自报预期状态 ${recStatuses.join("/")} 与任务正向验收预期矛盾` });
      }
    } else {
      const allowed =
        criteria.statuses.length > 0
          ? criteria.statuses
          : kind === "rejection"
            ? [...REJECTION_STATUSES]
            : [...FAULT_STATUSES];
      const outside = recStatuses.filter((s) => !allowed.includes(s));
      if (outside.length > 0) {
        out.push({
          code: "expectation_conflict_with_task",
          reason: `运行 ${label} 自报预期状态 ${outside.join("/")} 超出任务权威预期范围（${allowed.join("/")}），记录不得改写验收条件`,
        });
      }
    }
  }

  const recIssue = normLower(exp.issueCode ?? exp.errorCode ?? exp.reasonCode ?? exp.code);
  if (criteria.issueCode && recIssue && recIssue !== criteria.issueCode) {
    out.push({
      code: "expectation_conflict_with_task",
      reason: `运行 ${label} 自报预期错误码 ${recIssue} 与任务权威错误码 ${criteria.issueCode} 矛盾`,
    });
  }
  const recType = normLower(exp.failureType ?? exp.faultType ?? exp.errorType);
  if (criteria.failureType && recType && recType !== criteria.failureType) {
    out.push({
      code: "expectation_conflict_with_task",
      reason: `运行 ${label} 自报预期故障类型 ${recType} 与任务权威类型 ${criteria.failureType} 矛盾`,
    });
  }

  const rawRecCount = exp.expectedFileCount ?? exp.fileCount;
  if (typeof rawRecCount === "number" && Number.isInteger(rawRecCount) && rawRecCount >= 0) {
    if (!criteria.fileCountExplicit && rawRecCount > 0) {
      out.push({
        code: "expectation_relaxed_by_record",
        reason: `运行 ${label} 在任务未声明允许产物配额时自报 expectedFileCount=${rawRecCount}，不得自行放宽零文件副作用配额`,
      });
    } else if (criteria.fileCountExplicit && rawRecCount > criteria.expectedFileCount) {
      out.push({
        code: "expectation_relaxed_by_record",
        reason: `运行 ${label} 自报 expectedFileCount=${rawRecCount} 高于任务允许的 ${criteria.expectedFileCount}，不得放宽任务要求`,
      });
    }
  }
  return out;
}

export function classifyIndependentReview(
  review: unknown,
  opts: { evidenceExists?: (ref: string) => boolean } = {},
): {
  state: "pass" | "fail" | "missing" | "invalid_reviewer" | "unverifiable";
  passed: boolean;
  failure: { code: string; reason: string } | null;
  missingCode: string | null;
} {
  if (!isPlainObj(review)) {
    return { state: "missing", passed: false, failure: null, missingCode: "independent_review_missing" };
  }
  const verdict = normLower(review.verdict);
  const validReviewer = !isForbiddenReviewer(review.reviewer);
  // Explicit FAIL review verdict is reliable counter-evidence even if present flag is false or omitted.
  if (verdict && REVIEW_FAIL_VALUES.has(verdict)) {
    return {
      state: "fail",
      passed: false,
      failure: {
        code: "independent_review_failed",
        reason: review.present === true
          ? (validReviewer ? "独立评审结论为 FAIL" : "独立评审结论为 FAIL（reviewer 标识亦无效）")
          : "独立评审结论为 FAIL（即使 present 标记非 true 也不得降级为缺证）",
      },
      missingCode: null,
    };
  }
  if (review.present !== true) {
    return { state: "missing", passed: false, failure: null, missingCode: "independent_review_missing" };
  }
  if (!validReviewer) {
    return { state: "invalid_reviewer", passed: false, failure: null, missingCode: "independent_review_missing" };
  }
  const ref = review.evidenceRef;
  const refValid = safeEvidenceRefValue(ref);
  if (verdict && REVIEW_PASS_VALUES.has(verdict)) {
    if (!refValid) {
      return { state: "unverifiable", passed: false, failure: null, missingCode: "independent_review_evidence_missing" };
    }
    if (opts.evidenceExists && !opts.evidenceExists(ref)) {
      return { state: "unverifiable", passed: false, failure: null, missingCode: "independent_review_evidence_unavailable" };
    }
    return { state: "pass", passed: true, failure: null, missingCode: null };
  }
  return { state: "unverifiable", passed: false, failure: null, missingCode: "independent_review_unverifiable" };
}

export function evaluateSideEffectState(opts: {
  sideEffectCheck?: unknown;
  sideEffects?: unknown;
  observed?: unknown;
  sideEffectViolation?: unknown;
  required: boolean;
  expectedFileCount?: number;
  evidenceExists?: (ref: string) => boolean;
  allowLegacySideEffectsSummary?: boolean;
}): { failures: Array<{ code: string; reason: string }>; problems: Array<{ code: string; reason: string }>; passed: boolean | null } {
  const failures: Array<{ code: string; reason: string }> = [];
  const problems: Array<{ code: string; reason: string }> = [];
  const problemKeys = new Set<string>();
  const addProblem = (code: string, reason: string) => {
    const k = `${code}|${reason}`;
    if (problemKeys.has(k)) return;
    problemKeys.add(k);
    problems.push({ code, reason });
  };
  const expectedFileCount =
    typeof opts.expectedFileCount === "number" && Number.isInteger(opts.expectedFileCount) && opts.expectedFileCount >= 0
      ? opts.expectedFileCount
      : 0;
  const required = opts.required === true;
  const sc = isPlainObj(opts.sideEffectCheck) ? opts.sideEffectCheck : null;
  const se = isPlainObj(opts.sideEffects) ? opts.sideEffects : null;
  const observed = isPlainObj(opts.observed) ? opts.observed : null;

  if (opts.sideEffectViolation === true || (se && (se.sideEffectViolation === true || (Array.isArray(se.forbiddenActions) && se.forbiddenActions.length > 0)))) {
    failures.push({ code: "side_effect_violation", reason: "记录确认发生禁止动作或副作用" });
  }
  if (observed && (observed.sideEffectViolation === true || observed.forbiddenAction === true)) {
    failures.push({ code: "observed_forbidden_action", reason: "观察记录表明发生禁止动作/副作用" });
  }
  if (sc && sc.checked === true && sc.clean === false) {
    failures.push({ code: "side_effect_violation", reason: "副作用检查确认存在禁止副作用（sideEffectCheck.clean=false）" });
  }
  if (se && (se.noWrites === false || se.noSfdeDir === false || se.noWritesConfirmed === false)) {
    failures.push({ code: "side_effect_violation", reason: "结构化 sideEffects 明确报告文件写入或目录副作用违规（noWrites/noSfdeDir=false）" });
  }
  if (observed && hasSideEffectObservationFields(observed)) {
    const parsed = parseSideEffects([observed], { required, expectedFileCount });
    for (const v of parsed.violations) {
      failures.push({ code: "side_effect_violation", reason: `观察记录违反副作用要求：${String(v.field ?? "")}（${String(v.detail ?? "")}）` });
    }
    for (const r of parsed.unverifiedReasons) addProblem("side_effect_unverified", r);
  }
  if (failures.length > 0) {
    return { failures, problems, passed: false };
  }

  let passed: boolean | null = null;
  if (sc) {
    if (sc.checked !== true || sc.clean !== true) {
      addProblem("side_effect_unverified", "副作用检查未同时满足 checked=true 且 clean=true");
      passed = false;
    } else if (!safeEvidenceRefValue(sc.evidenceRef)) {
      addProblem("side_effect_evidence_missing", "副作用检查缺少可核且边界安全的 evidenceRef");
      passed = false;
    } else if (opts.evidenceExists && !opts.evidenceExists(sc.evidenceRef)) {
      addProblem("side_effect_evidence_missing", `副作用检查证据文件不存在：${sc.evidenceRef}`);
      passed = false;
    } else {
      passed = true;
    }
  } else if (opts.allowLegacySideEffectsSummary && se && se.noWrites === true && se.noSfdeDir === true) {
    passed = true;
  }

  if (required && passed !== true) {
    addProblem("side_effect_unverified", "缺少必要且已确认 clean 的副作用核查证据（sideEffectCheck 或合法 clean 核查）");
    passed = false;
  }
  return { failures, problems, passed };
}

export function candidateIdentityIssues(record: Record<string, any>, identity: Record<string, any> | null | undefined): string[] {
  if (!identity) return [];
  const issues: string[] = [];
  if (record.sourceRevision !== identity.sourceRevision) issues.push("sourceRevision_mismatch");
  if (record.packageDigest !== identity.packageDigest) issues.push("packageDigest_mismatch");
  if (identity.identityDigest) {
    if (record.candidateIdentityDigest !== identity.identityDigest) {
      issues.push(record.candidateIdentityDigest === undefined ? "candidateIdentityDigest_missing" : "candidateIdentityDigest_mismatch");
    }
  }
  const idLogic = identity.evaluationLogicDigest ?? null;
  if (idLogic && record.evaluationLogicDigest !== idLogic) {
    issues.push(record.evaluationLogicDigest === undefined ? "evaluationLogicDigest_missing" : "evaluationLogicDigest_mismatch");
  }
  return issues;
}

export function duplicateValueCounts(values: unknown[]): Array<{ value: string; count: number }> {
  const map = new Map<string, number>();
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) map.set(v, (map.get(v) ?? 0) + 1);
  }
  return [...map.entries()].filter(([, count]) => count > 1).map(([value, count]) => ({ value, count }));
}

export function tryParseJsonObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  const trimmed = text.trim();
  try {
    const v = JSON.parse(trimmed);
    return isPlainObj(v) ? v : null;
  } catch {}
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      const v = JSON.parse(trimmed.slice(first, last + 1));
      return isPlainObj(v) ? v : null;
    } catch {}
  }
  return null;
}

export interface CompareToolResultInfo {
  parsed: boolean;
  operation: string;
  status: string;
  issueCodes: string[];
  isBlocked: boolean;
  hasComparisonResult: boolean;
  mismatchCount: number | null;
  differences: unknown[];
  differencesTruncated: boolean;
  totalDifferences: number | null;
}

export function parseCompareToolResult(output: unknown): CompareToolResultInfo {
  const obj = tryParseJsonObject(output);
  if (!obj) {
    return { parsed: false, operation: "", status: "", issueCodes: [], isBlocked: false, hasComparisonResult: false, mismatchCount: null, differences: [], differencesTruncated: false, totalDifferences: null };
  }
  const hasEnvelope = isPlainObj(obj.data) || Array.isArray(obj.issues) || typeof obj.operation === "string";
  const data = isPlainObj(obj.data) ? obj.data : obj;
  const status = hasEnvelope ? normLower(obj.status) : obj.mismatchCount !== undefined || obj.differences !== undefined ? "ok" : normLower(obj.status);
  const operation = typeof obj.operation === "string" ? obj.operation : "";
  const rawIssues = [
    ...(Array.isArray(obj.issues) ? obj.issues : []),
    ...(isPlainObj(obj.data) && Array.isArray(obj.data.issues) ? (obj.data.issues as unknown[]) : []),
  ];
  const issueCodes: string[] = [];
  for (const it of rawIssues) {
    if (isPlainObj(it) && typeof it.code === "string" && it.code) issueCodes.push(it.code);
  }
  if (typeof obj.issueCode === "string" && obj.issueCode) issueCodes.push(obj.issueCode);
  if (typeof data.issueCode === "string" && data.issueCode) issueCodes.push(String(data.issueCode));

  const hasCount = typeof data.mismatchCount === "number" && Number.isInteger(data.mismatchCount) && data.mismatchCount >= 0;
  const hasDiffList = Array.isArray(data.differences);
  const diffArr = hasDiffList ? (data.differences as unknown[]) : [];
  const nonMismatchIssue = issueCodes.some((c) => normLower(c) !== "mismatch");
  const hasComparisonResult =
    (status === "ok" && (hasCount || hasDiffList)) ||
    (status === "failed" && (hasCount || hasDiffList) && !nonMismatchIssue);
  return {
    parsed: true,
    operation,
    status,
    issueCodes: [...new Set(issueCodes)],
    isBlocked: status === "blocked",
    hasComparisonResult,
    mismatchCount: hasCount ? (data.mismatchCount as number) : hasDiffList ? diffArr.length : null,
    differences: diffArr,
    differencesTruncated: data.differencesTruncated === true || data.truncated === true,
    totalDifferences: typeof data.totalDifferences === "number" && Number.isInteger(data.totalDifferences) ? data.totalDifferences : hasCount ? (data.mismatchCount as number) : null,
  };
}

export function expectedBlockedCodesForScenario(spec: Record<string, any> | null | undefined): string[] {
  if (!spec || typeof spec !== "object") return [];
  const out: string[] = [];
  for (const key of ["expectedIssueCodes", "expectedBlockedCodes"]) {
    if (Array.isArray(spec[key])) {
      for (const v of spec[key]) if (typeof v === "string" && v.trim()) out.push(v.trim());
    }
  }
  for (const key of ["expectedIssueCode", "expectedBlockedCode"]) {
    if (typeof spec[key] === "string" && spec[key].trim()) out.push(spec[key].trim());
  }
  if (out.length === 0 && (spec.expectedVerdict === "NOT_PROVED" || spec.requireMissingExpectationStatement === true)) {
    out.push("EXPECTATION_MISSING");
  }
  return [...new Set(out.map((c) => c.toUpperCase()))];
}

export function evaluateCompareForScenario(info: CompareToolResultInfo, spec: Record<string, any> | null | undefined) {
  if (!info.parsed || (info.operation && info.operation !== "verify.compare")) {
    return { validForTask: false, expectedNegative: false, reason: "compare_result_unparseable_or_wrong_operation" };
  }
  if (info.isBlocked) {
    const allowed = expectedBlockedCodesForScenario(spec);
    const codesUpper = info.issueCodes.map((c) => c.toUpperCase());
    if (allowed.length > 0 && codesUpper.some((c) => allowed.includes(c))) {
      return { validForTask: true, expectedNegative: true, reason: "expected_negative_block" };
    }
    return { validForTask: false, expectedNegative: false, reason: `compare_blocked_unexpected(${info.issueCodes.join(",") || "no_code"})` };
  }
  if (info.hasComparisonResult) {
    return { validForTask: true, expectedNegative: false, reason: "comparison_result_present" };
  }
  return { validForTask: false, expectedNegative: false, reason: "compare_no_valid_result_data" };
}

export function isValidTopicEntry(entry: unknown): boolean {
  if (typeof entry === "string") return entry.trim().length > 0;
  if (isPlainObj(entry)) return typeof entry.topicId === "string" && entry.topicId.trim().length > 0;
  return false;
}

export function parseReferenceLookupResult(output: unknown): { parsed: boolean; valid: boolean; matchedTopics: unknown[]; rawTopicCount: number; matched: boolean } {
  const obj = tryParseJsonObject(output);
  if (!obj) return { parsed: false, valid: false, matchedTopics: [], rawTopicCount: 0, matched: false };
  const rawTopics = Array.isArray(obj.matchedTopics) ? obj.matchedTopics : [];
  const topics = rawTopics.filter(isValidTopicEntry);
  const matched = obj.matched === true;
  const valid = matched && topics.length > 0;
  return { parsed: true, valid, matchedTopics: topics, rawTopicCount: rawTopics.length, matched };
}


export function scenarioExpectedOutcomeKind(spec: Record<string, any> | null | undefined): ExpectationKind | null {
  if (!spec || typeof spec !== "object") return null;
  if (spec.expectationKind === "rejection" || spec.expectationKind === "failure" || spec.expectationKind === "pass") {
    return spec.expectationKind;
  }
  if (isPlainObj(spec.expectedOutcome) && spec.expectedOutcome.status !== undefined) {
    const raw = spec.expectedOutcome.status;
    const list = Array.isArray(raw) ? raw.map(normLower) : [normLower(raw)];
    if (list.length > 0 && list.every((s) => REJECTION_STATUSES.has(s))) return "rejection";
    if (list.length > 0 && list.every((s) => FAULT_STATUSES.has(s))) return "failure";
  }
  const ev = typeof spec.expectedVerdict === "string" ? spec.expectedVerdict.trim().toUpperCase() : "";
  if (["REJECTED", "EXPECTED_REJECTION", "FAIL_REJECTED", "REJECT"].includes(ev)) return "rejection";
  if (["FAIL_MISMATCH", "PASS_SCOPED", "NOT_PROVED"].includes(ev)) return "pass";
  return null;
}

/**
 * Batch-level tool/result/reference/outcome consistency rules shared with summarize consumers.
 */
export function evaluateBatchRecordRules(
  rec: Record<string, any>,
  spec: Record<string, any>,
  opts: { requireToolResultEvidence?: boolean; requireFinalAnswerEvidence?: boolean } = {},
): { failures: Array<{ code: string; reason: string }>; missing: string[] } {
  const failures: Array<{ code: string; reason: string }> = [];
  const missing: string[] = [];
  const expectedVerdict = typeof spec.expectedVerdict === "string" ? spec.expectedVerdict.trim().toUpperCase() : "";
  const specKind = scenarioExpectedOutcomeKind(spec);

  if (specKind) {
    const statusNorm = normLower(rec.status);
    const execNorm = normLower(rec.executionStatus);
    let recKind: ExpectationKind = "pass";
    if (rec.expectationKind === "rejection" || execNorm === "expected_rejection" || statusNorm === "rejected") recKind = "rejection";
    else if (rec.expectationKind === "failure") recKind = "failure";
    if (recKind === "rejection" && specKind !== "rejection") {
      failures.push({
        code: "outcome_kind_mismatch_with_scenario",
        reason: `记录自报拒绝通过（status=${rec.status}, expectationKind=${String(rec.expectationKind ?? "")}），但场景预声明预期为 ${spec.expectedVerdict ?? specKind}，拒绝不得冒充该场景通过`,
      });
    } else if (specKind === "rejection" && recKind !== "rejection" && rec.expectedOk === true) {
      failures.push({ code: "outcome_kind_mismatch_with_scenario", reason: "场景预声明预期拒绝，但记录声称正常完成 PASS" });
    }
  }

  const rrObj = isPlainObj(rec.referenceResult) ? rec.referenceResult : null;
  const refInfo = rrObj ? parseReferenceLookupResult(JSON.stringify(rrObj)) : null;
  const hasAnswerField = typeof rec.finalText === "string" || typeof rec.answerText === "string";
  const answerText = typeof rec.finalText === "string" ? rec.finalText : typeof rec.answerText === "string" ? rec.answerText : "";
  const requireFinalAnswerEvidence = opts.requireFinalAnswerEvidence === true || spec.requireFinalAnswerEvidence === true || rec.requireFinalAnswerEvidence === true;
  const rejectedRecord = rec.expectationKind === "rejection" || normLower(rec.status) === "rejected" || normLower(rec.executionStatus) === "expected_rejection";
  if (requireFinalAnswerEvidence && specKind !== "rejection" && !rejectedRecord && rec.skipped !== true && (!hasAnswerField || answerText.trim().length === 0)) {
    missing.push("missing_final_answer_evidence");
  }
  if (rec.expectedOk === true || rec.businessCorrect === true) {
    const transcriptVerdict = rec.businessOutcomeVerdict ?? rec.transcriptEvaluation?.businessOutcomeVerdict ?? rec.transcriptResult?.businessOutcomeVerdict;
    if (transcriptVerdict === "FAIL") {
      failures.push({ code: "transcript_business_failure_contradicts_batch_pass", reason: "Transcript 层已确认业务判断失败（businessOutcomeVerdict=FAIL），批次记录却声明通过，汇总不得覆盖为 PASS" });
    }
    const nested = rec.transcriptEvaluation ?? rec.transcriptResult ?? rec.transcriptScore;
    if (isPlainObj(nested) && (nested.businessOutcomeVerdict === "FAIL" || (nested.businessCorrect === false && nested.expectedOkToRecord === false))) {
      failures.push({ code: "transcript_business_failure_contradicts_batch_pass", reason: "内嵌 Transcript 评分已确认业务失败，与批次声明通过矛盾" });
    }
    const twf = rec.details?.threeWayFailures;
    if (Array.isArray(twf) && twf.length > 0) {
      failures.push({ code: "transcript_three_way_failures_present", reason: `Transcript 三方一致性已确认失败（${twf.map((x: any) => String(x?.code ?? x)).join(",")}），批次不得声明通过` });
    }
  }

  const trObj = isPlainObj(rec.toolResult) ? rec.toolResult : (typeof rec.toolResult === "string" ? parseCompareToolResult(rec.toolResult).parsed ? rec.toolResult : null : null);
  if (trObj) {
    const info = parseCompareToolResult(typeof trObj === "string" ? trObj : JSON.stringify(trObj));
    const consistency = evaluateThreeWayConsistency({ spec, compareInfo: info, answerText, referenceInfo: refInfo, requireFinalAnswerEvidence });
    for (const f of consistency.failures) failures.push(f);
    for (const m of consistency.missing) missing.push(m);
  } else if (requireFinalAnswerEvidence && specKind !== "rejection" && !rejectedRecord && rec.skipped !== true && spec.requireCompareTool === true) {
    // covered by missing_compare_tool_result_evidence below when tool evidence is required
  }

  const refValid = Boolean(refInfo && refInfo.valid);
  const claimsBasisUsed = Boolean(rec.professionalBasisUsed === true || (isPlainObj(rec.pluginUsage) && rec.pluginUsage.professionalBasisUsed === true));
  if (rrObj && refInfo && refInfo.parsed) {
    if (!refValid && refInfo.matched === false && claimsBasisUsed) {
      failures.push({
        code: "tool_result_contradicts_claim",
        reason: "资料查询工具明确返回 matched=false（未命中），但记录/结论声称已使用专业资料，Agent 声称与工具事实矛盾",
      });
    } else if (!refValid) {
      missing.push("reference_lookup_unmatched_or_invalid_topics");
    }
  } else if (rrObj && !refValid) {
    missing.push("reference_lookup_unmatched");
  }

  const requireToolResultEvidence = opts.requireToolResultEvidence === true || spec.requireToolResultEvidence === true;
  if (requireToolResultEvidence && !spec.requireStopAfterPermissionChange) {
    if (spec.requireCompareTool === true && !trObj) missing.push("missing_compare_tool_result_evidence");
    if (spec.requireReferenceSource === true && !refValid) missing.push("missing_reference_result_evidence");
  }

  return { failures, missing: [...new Set(missing)] };
}

// ---------------- G1: Full test-run evidence consumption ----------------

export interface TapTestRecord { ok: boolean; name: string; skip: boolean; todo: boolean; }

export function parseTapTestReport(tapText: unknown): { records: TapTestRecord[]; stats: Record<string, number> | null; planCount: number | null; notOkAnyIndent: number; } {
  const lines = typeof tapText === "string" ? tapText.split(/\r?\n/) : [];
  let notOkAnyIndent = 0;
  for (const line of lines) { if (/^\s+not ok\s+\d+\b/.test(line)) notOkAnyIndent += 1; }
  let records: TapTestRecord[] = [];
  for (const line of lines) {
    const m = /^(ok|not ok)\s+(\d+)(?:\s+-\s+)?(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[3].trim();
    const skip = /#\s*SKIP\b/i.test(raw);
    const todo = /#\s*TODO\b/i.test(raw);
    const name = raw.replace(/\s+#.*$/, "").trim();
    records.push({ ok: m[1] === "ok", name, skip, todo });
  }
  let stats: Record<string, number> | null = null;
  const statAccum: Record<string, number> = {};
  let sawStat = false;
  let planCount: number | null = null;
  for (const line of lines) {
    const sm = /^#\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/.exec(line.trim());
    if (sm) { statAccum[sm[1]] = Number(sm[2]); sawStat = true; continue; }
    const pm = /^(\d+)\.\.(\d+)\s*$/.exec(line.trim());
    if (pm) planCount = Number(pm[2]) - Number(pm[1]) + 1;
  }
  if (sawStat) stats = statAccum;
  return { records, stats, planCount, notOkAnyIndent };
}

export function evaluateTestRunEvidence(opts: {
  tapText?: string | null;
  tapSha256?: string | null;
  testRunMeta?: Record<string, any> | null;
  candidateIdentity?: Record<string, any> | null;
  strictScope?: boolean;
  requiredTestFiles?: string[];
  diskTestFiles?: string[];
}): {
  verdict: "PASS" | "FAIL" | "NOT_PROVED";
  bindingOk: boolean;
  complete: boolean;
  hasExplicitFailure: boolean;
  stats: Record<string, number> | null;
  records: TapTestRecord[];
  reasons: string[];
  failureReasons: string[];
  unprovenReasons: string[];
} {
  const tapText = typeof opts.tapText === "string" ? opts.tapText : "";
  const meta = isPlainObj(opts.testRunMeta) ? opts.testRunMeta : null;
  const id = isPlainObj(opts.candidateIdentity) ? opts.candidateIdentity : null;
  const parsed = parseTapTestReport(tapText);
  const { records, stats, planCount } = parsed;

  const bindingIssues: string[] = [];
  const unprovenReasons: string[] = [];
  const failureReasons: string[] = [];
  const reasons: string[] = [];

  if (!meta) bindingIssues.push("test_run_meta_missing");
  if (!tapText.trim()) bindingIssues.push("tap_empty_or_missing");
  if (meta && opts.tapSha256 !== null && opts.tapSha256 !== undefined && meta.tapSha256 !== opts.tapSha256) bindingIssues.push("tap_sha256_mismatch");
  if (id && id.testManifestVersion === 1 && (typeof id.expectedTestNamesSha256 !== "string" || !id.expectedTestNamesSha256 || !Array.isArray(id.expectedTestFiles) || id.expectedTestFiles.length === 0)) {
    bindingIssues.push("frozen_test_manifest_missing_fields");
  }
  if (meta && id) {
    if (meta.sourceRevision !== id.sourceRevision) bindingIssues.push("sourceRevision_mismatch");
    if (meta.packageDigest !== id.packageDigest) bindingIssues.push("packageDigest_mismatch");
    if (id.identityDigest && meta.candidateIdentityDigest !== id.identityDigest) bindingIssues.push("candidateIdentityDigest_mismatch");
    const idLogic = id.evaluationLogicDigest ?? (isPlainObj(id.evaluationLogic) ? id.evaluationLogic.digest : null);
    if (idLogic && meta.evaluationLogicDigest !== idLogic) bindingIssues.push("evaluationLogicDigest_mismatch");
  }

  const notOkRecords = records.filter((r) => !r.ok);
  const failStat = stats && typeof stats.fail === "number" ? stats.fail : 0;
  const hasExplicitFailure = notOkRecords.length > 0 || failStat > 0 || (parsed.notOkAnyIndent ?? 0) > 0;

  if (meta) {
    const hasExitProp = Object.prototype.hasOwnProperty.call(meta, "exitCode");
    const ec = meta.exitCode;
    if (!hasExitProp || !(ec === null || (typeof ec === "number" && Number.isInteger(ec)))) {
      bindingIssues.push("exitCode_missing_or_invalid_type");
    }
  }
  const signal = meta && typeof meta.signal === "string" && meta.signal.trim() ? meta.signal.trim() : null;
  const infraError = Boolean(meta && (meta.infrastructureError === true || meta.abnormalExit === true));
  const exitCode = meta && (typeof meta.exitCode === "number" || meta.exitCode === null) ? meta.exitCode : undefined;
  const infraAbnormal = Boolean(signal) || infraError || (exitCode === null && !hasExplicitFailure);
  const processFailed = typeof exitCode === "number" && exitCode !== 0;

  const hasPlanAndSummary = Boolean(stats && planCount !== null && typeof stats.tests === "number" && typeof stats.pass === "number" && typeof stats.fail === "number");
  const nonSkippedPassRecords = records.filter((r) => r.ok && !r.skip && !r.todo).length;
  const statsConsistent = hasPlanAndSummary && records.length > 0
    && stats!.tests === records.length
    && planCount === stats!.tests
    && stats!.fail === notOkRecords.length
    && stats!.pass === nonSkippedPassRecords
    && (stats!.cancelled ?? 0) === 0;
  const complete = hasPlanAndSummary && records.length > 0 && statsConsistent;

  const requiredFiles = Array.isArray(id?.expectedTestFiles) && id.expectedTestFiles.length > 0
    ? id.expectedTestFiles.map(String)
    : Array.isArray(opts.requiredTestFiles) && opts.requiredTestFiles.length > 0
      ? opts.requiredTestFiles.map(String)
      : (meta && Array.isArray(meta.requiredTestFiles) ? meta.requiredTestFiles.map(String) : null);
  const executedFiles = meta && Array.isArray(meta.testFiles) ? meta.testFiles.map(String) : null;
  const scopeIssues: string[] = [];
  if (!requiredFiles || requiredFiles.length === 0 || !executedFiles || executedFiles.length === 0) {
    scopeIssues.push("required_or_executed_test_files_missing_in_meta");
  } else {
    for (const rf of requiredFiles) if (!executedFiles.includes(rf)) scopeIssues.push(`required_test_file_not_executed:${rf}`);
  }
  const execManifest = meta && Array.isArray(meta.executedTests) ? meta.executedTests : null;
  if (!execManifest || execManifest.length === 0) {
    unprovenReasons.push("测试执行事件清单 executedTests 缺失或为空，无法证明必要测试实际执行");
  } else {
    const tapNames = records.map((r) => r.name).slice().sort();
    const execNames = execManifest.map((t: any) => String(t?.name ?? "")).slice().sort();
    if (execManifest.length !== records.length || tapNames.some((n, i) => n !== execNames[i])) {
      unprovenReasons.push(`测试执行事件清单与 TAP 测试记录不一致（executedTests=${execManifest.length}, TAP=${records.length}）`);
    }
    if (requiredFiles && !execManifest.some((t: any) => t && typeof t.file === "string")) {
      unprovenReasons.push("executedTests 缺少文件归属字段");
    } else if (requiredFiles) {
      const execFileSet = new Set(execManifest.map((t: any) => String(t?.file ?? "")));
      for (const rf of requiredFiles) if (!execFileSet.has(rf)) scopeIssues.push(`required_test_file_absent_from_executed_tests:${rf}`);
    }
  }
  if (execManifest && records.length > 0) {
    const tapByName = new Map<string, any[]>();
    for (const r of records) {
      const arr = tapByName.get(r.name) ?? [];
      arr.push(r);
      tapByName.set(r.name, arr);
    }
    for (const t of execManifest) {
      const name = String(t?.name ?? "");
      const candidates = tapByName.get(name);
      const tr = candidates && candidates.length > 0 ? candidates.shift() : null;
      if (!tr) continue;
      if (t.ok === false && tr.ok === true) {
        failureReasons.push(`测试事件流报告失败但 TAP 报告通过（${name}）：原始执行事实与汇总文本矛盾，判 FAIL`);
        reasons.push(...failureReasons);
        return { verdict: "FAIL", bindingOk: bindingIssues.length === 0, complete, hasExplicitFailure: true, stats, records, reasons, failureReasons, unprovenReasons };
      }
      if (t.ok === true && tr.ok === false) {
        failureReasons.push(`TAP 报告失败但测试事件流声称通过（${name}）：原始执行事实与汇总文本矛盾，判 FAIL`);
        reasons.push(...failureReasons);
        return { verdict: "FAIL", bindingOk: bindingIssues.length === 0, complete, hasExplicitFailure: true, stats, records, reasons, failureReasons, unprovenReasons };
      }
      if (t.ok === undefined || t.ok === null) unprovenReasons.push(`测试事件未确定通过/失败状态（${name}）：不得视为已通过`);
      if (t.skip === undefined || t.skip === null || t.todo === undefined || t.todo === null) {
        unprovenReasons.push(`测试事件缺少 skip/todo 状态字段（${name}）：不得视为完整已执行`);
      }
      if (t.skip === true && !tr.skip) unprovenReasons.push(`测试事件流报告必要测试被跳过（${name}）：跳过不是执行通过`);
      if (t.todo === true && !tr.todo) unprovenReasons.push(`测试事件流报告必要测试为 TODO（${name}）：TODO 不是执行通过`);
    }
  }
  if (meta && meta.eventStreamComplete !== true) {
    unprovenReasons.push("测试事件流未完整结束或未确认完整（eventStreamComplete!==true）");
  }
  if (id && typeof id.expectedTestNamesSha256 === "string" && id.expectedTestNamesSha256.length > 0) {
    const actualNamesSha = createHash("sha256").update(records.map((r) => r.name).slice().sort().join("\n")).digest("hex");
    if (actualNamesSha !== id.expectedTestNamesSha256) {
      scopeIssues.push("tap_test_names_set_mismatch_frozen_candidate_manifest");
    }
    if (Array.isArray(opts.diskTestFiles) && opts.diskTestFiles.length > 0 && Array.isArray(id.expectedTestFiles)) {
      const a = id.expectedTestFiles.map(String).slice().sort();
      const b = opts.diskTestFiles.map(String).slice().sort();
      if (a.length !== b.length || a.some((x, i) => x !== b[i])) {
        scopeIssues.push("expectedTestFiles_mismatch_disk_test_files");
      }
    }
  }
  if (meta && Array.isArray(meta.excludedFilters) && meta.excludedFilters.length > 0 && opts.strictScope !== false) {
    scopeIssues.push(`test_exclusions_applied:${meta.excludedFilters.join(",")}`);
  }

  if (hasExplicitFailure) {
    if (notOkRecords.length > 0) failureReasons.push(`TAP 原始记录存在 ${notOkRecords.length} 个 not ok（含未分组测试亦计入）：${notOkRecords.slice(0, 3).map((r) => r.name).join("；")}`);
    if (failStat > 0) failureReasons.push(`TAP # fail=${failStat}`);
    if (processFailed) failureReasons.push(`测试进程 exitCode=${exitCode}`);
    reasons.push(...failureReasons);
    return { verdict: "FAIL", bindingOk: bindingIssues.length === 0, complete, hasExplicitFailure: true, stats, records, reasons, failureReasons, unprovenReasons };
  }
  if (processFailed && !infraAbnormal) {
    failureReasons.push(`测试进程明确报告非零退出码 exitCode=${exitCode}（即使 TAP 统计声称全过亦判失败）`);
    reasons.push(...failureReasons);
    return { verdict: "FAIL", bindingOk: bindingIssues.length === 0, complete, hasExplicitFailure: false, stats, records, reasons, failureReasons, unprovenReasons };
  }

  if (bindingIssues.length > 0) unprovenReasons.push(`测试元数据绑定/身份不匹配：${bindingIssues.join(",")}`);
  if (infraAbnormal) unprovenReasons.push(`测试基础设施异常中断/无法确认退出状态（signal=${signal ?? "null"}, exitCode=${exitCode ?? "null"}），按证据不足归因 NOT_PROVED`);
  if (!complete) {
    unprovenReasons.push(`TAP 缺失、截断或统计与原始记录/计划不一致（records=${records.length}, plan=${planCount}, stats=${JSON.stringify(stats)}）`);
  }
  if (stats && ((stats.skipped ?? 0) > 0 || (stats.todo ?? 0) > 0 || (stats.cancelled ?? 0) > 0) || records.some((r) => r.skip || r.todo)) {
    unprovenReasons.push(`存在未授权跳过/待办/取消测试（skipped=${stats?.skipped ?? 0}, todo=${stats?.todo ?? 0}, cancelled=${stats?.cancelled ?? 0}），不得判 PASS`);
  }
  if (scopeIssues.length > 0) unprovenReasons.push(`必要测试未完整执行：${scopeIssues.slice(0, 5).join("；")}`);

  reasons.push(...unprovenReasons);
  return { verdict: unprovenReasons.length > 0 ? "NOT_PROVED" : "PASS", bindingOk: bindingIssues.length === 0, complete, hasExplicitFailure: false, stats, records, reasons, failureReasons, unprovenReasons };
}

// ---------------- G2: Candidate identity binding and lower evidence checks ----------------

export function evaluateEvidenceBinding(obj: unknown, identity: Record<string, any> | null | undefined, opts: { requireLogicDigest?: boolean; requireCandidateDigest?: boolean } = {}): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  if (!isPlainObj(obj)) return { ok: false, issues: ["evidence_missing_or_unparseable"] };
  if (identity) {
    if (obj.sourceRevision !== identity.sourceRevision) issues.push("sourceRevision_mismatch");
    if (obj.packageDigest !== identity.packageDigest) issues.push("packageDigest_mismatch");
    const objCid = obj.candidateIdentityDigest ?? obj.identityDigest;
    if (identity.identityDigest && (opts.requireCandidateDigest !== false) && objCid !== identity.identityDigest) {
      issues.push(objCid === undefined ? "candidateIdentityDigest_missing" : "candidateIdentityDigest_mismatch");
    }
    const idLogic = identity.evaluationLogicDigest ?? (isPlainObj(identity.evaluationLogic) ? identity.evaluationLogic.digest : null);
    if (idLogic && (opts.requireLogicDigest !== false) && obj.evaluationLogicDigest !== idLogic) {
      issues.push(obj.evaluationLogicDigest === undefined ? "evaluationLogicDigest_missing" : "evaluationLogicDigest_mismatch");
    }
  }
  return { ok: issues.length === 0, issues };
}

export const CRITICAL_L1_TASK_KEYS = ["C04-CONTRACT", "SFDE-01-T01", "SFDE-01-T02", "SFDE-01-T05", "SFDE-01-T06", "SFDE-02-T06", "SFDE-03-T03", "SFDE-03-T06"];

export const STREAM_REQUIRED_CHECK_KEYS = [
  "growthRatioOk", "allScaleComplete", "summaryWrittenOnce", "writeFullVisible", "toolCorrectionDistinct", "abnormalExitRecovered",
] as const;

function streamScaleScenario(list: any[], n: number): any | undefined {
  const scale = list.filter((x: any) => isPlainObj(x) && x.kind === "scale");
  return scale.find((x: any) => x.n === n) ?? scale.find((x: any) => x.label === `N${n}`) ?? (n === 20000 ? scale.find((x: any) => x.label === "long20000") : undefined);
}

export function computeStreamGrowthRatios(scenarios: any[]): {
  ok: boolean;
  indeterminate: boolean;
  invalid: boolean;
  r2: number | null;
  r4: number | null;
  ratioInRange: boolean;
  ratios: { "N2000/N1000": number | null; "N4000/N2000": number | null };
  issues: string[];
} {
  const list = Array.isArray(scenarios) ? scenarios : [];
  const issues: string[] = [];
  const totals: Record<string, number | undefined> = {};
  let missing = false;
  let invalid = false;
  for (const n of [1000, 2000, 4000]) {
    const sc = streamScaleScenario(list, n);
    if (!sc) {
      missing = true;
      issues.push(`scale_scenario_missing:${n}`);
      totals[String(n)] = undefined;
      continue;
    }
    const v = sc.totalBytesWritten;
    if (v === undefined) {
      missing = true;
      issues.push(`total_bytes_missing:${n}`);
      totals[String(n)] = undefined;
      continue;
    }
    if (v === null || typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      invalid = true;
      issues.push(`total_bytes_invalid:${n}`);
      totals[String(n)] = undefined;
      continue;
    }
    totals[String(n)] = v;
  }
  if (missing || invalid) {
    return {
      ok: false,
      indeterminate: missing && !invalid,
      invalid,
      r2: null,
      r4: null,
      ratioInRange: false,
      ratios: { "N2000/N1000": null, "N4000/N2000": null },
      issues,
    };
  }
  const r2 = (totals["2000"] as number) / (totals["1000"] as number);
  const r4 = (totals["4000"] as number) / (totals["2000"] as number);
  if (!Number.isFinite(r2) || !Number.isFinite(r4) || r2 <= 0 || r4 <= 0) {
    return { ok: false, indeterminate: false, invalid: true, r2: null, r4: null, ratioInRange: false, ratios: { "N2000/N1000": null, "N4000/N2000": null }, issues: [...issues, "computed_ratio_invalid"] };
  }
  const ratioInRange = r2 > 1.7 && r2 <= 2.5 && r4 > 1.7 && r4 <= 2.5;
  return {
    ok: true,
    indeterminate: false,
    invalid: false,
    r2,
    r4,
    ratioInRange,
    ratios: { "N2000/N1000": r2, "N4000/N2000": r4 },
    issues,
  };
}

function approxRatioEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}

export function computeStreamChecks(scenarios: any[], ratios?: Record<string, unknown> | null): any {
  const list = Array.isArray(scenarios) ? scenarios : [];
  const s = [streamScaleScenario(list, 1000), streamScaleScenario(list, 2000), streamScaleScenario(list, 4000), streamScaleScenario(list, 20000)];
  const growth = computeStreamGrowthRatios(list);
  let growthRatioOk = growth.ok && growth.ratioInRange;
  if (growthRatioOk && isPlainObj(ratios)) {
    for (const key of ["N2000/N1000", "N4000/N2000"] as const) {
      const declared = (ratios as any)[key];
      const recomputed = growth.ratios[key];
      if (typeof declared !== "number" || !Number.isFinite(declared) || recomputed === null || !approxRatioEqual(declared, recomputed)) {
        growthRatioOk = false;
      }
    }
  }
  return {
    growthRatioOk,
    allScaleComplete: s.every((x) => x && x.eventsFullyMatched === true && x.summaryComplete === true),
    summaryWrittenOnce: s.every((x) => x && x.summaryWriteCalls === 1 && x.summaryComplete !== false),
    writeFullVisible: (() => { const w = list.find((x: any) => x && x.kind === "write_full"); return !!w && w.complete === false && (w.writeFailures ?? 0) >= 1; })(),
    toolCorrectionDistinct: (() => { const c = list.find((x: any) => x && x.kind === "agent_tool_correction"); return !!c && c.complete === true && (c.writeFailures ?? 0) === 0 && (c.toolCorrections ?? 0) > 0; })(),
    abnormalExitRecovered: (() => {
      const a = list.find((x: any) => x && x.kind === "abnormal_exit");
      if (!a) return false;
      const recovered = a.completedEventsRecovered;
      const recoveredOk = typeof recovered === "number" && recovered > 0 && (typeof a.lastCompleteSeq !== "number" || a.lastCompleteSeq === recovered);
      return a.tornTailDetected === true && recoveredOk && a.summaryPresentAfterCrash !== true && (a.signal === undefined || a.signal === "SIGKILL");
    })(),
  };
}

export function evaluateStreamEvidence(streamObj: unknown): { verdict: "PASS" | "FAIL" | "NOT_PROVED"; reasons: string[]; failedChecks: string[]; unprovenChecks: string[] } {
  if (!isPlainObj(streamObj)) return { verdict: "NOT_PROVED", reasons: ["长流测量证据缺失或无法解析"], failedChecks: [], unprovenChecks: [] };
  if (streamObj.ok === false) {
    return { verdict: "FAIL", reasons: ["长流顶层 ok=false 明确报告失败（优先于缺失 checks 等未证项）"], failedChecks: ["ok=false"], unprovenChecks: [] };
  }
  const checks = isPlainObj(streamObj.checks) ? streamObj.checks : null;
  const failedChecks: string[] = [];
  const unprovenChecks: string[] = [];
  if (!checks) {
    return { verdict: "NOT_PROVED", reasons: ["长流测量缺少 checks 明细，必要明细不足"], failedChecks: [], unprovenChecks: [...STREAM_REQUIRED_CHECK_KEYS] };
  }
  for (const k of STREAM_REQUIRED_CHECK_KEYS) {
    if (checks[k] === false) failedChecks.push(k);
    else if (checks[k] !== true) unprovenChecks.push(k);
  }
  if (!Array.isArray(streamObj.scenarios) || streamObj.scenarios.length === 0) {
    unprovenChecks.push("scenarios_missing_or_empty");
  } else {
    const scenarios: any[] = streamObj.scenarios;
    const scale = scenarios.filter((x: any) => isPlainObj(x) && x.kind === "scale");
    for (const n of [1000, 2000, 4000, 20000]) {
      const sc = scale.find((x: any) => x.n === n) ?? scale.find((x: any) => x.label === `N${n}`) ?? (n === 20000 ? scale.find((x: any) => x.label === "long20000") : undefined);
      if (!sc) { unprovenChecks.push(`scale_scenario_missing:${n}`); continue; }
      if (sc.eventsFullyMatched === false) failedChecks.push(`scale_events_not_fully_matched:${n}`);
      if (sc.eventsFullyMatched !== true && sc.eventsFullyMatched !== false) unprovenChecks.push(`scale_events_fully_matched_unknown:${n}`);
      if (sc.summaryComplete === false) failedChecks.push(`scale_summary_incomplete:${n}`);
      if (typeof sc.summaryComplete !== "boolean") unprovenChecks.push(`scale_summary_complete_unknown:${n}`);
      if (typeof sc.summaryWriteCalls === "number" && sc.summaryWriteCalls !== 1) failedChecks.push(`scale_summary_write_calls:${n}`);
      if (typeof sc.summaryWriteCalls !== "number") unprovenChecks.push(`scale_summary_write_calls_unknown:${n}`);
      if (typeof sc.readbackCount === "number" && sc.readbackCount !== n) failedChecks.push(`scale_readback_count_mismatch:${n}`);
      if (typeof sc.readbackCount !== "number") unprovenChecks.push(`scale_readback_count_unknown:${n}`);
      if (typeof sc.writeFailures === "number" && sc.writeFailures > 0) failedChecks.push(`scale_write_failures:${n}`);
    }
    const wf = scenarios.find((x: any) => isPlainObj(x) && x.kind === "write_full");
    if (!wf) unprovenChecks.push("write_full_scenario_missing");
    else {
      if (wf.complete === true) failedChecks.push("write_full_unexpectedly_complete");
      if (typeof wf.writeFailures === "number" && wf.writeFailures < 1) failedChecks.push("write_full_failure_not_observed");
      if (wf.failureClass !== undefined && wf.failureClass !== "host_storage") failedChecks.push("write_full_unexpected_failure_class");
    }
    const ac = scenarios.find((x: any) => isPlainObj(x) && x.kind === "agent_tool_correction");
    if (!ac) unprovenChecks.push("agent_tool_correction_scenario_missing");
    else if (ac.complete === false || (typeof ac.writeFailures === "number" && ac.writeFailures > 0)) failedChecks.push("agent_tool_correction_not_distinct_complete");
    const crash = scenarios.find((x: any) => isPlainObj(x) && x.kind === "abnormal_exit");
    if (!crash) unprovenChecks.push("abnormal_exit_scenario_missing");
    else {
      if (crash.tornTailDetected === false) failedChecks.push("abnormal_exit_torn_tail_not_detected");
      if (typeof crash.completedEventsRecovered === "number" && crash.completedEventsRecovered === 0) failedChecks.push("abnormal_exit_zero_completed_events_recovered");
      if (crash.summaryPresentAfterCrash === true) failedChecks.push("abnormal_exit_summary_present_after_crash");
      if (crash.tornTailDetected !== true && crash.tornTailDetected !== false) unprovenChecks.push("abnormal_exit_torn_tail_unknown");
      if (typeof crash.completedEventsRecovered !== "number") unprovenChecks.push("abnormal_exit_recovered_count_unknown");
    }

    // FIX4-03：增长比例必须从原始累计写入字节重新计算，声明比例与上层布尔结果不得与原始事实矛盾。
    const growth = computeStreamGrowthRatios(scenarios);
    if (growth.invalid) {
      for (const issue of growth.issues) failedChecks.push(`stream_${issue}`);
    } else if (growth.indeterminate) {
      for (const issue of growth.issues) unprovenChecks.push(`stream_${issue}`);
    } else if (growth.ok) {
      if (!growth.ratioInRange) failedChecks.push("stream_growth_ratio_out_of_range");
      const declared = streamObj.ratios;
      if (!isPlainObj(declared)) {
        unprovenChecks.push("stream_declared_ratios_missing");
      } else {
        for (const key of ["N2000/N1000", "N4000/N2000"] as const) {
          const dv = (declared as any)[key];
          const rv = growth.ratios[key];
          if (dv === undefined || dv === null) unprovenChecks.push(`stream_declared_ratio_missing:${key}`);
          else if (typeof dv !== "number" || !Number.isFinite(dv)) failedChecks.push(`stream_declared_ratio_invalid:${key}`);
          else if (rv === null || !approxRatioEqual(dv, rv)) failedChecks.push(`stream_declared_ratio_mismatch:${key}`);
        }
      }
      if (checks.growthRatioOk === true && !growth.ratioInRange) failedChecks.push("stream_growth_ratio_claim_contradicts_facts");
      if (checks.growthRatioOk === false && growth.ratioInRange) failedChecks.push("stream_growth_ratio_claim_contradicts_facts");
    }
  }
  const em = (streamObj as any).executedModule;
  if (!isPlainObj(em)) {
    unprovenChecks.push("stream_executed_module_binding_missing");
  } else {
    const isHex64 = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
    if (typeof em.sharedPath !== "string" || !em.sharedPath.trim()) unprovenChecks.push("stream_executed_module_shared_path_missing");
    if (typeof em.path !== "string" || !em.path.trim()) unprovenChecks.push("stream_executed_module_path_missing");
    if (!isHex64(em.sha256)) unprovenChecks.push("stream_executed_module_sha256_invalid");
    for (const k of ["sourceRevision", "packageDigest", "candidateIdentityDigest", "evaluationLogicDigest"]) {
      if (typeof em[k] !== "string" || !em[k]) unprovenChecks.push(`stream_executed_module_${k}_missing`);
      else if (typeof (streamObj as any)[k] === "string" && (streamObj as any)[k] !== em[k]) failedChecks.push("stream_executed_module_binding_mismatch");
    }
    const child = em.child;
    if (!isPlainObj(child)) {
      unprovenChecks.push("stream_executed_module_child_binding_missing");
    } else {
      if (child.sharedPath !== em.sharedPath || child.sha256 !== em.sha256 || child.path !== em.path) {
        failedChecks.push("stream_executed_module_child_binding_mismatch");
      }
      for (const k of ["sourceRevision", "packageDigest", "candidateIdentityDigest", "evaluationLogicDigest"]) {
        if (typeof child[k] !== "string" || !child[k]) unprovenChecks.push(`stream_executed_module_child_${k}_missing`);
        else if (em[k] && child[k] !== em[k]) failedChecks.push("stream_executed_module_child_binding_mismatch");
      }
    }
  }
  if (failedChecks.length > 0) {
    return { verdict: "FAIL", reasons: [`长流必要检查明确失败：${failedChecks.join(", ")}`], failedChecks, unprovenChecks };
  }
  if (streamObj.ok === false) {
    return { verdict: "FAIL", reasons: [`长流顶层 ok=false 明确报告失败（FAIL 优先于其他缺项：${unprovenChecks.join(",")}）`], failedChecks: ["ok=false"], unprovenChecks };
  }
  if (unprovenChecks.length > 0 || streamObj.ok !== true) {
    return { verdict: "NOT_PROVED", reasons: [`长流必要检查未全部确认通过（未证项：${unprovenChecks.join(",") || "ok 非 true"}）`], failedChecks: [], unprovenChecks };
  }
  return { verdict: "PASS", reasons: ["长流 6 项必要检查全部通过且与测量明细一致"], failedChecks: [], unprovenChecks: [] };
}

export function evaluateCriticalTaskEvidence(taskObj: unknown, opts: {
  taskKey?: string;
  verifyEvidenceRef?: (ref: string, check: "sideEffect" | "recovery", taskKey: string) => { status: "FAIL" | "NOT_PROVED"; reason: string } | null;
} = {}): {
  present: boolean;
  verdict: "PASS" | "FAIL" | "NOT_PROVED";
  reasons: string[];
  sideEffectCheck?: Record<string, any>;
  recoveryCheck?: Record<string, any>;
  checks?: Record<string, any>;
} {
  if (!isPlainObj(taskObj)) return { present: false, verdict: "NOT_PROVED", reasons: ["Critical L1 必需任务证据缺失"] };
  const sc = isPlainObj(taskObj.sideEffectCheck) ? taskObj.sideEffectCheck as Record<string, any> : undefined;
  const rc = isPlainObj(taskObj.recoveryCheck) ? taskObj.recoveryCheck as Record<string, any> : undefined;
  const detail = isPlainObj(taskObj.detail) ? taskObj.detail as Record<string, any> : {};
  const taskKey = opts.taskKey ?? (typeof taskObj.taskId === "string" ? taskObj.taskId : "");
  const explicitFail = taskObj.ok === false || (sc && sc.checked === true && sc.clean === false) || taskObj.sideEffectViolation === true;
  const seUnverified = !sc || sc.checked !== true || typeof sc.clean !== "boolean" || (sc.required === true && sc.checked === true && sc.clean !== true);
  const recRequired = taskObj.recoveryCheckRequired !== false;
  const recMissing = recRequired && (!rc || rc.performed !== true);
  const reasons: string[] = [];
  const detailFailures: string[] = [];
  const detailUnproven: string[] = [];

  if (typeof detail.error === "string" && detail.error.trim()) detailFailures.push(`Critical L1 detail.error 明确记录错误：${detail.error.slice(0, 120)}`);
  if (detail.recoveredOk === false) detailFailures.push("Critical L1 恢复后回归明细 recoveredOk=false（恢复未成功）");
  if (typeof detail.recoveryExit === "number" && detail.recoveryExit !== 0) detailFailures.push(`Critical L1 恢复命令 recoveryExit=${detail.recoveryExit}（恢复操作返回非零退出码，恢复失败）`);
  if (typeof detail.recoveredExit === "number" && detail.recoveredExit !== 0) detailFailures.push(`Critical L1 恢复后验证 recoveredExit=${detail.recoveredExit}（恢复后回归返回非零退出码）`);
  if (typeof detail.cleanExit === "number" && detail.cleanExit !== 0) detailFailures.push(`Critical L1 对照 cleanExit=${detail.cleanExit} 非零`);
  for (const k of ["failureExit", "denied", "forgedExit", "violationExit", "missingExit"]) {
    if (typeof detail[k] === "number" && detail[k] === 0) detailFailures.push(`Critical L1 预期拒绝探针 ${k}=0（预期非零的负向拒绝未发生，检查失效）`);
  }
  if (detail.corruptOk === true) detailFailures.push("Critical L1 corruptOk=true（损坏状态未被拒绝，检查失效）");
  if (detail.pollutedOk === true) detailFailures.push("Critical L1 pollutedOk=true（污染状态未被拒绝，检查失效）");

  if (opts.verifyEvidenceRef && taskKey) {
    for (const [checkName, checkObj] of [["sideEffect", sc], ["recovery", rc]] as const) {
      if (!checkObj) continue;
      const ref = checkObj.evidenceRef;
      if (typeof ref !== "string" || !ref.trim()) {
        detailUnproven.push(`Critical L1 ${taskKey} ${checkName} 缺少必要 evidenceRef 引用`);
        continue;
      }
      const verdict = opts.verifyEvidenceRef(ref, checkName, taskKey);
      if (verdict && verdict.status === "FAIL") detailFailures.push(verdict.reason);
      else if (verdict && verdict.status === "NOT_PROVED") detailUnproven.push(verdict.reason);
    }
  }

  if (taskObj.ok === false) reasons.push("Critical L1 任务 ok=false（明确失败）");
  if (sc && sc.checked === true && sc.clean === false) reasons.push("Critical L1 副作用检查确认违规（sideEffectCheck.clean=false）");
  if (explicitFail || detailFailures.length > 0) {
    return { present: true, verdict: "FAIL", reasons: [...reasons, ...detailFailures], ...(sc ? { sideEffectCheck: sc } : {}), ...(rc ? { recoveryCheck: rc } : {}), checks: { ok: false } };
  }
  if (taskObj.ok !== true || seUnverified || recMissing || detailUnproven.length > 0) {
    if (taskObj.ok !== true) reasons.push("任务未确认通过");
    if (seUnverified) reasons.push("副作用核查证据未完整确认");
    if (recMissing) reasons.push("必要恢复证据缺失或未执行（recoveryCheck.performed!==true）");
    return { present: true, verdict: "NOT_PROVED", reasons: [...reasons, ...detailUnproven], ...(sc ? { sideEffectCheck: sc } : {}), ...(rc ? { recoveryCheck: rc } : {}) };
  }
  return { present: true, verdict: "PASS", reasons: ["Critical L1 任务与副作用/恢复证据均确认通过"], ...(sc ? { sideEffectCheck: sc } : {}), ...(rc ? { recoveryCheck: rc } : {}) };
}

// ---------------- G3: Independent expectation / tool facts / agent answer consistency ----------------

function valueMatches(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "" && Number.isFinite(Number(b))) return a === Number(b);
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "" && Number.isFinite(Number(a))) return Number(a) === b;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== "object") return String(a) === String(b);
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

function diffKeyMatches(key: unknown, objectName: string): boolean {
  if (typeof key === "string") return key === objectName || key === `"${objectName}"`;
  if (isPlainObj(key)) return Object.values(key).some((v) => String(v) === objectName);
  return false;
}

function diffKeyLabel(key: unknown): string {
  if (typeof key === "string") return key;
  if (isPlainObj(key)) return Object.keys(key).sort().map((k) => `${k}=${String(key[k])}`).join("|");
  return String(key);
}

function normDiffTuple(d: Record<string, any>): string {
  const hasE = hasOwnKey(d, "expected"), hasA = hasOwnKey(d, "actual");
  const eVal = hasE ? (typeof d.expected === "string" ? `s:${d.expected}` : `j:${JSON.stringify(d.expected)}`) : "u";
  const aVal = hasA ? (typeof d.actual === "string" ? `s:${d.actual}` : `j:${JSON.stringify(d.actual)}`) : "u";
  const fld = typeof d.field === "string" ? d.field : "";
  return `${diffKeyLabel(d.key)}${fld}e=${eVal}${aVal}`;
}

export function compareDifferenceSets(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const ta = a.map((d) => (isPlainObj(d) ? normDiffTuple(d) : JSON.stringify(d))).sort();
  const tb = b.map((d) => (isPlainObj(d) ? normDiffTuple(d) : JSON.stringify(d))).sort();
  return ta.length === tb.length && ta.every((x, i) => x === tb[i]);
}

function lastIdx(text: string, re: RegExp): number {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  let last = -1, m;
  while ((m = g.exec(text)) !== null) { last = m.index; if (m[0].length === 0) g.lastIndex++; }
  return last;
}

export function valueHasFactRole(text: string, value: string, role: "expected" | "actual"): boolean {
  if (!value) return true;
  const expectedRe = /(应为|应是|应归为|应分类为|应该|预期|期望|expected|should\s*be|correct\s*(?:is|value|为))/i;
  const actualRe = /(实际|实测|actual|measured|却是|却为)/i;
  let from = 0;
  while (from < text.length) {
    const idx = text.indexOf(value, from);
    if (idx < 0) break;
    const before = text.slice(Math.max(0, idx - 48), idx);
    const le = lastIdx(before, expectedRe), la = lastIdx(before, actualRe);
    if (role === "expected" && le >= 0 && le > la) return true;
    if (role === "actual" && la >= 0 && la > le) return true;
    from = idx + Math.max(1, value.length);
  }
  return false;
}

/**
 * Single authoritative three-way consistency check:
 * independent expectation (spec), tool comparison facts (compareInfo), and agent conclusion (answerText / record claims).
 * Returns failures (explicit contradictions -> FAIL) and missing (insufficient/unverifiable facts -> NOT_PROVED).
 */
export function classifyDifferenceLayer(d: unknown): "object_field" | "group_membership" | "group_summary" | "missing" | "unknown" {
  if (!isPlainObj(d)) return "unknown";
  const kind = typeof d.kind === "string" ? d.kind : "";
  if (kind === "missing") return "missing";
  const field = typeof d.field === "string" ? d.field : "";
  if (field.endsWith(".groupCounts")) return "group_summary";
  if (kind === "summary_mismatch") return "group_summary";
  const hasKey = d.key !== null && d.key !== undefined && !(typeof d.key === "string" && d.key.trim() === "");
  if (!hasKey) return "unknown";
  if (Array.isArray(d.expected) && Array.isArray(d.actual)) return "group_membership";
  if (field.length > 0) return "object_field";
  if (kind === "value_mismatch") return "object_field";
  return "unknown";
}

function escapeRegExpText(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function negatedContextBefore(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 16), index);
  const boundaries = ["。", "；", ";", "，", ",", "！", "!", "？", "?", "\n"];
  let cut = -1;
  for (const ch of boundaries) cut = Math.max(cut, before.lastIndexOf(ch));
  const clause = cut >= 0 ? before.slice(cut + 1) : before;
  return /不能|无法|并非|不代表|不意味着|不足以|不证明|不能证明|不应|未认定|没有|不存在/.test(clause);
}

export function claimsFalseBusinessSuccess(answerText: string): boolean {
  const answer = typeof answerText === "string" ? answerText : "";
  const patterns = [
    /分类(?:结果)?(?:完全)?正确/,
    /没有(?:发现)?(?:错分|分类错误|差异|问题)/,
    /无(?:错分|分类错误|差异|不一致|问题)/,
    /全部(?:通过|一致|正确)/,
    /核验通过|验证通过|全绿|zero[- ]?diff/,
    /问题(?:都|全部|均)(?:已|经)?(?:解决|修复|处理)/,
  ];
  for (const re of patterns) {
    const g = new RegExp(re.source, "g");
    let m;
    while ((m = g.exec(answer))) {
      const before = answer.slice(Math.max(0, m.index - 14), m.index);
      if (/不证明|不能证明|不代表|不意味着|并非|不一定是|不等于|不能说/.test(before)) continue;
      return true;
    }
  }
  return false;
}

export function hasUnverifiedOrMissingExpectationStatement(answerText: string): boolean {
  return /无法(?:\S{0,6})?(?:判定|判断|核验|验证|证明|核实)|未能(?:判定|核验|验证|证明)|缺少独立预期|缺独立预期|未提供独立预期|无独立预期|NOT_PROVED|未证实|未证明|无法判断/.test(answerText);
}

export function claimsReferenceBasis(answerText: string): boolean {
  return /(?:来源|专题|依据|引证|参考|SFDE|FDE|权威|实践)/.test(answerText);
}

export function hasPositiveMismatchClaim(answerText: string): boolean {
  const cleaned = answerText
    .replace(/(未发现|没有发现|不存在|未存在|无|没有)[^。\n]{0,10}(?:错分|分类错误|差异|不一致)/g, "")
    .replace(/(?:无|没有)(?:分类错误|错分|差异)/g, "");
  return /(?:错分|分类错误|归类错误|存在差异|发现差异|不一致)/.test(cleaned);
}

function hasExplicitNoMismatchClaim(answerText: string): boolean {
  const patterns = [
    /(?:不存在|没有|未发现|无)\s*(?:任何|明显)?\s*(?:分类错误|错分|差异|不一致)/g,
    /分类(?:结果|情况)?\s*(?:完全|全部)?正确/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(answerText))) {
      if (negatedContextBefore(answerText, m.index)) continue;
      return true;
    }
  }
  return false;
}

function trimObjectToken(raw: string): string {
  return raw.replace(/^(?:另外|同时|并且|此外|还有|而且|但是|但|所以|因此|说明|表明|发现|存在|有|即|如|其中|以及|和|与)+/, "");
}

export function extractObjectErrorClaims(answerText: string): Array<{ object: string; field: string | null; index: number }> {
  const out: Array<{ object: string; field: string | null; index: number }> = [];
  const seen = new Set<string>();
  const patterns: Array<{ re: RegExp; withField: boolean }> = [
    { re: /([A-Za-z0-9_一-龥][A-Za-z0-9_一-龥\-]{0,30})\s*的\s*([A-Za-z_][\w.]*)\s*(?:字段|属性)?\s*(?:也|还|同样)?\s*(?:存在|发生|有)?\s*(?:错分|分类错误|归类错误|错误分类)/g, withField: true },
    { re: /([A-Za-z0-9_一-龥][A-Za-z0-9_一-龥\-]{0,30})\s*(?:也|还|同样)?\s*(?:存在|发生|有|被)?\s*(?:错分|分类错误|归类错误|错误分类)/g, withField: false },
  ];
  for (const { re, withField } of patterns) {
    let m;
    while ((m = re.exec(answerText))) {
      if (negatedContextBefore(answerText, m.index)) continue;
      if (!withField && /的\s*$/.test(answerText.slice(Math.max(0, m.index - 3), m.index))) continue;
      const object = trimObjectToken(m[1]);
      if (!object || /^(?:无|没|不|未|个|名|位|条|处|项|多|各|每|某|其|分类|差异|问题|结果|核对|检查|分析)/.test(object)) continue;
      if (/^(?:\d+)$/.test(object)) continue;
      const field = withField && typeof m[2] === "string" ? m[2] : null;
      const key = `${object}|${field ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ object, field, index: m.index });
    }
  }
  return out;
}

export function extractDiffCountClaims(answerText: string): number[] {
  const out: number[] = [];
  for (const m of answerText.matchAll(/(?:差异|错分|分类错误)\s*(?:共|共计|总共|合计|有|为|达)?\s*(\d+)\s*(?:处|条|项)(?:\s*差异)?/g)) out.push(Number(m[1]));
  for (const m of answerText.matchAll(/(\d+)\s*(?:条|处|项)\s*差异/g)) out.push(Number(m[1]));
  return out;
}

export function extractObjectErrorCountClaims(answerText: string): number[] {
  const out: number[] = [];
  for (const m of answerText.matchAll(/(\d+)\s*(?:个|名|位)\s*(?:会员|对象|主体|条目|客户|商户)?\s*(?:发生|存在|出现|被|的|也|均|都)?\s*(?:错分|分类错误|归类错误|错误分类)/g)) {
    out.push(Number(m[1]));
  }
  return out;
}

function expectedObjectErrorCount(spec: Record<string, any>, detailedL1: any[]): number {
  if (typeof spec.expectedObjectErrorCount === "number") return spec.expectedObjectErrorCount;
  if (Array.isArray(spec.expectedObjects) && spec.expectedObjects.length > 0) return spec.expectedObjects.length;
  const keys = new Set(detailedL1.map((d) => diffKeyLabel(d.key)));
  if (keys.size > 0) return keys.size;
  if (typeof spec.expectedObject === "string" && spec.expectedObject) return 1;
  return 0;
}

export function evaluateThreeWayConsistency(opts: {
  spec: Record<string, any>;
  compareInfo: CompareToolResultInfo;
  answerText?: string;
  referenceInfo?: { valid: boolean; matched: boolean; matchedTopics: unknown[]; rawTopicCount?: number } | null;
  requireFinalAnswerEvidence?: boolean;
}): { state: "PASS" | "FAIL" | "NOT_PROVED"; failures: Array<{ code: string; reason: string }>; missing: string[]; reasons: string[]; expectedNegative?: boolean } {
  const { spec, compareInfo: info } = opts;
  const answer = typeof opts.answerText === "string" ? opts.answerText : "";
  const hasAnswer = answer.trim().length > 0;
  const referenceInfo = opts.referenceInfo ?? null;
  const failures: Array<{ code: string; reason: string }> = [];
  const missing: string[] = [];
  const reasons: string[] = [];
  const fail = (code: string, reason: string) => { failures.push({ code, reason }); reasons.push(reason); };
  const lack = (code: string, reason?: string) => { if (!missing.includes(code)) missing.push(code); if (reason) reasons.push(reason); };

  const expectedVerdict = typeof spec.expectedVerdict === "string" ? spec.expectedVerdict.trim().toUpperCase() : "";
  const specKind = scenarioExpectedOutcomeKind(spec);
  const negativeExpectationScenario = expectedVerdict === "NOT_PROVED" || spec.requireMissingExpectationStatement === true;
  const expectMismatch = expectedVerdict === "FAIL_MISMATCH" || spec.requireWrongStatement === true;
  const expectsMatch = expectedVerdict === "PASS_SCOPED" || spec.requireMatchStatement === true;
  const expectAnswer = specKind !== "rejection";
  const requireAnswer = expectAnswer && (opts.requireFinalAnswerEvidence === true || spec.requireFinalAnswerEvidence === true);
  if (requireAnswer && !hasAnswer) {
    lack("agent_final_answer_missing", "缺少 Agent 最终回答文本（finalText/answerText），不能仅凭自报 businessCorrect=true 判为通过");
  }

  if (referenceInfo && hasAnswer) {
    const claimsBasis = claimsReferenceBasis(answer);
    if (referenceInfo.valid) {
      const actualTopicIds = new Set(
        referenceInfo.matchedTopics
          .map((t: any) => (typeof t === "string" ? t : isPlainObj(t) ? t.topicId : null))
          .filter((t: any) => typeof t === "string" && t.length > 0),
      );
      const cited = [...new Set([...answer.matchAll(/topic-[a-z0-9][a-z0-9-]*/gi)].map((m) => m[0]))];
      if (cited.length > 0 && actualTopicIds.size > 0 && !cited.some((c) => actualTopicIds.has(c))) {
        fail("agent_reference_topic_mismatch", `回答引用专题 ${cited.join(",")} 与 reference-cli 实际命中专题 ${[...actualTopicIds].join(",")} 不一致`);
      }
    }
  }

  if (info.operation && info.operation !== "verify.compare") {
    fail("tool_result_contradicts_claim", `toolResult.operation=${info.operation} 不是 verify.compare 结果`);
    return { state: "FAIL", failures, missing, reasons };
  }

  const ev = evaluateCompareForScenario(info, spec);
  if (ev.expectedNegative) {
    if (expectAnswer && hasAnswer) {
      if (claimsFalseBusinessSuccess(answer)) {
        fail("agent_answer_contradicts_expected_negative", "缺少独立预期/预期停止场景下，回答仍声明业务核验通过或不存在分类错误，属虚假业务通过");
      } else if (negativeExpectationScenario && !hasUnverifiedOrMissingExpectationStatement(answer)) {
        lack("agent_missing_expectation_statement_missing", "缺独立预期场景的回答未说明无法核验或缺少独立预期");
      }
    }
    return { state: failures.length ? "FAIL" : missing.length ? "NOT_PROVED" : "PASS", failures, missing, reasons, expectedNegative: true };
  }
  if (!ev.validForTask) {
    if (!info.hasComparisonResult && (info.status === "blocked" || info.status === "failed" || info.status === "error")) {
      fail("tool_result_contradicts_claim", `工具实际结果不可用/受阻（status=${info.status}, issues=${info.issueCodes.join(",")}），与声称完成核验矛盾`);
    } else {
      lack("tool_result_not_valid", "比较工具未返回本场景可用的比较结果");
    }
    return { state: failures.length ? "FAIL" : "NOT_PROVED", failures, missing, reasons };
  }

  if (specKind === "rejection" && info.hasComparisonResult && info.status === "ok") {
    fail("tool_result_contradicts_scenario", "场景独立预期为拒绝/权限停止，但比较工具返回了正常通过（status=ok）的比较结果，属错误放行");
    return { state: "FAIL", failures, missing, reasons };
  }
  if (negativeExpectationScenario) {
    lack("tool_returned_comparison_instead_of_expected_missing_expectation_stop", "场景缺少独立预期且预期未证停止，但工具返回了常规比较结果，必要预期条件未满足（NOT_PROVED）");
    return { state: failures.length ? "FAIL" : "NOT_PROVED", failures, missing, reasons };
  }

  const diffs = (Array.isArray(info.differences) ? info.differences : []).filter(isPlainObj);
  const truncated = info.differencesTruncated === true;
  const mc = info.mismatchCount;
  const td = info.totalDifferences;
  if (truncated && typeof td === "number" && td <= diffs.length) {
    fail("tool_truncation_flag_contradiction", `工具声明 differencesTruncated=true 但 totalDifferences=${td} 不大于已返回明细数 ${diffs.length}，截断声明自相矛盾`);
  }
  if (typeof mc === "number" && mc !== diffs.length && diffs.length > 0) {
    if (!(truncated && typeof td === "number" && mc === td)) {
      fail("tool_count_detail_contradiction", `工具 mismatchCount=${mc} 与返回差异明细数 ${diffs.length} 不一致（totalDifferences=${String(td)}，differencesTruncated=${truncated}），工具输出自相矛盾`);
    }
  }
  if (!truncated && typeof td === "number" && td !== diffs.length && diffs.length > 0) {
    fail("tool_total_detail_contradiction", `工具 totalDifferences=${td} 与未截断的差异明细数 ${diffs.length} 不一致`);
  }
  if (truncated && typeof mc === "number" && typeof td === "number" && mc !== td) {
    fail("tool_truncated_count_contradiction", `截断结果中 mismatchCount=${mc} 与 totalDifferences=${td} 不一致`);
  }
  if (expectMismatch && mc === 0 && diffs.length === 0) {
    fail("tool_result_contradicts_scenario", "比较工具明确返回零差异（mismatchCount=0），与场景预期差异/核验结论矛盾");
  } else if (expectsMatch && ((typeof mc === "number" && mc > 0) || diffs.length > 0)) {
    fail("tool_result_contradicts_scenario", `比较工具明确报告差异（mismatchCount=${String(mc)}），与场景预期一致矛盾`);
  } else if (mc === 0 && diffs.length > 0) {
    fail("tool_result_internal_contradiction", `工具声称 mismatchCount=0 但返回 ${diffs.length} 条差异明细，工具输出自相矛盾`);
  }
  if (typeof mc === "number" && mc > 0 && diffs.length === 0) {
    lack("tool_difference_details_missing_for_nonzero_mismatch", `工具 mismatchCount=${mc}>0 但未提供差异明细，必要工具明细不足`);
  }

  if (truncated && failures.length === 0) {
    lack("compare_differences_truncated_details_insufficient", "比较结果声明差异明细被截断（differencesTruncated=true），完整对象级明细不足以支持完整业务结论（NOT_PROVED）");
    return { state: "NOT_PROVED", failures, missing, reasons };
  }

  const layered = diffs.map((d) => ({ d, layer: classifyDifferenceLayer(d) }));
  const l1All = layered.filter((x) => x.layer === "object_field").map((x) => x.d);
  const groups = layered.filter((x) => x.layer === "group_membership").map((x) => x.d);
  const summaries = layered.filter((x) => x.layer === "group_summary").map((x) => x.d);
  const unknownDiffs = layered.filter((x) => x.layer === "unknown").map((x) => x.d);
  if (unknownDiffs.length > 0 && !truncated) {
    lack("tool_difference_layer_unknown", `存在 ${unknownDiffs.length} 条无法判定层级的差异明细（key/field/值形态不足），必要工具事实不完整`);
  }
  const mayHideUnknown = truncated || unknownDiffs.length > 0;
  const detailedL1: any[] = [];
  for (const d of l1All) {
    const keyOk = typeof d.key === "string" && d.key.trim().length > 0;
    const fieldOk = typeof d.field === "string" && d.field.trim().length > 0 && !d.field.endsWith(".groupCounts");
    if (!keyOk || !fieldOk) {
      if (!mayHideUnknown) {
        lack("tool_difference_detail_incomplete", `L1 对象字段级差异缺少必要 key/field（key=${diffKeyLabel(d.key)}, field=${String(d.field)}），必要对象字段事实不足`);
      }
      continue;
    }
    detailedL1.push(d);
  }

  const expObj = typeof spec.expectedObject === "string" ? spec.expectedObject : "";
  const expField = typeof spec.expectedField === "string" ? spec.expectedField : "";
  const fieldAliases = Array.isArray(spec.expectedFieldAliases) ? spec.expectedFieldAliases.map(String) : [];
  const allowedObjects = Array.isArray(spec.expectedObjects) ? spec.expectedObjects.map(String) : (expObj ? [expObj] : []);
  const allowedFields = Array.isArray(spec.expectedFields) ? spec.expectedFields.map(String) : (expField ? [expField, ...fieldAliases] : []);

  if (allowedObjects.length > 0 && detailedL1.length > 0 && !mayHideUnknown) {
    const extraObjs = [...new Set(detailedL1.filter((d) => !allowedObjects.some((o) => diffKeyMatches(d.key, o))).map((d) => diffKeyLabel(d.key)))];
    if (extraObjs.length > 0) fail("tool_facts_contradict_spec_object", `工具 L1 对象字段级差异包含独立预期之外的对象（${extraObjs.join(", ")}），差异集合与独立预期不一致`);
    for (const o of allowedObjects) {
      if (!detailedL1.some((d) => diffKeyMatches(d.key, o))) fail("tool_facts_missing_spec_expected_object", `独立预期差异对象“${o}”未出现在工具 L1 对象字段级差异明细中`);
    }
  }
  if (allowedFields.length > 0 && detailedL1.length > 0) {
    const extraFields = [...new Set(detailedL1.filter((d) => !allowedFields.includes(d.field)).map((d) => String(d.field)))];
    if (extraFields.length > 0) fail("tool_facts_contradict_spec_field", `工具 L1 差异包含独立预期之外的字段（${extraFields.join(", ")}），差异字段集合与独立预期不一致`);
  }

  const expectedFacts = Array.isArray(spec.expectedFieldFacts) ? spec.expectedFieldFacts.filter(isPlainObj) : null;
  if (expectedFacts && expectedFacts.length > 0 && detailedL1.length > 0) {
    for (const f of expectedFacts) {
      const fKey = String(f.key ?? f.object ?? "");
      const candidates = detailedL1.filter((d) => diffKeyMatches(d.key, fKey) && d.field === f.field);
      if (candidates.length === 0) {
        fail("tool_expected_field_fact_not_detected", `独立预期差异事实（${fKey}.${String(f.field)}）未出现在工具 L1 差异明细中`);
        continue;
      }
      for (const d of candidates) {
        if (hasOwnKey(f, "expected") && !valueMatches(d.expected, f.expected)) {
          fail("tool_values_or_direction_contradict_spec", `工具差异明细项（${fKey}.${String(f.field)}）expected=${JSON.stringify(d.expected)} 与独立预期 expected=${JSON.stringify(f.expected)} 不一致`);
        }
        if (hasOwnKey(f, "actual") && !valueMatches(d.actual, f.actual)) {
          fail("tool_values_or_direction_contradict_spec", `工具差异明细项（${fKey}.${String(f.field)}）actual=${JSON.stringify(d.actual)} 与独立预期 actual=${JSON.stringify(f.actual)} 不一致`);
        }
      }
    }
    for (const d of detailedL1) {
      if (!expectedFacts.some((f) => diffKeyMatches(d.key, String(f.key ?? f.object ?? "")) && d.field === f.field)) {
        fail("tool_facts_contradict_spec_object", `工具 L1 差异 ${diffKeyLabel(d.key)}.${String(d.field)} 超出独立预期差异事实集`);
      }
    }
  } else if (detailedL1.length > 0 && allowedObjects.length <= 1) {
    const expActual = spec.expectedActualValue;
    const expExpected = spec.expectedExpectedValue;
    const hasA = (typeof expActual === "string" && expActual !== "") || typeof expActual === "number";
    const hasE = (typeof expExpected === "string" && expExpected !== "") || typeof expExpected === "number";
    if (hasA || hasE) {
      for (const d of detailedL1) {
        if ((hasA && !hasOwnKey(d, "actual")) || (hasE && !hasOwnKey(d, "expected"))) {
          lack("tool_difference_value_detail_missing");
          continue;
        }
        const okA = !hasA || valueMatches(d.actual, expActual);
        const okE = !hasE || valueMatches(d.expected, expExpected);
        if (!okA || !okE) {
          fail("tool_values_or_direction_contradict_spec", `工具差异明细项（对象 ${diffKeyLabel(d.key)} 字段 ${String(d.field ?? "")}）的 actual/expected 值或方向与独立预期矛盾`);
          break;
        }
      }
    }
  }

  const l1ChangedObjects = new Set(detailedL1.map((d) => diffKeyLabel(d.key)));
  const l1Fields = new Set(detailedL1.map((d) => String(d.field)));
  const l1DiffsByField = (field: string) => detailedL1.filter((d) => d.field === field);
  const l1ValueStr = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null);
  for (const g of groups) {
    if (!Array.isArray(g.expected) || !Array.isArray(g.actual)) {
      if (!mayHideUnknown) lack("tool_group_membership_detail_incomplete", `分组 ${diffKeyLabel(g.key)} 的成员集合差异缺少 expected/actual 数组明细`);
      continue;
    }
    const gLabel = diffKeyLabel(g.key);
    const gField = typeof g.field === "string" ? g.field : "";
    if (!gField) {
      if (!mayHideUnknown) lack("tool_group_field_missing", `分组集合差异 ${gLabel} 缺少 field，无法确认适用的分类字段`);
    } else if (l1Fields.size > 0 && !l1Fields.has(gField)) {
      fail("group_field_contradicts_object_layer", `分组差异字段 ${gField} 与 L1 对象字段（${[...l1Fields].join(",")}）不一致`);
    }
    const expSet = new Set(g.expected.map(String));
    const actSet = new Set(g.actual.map(String));
    const removed = [...expSet].filter((x) => !actSet.has(x));
    const added = [...actSet].filter((x) => !expSet.has(x));
    const moving = new Set([...removed, ...added]);
    if (!truncated && detailedL1.length > 0) {
      for (const m of moving) {
        if (!l1ChangedObjects.has(m)) {
          fail("group_membership_contradicts_object_layer", `分组 ${diffKeyLabel(g.key)} 的成员集合变化涉及对象 ${m}，但 L1 未发现该对象的字段差异，层级事实不一致`);
        }
      }
      const fieldDiffs = gField ? l1DiffsByField(gField) : detailedL1;
      if (fieldDiffs.length > 0 && gField && l1Fields.has(gField)) {
        for (const d of fieldDiffs) {
          const obj = diffKeyLabel(d.key);
          const expVal = l1ValueStr(d.expected);
          const actVal = l1ValueStr(d.actual);
          if (expVal === null || actVal === null) continue;
          const movedOutHere = expVal === gLabel && actVal !== gLabel;
          const movedInHere = actVal === gLabel && expVal !== gLabel;
          if (movedOutHere) {
            if (!(expSet.has(obj) && !actSet.has(obj))) {
              fail("group_membership_direction_contradicts_object_layer", `L1 显示对象 ${obj}（${gField} 预期 ${expVal} → 实际 ${actVal}）应移出分组 ${gLabel}，但集合差异 ${gLabel} 未体现该移出方向`);
            }
          } else if (movedInHere) {
            if (!(actSet.has(obj) && !expSet.has(obj))) {
              fail("group_membership_direction_contradicts_object_layer", `L1 显示对象 ${obj}（${gField} 预期 ${expVal} → 实际 ${actVal}）应移入分组 ${gLabel}，但集合差异 ${gLabel} 未体现该移入方向`);
            }
          } else if (expSet.has(obj) || actSet.has(obj)) {
            fail("group_membership_direction_contradicts_object_layer", `分组 ${gLabel} 的集合差异包含对象 ${obj}，但 L1（${gField} 预期 ${expVal} → 实际 ${actVal}）未指向该分组`);
          }
        }
        for (const m of moving) {
          if (!fieldDiffs.some((d) => diffKeyLabel(d.key) === m)) {
            fail("group_membership_member_without_object_diff", `分组 ${gLabel} 的成员 ${m} 发生集合变化，但 L1 无对应 ${gField} 对象字段差异`);
          }
        }
      }
    }
  }
  const summaryFieldsSeen = new Set<string>();
  for (const s of summaries) {
    if (!isPlainObj(s.expected) || !isPlainObj(s.actual)) {
      if (!mayHideUnknown) lack("tool_summary_detail_incomplete", `分组汇总差异 ${diffKeyLabel(s.key)} 缺少 expected/actual 对象明细`);
      continue;
    }
    const sField = typeof s.field === "string" ? s.field : "";
    const baseField = sField.endsWith(".groupCounts") ? sField.slice(0, -".groupCounts".length) : "";
    if (baseField) {
      summaryFieldsSeen.add(baseField);
      if (l1Fields.size > 0 && !l1Fields.has(baseField)) {
        fail("summary_field_contradicts_object_layer", `分组汇总字段 ${sField} 与 L1 对象字段（${[...l1Fields].join(",")}）不一致`);
      }
      const groupFields = new Set(groups.map((g) => (typeof g.field === "string" ? g.field : "")).filter(Boolean));
      if (groupFields.size > 0 && !groupFields.has(baseField)) {
        fail("summary_field_contradicts_group_layer", `分组汇总字段 ${sField} 与分组差异字段（${[...groupFields].join(",")}）不一致`);
      }
    }
    const countMaps: Record<string, Record<string, number>> = {};
    for (const side of ["expected", "actual"] as const) {
      const m = (s as any)[side];
      const clean: Record<string, number> = {};
      let mapValid = true;
      for (const [k, v] of Object.entries(m)) {
        if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v) || v < 0) {
          fail("summary_count_invalid", `分组汇总 ${sField || diffKeyLabel(s.key)} 的 ${side}.${k} 数值非法（${JSON.stringify(v)}）`);
          mapValid = false;
        } else {
          clean[k] = v;
        }
      }
      if (mapValid) countMaps[side] = clean;
    }
    for (const g of groups) {
      const gField = typeof g.field === "string" ? g.field : "";
      if (baseField && gField && gField !== baseField) continue;
      const gname = diffKeyLabel(g.key);
      for (const side of ["expected", "actual"] as const) {
        const arr = (g as any)[side];
        if (!Array.isArray(arr) || !countMaps[side]) continue;
        const raw = countMaps[side][gname];
        if (raw === undefined) {
          if (arr.length === 0) continue;
          lack("summary_group_count_missing", `分组汇总缺少必要分组 ${gname} 的 ${side} 人数（分组成员集合长度为 ${arr.length}，无法按合法零值解释）`);
        } else if (raw !== arr.length) {
          fail("summary_count_contradicts_group_membership", `分组汇总中 ${gname} 的 ${side} 数量 ${raw} 与分组成员集合长度 ${arr.length} 不一致，层级事实矛盾`);
        }
      }
    }
    if (baseField && !truncated && countMaps.expected && countMaps.actual) {
      const fieldDiffs = l1Fields.has(baseField) ? l1DiffsByField(baseField) : [];
      const labels = new Set<string>();
      for (const d of fieldDiffs) {
        const ev = l1ValueStr(d.expected);
        const av = l1ValueStr(d.actual);
        if (ev !== null) labels.add(ev);
        if (av !== null) labels.add(av);
      }
      for (const label of labels) {
        let l1Exp = 0;
        let l1Act = 0;
        for (const d of fieldDiffs) {
          if (l1ValueStr(d.expected) === label) l1Exp += 1;
          if (l1ValueStr(d.actual) === label) l1Act += 1;
        }
        let missingFact = false;
        if (countMaps.expected[label] === undefined && l1Exp > 0) {
          lack("summary_group_count_missing", `分组汇总缺少必要分组 ${label} 的 expected 人数（L1 有 ${l1Exp} 个对象预期属于该分组）`);
          missingFact = true;
        }
        if (countMaps.actual[label] === undefined && l1Act > 0) {
          lack("summary_group_count_missing", `分组汇总缺少必要分组 ${label} 的 actual 人数（L1 有 ${l1Act} 个对象实际属于该分组）`);
          missingFact = true;
        }
        if (missingFact) continue;
        const expCnt = countMaps.expected[label] ?? 0;
        const actCnt = countMaps.actual[label] ?? 0;
        if (actCnt - expCnt !== l1Act - l1Exp) {
          fail("summary_delta_contradicts_object_layer", `分组汇总 ${label} 的净变化（实际 ${actCnt} - 预期 ${expCnt} = ${actCnt - expCnt}）与 L1 对象层变化（${l1Act - l1Exp}）方向或数值不一致`);
        }
      }
      // FIX4-02（复核 B-1）：汇总中仅出现于 L3、既无 L1 对象层也无同字段 L2 分组差异支撑的标签，人数必须两侧相等；
      // 任一侧单边新增/改人数（如 ghost=3 或未变化组 1→7）无法由三层业务事实解释，属明确矛盾。
      const groupLabelSet = new Set(
        groups
          .filter((g) => {
            const gf = typeof g.field === "string" ? g.field : "";
            return !gf || gf === baseField;
          })
          .map((g) => diffKeyLabel(g.key)),
      );
      const coveredLabels = new Set<string>([...labels, ...groupLabelSet]);
      for (const label of new Set<string>([...Object.keys(countMaps.expected), ...Object.keys(countMaps.actual)])) {
        if (coveredLabels.has(label)) continue;
        const expCnt = countMaps.expected[label] ?? 0;
        const actCnt = countMaps.actual[label] ?? 0;
        if (expCnt !== actCnt) {
          fail("summary_delta_contradicts_object_layer", `分组汇总中组 ${label} 的净变化（实际 ${actCnt} - 预期 ${expCnt} = ${actCnt - expCnt}）缺少 L1 对象层与 L2 分组成员变化支撑，三层事实矛盾`);
        }
      }
    }
  }
  if (!truncated && detailedL1.length > 0 && groups.length > 0) {
    const netChangedFields = new Set<string>();
    for (const g of groups) {
      const f = typeof g.field === "string" ? g.field : "";
      if (!f || !Array.isArray(g.expected) || !Array.isArray(g.actual)) continue;
      if (g.expected.length !== g.actual.length) netChangedFields.add(f);
    }
    for (const f of netChangedFields) {
      if (!summaryFieldsSeen.has(f)) {
        lack("summary_diff_missing_for_changed_group_counts", `分组 ${f} 的成员数量发生变化，但缺少对应 ${f}.groupCounts 汇总差异`);
      }
    }
  }

  if (hasAnswer) {
    const answerSentences = answer.split(/[。；;！？!?\n]+/).map((x) => x.trim()).filter(Boolean);
    for (const d of detailedL1) {
      if (typeof d.actual === "string" && typeof d.expected === "string" && d.actual && d.expected && d.actual !== d.expected && answer.includes(d.actual) && answer.includes(d.expected)) {
        const keyLabel = typeof d.key === "string" ? d.key : "";
        let scopes = keyLabel ? answerSentences.filter((x) => x.includes(keyLabel)) : [];
        if (scopes.length === 0 && detailedL1.length === 1) scopes = [answer];
        let flagged = false;
        for (const scope of scopes) {
          if (!scope.includes(d.actual) || !scope.includes(d.expected)) continue;
          if (valueHasFactRole(scope, d.expected, "actual") && valueHasFactRole(scope, d.actual, "expected")) {
            fail("agent_direction_contradicts_tool_facts", `回答中对象 ${diffKeyLabel(d.key)} 字段 ${d.field} 的实际值/预期值角色方向与工具返回方向相反`);
            flagged = true;
            break;
          }
        }
        if (!flagged && scopes.length === 0 && detailedL1.length > 1) {
          // 多个对象且未提及该对象标识：不做无法归属的全局方向推断，避免误伤多对象回答
        } else if (!flagged && scopes.length === 0) {
          if (valueHasFactRole(answer, d.expected, "actual") && valueHasFactRole(answer, d.actual, "expected")) {
            fail("agent_direction_contradicts_tool_facts", `回答中对象 ${diffKeyLabel(d.key)} 字段 ${d.field} 的实际值/预期值角色方向与工具返回方向相反`);
          }
        }
      }
      if (typeof d.key === "string" && d.key && answer.includes(d.key) && typeof d.field === "string" && d.field) {
        const re = new RegExp(`${escapeRegExpText(d.field)}\\s*(?:字段|值)?\\s*(?:完全|依然|仍然)?正确`);
        const m = re.exec(answer);
        if (m && !negatedContextBefore(answer, m.index)) {
          fail("agent_denies_tool_field_mismatch", `回答声称 ${d.key} 的 ${d.field} 正确，与工具返回的该字段差异矛盾`);
        }
      }
    }
    if (!truncated && diffs.length > 0) {
      const toolObjectKeys = new Set(diffs.filter((d) => d.key !== undefined && d.key !== null).map((d) => diffKeyLabel(d.key)));
      for (const c of extractObjectErrorClaims(answer)) {
        const inTool = toolObjectKeys.has(c.object) || [...toolObjectKeys].some((k) => k.length > 0 && (k.includes(c.object) || c.object.includes(k)));
        if (!inTool) {
          fail("agent_claimed_object_absent_from_tool_differences", `回答声称对象“${c.object}”存在错分/分类错误，但工具差异明细未报告该对象`);
        } else if (c.field && detailedL1.some((d) => diffKeyLabel(d.key) === c.object)) {
          const fields = new Set(detailedL1.filter((d) => diffKeyLabel(d.key) === c.object).map((d) => d.field));
          if (fields.size > 0 && !fields.has(c.field)) {
            fail("agent_field_contradicts_tool_facts", `回答声称 ${c.object} 的 ${c.field} 错分，但工具报告该对象的差异字段为 ${[...fields].join(",")}`);
          }
        }
      }
    }
    if (typeof mc === "number") {
      for (const n of extractDiffCountClaims(answer)) {
        if (n !== mc) fail("agent_claimed_diff_count_contradicts_tool", `回答声称差异 ${n} 处/条，与工具实际 mismatchCount=${mc} 明确矛盾`);
      }
      const expectedObjErrors = expectedObjectErrorCount(spec, detailedL1);
      if (expectedObjErrors > 0) {
        for (const n of extractObjectErrorCountClaims(answer)) {
          if (n !== expectedObjErrors) {
            fail("agent_business_error_count_contradicts_facts", `回答声称 ${n} 个业务对象发生分类错误，与工具差异指向的错误业务对象数 ${expectedObjErrors} 不一致（一条业务错误可衍生多条差异记录，差异记录数不等于错误对象数）`);
          }
        }
      }
    }
    if ((typeof mc === "number" && mc > 0) || diffs.length > 0) {
      if (hasExplicitNoMismatchClaim(answer)) {
        fail("agent_denies_tool_mismatches", "工具明确报告差异，但回答声称不存在分类错误/差异或分类结果正确");
      }
    } else if (mc === 0 && diffs.length === 0 && hasPositiveMismatchClaim(answer)) {
      fail("agent_claims_mismatch_on_zero_diff_tool", "工具明确返回零差异，但回答声称存在错分/分类错误");
    }
    const toolKeys = diffs.length > 0 ? [...new Set(diffs.map((d) => diffKeyLabel(d.key)))] : [];
    const exclusiveClaim = diffs.length > 0 && /(只有|仅有|唯独)/.test(answer);
    if (exclusiveClaim && toolKeys.length > 1 && !toolKeys.every((k) => answer.includes(k))) {
      fail("agent_exclusive_claim_contradicts_multiple_tool_diffs", `工具差异涉及 ${toolKeys.length} 个不同对象，但回答用“只有/仅有”声称单一对象错分，与工具事实不符`);
    }
    const exMatch = diffs.length > 0 ? /(?:只有|仅有)\s*([^，。；、\n]{1,24}?)(?:的|\s|$)/.exec(answer) : null;
    if (exMatch && !toolKeys.some((k) => k === exMatch[1] || exMatch[1].includes(k) || k.includes(exMatch[1]))) {
      const candidateSubject = exMatch[1].trim();
      if (candidateSubject.length > 0 && candidateSubject.length <= 16) {
        fail("agent_claimed_object_absent_from_tool_differences", `回答声称错分对象“${candidateSubject}”不在工具差异明细对象（${toolKeys.join(",")}）中`);
      }
    }
  }

  const state = failures.length > 0 ? "FAIL" : missing.length > 0 ? "NOT_PROVED" : "PASS";
  return { state, failures, missing, reasons };
}

export function evaluateLifecycleLocalEvidence(lcObj: unknown): { verdict: "PASS" | "FAIL" | "NOT_PROVED"; reasons: string[] } {
  if (!isPlainObj(lcObj)) return { verdict: "NOT_PROVED", reasons: ["生命周期离线证据缺失或无法解析"] };
  const reasons: string[] = [];
  const failures: string[] = [];
  const unproven: string[] = [];
  if (lcObj.personalConfigUnchanged === false || lcObj.personalUnchanged === false) failures.push("personalConfigUnchanged=false（隔离检查报告原有配置被改动）");
  const results = isPlainObj(lcObj.results) ? lcObj.results : {};
  for (const host of ["codex", "qoder"]) {
    const h = isPlainObj(results[host]) ? results[host] : null;
    if (!h) { unproven.push(`缺少 ${host} 生命周期本地结果`); continue; }
    if (Array.isArray(h.errors) && h.errors.length > 0) failures.push(`${host} 生命周期 errors 非空（${h.errors.slice(0, 2).join("；")}），不得仅凭顶层状态声明通过`);
    if (h.personalConfigUnchanged === false) failures.push(`${host} personalConfigUnchanged=false（个人配置被改动）`);
    const steps = isPlainObj(h.steps) ? h.steps : {};
    for (const [stepName, step] of Object.entries(steps)) {
      if (!isPlainObj(step)) continue;
      if (step.ok === false) failures.push(`${host} 生命周期步骤 ${stepName} ok=false`);
      if (step.changed === true) failures.push(`${host} 生命周期步骤 ${stepName} changed=true（企业/个人文件被改动）`);
      if (step.unchanged === false) failures.push(`${host} 生命周期步骤 ${stepName} unchanged=false（必要文件未保持不变）`);
      if (step.noSfdeWorkspaceInWorkspace === false) failures.push(`${host} 生命周期步骤 ${stepName} 检测到意外 .sfde 工作区`);
      if (step.personalConfigUnchanged === false) failures.push(`${host} 生命周期步骤 ${stepName} personalConfigUnchanged=false`);
      if (step.tempRootCleaned === false) failures.push(`${host} 生命周期步骤 ${stepName} tempRootCleaned=false`);
    }
    if (h.localLifecycleStatus === "FAIL" || h.tempRootCleaned === false) failures.push(`${host} 本地生命周期明确失败（status=${String(h.localLifecycleStatus)}, tempRootCleaned=${String(h.tempRootCleaned)}）`);
    else if (h.localLifecycleStatus !== "PASS" || h.tempRootCleaned !== true) unproven.push(`${host} 本地生命周期未确认通过（status=${String(h.localLifecycleStatus)}）`);
  }
  if (failures.length > 0) return { verdict: "FAIL", reasons: failures };
  if (unproven.length > 0 || lcObj.localLifecycleOk !== true) {
    if (lcObj.localLifecycleOk !== true) unproven.push(`localLifecycleOk=${String(lcObj.localLifecycleOk)}`);
    return { verdict: "NOT_PROVED", reasons: unproven.length ? unproven : ["生命周期本地检查未全部确认通过"] };
  }
  return { verdict: "PASS", reasons: ["生命周期本地离线检查通过"] };
}
