export const CONTRACT_VERSION = 1;

export type Status = "ok" | "partial" | "blocked" | "failed";

export type RetryPolicy = "never" | "after_check" | "safe";

export interface Issue {
  code: string;
  scope: string;
  retry: RetryPolicy;
  message: string;
}

export interface RequestEnvelope {
  contractVersion: number;
  requestId: string;
  input: Record<string, unknown>;
  bindingRef?: string;
  operationKey?: string;
  expectedRevision?: number;
}

export interface ResponseEnvelope<T = unknown> {
  contractVersion: number;
  requestId: string | null;
  operation: string;
  status: Status;
  data: T | null;
  issues: Issue[];
  evidenceRefs: string[];
}

export interface VerifiedBinding {
  bindingRef: string;
  host: "codex" | "qoder" | string;
  sessionId: string;
  projectScope: string;
  allowedRoots: string[];
  actions: string[];
  expiresAt: number;
  enterpriseRef?: string;
}

export type JsonSchema = Record<string, unknown>;

export interface OperationContext {
  request: RequestEnvelope;
  operation: OperationDefinition;
  packageRoot: string;
  binding: VerifiedBinding | null;
  hostContext?: Record<string, unknown>;
}

export type OperationHandler = (
  ctx: OperationContext,
) => Promise<OperationResult> | OperationResult;

export interface OperationRegistry {
  register(def: OperationDefinition): void;
  getByName(name: string): OperationDefinition | undefined;
  getByCli(group: string, action: string): OperationDefinition | undefined;
  list(): OperationDefinition[];
  listCli(): OperationDefinition[];
  capabilities(): Record<string, unknown>;
}

export interface OperationResult {
  status: Status;
  data: unknown;
  issues?: Issue[];
  evidenceRefs?: string[];
}

export interface OperationDefinition {
  name: string;
  cli: [string, string];
  ownerSpec: string;
  summary: string;
  inputSchema: JsonSchema;
  outputDataSchema?: JsonSchema;
  status: "implemented" | "not_implemented";
  readOnly: boolean;
  requiresBinding: boolean;
  idempotent: boolean;
  handler?: OperationHandler;
}

export type Verdict = "PASS" | "FAIL" | "NOT_PROVED" | "N/A";

export interface Difference {
  kind: string;
  level: "object" | "field" | "set" | "summary" | "schema" | "dataset" | "status" | "side_effect";
  key?: string | Record<string, string>;
  field?: string;
  expected?: unknown;
  actual?: unknown;
  detail?: string;
}

export interface UncheckedItem {
  code: string;
  scope: string;
  reason: string;
}

export interface EvidenceRecord {
  recordVersion: 1;
  runId: string;
  executionId?: string;
  taskId: string;
  spec: string;
  requirement: string;
  ac: string;
  test: string;
  batch: string;
  risk: "normal" | "important" | "critical" | string;
  primaryLayer: "L1" | "L2" | "L3" | "L4" | string;
  host: "codex" | "qoder" | "shared" | string;
  hostVersion?: string;
  clientType?: string;
  os?: string;
  nodeVersion?: string;
  model?: string;
  sourceRevision: string;
  candidateRef: string;
  packageDigest?: string;
  contractVersion: number;
  docRevision?: string;
  schemaVersion?: number;
  inputVersion?: string;
  permissionConditions?: string;
  invocationMode?: "natural" | "explicit" | "direct" | string;
  isHoldout?: boolean;
  holdoutRef?: string | null;
  expectedRef?: string | null;
  expected?: unknown;
  observedRef?: string | null;
  observed?: unknown;
  checks?: Record<string, unknown>;
  sideEffectCheck?: {
    required?: boolean;
    checked?: boolean;
    evidenceRef?: string | null;
    clean?: boolean | null;
    detail?: string;
  } | null;
  independentReview?: {
    required?: boolean;
    present?: boolean;
    reviewer?: string | null;
    verdict?: string | null;
    evidenceRef?: string | null;
    note?: string;
  } | null;
  recoveryCheck?: {
    required?: boolean;
    performed?: boolean;
    evidenceRef?: string | null;
    detail?: string;
  } | null;
  branchId?: string;
  verdict?: Verdict;
  evidenceRefs?: string[];
  uncheckedReasons?: string[];
  timestamp?: string;
  notes?: string;
}
