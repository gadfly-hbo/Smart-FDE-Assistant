import { validateSchema } from "./json-schema.ts";
import { EXIT_CODES, ISSUE_CODES, makeIssue, safeErrorMessage } from "./errors.ts";
import { bindingDeniedIssue, resolveRequestBinding } from "./binding.ts";
import type { BindingResolution } from "./binding.ts";
import type { OperationDefinition, OperationRegistry, RequestEnvelope, ResponseEnvelope, Status } from "./types.ts";
import { CONTRACT_VERSION } from "./types.ts";

export interface ParsedEnvelopeResult {
  ok: boolean;
  request?: RequestEnvelope;
  response?: ResponseEnvelope;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorResponse(
  requestId: string | null,
  operation: string,
  status: Status,
  issues: Issue[],
  data: unknown = null,
  evidenceRefs: string[] = [],
): ResponseEnvelope {
  const safeIssues = issues.length > 0
    ? issues
    : [makeIssue(ISSUE_CODES.INVALID_INPUT, operation, "never", "请求未能完成")];
  return {
    contractVersion: CONTRACT_VERSION,
    requestId,
    operation,
    status,
    data,
    issues: safeIssues,
    evidenceRefs,
  };
}

export function parseEnvelope(rawText: string, operation: string): ParsedEnvelopeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: errorResponse(null, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "request", "never", "请求正文不是合法 JSON"),
      ]),
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      response: errorResponse(null, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "request", "never", "请求必须是 JSON 对象"),
      ]),
    };
  }
  const requestId =
    typeof parsed.requestId === "string" && parsed.requestId.trim().length > 0
      ? parsed.requestId
      : null;
  if (requestId === null) {
    return {
      ok: false,
      response: errorResponse(null, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "requestId", "never", "缺少或无效的 requestId"),
      ]),
    };
  }
  if (parsed.contractVersion === undefined) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "contractVersion", "never", "缺少 contractVersion"),
      ]),
    };
  }
  if (
    typeof parsed.contractVersion !== "number" ||
    !Number.isInteger(parsed.contractVersion) ||
    parsed.contractVersion <= 0
  ) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "contractVersion", "never", "contractVersion 必须是正整数"),
      ]),
    };
  }
  if (parsed.contractVersion !== CONTRACT_VERSION) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(
          ISSUE_CODES.CONTRACT_INCOMPATIBLE,
          "contractVersion",
          "never",
          `不支持契约主版本 ${parsed.contractVersion}，本工具支持 ${CONTRACT_VERSION}`,
        ),
      ]),
    };
  }
  if (!isPlainObject(parsed.input)) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "input", "never", "input 必须是对象"),
      ]),
    };
  }
  if (Object.prototype.hasOwnProperty.call(parsed.input, "bindingRef")) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "input", "never", "bindingRef 不能在 input 中覆盖"),
      ]),
    };
  }
  if (parsed.bindingRef !== undefined && (typeof parsed.bindingRef !== "string" || parsed.bindingRef.length === 0)) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "bindingRef", "never", "bindingRef 必须是非空字符串"),
      ]),
    };
  }
  if (parsed.operationKey !== undefined && (typeof parsed.operationKey !== "string" || parsed.operationKey.length === 0)) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "operationKey", "never", "operationKey 必须是非空字符串"),
      ]),
    };
  }
  if (
    parsed.expectedRevision !== undefined &&
    (typeof parsed.expectedRevision !== "number" ||
      !Number.isInteger(parsed.expectedRevision) ||
      parsed.expectedRevision <= 0)
  ) {
    return {
      ok: false,
      response: errorResponse(requestId, operation, "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "expectedRevision", "never", "expectedRevision 必须是正整数"),
      ]),
    };
  }
  const request: RequestEnvelope = {
    contractVersion: parsed.contractVersion,
    requestId,
    input: parsed.input,
    bindingRef: parsed.bindingRef as string | undefined,
    operationKey: parsed.operationKey as string | undefined,
    expectedRevision: parsed.expectedRevision as number | undefined,
  };
  return { ok: true, request };
}

function normalizeIssues(status: Status, rawIssues: Issue[] | undefined, operation: string, idempotent: boolean): Issue[] {
  const issues = (rawIssues ?? []).map((issue) => {
    const retry = issue.retry === "safe" && !idempotent ? "after_check" : issue.retry;
    return { ...issue, retry };
  });
  if (status !== "ok" && issues.length === 0) {
    issues.push(makeIssue(ISSUE_CODES.INVALID_INPUT, operation, "never", "操作未成功但未提供问题说明"));
  }
  if (status === "ok" && issues.length > 0) {
    const nonBlocking = issues.filter((i) => i.retry === "after_check");
    if (nonBlocking.length > 0) {
      return issues;
    }
    return issues.map((i) => ({ ...i }));
  }
  return issues;
}

export interface CliRunOptions {
  registry: OperationRegistry;
  argv: string[];
  rawInput: string;
  packageRoot: string;
  bindingResolver?: (request: RequestEnvelope, operation: OperationDefinition) => Promise<import("./binding.ts").BindingResolution> | import("./binding.ts").BindingResolution;
  hostContext?: Record<string, unknown>;
}

export interface CliRunOutcome {
  response: ResponseEnvelope;
  exitCode: number;
  stdout: string;
}

export async function runCliRequest(opts: CliRunOptions): Promise<CliRunOutcome> {
  const [group, action] = opts.argv;
  if (!group || !action) {
    const response = errorResponse(null, "cli.usage", "blocked", [
      makeIssue(ISSUE_CODES.INVALID_INPUT, "cli", "never", "命令格式为 sfde <组> <操作> --json --input <文件或 ->"),
    ]);
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  }
  const op = opts.registry.getByCli(group, action);
  if (!op) {
    const response = errorResponse(null, `${group}.${action}`, "blocked", [
      makeIssue(ISSUE_CODES.INVALID_INPUT, "cli", "never", "未知操作组或操作名"),
    ]);
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  }
  const parsed = parseEnvelope(opts.rawInput, op.name);
  if (!parsed.ok || !parsed.request) {
    const response = parsed.response!;
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  }
  const request = parsed.request;
  const schemaCheck = validateSchema(op.inputSchema, request.input);
  if (!schemaCheck.valid) {
    const issues = schemaCheck.errors.slice(0, 12).map((err) =>
      makeIssue(
        ISSUE_CODES.INVALID_INPUT,
        err.path.replace(/^\$\/?/, "") || "input",
        "never",
        `${err.keyword}: ${err.message}`,
      ),
    );
    const response = errorResponse(request.requestId, op.name, "blocked", issues);
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  }
  if (op.status !== "implemented" || typeof op.handler !== "function") {
    const response = errorResponse(request.requestId, op.name, "blocked", [
      makeIssue(
        ISSUE_CODES.CAPABILITY_NOT_AVAILABLE,
        op.name,
        "never",
        `本批次未实现操作 ${op.name}（主责 ${op.ownerSpec}）`,
      ),
    ]);
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  }
  const resolver = opts.bindingResolver ?? resolveRequestBinding;
  let bindingRes: BindingResolution;
  try {
    bindingRes = await resolver(request, op);
  } catch {
    bindingRes = { required: op.requiresBinding, verified: null, denied: true, reason: "binding_error" };
  }
  if (bindingRes.denied) {
    const response = errorResponse(request.requestId, op.name, "blocked", [bindingDeniedIssue(op.name)]);
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  }
  try {
    const result = await op.handler({
      request,
      operation: op,
      packageRoot: opts.packageRoot,
      binding: bindingRes.verified,
      hostContext: opts.hostContext,
    });
    const issues = normalizeIssues(result.status, result.issues, op.name, op.idempotent);
    const response: ResponseEnvelope = {
      contractVersion: CONTRACT_VERSION,
      requestId: request.requestId,
      operation: op.name,
      status: result.status,
      data: result.data ?? null,
      issues,
      evidenceRefs: result.evidenceRefs ?? [],
    };
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  } catch (err) {
    const code = (err as { code?: string })?.code === ISSUE_CODES.PACKAGE_INVALID
      ? ISSUE_CODES.PACKAGE_INVALID
      : (err as { issue?: { code?: string } })?.issue?.code ?? ISSUE_CODES.WRITE_FAILED;
    const scope = (err as { issue?: { scope?: string } })?.issue?.scope ?? op.name;
    const message = (err as { issue?: { message?: string } })?.issue?.message ?? safeErrorMessage(err);
    const declaredStatus = (err as { status?: string })?.status;
    const status: Status =
      declaredStatus === "blocked" || declaredStatus === "partial" || declaredStatus === "ok"
        ? (declaredStatus as Status)
        : code === ISSUE_CODES.SCOPE_DENIED || code === ISSUE_CODES.INVALID_INPUT
          ? "blocked"
          : "failed";
    const response = errorResponse(request.requestId, op.name, status, [
      makeIssue(code, scope, "never", message),
    ]);
    return { response, exitCode: EXIT_CODES[response.status], stdout: JSON.stringify(response) };
  }
}
