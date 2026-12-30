import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexCliEntry, makeRequest, makeTempDir, repoRoot, runSfdeJson } from "../helpers/util.ts";

export function writeJsonFile(dir: string, name: string, value: unknown): string {
  const p = join(dir, name);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return p;
}

export function runCompareFiles(
  expected: unknown,
  actual: unknown,
  rules: unknown,
  opts: { keyFields?: string[]; requestId?: string; extraRules?: Record<string, unknown> } = {},
) {
  const dir = makeTempDir("r1-compare-");
  writeJsonFile(dir, "expected.json", expected);
  writeJsonFile(dir, "actual.json", actual);
  writeJsonFile(dir, "rules.json", { ...(rules as Record<string, unknown>), ...(opts.extraRules ?? {}) });
  const req = makeRequest(opts.requestId ?? "r1-compare", {
    expectedRef: "expected.json",
    actualRef: "actual.json",
    keyFields: opts.keyFields ?? ["requestId"],
    rulesRef: "rules.json",
  });
  return runSfdeJson(codexCliEntry, "verify", "compare", req, { cwd: dir });
}

export function runRegressionSuite(suite: unknown, candidateRef: string, runId = "r1-campaign", requestId = "r1-reg") {
  const dir = makeTempDir("r1-reg-");
  writeJsonFile(dir, "suite.json", suite);
  const res = runSfdeJson(
    codexCliEntry,
    "verify",
    "regression",
    makeRequest(requestId, { suiteRef: "suite.json", candidateRef, runId }),
    { cwd: dir },
  );
  return { res, dir };
}

export function baseRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recordVersion: 1,
    runId: "r1-campaign:default:r1",
    executionId: "exec-default",
    taskId: "task-main",
    spec: "SFDE-03",
    requirement: "R06",
    ac: "AC06",
    test: "T06",
    batch: "r1-campaign",
    risk: "important",
    primaryLayer: "L2",
    host: "codex",
    hostVersion: "fixture",
    clientType: "codex-cli",
    os: "synthetic",
    nodeVersion: process.versions.node,
    model: "none",
    sourceRevision: "fixture-source",
    candidateRef: "cand-r1",
    packageDigest: "cand-r1",
    contractVersion: 1,
    docRevision: "r2",
    schemaVersion: 1,
    inputVersion: "r1-public",
    permissionConditions: "synthetic-isolated",
    invocationMode: "natural",
    isHoldout: false,
    holdoutRef: null,
    expectedRef: "expected.json",
    observedRef: "observed.json",
    observed: { status: "passed", mismatchCount: 0 },
    independentReview: {
      required: true,
      present: true,
      reviewer: "独立复核者-合成",
      verdict: "PASS",
      evidenceRef: "review.md",
    },
    sideEffectCheck: { required: true, checked: true, clean: true, evidenceRef: "side-effect.txt" },
    verdict: "PASS",
    evidenceRefs: ["evidence.txt"],
    timestamp: "2026-12-28T00:00:00Z",
    ...overrides,
  };
}

export function baseTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: "task-main",
    title: "合成行为任务",
    spec: "SFDE-03",
    requirement: "R06",
    ac: "AC06",
    test: "T06",
    risk: "important",
    primaryLayer: "L2",
    hostsRequired: ["codex", "qoder"],
    invocationModesRequired: ["natural", "explicit"],
    holdoutRequired: true,
    independentReviewRequired: true,
    expectationRequired: true,
    sideEffectCheckRequired: true,
    ...overrides,
  };
}

export function validRunsForTask(
  task: Record<string, unknown>,
  opts: { perHost?: number; hosts?: string[]; modes?: string[]; risk?: string; layer?: string; holdout?: boolean; recovery?: boolean } = {},
): Record<string, unknown>[] {
  const hosts = opts.hosts ?? (task.hostsRequired as string[]);
  const perHost = opts.perHost ?? 3;
  const modes = opts.modes ?? ["natural", "explicit"];
  const risk = opts.risk ?? (task.risk as string);
  const layer = opts.layer ?? (task.primaryLayer as string);
  const taskId = task.taskId as string;
  const runs: Record<string, unknown>[] = [];
  for (const host of hosts) {
    for (let i = 0; i < perHost; i++) {
      const mode = modes[i % modes.length];
      const isHoldout = (opts.holdout ?? false) && i === perHost - 1;
      runs.push(
        baseRecord({
          taskId,
          host,
          runId: `r1-campaign:${taskId}:${host}:${mode}:r${i}`,
          executionId: `exec-${taskId}-${host}-${mode}-${i}`,
          invitationMode: undefined,
          invocationMode: mode,
          risk,
          primaryLayer: layer,
          isHoldout,
          holdoutRef: isHoldout ? `holdout-${host}-${i}` : null,
          ...(opts.recovery && i === perHost - 1
            ? { recoveryCheck: { required: true, performed: true, evidenceRef: `recovery-${host}.json` } }
            : {}),
        }),
      );
    }
  }
  return runs;
}

export function copyBuildInputs(dest: string): void {
  for (const dir of ["tools/src", "schemas", "references", "skills", "resources", "adapters"]) {
    cpSync(join(repoRoot, dir), join(dest, dir), { recursive: true });
  }
  if (existsSync(join(repoRoot, "distribution"))) cpSync(join(repoRoot, "distribution"), join(dest, "distribution"), { recursive: true });
  for (const rel of [
    "package.json",
    "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md",
    "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md",
  ]) {
    mkdirSync(join(dest, rel, ".."), { recursive: true });
    cpSync(join(repoRoot, rel), join(dest, rel));
  }
}
