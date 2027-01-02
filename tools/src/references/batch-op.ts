import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import type { Issue, OperationContext, OperationResult, Status } from "../core/types.ts";
import { REFERENCE_TARGET_LIMIT } from "../approval/context.ts";
import type { ControlledReferenceEntry } from "../approval/reference-endpoint.ts";
import { REVOKED_DURING_BATCH_MESSAGE, authorizeReferenceOperation, referenceDenied } from "./authorize.ts";

/**
 * SFDE-07 (B03-1C-02-B1) · production C04 handlers for `reference.check` and `reference.verify`.
 *
 * Input (C04): `references` = [{ ref, expectedVersion? }], plus the optional B1 `purpose` that
 * selects the approval when several cover the request. Nothing in the input can grant anything.
 *
 * Order (C04: denial before access, whole batch first):
 *   1. input shape: non-empty, ≤ REFERENCE_TARGET_LIMIT, no duplicated ref (an ambiguous request);
 *   2. A–D of ./authorize.ts for the WHOLE request: every ref must be inside ONE approval that also
 *      covers this operation; one unapproved ref refuses the whole batch with SCOPE_DENIED, zero
 *      queries, no count of approved targets, no write;
 *   3. per item, validity (call binding + approval + capability generation + execution) is re-checked
 *      BEFORE each lookup, AFTER each return (normal or exceptional) and BEFORE delivery; a
 *      revocation, expiry (including the 60 s call binding) or capability change mid-batch stops the
 *      remaining items, discards the late result and delivers nothing;
 *   4. items: ref / locationState / versionState / limitations, overall limitations. The raw original-end
 *      version is NEVER part of a check/verify answer (B1-FIX R04): only `reference.inspect` may
 *      return it; here it is only compared against expectedVersion to derive versionState.
 *
 * Semantics:
 *   check  -> locationState only. `missing` (original withdrawn/absent at the approved original end)
             is the only case that reports REFERENCE_MISSING. versionState is compared only when the
             request gave expectedVersion; otherwise it is `unknown` and never `matched`.
 *   verify -> compares the CURRENT identity (entryRef + enterprise + project as returned by the
 *             original end) and the current version with the expected one. A different version is
             `changed` + VERSION_CHANGED. An unknown version (null or whitespace-only at the
             original end) or a missing expectedVersion is `unknown` and never `matched`. An entry
             whose identity differs is NOT the same object: it is never used to answer for the
             requested ref.
 *   Business equivalence is never inferred: only identity and version strings are compared, and
 *   meaningful version values are compared exactly as given (never trimmed or rewritten).
 *
 * Status (C04): ok/0 only when every item is answered (check: located; verify: matched);
 * partial/2 only when at least one item is an independent valid fact and others are not;
 * blocked/3 when nothing is usable without a fault (all missing / unknown / changed);
 * failed/1 when nothing is usable and the original end was unreachable or answered off-identity.
 */

type BatchKind = "check" | "verify";

export type ReferenceLocationState = "located" | "missing" | "unknown";
export type ReferenceVersionState = "matched" | "changed" | "unknown";

export interface ReferenceBatchItem {
  ref: string;
  locationState: ReferenceLocationState;
  versionState: ReferenceVersionState;
  limitations: string[];
}

interface ParsedReference {
  ref: string;
  expectedVersion?: string;
}

const OVERALL_LIMITATIONS = ["仅比较原端当前身份与版本字符串，不推断业务等价性，也不判断其能否满足新需求"];

function invalidInput(operation: string, scope: string, message: string): OperationResult {
  return { status: "blocked", data: null, issues: [makeIssue(ISSUE_CODES.INVALID_INPUT, scope, "never", message)] };
}

/**
 * Shape rules the JSON schema cannot express: non-empty, bounded, no duplicated ref. Pure input
 * validation — it reveals nothing about approvals or the original end and precedes authorization
 * exactly like the schema check does.
 */
export function parseReferenceBatch(input: Record<string, unknown>, operation: string): { ok: true; refs: ParsedReference[]; purpose?: string } | { ok: false; result: OperationResult } {
  const list = input.references;
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, result: invalidInput(operation, "references", "references 须为非空数组：[{ref, expectedVersion?}]") };
  }
  if (list.length > REFERENCE_TARGET_LIMIT) {
    return { ok: false, result: invalidInput(operation, "references", `单次最多核验 ${REFERENCE_TARGET_LIMIT} 条引用`) };
  }
  const refs: ParsedReference[] = [];
  for (const raw of list as unknown[]) {
    const item = raw as { ref?: unknown; expectedVersion?: unknown };
    if (typeof item.ref !== "string" || item.ref.trim().length === 0) {
      return { ok: false, result: invalidInput(operation, "references.ref", "每条引用须含非空 ref") };
    }
    // B1-FIX R03: an explicit whitespace-only expectation is not a version; the whole batch is refused
    // as input before any authorization question or lookup, exactly like an empty string.
    if (item.expectedVersion !== undefined && (typeof item.expectedVersion !== "string" || item.expectedVersion.trim().length === 0)) {
      return { ok: false, result: invalidInput(operation, "references.expectedVersion", "expectedVersion 须为含可见字符的非空字符串或省略") };
    }
    if (refs.some((r) => r.ref === item.ref)) {
      return { ok: false, result: invalidInput(operation, "references", "references 含重复 ref，请求范围模糊") };
    }
    refs.push(item.expectedVersion === undefined ? { ref: item.ref } : { ref: item.ref, expectedVersion: item.expectedVersion });
  }
  const purpose = input.purpose;
  if (purpose !== undefined && (typeof purpose !== "string" || purpose.trim().length === 0)) {
    return { ok: false, result: invalidInput(operation, "purpose", "purpose 须为非空字符串或省略") };
  }
  return { ok: true, refs, purpose: typeof purpose === "string" ? purpose : undefined };
}

/**
 * B1-FIX R03: a whitespace-only original-end version carries no information and is the unknown
 * `null`; any meaningful value is returned exactly as the original end gave it (never trimmed).
 */
function currentVersion(entry: ControlledReferenceEntry): string | null {
  return typeof entry.version === "string" && entry.version.trim().length > 0 ? entry.version : null;
}

/** The original end answered for a different object or outside the approved enterprise/project. */
function offIdentity(entry: ControlledReferenceEntry, ref: string, approval: { enterpriseRef: string; projectScope: string }): boolean {
  return entry.entryRef !== ref || entry.enterpriseRef !== approval.enterpriseRef || entry.projectScope !== approval.projectScope;
}

async function runReferenceBatch(ctx: OperationContext, kind: BatchKind): Promise<OperationResult> {
  const operation = ctx.operation.name;
  const parsed = parseReferenceBatch(ctx.request.input, operation);
  if (!parsed.ok) return parsed.result;

  // Whole batch first: one unapproved target refuses everything before any lookup.
  const auth = authorizeReferenceOperation(ctx, { targets: parsed.refs.map((r) => r.ref), purpose: parsed.purpose });
  if (!("live" in auth)) return auth;
  const { approval: a, live, stillValid } = auth;
  const revokedMidBatch = () => referenceDenied(operation, "binding_or_approval_invalid_during_batch", REVOKED_DURING_BATCH_MESSAGE);

  const items: ReferenceBatchItem[] = [];
  const issues: Issue[] = [];
  /** Internal only (B1-FIX R04): the raw original-end version per item, never delivered by check/verify. */
  const versions: Array<string | null> = [];
  const unknownItem = (ref: string, limitation: string, message: string): void => {
    items.push({ ref, locationState: "unknown", versionState: "unknown", limitations: [limitation] });
    versions.push(null);
    issues.push(makeIssue(ISSUE_CODES.ENDPOINT_UNKNOWN, ref, "after_check", message));
  };

  for (const r of parsed.refs) {
    // Validity (binding / approval / capability / execution) immediately before each access.
    if (!stillValid()) return revokedMidBatch();
    let entry: ControlledReferenceEntry | null;
    try {
      entry = await live.provider.inspect({ entryRef: r.ref, enterpriseRef: a.enterpriseRef, projectScope: a.projectScope, purpose: a.purpose, sessionId: a.contextKey });
    } catch {
      // B1-FIX R01: an exceptional return is a return too — a call binding that expired (60 s) or an
      // approval revoked while the end was failing stops the batch here; nothing of it is delivered.
      if (!stillValid()) return revokedMidBatch();
      unknownItem(r.ref, "受控原端本次不可达，未取得核验结果", "受控原端本次不可达，该项未取得核验结果");
      continue;
    }
    // Revocation / expiry (call binding or approval) / capability change while this item was being
    // read: stop, discard the late result, deliver nothing.
    if (!stillValid()) return revokedMidBatch();
    if (entry && offIdentity(entry, r.ref, a)) {
      unknownItem(r.ref, "原端返回的身份与获准对象不一致，不认作同一对象，未采用其结果", "原端返回的身份与获准对象不一致，不认作同一对象，未采用其结果");
      continue;
    }
    if (!entry || entry.status !== "active") {
      // The original is withdrawn or absent: nothing of the stale record (owner, version, notes) is used.
      items.push({ ref: r.ref, locationState: "missing", versionState: "unknown", limitations: ["原件在获准原端缺失或已失效，需核实或重新绑定"] });
      versions.push(null);
      issues.push(makeIssue(ISSUE_CODES.REFERENCE_MISSING, r.ref, "after_check", "获准引用的原件缺失或已失效"));
      continue;
    }
    const limitations = Array.isArray(entry.limitations) ? [...entry.limitations] : [];
    const version = currentVersion(entry);
    const expected = r.expectedVersion;
    let versionState: ReferenceVersionState = "unknown";
    if (kind === "check") {
      if (version === null) limitations.push("原端版本未知，不得推定一致");
      if (expected === undefined) limitations.push("未提供预期版本，未做版本比较");
      else if (version !== null) versionState = expected === version ? "matched" : "changed";
      if (versionState === "changed") issues.push(makeIssue(ISSUE_CODES.VERSION_CHANGED, r.ref, "after_check", "当前版本与请求给出的预期版本不同"));
    } else {
      if (version === null) {
        limitations.push("原端版本未知，不得推定一致");
        issues.push(makeIssue(ISSUE_CODES.EVIDENCE_INCOMPLETE, r.ref, "after_check", "原端版本未知，无法比较，不得推定一致"));
      } else if (expected === undefined) {
        limitations.push("未提供预期版本，不得推定一致");
        issues.push(makeIssue(ISSUE_CODES.EVIDENCE_INCOMPLETE, r.ref, "after_check", "未提供预期版本，无法比较，不得推定一致"));
      } else if (expected === version) {
        versionState = "matched";
      } else {
        versionState = "changed";
        limitations.push("当前版本与预期版本不同，需重新核验依赖该版本的结论");
        issues.push(makeIssue(ISSUE_CODES.VERSION_CHANGED, r.ref, "after_check", "当前版本与预期版本不同"));
      }
    }
    items.push({ ref: r.ref, locationState: "located", versionState, limitations });
    versions.push(version);
  }

  // Validity (binding / approval / capability / execution) re-checked before delivery: nothing of a
  // revoked or expired batch is delivered.
  if (!stillValid()) return revokedMidBatch();

  const n = items.length;
  const faults = items.filter((i) => i.locationState === "unknown").length;
  // A located item whose (optional) expected version differs is not counted as a clean fact, so a
  // VERSION_CHANGED never accompanies exit code 0.
  const usable = kind === "check" ? items.filter((i) => i.locationState === "located" && i.versionState !== "changed").length : items.filter((i) => i.versionState === "matched").length;
  let status: Status;
  if (usable === n) status = "ok";
  else if (usable > 0) status = "partial";
  else if (faults > 0) status = "failed";
  else status = "blocked";

  const limitations = [...OVERALL_LIMITATIONS];
  if (versions.some((v, i) => v === null && items[i].locationState === "located")) limitations.push("存在原端版本未知的项，不得推定一致");
  if (items.some((i) => i.limitations.some((l) => l.startsWith("未提供预期版本")))) limitations.push("存在未提供预期版本、未做版本比较的项，其 versionState 为 unknown");
  if (kind === "verify" && items.some((i) => i.versionState === "changed")) limitations.push("存在版本已变化的项，依赖旧版本的结论需重新核验");

  if (status === "failed") {
    // Pure fault with no usable fact: the per-item answers are not trusted, so no data is returned.
    return { status, data: null, issues };
  }
  return { status, data: { items, limitations }, issues };
}

export async function runReferenceCheck(ctx: OperationContext): Promise<OperationResult> {
  return runReferenceBatch(ctx, "check");
}

export async function runReferenceVerify(ctx: OperationContext): Promise<OperationResult> {
  return runReferenceBatch(ctx, "verify");
}
