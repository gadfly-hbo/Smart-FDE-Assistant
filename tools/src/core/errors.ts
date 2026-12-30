import type { Issue, RetryPolicy, Status } from "./types.ts";

export const EXIT_CODES: Record<Status, number> = {
  ok: 0,
  partial: 2,
  blocked: 3,
  failed: 1,
};

export const ISSUE_CODES = {
  INVALID_INPUT: "INVALID_INPUT",
  CONTRACT_INCOMPATIBLE: "CONTRACT_INCOMPATIBLE",
  SCOPE_DENIED: "SCOPE_DENIED",
  RUNTIME_MISSING: "RUNTIME_MISSING",
  PACKAGE_INVALID: "PACKAGE_INVALID",
  RESOURCE_MISSING: "RESOURCE_MISSING",
  REFERENCE_MISSING: "REFERENCE_MISSING",
  EXPECTATION_MISSING: "EXPECTATION_MISSING",
  MISMATCH: "MISMATCH",
  EVIDENCE_INCOMPLETE: "EVIDENCE_INCOMPLETE",
  WRITE_FAILED: "WRITE_FAILED",
  CAPABILITY_NOT_AVAILABLE: "CAPABILITY_NOT_AVAILABLE",
  IDENTITY_CONFLICT: "IDENTITY_CONFLICT",
  REVISION_CONFLICT: "REVISION_CONFLICT",
  SCHEMA_INCOMPATIBLE: "SCHEMA_INCOMPATIBLE",
  BACKUP_MISMATCH: "BACKUP_MISMATCH",
  SOURCE_CHANGED: "SOURCE_CHANGED",
  ENDPOINT_UNKNOWN: "ENDPOINT_UNKNOWN",
  TARGET_EXISTS: "TARGET_EXISTS",
  VERSION_CHANGED: "VERSION_CHANGED",
  STORAGE_CORRUPT: "STORAGE_CORRUPT",
  REFERENCE_ESCAPE: "PATH_BOUNDARY_DENIED",
} as const;

export function makeIssue(
  code: string,
  scope: string,
  retry: RetryPolicy,
  message: string,
): Issue {
  return { code, scope: sanitizeScope(scope), retry, message };
}

export function sanitizeScope(scope: string): string {
  const s = String(scope ?? "request");
  if (s.length === 0) return "request";
  if (s.includes("/") || s.includes("\\") || /^[A-Za-z]:/.test(s)) {
    const parts = s.split(/[\\/]/).filter(Boolean);
    const base = parts.length > 0 ? parts[parts.length - 1] : "locator";
    return base.length > 64 ? base.slice(0, 64) : base;
  }
  return s.length > 120 ? s.slice(0, 120) : s;
}

export function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const msg = err.message.replace(/\/[^\s"'`,;:]+/g, "<path>");
    return msg.slice(0, 400);
  }
  return "操作失败";
}
