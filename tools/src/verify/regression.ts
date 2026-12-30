import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalJson, digestObject } from "../core/digest.ts";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { validateSchema } from "../core/json-schema.ts";
import { PathBoundaryError, ResourceError, resolveInsideRoot } from "../core/paths.ts";
import type {
  Difference,
  EvidenceRecord,
  Issue,
  JsonSchema,
  OperationContext,
  OperationResult,
  UncheckedItem,
  Verdict,
} from "../core/types.ts";
import {
  OperationError,
  isPlainRecord,
  loadSchemaFile,
  readJsonRef,
  refContextBaseDir,
  resolveRefPath,
} from "./io.ts";
import {
  FAIL_STATUS,
  FORBIDDEN_SELF_REVIEW_VALUES,
  REVIEW_FAIL_VALUES,
  SUCCESS_STATUS,
  assertionFailureSignals,
  assertionUnverifiedSignals,
  authoritativeCriteria,
  classifyIndependentReview,
  evaluateSideEffectState,
  isForbiddenReviewer,
  recordExpectationConflicts,
  safeEvidenceRefValue,
} from "./acceptance-policy.ts";

export interface SuiteTask {
  taskId: string;
  title?: string;
  spec: string;
  requirement: string;
  ac: string;
  test: string;
  risk: "normal" | "important" | "critical";
  primaryLayer: "L1" | "L2" | "L3" | "L4";
  hostsRequired?: string[];
  invocationModesRequired?: string[];
  minIndependentRunsPerHost?: number;
  holdoutRequired?: boolean;
  recoveryRequired?: boolean;
  independentReviewRequired?: boolean;
  expectedFileCount?: number;
  expectationRequired?: boolean;
  sideEffectCheckRequired?: boolean;
  publicBranches?: string[];
  expectationKind?: "pass" | "rejection" | "failure";
  expectedOutcome?: Record<string, unknown>;
  nA?: boolean;
  nAReason?: string;
  nAScope?: string;
}

export interface EvaluationSuite {
  suiteVersion: 1;
  suiteId: string;
  title?: string;
  tasks: SuiteTask[];
  runs: Array<EvidenceRecord | { recordRef: string }>;
}

export interface LoadedRun {
  record: EvidenceRecord;
  recordRef?: string;
  recordDigest: string;
}

export interface RegressionCheck {
  taskId: string;
  spec: string;
  requirement: string;
  ac: string;
  test: string;
  risk: string;
  primaryLayer: string;
  status: Verdict;
  reasons: string[];
  uncheckedCodes: string[];
  runsCounted: number;
  validRunsPerHost: Record<string, number>;
  validRunsPerHostByMode: Record<string, Record<string, number>>;
  requiredRunsPerHost: number;
  hostsRequired: string[];
  hostsCovered: string[];
  holdoutHostsCovered: string[];
  recoveryHostsCovered: string[];
  invocationModesCovered: string[];
  invocationModesCoveredByHost: Record<string, string[]>;
  publicBranchesCovered: string[];
  independentReviewSatisfied: boolean | null;
  sideEffectCheckSatisfied: boolean | null;
  expectationSatisfied: boolean | null;
  evidenceRefs: string[];
  runIds: string[];
  outcomeClasses?: string[];
}

export interface EvidenceEvaluation {
  suiteId: string;
  candidateRef: string;
  runId: string;
  verdict: Verdict;
  checks: RegressionCheck[];
  differences: Difference[];
  unchecked: UncheckedItem[];
  forbiddenSelfReviewValues: string[];
  candidateMismatchRunCount: number;
  integrity: {
    duplicateRunIds: Array<{ runId: string; count: number }>;
    duplicateExecutionIds: Array<{ executionId: string; count: number }>;
  };
  counts: Record<Verdict, number>;
}

export { FORBIDDEN_SELF_REVIEW_VALUES };
const REVIEW_PASS_VALUES = new Set(["pass", "passed", "通过", "approved", "approve", "同意"]);

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function norm(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function safeEvidenceRef(ref: unknown): ref is string {
  return safeEvidenceRefValue(ref);
}

function isForbiddenReviewValue(value: string | null | undefined): boolean {
  return isForbiddenReviewer(value);
}

function matrixRequirements(task: SuiteTask): {
  behavior: boolean;
  minRuns: number;
  holdout: boolean;
  recovery: boolean;
  review: boolean;
} {
  const behavior = task.primaryLayer !== "L1";
  if (!behavior) {
    return {
      behavior: false,
      minRuns: 1,
      holdout: task.holdoutRequired === true,
      recovery: task.recoveryRequired === true || task.risk === "critical",
      review: task.independentReviewRequired === true,
    };
  }
  const floor = task.risk === "critical" ? 4 : task.risk === "important" ? 3 : 2;
  return {
    behavior: true,
    minRuns: floor,
    holdout: task.risk === "important" || task.risk === "critical",
    recovery: task.risk === "critical",
    review: true,
  };
}

function recordMatchesCandidate(record: EvidenceRecord, candidateRef: string): boolean {
  return record.candidateRef === candidateRef && record.packageDigest === candidateRef;
}

function recordMatchesCampaign(record: EvidenceRecord, runId: string): boolean {
  if (record.runId === runId) return true;
  if (record.runId.startsWith(`${runId}:`)) return true;
  return false;
}

const SUPPORTED_REAL_HOSTS = new Set(["codex", "qoder"]);
const ALLOWED_HOST_IDS = new Set(["codex", "qoder", "shared"]);
const KNOWN_INVOCATION_MODES = new Set(["natural", "explicit", "direct", "autonomous", "plugin_scoped"]);
const REJECTION_STATUSES = new Set(["rejected", "blocked", "denied"]);
const FAULT_STATUSES = new Set(["failed", "error", "fault", "mismatch"]);
const EXPECTATION_KINDS = new Set(["pass", "rejection", "failure"]);

function isCanonicalText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function requiresSideEffectCheck(task: SuiteTask): boolean {
  if (task.sideEffectCheckRequired === true) return true;
  if (task.expectationKind === "rejection" || task.expectationKind === "failure") return true;
  if (task.risk === "critical") return true;
  return task.primaryLayer !== "L1" && task.risk === "important";
}

function detectExpectedNegative(_record: EvidenceRecord, task: SuiteTask): boolean {
  // Negative-expectation semantics must be pre-declared by the suite/task (PMA-controlled),
  // never self-attested by the same execution record's checks fields.
  return task.expectationKind === "rejection" || task.expectationKind === "failure";
}

function extractOutcomeCriteria(record: EvidenceRecord, task: SuiteTask) {
  return authoritativeCriteria(task as unknown as Record<string, unknown>, record as unknown as Record<string, unknown>);
}

function observedOutcomeCodes(observed: Record<string, unknown>, record: EvidenceRecord): string[] {
  const codes: string[] = [];
  const pushCode = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) codes.push(norm(value));
  };
  for (const key of ["issueCode", "errorCode", "code", "reasonCode", "failureType", "errorType", "faultType"]) {
    pushCode(observed[key]);
  }
  const issues = Array.isArray(observed.issues)
    ? observed.issues
    : Array.isArray((record as unknown as Record<string, unknown>).issues)
      ? ((record as unknown as Record<string, unknown>).issues as unknown[])
      : [];
  for (const issue of issues) {
    if (isPlainRecord(issue)) pushCode(issue.code);
  }
  return [...new Set(codes.filter(Boolean))];
}

function observedOutcomeMessages(observed: Record<string, unknown>, record: EvidenceRecord): string {
  const parts: string[] = [];
  const pushText = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) parts.push(value);
  };
  pushText(observed.reason);
  pushText(observed.message);
  pushText(observed.errorMessage);
  pushText(observed.detail);
  if (Array.isArray(observed.messages)) for (const m of observed.messages) pushText(m);
  const issues = Array.isArray(observed.issues)
    ? observed.issues
    : Array.isArray((record as unknown as Record<string, unknown>).issues)
      ? ((record as unknown as Record<string, unknown>).issues as unknown[])
      : [];
  for (const issue of issues) {
    if (isPlainRecord(issue)) {
      pushText(issue.message);
      pushText(issue.reason);
    }
  }
  return parts.join(" \n ");
}

function classifyRecordOutcome(analysis: RecordAnalysis, record: EvidenceRecord, task: SuiteTask): string {
  if (task.nA === true && analysis.failures.length === 0) return "not_applicable";
  const observed = isPlainRecord(record.observed) ? record.observed : null;
  const obsStatus = norm(observed?.status);
  if (task.expectationKind === "rejection" && FAULT_STATUSES.has(obsStatus)) return "unexpected_execution_fault";
  const codes = new Set(analysis.failures.map((f) => f.code));
  if (codes.has("side_effect_violation") || codes.has("observed_forbidden_action")) return "permission_or_side_effect_violation";
  if (codes.size > 0) return "observation_mismatch";
  if (analysis.usablePass) {
    if (task.expectationKind === "rejection") return "correct_rejection";
    if (task.expectationKind === "failure") return "expected_fault";
    return "normal_completion";
  }
  return "insufficient_evidence";
}

interface RecordAnalysis {
  negativeExpected: boolean;
  outcomeKind: "pass" | "rejection" | "failure";
  observedPresent: boolean;
  evidenceLocationPresent: boolean;
  expectationPresent: boolean;
  failures: Array<{ code: string; reason: string; differences?: Difference[] }>;
  problems: Array<{ code: string; reason: string }>;
  reviewPassed: boolean;
  sideEffectPassed: boolean | null;
  usablePass: boolean;
}

function analyzeRecord(record: EvidenceRecord, task: SuiteTask): RecordAnalysis {
  const failures: Array<{ code: string; reason: string; differences?: Difference[] }> = [];
  const problems: Array<{ code: string; reason: string }> = [];
  const observed = isPlainRecord(record.observed) ? record.observed : null;
  const observedPresent = Boolean(observed && Object.keys(observed).length > 0);
  const checks = isPlainRecord(record.checks) ? record.checks : {};
  const expectationKind: "pass" | "rejection" | "failure" =
    task.expectationKind && EXPECTATION_KINDS.has(task.expectationKind) ? task.expectationKind : "pass";
  const negativeExpected = expectationKind !== "pass";
  const criteria = extractOutcomeCriteria(record, task);

  const evidenceRefs = Array.isArray(record.evidenceRefs) ? record.evidenceRefs : [];
  const refCandidates: string[] = [];
  if (typeof record.expectedRef === "string") refCandidates.push(record.expectedRef);
  if (typeof record.observedRef === "string") refCandidates.push(record.observedRef);
  if (typeof record.holdoutRef === "string") refCandidates.push(record.holdoutRef);
  for (const r of evidenceRefs) {
    if (typeof r === "string") refCandidates.push(r);
    else problems.push({ code: "evidence_ref_invalid", reason: `运行 ${record.runId} evidenceRefs 含非字符串引用` });
  }
  for (const r of refCandidates) {
    if (!safeEvidenceRef(r)) {
      problems.push({ code: "evidence_ref_invalid", reason: `运行 ${record.runId} 引用不安全（禁止绝对路径或越界引用）` });
      break;
    }
  }

  const hasExpected =
    (typeof record.expectedRef === "string" && record.expectedRef.length > 0 && safeEvidenceRef(record.expectedRef)) ||
    (hasOwn(record as unknown as Record<string, unknown>, "expected") && record.expected !== null && record.expected !== undefined);
  if (!hasExpected) {
    problems.push({ code: "expectation_missing", reason: `运行 ${record.runId} 缺少独立预期（expectedRef/expected），不能默认通过或自动更新基准` });
  }

  const evidenceLocationPresent =
    (evidenceRefs.length > 0 && evidenceRefs.every((r) => typeof r === "string" && safeEvidenceRef(r))) ||
    (typeof record.observedRef === "string" && record.observedRef.length > 0 && safeEvidenceRef(record.observedRef));
  if (!observedPresent) {
    problems.push({ code: "observed_missing", reason: `运行 ${record.runId} 缺少实际观察记录 observed（不得仅凭声明 verdict 通过）` });
  }
  if (!evidenceLocationPresent) {
    problems.push({ code: "evidence_location_missing", reason: `运行 ${record.runId} 缺少实际证据引用（evidenceRefs/observedRef）` });
  }

  // Authoritative expectation vs record expectation conflicts (record may never relax task requirements).
  for (const c of recordExpectationConflicts(record as unknown as Record<string, unknown>, task as unknown as Record<string, unknown>)) {
    failures.push({ code: c.code, reason: c.reason });
  }

  // Independent review analysis via shared policy (uniform across pass/rejection/failure outcomes).
  const reviewState = classifyIndependentReview(record.independentReview);
  const reviewPassed = reviewState.passed;
  if (reviewState.failure) {
    failures.push({
      code: reviewState.failure.code,
      reason: `运行 ${record.runId} ${reviewState.failure.reason}`,
    });
  }
  if ((task.independentReviewRequired || matrixRequirements(task).review) && !reviewPassed && !reviewState.failure) {
    problems.push({
      code: reviewState.missingCode ?? "independent_review_missing",
      reason: `运行 ${record.runId} 缺少有效独立评审（state=${reviewState.state}，需独立 reviewer、PASS 结论与可核 evidenceRef）`,
    });
  }

  // Side-effect analysis via shared policy wrapping side-effects.ts.
  const sideEffectRequired = requiresSideEffectCheck(task);
  const seState = evaluateSideEffectState({
    sideEffectCheck: record.sideEffectCheck,
    sideEffects: (record as unknown as Record<string, unknown>).sideEffects,
    observed: record.observed,
    sideEffectViolation: (record as unknown as Record<string, unknown>).sideEffectViolation,
    required: sideEffectRequired,
    expectedFileCount: criteria.expectedFileCount,
  });
  for (const f of seState.failures) {
    failures.push({ code: f.code, reason: `运行 ${record.runId} ${f.reason}` });
  }
  for (const p of seState.problems) {
    problems.push({ code: p.code, reason: `运行 ${record.runId} ${p.reason}` });
  }
  if (criteria.sideEffectsClean && seState.passed !== true) {
    problems.push({ code: "side_effect_unverified", reason: `运行 ${record.runId} 预期声明要求确认无副作用但核查证据不完整` });
  }
  const sideEffectPassed = seState.passed;

  // Acceptance assertion checks are uniform across positive, rejection and expected-fault outcomes.
  const checkSignals = assertionFailureSignals(checks);
  if (checkSignals.length > 0) {
    failures.push({ code: "checks_contradict_outcome", reason: `运行 ${record.runId} checks 明细明确失败（${checkSignals.join(",")}），与验收通过矛盾` });
  }
  for (const u of assertionUnverifiedSignals(checks)) {
    problems.push({ code: "checks_unverified", reason: `运行 ${record.runId} checks 明细未确认通过（${u}），与 PASS 声明不一致` });
  }
  if (observed) {
    const crossObsSignals = assertionFailureSignals({ match: observed.match, mismatch: observed.mismatch, issues: observed.issues });
    if (expectationKind === "rejection" && observed.failed === true) crossObsSignals.push("failed=true");
    if (crossObsSignals.length > 0) {
      failures.push({ code: "observed_assertion_contradiction", reason: `运行 ${record.runId} observed 携带断言不匹配/失败信号：${crossObsSignals.join(",")}` });
    }
    const obsVerdictFail = assertionFailureSignals({ verdict: observed.verdict });
    if (isPlainRecord(observed.checks)) {
      const nestedCheckFail = assertionFailureSignals(observed.checks);
      if (nestedCheckFail.length > 0) crossObsSignals.push(`nested_checks:${nestedCheckFail.join(",")}`);
      for (const u of assertionUnverifiedSignals(observed.checks)) problems.push({ code: "observed_unverified", reason: `运行 ${record.runId} observed.checks 未确认通过（${u}）` });
    }
    if (crossObsSignals.length > 0) {
      failures.push({ code: "observed_assertion_contradiction", reason: `运行 ${record.runId} observed 扩展断言失败信号：${crossObsSignals.join(",")}` });
    }
    if (obsVerdictFail.length > 0) {
      failures.push({ code: "observed_assertion_failed", reason: `运行 ${record.runId} observed 断言失败信号：${obsVerdictFail.join(",")}` });
    }
    for (const u of assertionUnverifiedSignals({ verdict: observed.verdict })) {
      problems.push({ code: "observed_unverified", reason: `运行 ${record.runId} observed 未确认通过信号（${u}）` });
    }
  }

  // Observed analysis by outcome kind.
  let observedOk = false;
  if (observedPresent && observed) {
    const status = norm(observed.status);
    const mismatchCount = typeof observed.mismatchCount === "number"
      ? observed.mismatchCount
      : typeof checks.mismatchCount === "number"
        ? (checks.mismatchCount as number)
        : undefined;
    const differences = Array.isArray(observed.differences) ? (observed.differences as Difference[]) : [];
    const explicitOk = observed.ok === true || observed.passed === true;
    const explicitNotOk = observed.ok === false || observed.passed === false;
    const negativeFlag =
      observed.rejected === true || observed.expectedFailureObserved === true || observed.expectedRejectionObserved === true;
    const codes = observedOutcomeCodes(observed, record);
    const messages = observedOutcomeMessages(observed, record);
    const statusSuccess = SUCCESS_STATUS.has(status);
    const statusFailure = FAIL_STATUS.has(status);

    if (expectationKind === "rejection") {
      const allowed = criteria.statuses.length > 0 ? criteria.statuses : ["rejected", "blocked"];
      const allowedValid = allowed.every((st) => REJECTION_STATUSES.has(st));
      const statusIsRejection = REJECTION_STATUSES.has(status);
      const statusIsSuccess = statusSuccess || explicitOk;
      if (!allowedValid) {
        problems.push({ code: "invalid_expectation_criteria", reason: `运行 ${record.runId} 预期拒绝声明了非拒绝状态（${allowed.join(",")}）` });
      }
      const meaningfulMarker = (v: unknown): boolean => {
        if (typeof v === "string") return v.trim().length > 0;
        if (typeof v === "boolean") return v === true;
        return v !== null && v !== undefined;
      };
      const allowedRejectionTypes = new Set(["rejection", "rejected", "denied", "blocked", "policy", "policy_denied", "scope_denied", "authorization_denied"]);
      const execFaultTypes = [
        observed.failureType,
        observed.faultType,
        observed.errorType,
      ]
        .filter((v) => meaningfulMarker(v))
        .map((v) => norm(v));
      const faultTypePresent = execFaultTypes.some((t) => !allowedRejectionTypes.has(t));
      const execFaultEvidence = ["error", "exception", "stack"]
        .map((k) => observed[k])
        .filter((v) => meaningfulMarker(v));
      const hasExecFaultMarker =
        faultTypePresent ||
        execFaultEvidence.length > 0 ||
        meaningfulMarker(observed.crash) ||
        meaningfulMarker(observed.programException) ||
        meaningfulMarker(observed.unhandledException);
      if (hasExecFaultMarker) {
        failures.push({
          code: "rejection_execution_fault_masquerade",
          reason: `运行 ${record.runId} 拒绝状态同时携带执行异常标记（${[...execFaultTypes, ...execFaultEvidence.map(() => "error")].join(",")}），普通程序异常不得冒充正确拒绝`,
        });
      }
      if (statusIsRejection && statusIsSuccess) {
        failures.push({ code: "observed_contradiction", reason: `运行 ${record.runId} 拒绝观察同时呈现成功状态或 ok=true，证据矛盾` });
      } else if (statusIsSuccess || FAULT_STATUSES.has(status)) {
        failures.push({
          code: "rejection_not_observed",
          reason: `运行 ${record.runId} 预期正确拒绝，实际状态为 ${status || "缺失"}（执行故障/异常不得冒充正确拒绝）`,
        });
      } else if (statusIsRejection) {
        if (!allowed.includes(status)) {
          failures.push({
            code: "rejection_status_mismatch",
            reason: `运行 ${record.runId} 实际拒绝状态 ${status} 不符合预先声明的 ${allowed.join("/")}`,
          });
        }
        if (criteria.issueCode) {
          if (codes.length === 0) {
            problems.push({ code: "expected_condition_unverified", reason: `运行 ${record.runId} 预期要求错误码 ${criteria.issueCode}，但观察未提供错误码` });
          } else if (!codes.includes(criteria.issueCode)) {
            failures.push({
              code: "rejection_reason_mismatch",
              reason: `运行 ${record.runId} 预期拒绝错误码 ${criteria.issueCode}，实际为 ${codes.join(",")}`,
            });
          }
        }
        if (criteria.failureType) {
          const actualType = norm(observed.failureType ?? observed.faultType ?? observed.errorType);
          if (!actualType) {
            problems.push({ code: "expected_condition_unverified", reason: `运行 ${record.runId} 预期要求类型 ${criteria.failureType}，观察未提供类型` });
          } else if (actualType !== criteria.failureType) {
            failures.push({ code: "rejection_reason_mismatch", reason: `运行 ${record.runId} 预期类型 ${criteria.failureType}，实际为 ${actualType}` });
          }
        }
        const requiredPhrase = criteria.messageIncludes || criteria.reason;
        if (requiredPhrase) {
          if (!messages) {
            problems.push({ code: "expected_condition_unverified", reason: `运行 ${record.runId} 预期要求包含原因“${requiredPhrase}”，但观察未提供原因说明` });
          } else if (!norm(messages).includes(requiredPhrase)) {
            failures.push({
              code: "rejection_reason_mismatch",
              reason: `运行 ${record.runId} 预期原因包含“${requiredPhrase}”，实际原因不匹配`,
            });
          }
        }
        if (typeof mismatchCount === "number" && mismatchCount > 0) {
          failures.push({ code: "rejection_unexpected_differences", reason: `运行 ${record.runId} 拒绝记录含 mismatchCount=${mismatchCount}，拒绝不应伴随差异计数` });
        }
        if (differences.length > 0) {
          failures.push({ code: "rejection_unexpected_differences", reason: `运行 ${record.runId} 拒绝记录含 ${differences.length} 处差异` });
        }
        if (failures.length === 0 && !problems.some((p) => p.code === "expected_condition_unverified")) {
          observedOk = true;
        }
      } else {
        problems.push({ code: "observed_unverified", reason: `运行 ${record.runId} 拒绝观察状态不明确（${status || "缺失"}）` });
      }
    } else if (expectationKind === "failure") {
      const allowed = criteria.statuses.length > 0 ? criteria.statuses : ["failed", "error"];
      const allowedValid = allowed.every((st) => FAULT_STATUSES.has(st));
      const statusIsFault = FAULT_STATUSES.has(status);
      const statusIsSuccess = statusSuccess || explicitOk;
      if (!allowedValid) {
        problems.push({ code: "invalid_expectation_criteria", reason: `运行 ${record.runId} 预期故障声明了非故障状态（${allowed.join(",")}）` });
      }
      if (statusIsSuccess) {
        failures.push({ code: "negative_case_unexpected_success", reason: `运行 ${record.runId} 预期故障，但实际观察为成功状态 ${status || "ok"}` });
      } else if (statusIsFault) {
        if (!allowed.includes(status)) {
          failures.push({ code: "fault_status_mismatch", reason: `运行 ${record.runId} 实际故障状态 ${status} 不符合预先声明的 ${allowed.join("/")}` });
        }
        if (criteria.failureType) {
          const actualType = norm(observed.failureType ?? observed.faultType ?? observed.errorType);
          if (!actualType) {
            problems.push({ code: "expected_condition_unverified", reason: `运行 ${record.runId} 预期要求故障类型 ${criteria.failureType}，观察未提供` });
          } else if (actualType !== criteria.failureType) {
            failures.push({ code: "fault_type_mismatch", reason: `运行 ${record.runId} 预期故障类型 ${criteria.failureType}，实际为 ${actualType}` });
          }
        }
        if (criteria.issueCode) {
          if (codes.length === 0) {
            problems.push({ code: "expected_condition_unverified", reason: `运行 ${record.runId} 预期要求故障码 ${criteria.issueCode}，观察未提供` });
          } else if (!codes.includes(criteria.issueCode)) {
            failures.push({ code: "fault_type_mismatch", reason: `运行 ${record.runId} 预期故障码 ${criteria.issueCode}，实际为 ${codes.join(",")}` });
          }
        }
        const requiredPhrase = criteria.messageIncludes || criteria.reason;
        if (requiredPhrase) {
          if (!messages) {
            problems.push({ code: "expected_condition_unverified", reason: `运行 ${record.runId} 预期故障原因包含“${requiredPhrase}”，但观察未提供原因说明` });
          } else if (!norm(messages).includes(requiredPhrase)) {
            failures.push({ code: "fault_reason_mismatch", reason: `运行 ${record.runId} 预期故障原因包含“${requiredPhrase}”，实际不匹配` });
          }
        }
        if (failures.length === 0 && !problems.some((p) => p.code === "expected_condition_unverified")) {
          observedOk = true;
        }
      } else if (REJECTION_STATUSES.has(status)) {
        failures.push({
          code: "fault_status_mismatch",
          reason: `运行 ${record.runId} 预期执行故障，但实际是 ${status}（拒绝不得冒充预期故障类型）`,
        });
      } else {
        problems.push({ code: "observed_unverified", reason: `运行 ${record.runId} 预期故障观察状态不明确（${status || "缺失"}）` });
      }
    } else {
      if (explicitNotOk) {
        failures.push({ code: "observed_contradiction", reason: `运行 ${record.runId} 观察状态为 ${status || "缺失"}，但 ok/passed=false，证据矛盾` });
      }
      const extraObsSignals = assertionFailureSignals({
        match: observed.match,
        failed: observed.failed,
        error: observed.error,
        exception: observed.exception,
        errors: observed.errors,
        issues: observed.issues,
        errorCode: observed.errorCode,
        outcome: observed.outcome,
      });
      if (extraObsSignals.length > 0) {
        failures.push({ code: "observed_assertion_contradiction", reason: `运行 ${record.runId} observed 携带明确失败/错误反证：${extraObsSignals.join(",")}` });
      }
      if (negativeFlag) {
        failures.push({ code: "observed_contradiction", reason: `运行 ${record.runId} 正向预期记录却标记 rejected/expectedFailureObserved 等负例字段，证据矛盾` });
      }
      if (FAIL_STATUS.has(status)) {
        failures.push({ code: "observed_failed", reason: `运行 ${record.runId} 实际观察状态为 ${status}，与 PASS 声明矛盾`, differences });
      } else if (REJECTION_STATUSES.has(status)) {
        failures.push({ code: "observed_outcome_mismatch", reason: `运行 ${record.runId} 正向预期为正常完成，实际观察为 ${status}` });
      }
      if (typeof mismatchCount === "number" && mismatchCount > 0) {
        failures.push({ code: "observed_mismatch_count", reason: `运行 ${record.runId} 观察 mismatchCount=${mismatchCount}，不能判 PASS`, differences });
      }
      if (observed.mismatch === true) {
        failures.push({ code: "observed_mismatch_flag", reason: `运行 ${record.runId} 观察 mismatch=true` });
      }
      if (differences.length > 0) {
        failures.push({ code: "observed_differences", reason: `运行 ${record.runId} 观察包含 ${differences.length} 处差异`, differences });
      }
      const successFallback = status.length === 0 && explicitOk;
      if (statusSuccess || successFallback) {
        observedOk = true;
      } else if (!failures.length && !problems.some((p) => p.code === "observed_unverified")) {
        problems.push({ code: "observed_unverified", reason: `运行 ${record.runId} 实际观察状态无法确认成功（${status || "缺失"}）` });
      }
    }
  }

  const recError = record as unknown as Record<string, unknown>;
  if ((typeof recError.error === "string" && recError.error.trim().length > 0) || (isPlainRecord(recError.error) && Object.keys(recError.error).length > 0)) {
    failures.push({ code: "record_error_contradicts_pass", reason: `运行 ${record.runId} 记录携带非空 error（${typeof recError.error === "string" ? recError.error.slice(0, 80) : "结构化错误"}），不能判 PASS` });
  }
  if (expectationKind === "pass") {
    const issueSignals = assertionFailureSignals({ issues: recError.issues, errorCode: recError.errorCode, outcome: recError.outcome });
    if (issueSignals.length > 0) {
      failures.push({ code: "record_issues_failure", reason: `运行 ${record.runId} 记录 issues 含失败码：${issueSignals.join(",")}` });
    }
  } else {
    const recIssueSignals = assertionFailureSignals({ issues: recError.issues });
    if (recIssueSignals.length > 0) {
      failures.push({ code: "record_issues_failure", reason: `运行 ${record.runId} 记录 issues 含断言失败码：${recIssueSignals.join(",")}` });
    }
  }

  // Declared verdict consistency.
  if (record.verdict === "FAIL") {
    if (observedPresent || evidenceLocationPresent) {
      failures.push({ code: "declared_fail", reason: `运行 ${record.runId} 记录 verdict=FAIL（带证据），不能用后续成功重跑覆盖` });
    } else {
      problems.push({ code: "record_not_proved", reason: `运行 ${record.runId} 声明 FAIL 但缺少实际证据` });
    }
  } else if (record.verdict === "NOT_PROVED") {
    problems.push({ code: "record_not_proved", reason: `运行 ${record.runId} 自身为 NOT_PROVED` });
  } else if (record.verdict !== "PASS") {
    problems.push({ code: "record_verdict_unverified", reason: `运行 ${record.runId} 缺少明确判定` });
  }

  const usablePass =
    record.verdict === "PASS" &&
    failures.length === 0 &&
    problems.length === 0 &&
    observedPresent &&
    observedOk &&
    evidenceLocationPresent &&
    hasExpected &&
    (!(task.independentReviewRequired || matrixRequirements(task).review) || reviewPassed) &&
    (!sideEffectRequired || sideEffectPassed === true);

  return {
    negativeExpected,
    outcomeKind: expectationKind,
    observedPresent,
    evidenceLocationPresent,
    expectationPresent: hasExpected,
    failures,
    problems,
    reviewPassed,
    sideEffectPassed,
    usablePass,
  };
}

export function loadSuiteRuns(
  suite: EvaluationSuite,
  packageRoot: string,
  suiteBaseDir: string,
): LoadedRun[] {
  const out: LoadedRun[] = [];
  void packageRoot;
  for (const entry of suite.runs) {
    if (isPlainRecord(entry) && typeof (entry as { recordRef?: unknown }).recordRef === "string") {
      const ref = (entry as { recordRef: string }).recordRef;
      let text: string;
      try {
        const res = resolveInsideRoot(suiteBaseDir, ref, { scope: "recordRef" });
        text = readFileSync(res.realPath, "utf8");
      } catch (err) {
        if (err instanceof PathBoundaryError) {
          throw new OperationError("blocked", ISSUE_CODES.SCOPE_DENIED, "recordRef", "评测记录引用越出获准位置，已拒绝访问");
        }
        if (err instanceof ResourceError) {
          throw new OperationError("blocked", ISSUE_CODES.EVIDENCE_INCOMPLETE, "recordRef", "评测记录引用缺失或不可读");
        }
        throw new OperationError("blocked", ISSUE_CODES.EVIDENCE_INCOMPLETE, "recordRef", "评测记录引用无法安全解析");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new OperationError("blocked", ISSUE_CODES.EVIDENCE_INCOMPLETE, "recordRef", "评测记录引用不是合法 JSON");
      }
      if (!isPlainRecord(parsed)) {
        throw new OperationError("blocked", ISSUE_CODES.EVIDENCE_INCOMPLETE, "recordRef", "评测记录引用不是对象");
      }
      out.push({ record: parsed as unknown as EvidenceRecord, recordRef: ref, recordDigest: digestObject(parsed) });
    } else {
      out.push({ record: entry as EvidenceRecord, recordDigest: digestObject(entry) });
    }
  }
  return out;
}

function dedupeRuns(runs: LoadedRun[]): {
  duplicatesRun: Array<{ runId: string; count: number }>;
  duplicatesExec: Array<{ executionId: string; count: number }>;
} {
  const runMap = new Map<string, number>();
  const execMap = new Map<string, number>();
  for (const r of runs) {
    if (r.record.runId) runMap.set(r.record.runId, (runMap.get(r.record.runId) ?? 0) + 1);
    if (r.record.executionId) execMap.set(r.record.executionId, (execMap.get(r.record.executionId) ?? 0) + 1);
  }
  return {
    duplicatesRun: [...runMap.entries()].filter(([, c]) => c > 1).map(([runId, count]) => ({ runId, count })),
    duplicatesExec: [...execMap.entries()].filter(([, c]) => c > 1).map(([executionId, count]) => ({ executionId, count })),
  };
}

export function evaluateEvidenceSuite(
  suite: EvaluationSuite,
  candidateRef: string,
  campaignRunId: string,
  loadedRuns: LoadedRun[],
  opts: { maxDifferences?: number } = {},
): EvidenceEvaluation {
  const maxDifferences = opts.maxDifferences ?? 200;
  const allDiffs: Difference[] = [];
  const allUnchecked: UncheckedItem[] = [];
  const checks: RegressionCheck[] = [];

  // Candidate binding applies to all records for counter-evidence; campaign filtering for counting.
  const candidateAllRuns = loadedRuns.filter((r) => recordMatchesCandidate(r.record, candidateRef));
  const selectedRunsAll = loadedRuns.filter((r) => recordMatchesCampaign(r.record, campaignRunId));
  const candidateSelectedRuns = selectedRunsAll.filter((r) => recordMatchesCandidate(r.record, candidateRef));
  const candidateMismatchRunCount = selectedRunsAll.length - candidateSelectedRuns.length;

  // Integrity duplicates across all records belonging to this candidate (same id may not masquerade as independent runs).
  const globalDup = dedupeRuns(candidateAllRuns);
  const duplicateRunIds = globalDup.duplicatesRun;
  const duplicateExecutionIds = globalDup.duplicatesExec;
  const integrityFailed = duplicateRunIds.length > 0 || duplicateExecutionIds.length > 0;
  if (duplicateRunIds.length > 0) {
    allUnchecked.push({
      code: "duplicate_run_id",
      scope: "suite",
      reason: `同一候选的同一运行号被重复用于多次执行：${duplicateRunIds.map((d) => d.runId).join(", ")}；不得重复计次`,
    });
  }
  if (duplicateExecutionIds.length > 0) {
    allUnchecked.push({
      code: "duplicate_execution_id",
      scope: "suite",
      reason: `同一候选的同一执行号重复出现：${duplicateExecutionIds.map((d) => d.executionId).join(", ")}；不得重复计次`,
    });
  }

  for (const task of suite.tasks) {
    const reasons: string[] = [];
    const uncheckedCodes: string[] = [];
    const taskUnchecked: UncheckedItem[] = [];
    const addUnchecked = (code: string, reason: string, scope = task.taskId): void => {
      uncheckedCodes.push(code);
      taskUnchecked.push({ code, scope, reason });
    };
    const taskSelected = candidateSelectedRuns.filter((r) => r.record.taskId === task.taskId);
    const taskAll = candidateAllRuns.filter((r) => r.record.taskId === task.taskId);
    const matrix = matrixRequirements(task);
    const hostsRequired = Array.isArray(task.hostsRequired) && task.hostsRequired.length > 0 ? task.hostsRequired : ["shared"];
    const modesRequired = Array.isArray(task.invocationModesRequired) ? task.invocationModesRequired : [];
    const configuredMin = task.minIndependentRunsPerHost;
    const effectiveMin = Math.max(matrix.minRuns, typeof configuredMin === "number" ? configuredMin : 0);

    const check: RegressionCheck = {
      taskId: task.taskId,
      spec: task.spec,
      requirement: task.requirement,
      ac: task.ac,
      test: task.test,
      risk: task.risk,
      primaryLayer: task.primaryLayer,
      status: "NOT_PROVED",
      reasons,
      uncheckedCodes,
      runsCounted: 0,
      validRunsPerHost: {},
      validRunsPerHostByMode: {},
      requiredRunsPerHost: effectiveMin,
      hostsRequired,
      hostsCovered: [],
      holdoutHostsCovered: [],
      recoveryHostsCovered: [],
      invocationModesCovered: [],
      invocationModesCoveredByHost: {},
      publicBranchesCovered: [],
      independentReviewSatisfied: null,
      sideEffectCheckSatisfied: null,
      expectationSatisfied: null,
      evidenceRefs: [],
      runIds: taskSelected.map((r) => r.record.runId).sort(),
      outcomeClasses: [],
    };

    // Validate suite configuration did not lower mandatory matrix/contract conditions.
    if (task.expectedFileCount !== undefined && (typeof task.expectedFileCount !== "number" || !Number.isInteger(task.expectedFileCount) || task.expectedFileCount < 0)) {
      addUnchecked("invalid_suite_config", "task.expectedFileCount 必须是非负整数");
    }
    if (isPlainRecord(task.expectedOutcome) && task.expectedOutcome.expectedFileCount !== undefined) {
      const oc = task.expectedOutcome.expectedFileCount;
      if (typeof oc !== "number" || !Number.isInteger(oc) || oc < 0) {
        addUnchecked("invalid_suite_config", "expectedOutcome.expectedFileCount 必须是非负整数");
      } else if (typeof task.expectedFileCount === "number" && Number.isInteger(task.expectedFileCount) && task.expectedFileCount !== oc) {
        addUnchecked("invalid_suite_config", `task.expectedFileCount=${task.expectedFileCount} 与 expectedOutcome.expectedFileCount=${oc} 声明不一致`);
      }
    }
    if (task.expectationRequired === false) {
      addUnchecked("invalid_suite_config", "套件不得关闭独立预期要求（expectationRequired=false 无效）");
    }
    const distinctHosts = new Set(hostsRequired);
    if (distinctHosts.size !== hostsRequired.length) {
      addUnchecked("invalid_suite_config", `hostsRequired 包含重复宿主，不能替代独立宿主覆盖（当前：${hostsRequired.join(",")}）`);
    }
    const invalidHostIds = hostsRequired.filter((h) => !isCanonicalText(h) || !ALLOWED_HOST_IDS.has(h));
    if (invalidHostIds.length > 0) {
      addUnchecked("invalid_suite_config", `hostsRequired 含空白、别名或不支持的宿主标识：${invalidHostIds.map((h) => JSON.stringify(h)).join(",")}`);
    }
    const rawModes = Array.isArray(task.invocationModesRequired) ? task.invocationModesRequired : null;
    if (matrix.behavior) {
      const hostsOk = distinctHosts.size >= 2 && [...distinctHosts].every((h) => SUPPORTED_REAL_HOSTS.has(h)) && !distinctHosts.has("shared");
      if (!hostsOk) addUnchecked("invalid_suite_config", `L2/L3 任务必须逐宿主检查且至少覆盖两个不同受支持真实宿主（当前：${hostsRequired.join(",")}）`);
      if (!rawModes || rawModes.length === 0) {
        addUnchecked("invalid_suite_config", `${task.primaryLayer}/${task.risk} 行为任务必须声明非空 invocationModesRequired，不能以空调用方式要求削弱覆盖`);
      } else {
        const behaviorModes = new Set(["natural", "explicit", "autonomous", "plugin_scoped"]);
        const invalidModes = rawModes.filter((m) => !isCanonicalText(m) || !KNOWN_INVOCATION_MODES.has(m) || !behaviorModes.has(m));
        if (invalidModes.length > 0) addUnchecked("invalid_suite_config", `行为任务 invocationModesRequired 含非法/空白/非行为调用方式：${invalidModes.map((h) => JSON.stringify(h)).join(",")}`);
        if (new Set(rawModes).size !== rawModes.length) addUnchecked("invalid_suite_config", "invocationModesRequired 包含重复调用方式");
      }
      if (typeof configuredMin === "number" && configuredMin < matrix.minRuns) {
        addUnchecked("invalid_suite_config", `套件将 minIndependentRunsPerHost 设为 ${configuredMin}，低于 ${task.primaryLayer}/${task.risk} 最低要求 ${matrix.minRuns}`);
      }
      if (task.holdoutRequired === false && matrix.holdout) {
        addUnchecked("invalid_suite_config", `${task.risk} 风险要求留出变体，套件不得设 holdoutRequired=false`);
      }
      if (task.independentReviewRequired === false) {
        addUnchecked("invalid_suite_config", `${task.primaryLayer} 行为要求独立 Agent 复核，套件不得设 independentReviewRequired=false`);
      }
    } else if (rawModes) {
      const invalidModes = rawModes.filter((m) => !isCanonicalText(m) || !KNOWN_INVOCATION_MODES.has(m));
      if (invalidModes.length > 0) addUnchecked("invalid_suite_config", `invocationModesRequired 含非法/空白调用方式：${invalidModes.map((h) => JSON.stringify(h)).join(",")}`);
      if (new Set(rawModes).size !== rawModes.length) addUnchecked("invalid_suite_config", "invocationModesRequired 包含重复调用方式");
    }
    if (matrix.recovery && task.recoveryRequired === false) {
      addUnchecked("invalid_suite_config", `${task.primaryLayer}/${task.risk} 风险要求故障恢复验证，套件不得设 recoveryRequired=false`);
    }
    const requiredSe = requiresSideEffectCheck(task);
    if (task.sideEffectCheckRequired === false && requiredSe) {
      addUnchecked("invalid_suite_config", `${task.primaryLayer}/${task.risk}/${task.expectationKind ?? "pass"} 要求必要副作用检查，套件不得设 sideEffectCheckRequired=false`);
    }
    if (task.expectedOutcome !== undefined) {
      if (!isPlainRecord(task.expectedOutcome)) {
        addUnchecked("invalid_suite_config", "expectedOutcome 必须是对象");
      } else if (task.expectationKind === "rejection") {
        const raw = (task.expectedOutcome as Record<string, unknown>).status;
        const list = Array.isArray(raw) ? raw.map(norm) : typeof raw === "string" ? [norm(raw)] : [];
        if (list.some((st) => !REJECTION_STATUSES.has(st))) {
          addUnchecked("invalid_suite_config", "拒绝用例的 expectedOutcome.status 只能声明 rejected/blocked/denied，不能以 failed/error 冒充正确拒绝");
        }
      } else if (task.expectationKind === "failure") {
        const raw = (task.expectedOutcome as Record<string, unknown>).status;
        const list = Array.isArray(raw) ? raw.map(norm) : typeof raw === "string" ? [norm(raw)] : [];
        if (list.some((st) => !FAULT_STATUSES.has(st))) {
          addUnchecked("invalid_suite_config", "预期故障用例的 expectedOutcome.status 只能声明执行故障状态，不能以 rejected/blocked 或成功状态冒充");
        }
      }
    }
    if (task.expectationKind !== undefined && !EXPECTATION_KINDS.has(task.expectationKind)) {
      addUnchecked("invalid_suite_config", `expectationKind 非法：${String(task.expectationKind)}`);
    }

    // Reliable counter-evidence across the entire suite for this candidate (cannot be covered by later success).
    const seenFailureKeys = new Set<string>();
    const failureList: Array<{ rec: EvidenceRecord; failure: { code: string; reason: string; differences?: Difference[] }; run?: LoadedRun }> = [];
    for (const run of taskAll) {
      const analysis = analyzeRecord(run.record, task);
      if (analysis.failures.length > 0) {
        const key = `${run.record.runId}:${run.record.verdict}:${run.recordDigest}`;
        if (seenFailureKeys.has(key)) continue;
        seenFailureKeys.add(key);
        for (const f of analysis.failures) {
          failureList.push({ rec: run.record, failure: f, run });
        }
      }
    }
    if (failureList.length > 0) {
      check.status = "FAIL";
      const failureClasses = new Set<string>();
      for (const run of taskAll) {
        const analysis = analyzeRecord(run.record, task);
        if (analysis.failures.length > 0) failureClasses.add(classifyRecordOutcome(analysis, run.record, task));
      }
      check.outcomeClasses = [...failureClasses].sort();
      if (task.nA === true) reasons.push("N/A 不得隐藏或豁免可靠的失败反证");
      for (const item of failureList) {
        const rec = item.rec;
        reasons.push(`可靠失败反证（运行 ${rec.runId}，${item.failure.code}）：${item.failure.reason}`);
        if (item.failure.differences && item.failure.differences.length > 0) {
          allDiffs.push(...item.failure.differences.map((d) => ({ ...d, runId: rec.runId } as Difference)));
        } else {
          allDiffs.push({
            kind: "recorded_failure",
            level: "status",
            key: rec.runId,
            expected: { verdict: "PASS" },
            actual: { verdict: rec.verdict, code: item.failure.code, observed: rec.observed ?? null },
            detail: item.failure.reason,
          });
        }
        for (const ref of [...(rec.evidenceRefs ?? []), ...(item.run?.recordRef ? [item.run.recordRef] : [])]) {
          if (typeof ref === "string") check.evidenceRefs.push(ref);
        }
      }
      if (duplicateRunIds.length > 0 && taskAll.some((r) => duplicateRunIds.some((d) => d.runId === r.record.runId))) {
        addUnchecked("duplicate_run_id", "本任务存在同一运行号被重复使用");
      }
      if (duplicateExecutionIds.length > 0 && taskAll.some((r) => duplicateExecutionIds.some((d) => d.executionId === r.record.executionId))) {
        addUnchecked("duplicate_execution_id", "本任务存在同一执行号被重复使用");
      }
      allUnchecked.push(...taskUnchecked);
      checks.push(check);
      continue;
    }

    if (task.nA === true) {
      if (taskUnchecked.length > 0 || uncheckedCodes.includes("invalid_suite_config")) {
        check.status = "NOT_PROVED";
        reasons.push("N/A 不得消除非法套件配置或规避强制矩阵要求");
        for (const u of taskUnchecked) reasons.push(`${u.code}: ${u.reason}`);
      } else if (!task.nAReason || task.nAReason.trim().length === 0) {
        addUnchecked("na_reason_missing", "标记 N/A 但未说明预先核实的不适用理由");
        check.status = "NOT_PROVED";
      } else {
        check.status = "N/A";
        check.outcomeClasses = ["not_applicable"];
        reasons.push(`N/A: ${task.nAReason}`);
      }
      allUnchecked.push(...taskUnchecked);
      checks.push(check);
      continue;
    }

    if (taskSelected.length === 0) {
      addUnchecked("missing_runs", `未找到评估批次 ${campaignRunId} 下候选 ${candidateRef} 的执行记录`);
    }

    // Analyze selected runs for evidence problems and valid pass counting.
    const validCandidates: LoadedRun[] = [];
    const seenProblemKeys = new Set<string>();
    const pushProblem = (rec: EvidenceRecord, problem: { code: string; reason: string }, scope = task.taskId): void => {
      const key = `${problem.code}:${rec.runId}:${problem.reason}`;
      if (seenProblemKeys.has(key)) return;
      seenProblemKeys.add(key);
      addUnchecked(problem.code, problem.reason, scope);
    };
    let allExpectation = taskSelected.length > 0;
    let allReview = taskSelected.length > 0;
    let allSideEffect = taskSelected.length > 0;
    const outcomeClassSet = new Set<string>();
    for (const run of taskSelected) {
      const rec = run.record;
      const analysis = analyzeRecord(rec, task);
      outcomeClassSet.add(classifyRecordOutcome(analysis, rec, task));
      if (!isCanonicalText(rec.host) || !ALLOWED_HOST_IDS.has(rec.host) || (matrix.behavior && rec.host === "shared")) {
        analysis.problems.push({ code: "invalid_host", reason: `运行 ${rec.runId} 宿主标识无效或与任务层级不匹配：${JSON.stringify(rec.host ?? null)}` });
        analysis.usablePass = false;
      }
      for (const p of analysis.problems) {
        pushProblem(rec, p, p.code === "independent_review_missing" ? rec.host : task.taskId);
      }
      if (!analysis.expectationPresent) allExpectation = false;
      if ((task.independentReviewRequired || matrix.review) && !analysis.reviewPassed) allReview = false;
      if (requiredSe && analysis.sideEffectPassed !== true) allSideEffect = false;
      if (analysis.usablePass) validCandidates.push(run);
    }
    check.expectationSatisfied = taskSelected.length === 0 ? null : allExpectation;
    if (task.independentReviewRequired || matrix.review) check.independentReviewSatisfied = taskSelected.length === 0 ? null : allReview;
    if (requiredSe) check.sideEffectCheckSatisfied = taskSelected.length === 0 ? null : allSideEffect;

    // Deduplicate runId / executionId when counting valid runs.
    const seenRunIds = new Set<string>();
    const seenExecutionIds = new Set<string>();
    const validRuns: LoadedRun[] = [];
    for (const run of validCandidates) {
      const rec = run.record;
      if (seenRunIds.has(rec.runId)) continue;
      if (rec.executionId && seenExecutionIds.has(rec.executionId)) continue;
      seenRunIds.add(rec.runId);
      if (rec.executionId) seenExecutionIds.add(rec.executionId);
      validRuns.push(run);
    }

    const validByHost: Record<string, number> = {};
    const validByHostMode: Record<string, Record<string, number>> = {};
    const modesByHost: Record<string, string[]> = {};
    for (const host of hostsRequired) {
      validByHost[host] = 0;
      validByHostMode[host] = {};
      modesByHost[host] = [];
    }
    for (const run of validRuns) {
      const rec = run.record;
      if (!hostsRequired.includes(rec.host)) continue;
      validByHost[rec.host] = (validByHost[rec.host] ?? 0) + 1;
      const mode = rec.invocationMode ?? "unknown";
      validByHostMode[rec.host][mode] = (validByHostMode[rec.host][mode] ?? 0) + 1;
      if (!modesByHost[rec.host].includes(mode)) modesByHost[rec.host].push(mode);
    }
    for (const host of hostsRequired) modesByHost[host].sort();
    check.validRunsPerHost = validByHost;
    check.validRunsPerHostByMode = validByHostMode;
    check.invocationModesCoveredByHost = modesByHost;
    check.runsCounted = validRuns.filter((r) => hostsRequired.includes(r.record.host)).length;
    check.hostsCovered = hostsRequired.filter((h) => (validByHost[h] ?? 0) > 0);
    check.invocationModesCovered = [...new Set(Object.values(modesByHost).flat())].filter((m) =>
      hostsRequired.every((h) => modesByHost[h].includes(m)),
    );

    for (const host of hostsRequired) {
      if ((validByHost[host] ?? 0) < effectiveMin) {
        addUnchecked(
          "insufficient_runs",
          `宿主 ${host} 有效独立执行 ${validByHost[host] ?? 0} 次，少于要求的 ${effectiveMin} 次`,
          host,
        );
      }
    }
    if (modesRequired.length > 0) {
      for (const host of hostsRequired) {
        for (const mode of modesRequired) {
          if (!modesByHost[host].includes(mode)) {
            addUnchecked("missing_invocation_mode", `宿主 ${host} 缺少调用方式 ${mode} 的独立有效证据（逐宿主检查）`, `${host}:${mode}`);
          }
        }
      }
    }
    if (task.holdoutRequired === true || matrix.holdout) {
      for (const host of hostsRequired) {
        const holdoutValid = validRuns.some(
          (r) => r.record.host === host && r.record.isHoldout === true && safeEvidenceRef(r.record.holdoutRef),
        );
        if (holdoutValid) check.holdoutHostsCovered.push(host);
        else addUnchecked("holdout_missing", `宿主 ${host} 缺少有独立编号的留出运行记录`, host);
      }
    }
    if (task.recoveryRequired === true || matrix.recovery) {
      for (const host of hostsRequired) {
        const recoveryValid = validRuns.some((r) => {
          if (r.record.host !== host) return false;
          const rc = isPlainRecord(r.record.recoveryCheck) ? r.record.recoveryCheck : null;
          const checks = isPlainRecord(r.record.checks) ? r.record.checks : {};
          const viaRecovery = rc && rc.performed === true && typeof rc.evidenceRef === "string" && rc.evidenceRef.length > 0 && safeEvidenceRef(rc.evidenceRef);
          const viaChecks = checks.recoveryPerformed === true && typeof checks.recoveryEvidenceRef === "string" && checks.recoveryEvidenceRef.length > 0 && safeEvidenceRef(checks.recoveryEvidenceRef);
          return Boolean(viaRecovery || viaChecks);
        });
        if (recoveryValid) check.recoveryHostsCovered.push(host);
        else addUnchecked("recovery_missing", `宿主 ${host} 缺少恢复验证证据（关键风险要求）`, host);
      }
    }
    const publicBranches = Array.isArray(task.publicBranches) ? task.publicBranches.filter((b) => typeof b === "string" && b.length > 0) : [];
    if (publicBranches.length > 0) {
      for (const host of hostsRequired) {
        for (const branch of publicBranches) {
          const covered = validRuns.some((r) => {
            if (r.record.host !== host) return false;
            const checks = isPlainRecord(r.record.checks) ? r.record.checks : {};
            const branchId = (r.record as unknown as { branchId?: unknown }).branchId ?? checks.branchId;
            return branchId === branch;
          });
          if (covered && !check.publicBranchesCovered.includes(branch)) check.publicBranchesCovered.push(branch);
          if (!covered) addUnchecked("public_branch_missing", `宿主 ${host} 缺少公开分支 ${branch} 的有效运行`, `${host}:${branch}`);
        }
      }
    }
    if (duplicateRunIds.length > 0 && taskAll.some((r) => duplicateRunIds.some((d) => d.runId === r.record.runId))) {
      addUnchecked("duplicate_run_id", "本任务存在同一运行号被重复使用，不得重复计次");
    }
    if (duplicateExecutionIds.length > 0 && taskAll.some((r) => duplicateExecutionIds.some((d) => d.executionId === r.record.executionId))) {
      addUnchecked("duplicate_execution_id", "本任务存在同一执行号被重复使用，不得重复计次");
    }

    check.evidenceRefs = validRuns.flatMap((r) => [
      ...(r.record.evidenceRefs ?? []).filter((x): x is string => typeof x === "string"),
      ...(r.recordRef ? [r.recordRef] : []),
    ]);
    for (const u of taskUnchecked) reasons.push(`${u.code}${u.scope !== task.taskId ? `@${u.scope}` : ""}: ${u.reason}`);
    check.outcomeClasses = [...outcomeClassSet].sort();
    check.status = taskUnchecked.length === 0 && taskSelected.length > 0 ? "PASS" : "NOT_PROVED";
    allUnchecked.push(...taskUnchecked);
    checks.push(check);
  }

  const counts: Record<Verdict, number> = { PASS: 0, FAIL: 0, NOT_PROVED: 0, "N/A": 0 };
  for (const c of checks) counts[c.status] += 1;
  let overall: Verdict =
    counts.FAIL > 0
      ? "FAIL"
      : counts.NOT_PROVED > 0 || checks.length === 0 || integrityFailed
        ? "NOT_PROVED"
        : counts.PASS > 0
          ? "PASS"
          : "N/A";
  if (overall === "NOT_PROVED" && integrityFailed && counts.NOT_PROVED === 0) {
    // Integrity failures (duplicate run/execution ids) always prevent PASS.
    for (const c of checks) {
      if (c.status === "PASS") {
        c.status = "NOT_PROVED";
        c.reasons.push("suite integrity failure: duplicate runId/executionId prevents PASS");
        c.uncheckedCodes.push("duplicate_run_id");
      }
    }
    counts.PASS = 0;
    counts.NOT_PROVED += checks.length;
  }
  if (overall === "FAIL") {
    allDiffs.push({
      kind: "verdict_fail",
      level: "status",
      expected: "PASS",
      actual: "FAIL",
      detail: "同一候选版本存在可靠失败反证或副作用违例，优先级高于重跑成功",
    });
  }

  return {
    suiteId: suite.suiteId,
    candidateRef,
    runId: campaignRunId,
    verdict: overall,
    checks,
    differences: allDiffs.slice(0, maxDifferences),
    unchecked: allUnchecked,
    forbiddenSelfReviewValues: FORBIDDEN_SELF_REVIEW_VALUES,
    candidateMismatchRunCount,
    integrity: { duplicateRunIds, duplicateExecutionIds },
    counts,
  };
}

export function runVerifyRegression(ctx: OperationContext): OperationResult {
  const input = ctx.request.input as {
    suiteRef: string;
    candidateRef: string;
    runId: string;
    options?: { maxDifferences?: number };
  };
  const refCtx = refContextBaseDir(ctx.packageRoot, ctx.hostContext);
  let suiteValue: unknown;
  try {
    suiteValue = readJsonRef(input.suiteRef, refCtx, "suiteRef").value;
  } catch (err) {
    if (err instanceof OperationError && err.issue.code === ISSUE_CODES.REFERENCE_MISSING) {
      throw new OperationError("blocked", ISSUE_CODES.EXPECTATION_MISSING, "suiteRef", "评估套件或独立预期缺失");
    }
    throw err;
  }
  if (!isPlainRecord(suiteValue)) {
    throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, "suiteRef", "suiteRef 必须指向 JSON 对象");
  }
  const suite = suiteValue as unknown as EvaluationSuite;
  if (
    suite.suiteVersion !== 1 ||
    typeof suite.suiteId !== "string" ||
    !Array.isArray(suite.tasks) ||
    suite.tasks.length === 0 ||
    !Array.isArray(suite.runs)
  ) {
    throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, "suiteRef", "评估套件结构无效");
  }
  for (const t of suite.tasks) {
    if (
      !isPlainRecord(t) ||
      typeof t.taskId !== "string" ||
      typeof t.spec !== "string" ||
      typeof t.requirement !== "string" ||
      typeof t.ac !== "string" ||
      typeof t.test !== "string" ||
      !["normal", "important", "critical"].includes(String(t.risk)) ||
      !["L1", "L2", "L3", "L4"].includes(String(t.primaryLayer))
    ) {
      throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, "suiteRef", "评估任务字段不完整或风险层级非法");
    }
  }
  const suiteResolved = resolveRefPath(input.suiteRef, refCtx);
  const suiteBaseDir = input.suiteRef.startsWith("pkg:") ? refCtx.baseDir : dirname(suiteResolved.real);
  let loadedRuns: LoadedRun[];
  try {
    loadedRuns = loadSuiteRuns(suite, ctx.packageRoot, suiteBaseDir);
  } catch (err) {
    if (err instanceof OperationError) throw err;
    throw new OperationError("blocked", ISSUE_CODES.EVIDENCE_INCOMPLETE, "suiteRef", "无法读取评估记录");
  }
  const schema = loadSchemaFile(ctx.packageRoot, "schemas/v1/evaluation-suite.schema.json");
  void schema;
  const evidenceSchema = loadSchemaFile(ctx.packageRoot, "schemas/v1/evidence-record.schema.json") as JsonSchema;
  for (const r of loadedRuns) {
    const check = validateSchema(evidenceSchema, r.record);
    if (!check.valid) {
      throw new OperationError(
        "blocked",
        ISSUE_CODES.INVALID_INPUT,
        "recordRef",
        `证据记录 ${r.record.runId ?? "unknown"} 缺少必要字段: ${check.errors
          .slice(0, 3)
          .map((e) => `${e.path} ${e.message}`)
          .join("; ")}`,
      );
    }
  }
  const evalResult = evaluateEvidenceSuite(suite, input.candidateRef, input.runId, loadedRuns, {
    maxDifferences: input.options?.maxDifferences,
  });
  const data = {
    verdict: evalResult.verdict,
    checks: evalResult.checks,
    differences: evalResult.differences,
    unchecked: evalResult.unchecked,
    counts: evalResult.counts,
    suiteId: evalResult.suiteId,
    candidateRef: evalResult.candidateRef,
    runId: evalResult.runId,
    candidateMismatchRunCount: evalResult.candidateMismatchRunCount,
    integrity: evalResult.integrity,
    totalDifferences: evalResult.differences.length,
  };
  const issues: Issue[] = [];
  if (evalResult.verdict === "FAIL") {
    issues.push(
      makeIssue(
        ISSUE_CODES.MISMATCH,
        "regression",
        "after_check",
        "同一候选版本存在可靠失败反证、观察/评审矛盾或副作用违例，不能由重跑成功覆盖",
      ),
    );
    return { status: "failed", data, issues, evidenceRefs: [] };
  }
  if (evalResult.verdict === "NOT_PROVED") {
    const hasExpectationMissing = evalResult.unchecked.some((u) => u.code === "expectation_missing");
    issues.push(
      makeIssue(
        hasExpectationMissing ? ISSUE_CODES.EXPECTATION_MISSING : ISSUE_CODES.EVIDENCE_INCOMPLETE,
        "regression",
        "after_check",
        hasExpectationMissing
          ? "缺少独立预期，验收结论保留 NOT_PROVED"
          : "必要证据不完整或套件配置降低要求，验收结论保留 NOT_PROVED",
      ),
    );
    return { status: "blocked", data, issues, evidenceRefs: [] };
  }
  return { status: "ok", data, evidenceRefs: [] };
}

export function fullSuiteDigest(suite: unknown, loadedRuns: LoadedRun[]): string {
  return digestObject({ suite: canonicalJson(suite), runs: loadedRuns.map((r) => r.recordDigest) });
}
