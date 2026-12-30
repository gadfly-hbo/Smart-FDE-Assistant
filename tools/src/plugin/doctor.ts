import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { verifyPackage, satisfiesNodeRequirement } from "../core/package.ts";
import { resolveInsideRoot, PathBoundaryError } from "../core/paths.ts";
import type { OperationContext, OperationResult } from "../core/types.ts";
import { runVerifySchema } from "../verify/schema.ts";
import { runVerifyDataset } from "../verify/dataset.ts";
import { runVerifyCompare } from "../verify/compare.ts";
import { OperationError } from "../verify/io.ts";
import { lookupReference } from "../references/lookup.ts";
import { validateReferences } from "../references/validate.ts";
import { probeSqliteCapabilities } from "../workspace/runtime.ts";

export type DoctorCheckId =
  | "package_integrity"
  | "runtime_node"
  | "cli_execution"
  | "synthetic_sample"
  | "host_loading"
  | "connection";

export interface DoctorCheck {
  id: DoctorCheckId;
  status: "ok" | "failed" | "blocked" | "unavailable" | "not_verified";
  details?: Record<string, unknown>;
  limitations?: string[];
}

export interface DoctorOptions {
  runtimeVersion?: string;
  runtimeExecPath?: string;
}

const ALL_CHECKS: DoctorCheckId[] = [
  "package_integrity",
  "runtime_node",
  "cli_execution",
  "synthetic_sample",
  "host_loading",
  "connection",
];

function syntheticOperation(operationName: string, input: Record<string, unknown>): OperationContext {
  return {
    request: {
      contractVersion: 1,
      requestId: `self-check:${operationName}`,
      input,
    },
    operation: {
      name: operationName,
      cli: ["verify", operationName.split(".")[1] ?? "check"],
      ownerSpec: "SFDE-01",
      summary: "doctor offline synthetic check",
      inputSchema: { type: "object" },
      status: "implemented",
      readOnly: true,
      requiresBinding: false,
      idempotent: true,
    },
    packageRoot: "",
    binding: null,
    hostContext: {},
  };
}

export async function runDoctor(ctx: OperationContext, opts: DoctorOptions = {}): Promise<OperationResult> {
  const input = (ctx.request.input ?? {}) as { checks?: DoctorCheckId[] };
  const selected = input.checks && input.checks.length > 0 ? ALL_CHECKS.filter((c) => input.checks!.includes(c)) : [...ALL_CHECKS];
  const packageRoot = ctx.packageRoot;
  const integrity = verifyPackage(packageRoot);
  const limitations: string[] = [];
  const checks: DoctorCheck[] = [];
  let integrityOk = integrity.ok;
  let runtimeOk = true;
  let cliOk = true;
  let syntheticOk = true;

  for (const id of selected) {
    if (id === "package_integrity") {
      if (integrity.ok) {
        checks.push({
          id,
          status: "ok",
          details: {
            layout: integrity.layout,
            productVersion: integrity.productVersion,
            sourceRevision: integrity.releaseRecord?.sourceRevision ?? null,
            sharedContentDigest: integrity.sharedContentDigest,
            filesChecked: integrity.filesChecked,
            hostTarget: integrity.hostTarget,
          },
        });
      } else {
        checks.push({
          id,
          status: "failed",
          details: {
            errors: integrity.errors.slice(0, 10),
            errorCount: integrity.errors.length,
            filesChecked: integrity.filesChecked,
          },
          limitations: ["包内共享文件缺失、损坏或清单不一致，依赖受损资源的能力受限"],
        });
        limitations.push("包完整性检查未通过：依赖受损共享资源的能力不可用");
      }
    } else if (id === "runtime_node") {
      const required = integrity.runtimeRequirement ?? readEnginesRequirement(packageRoot);
      const actual = opts.runtimeVersion ?? process.versions.node;
      const versionOk = required ? satisfiesNodeRequirement(actual, required) : true;
      const caps = await probeSqliteCapabilities();
      const capsOk = opts.runtimeVersion !== undefined ? true : (caps.databaseSync && caps.backup);
      runtimeOk = versionOk && capsOk;
      checks.push({
        id,
        status: runtimeOk ? "ok" : "blocked",
        details: { node: actual, required: required ?? "unknown", sqlite: { databaseSync: caps.databaseSync, backup: caps.backup }, sqliteCheckedOnCurrentRuntime: opts.runtimeVersion === undefined },
        limitations: runtimeOk ? [] : ["当前运行时不满足 runtimeRequirements.node 或缺少内置 node:sqlite DatabaseSync/backup 能力；不会自动安装依赖或切换运行时"],
      });
    } else if (id === "cli_execution") {
      const entryRel = integrity.entry ?? "tools/sfde.mjs";
      let entryAbs: string | null = null;
      try {
        entryAbs = resolveInsideRoot(packageRoot, entryRel, { scope: "runtime-entry" }).realPath;
      } catch (err) {
        cliOk = false;
        const msg = err instanceof PathBoundaryError ? err.issue.message : "CLI 入口缺失";
        checks.push({ id, status: "failed", details: { entry: entryRel, error: msg }, limitations: ["CLI 入口不可用"] });
        limitations.push("CLI 入口缺失或越界，无法执行工具命令");
        continue;
      }
      const res = spawnSync(opts.runtimeExecPath ?? process.execPath, [entryAbs, "--version"], {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, SFDE_DOCTOR_CHILD: "1" },
      });
      const ok = res.status === 0 && typeof res.stdout === "string" && /\d+\.\d+\.\d+/.test(res.stdout);
      cliOk = ok;
      checks.push({
        id,
        status: ok ? "ok" : "failed",
        details: {
          entry: entryRel,
          exitCode: res.status,
          version: ok ? res.stdout.trim() : null,
        },
        limitations: ok ? [] : ["当前运行时无法正常执行 CLI 入口（不自动安装或降级运行时）"],
      });
      if (!ok) limitations.push("CLI 执行检查未通过，T05 与其他命令不可用");
    } else if (id === "synthetic_sample") {
      const result = runSyntheticSample(packageRoot);
      syntheticOk = result.ok;
      checks.push({
        id,
        status: result.ok ? "ok" : "failed",
        details: result.details,
        limitations: result.ok ? [] : ["离线合成样例未通过；依赖受损参考资料、Schema 或比较模块的能力受限"],
      });
      if (!result.ok) limitations.push("离线合成样例未通过，比较/参考资料定位能力可能受损");
    } else if (id === "host_loading") {
      const hostLoaded = ctx.hostContext?.hostLoaded === true;
      checks.push({
        id,
        status: hostLoaded ? "ok" : "not_verified",
        details: { hostLoadedVerified: hostLoaded },
        limitations: hostLoaded ? [] : ["CLI 自检不能证明宿主已实际发现并加载插件；需真实宿主会话与工具调用证据核实"],
      });
      if (!hostLoaded) limitations.push("宿主加载状态未由 CLI 验证（需真实宿主证据）");
    } else if (id === "connection") {
      if (ctx.binding) {
        checks.push({
          id,
          status: "ok",
          details: { bound: true, expiresAtValidated: true },
        });
      } else {
        checks.push({
          id,
          status: "unavailable",
          details: { bound: false, offlineChecksAvailable: true },
          limitations: ["未检测到企业连接或宿主绑定；离线自检与受限合成任务可继续，企业范围操作返回 SCOPE_DENIED"],
        });
        limitations.push("企业连接不可用；仅影响依赖企业范围的操作，不阻断离线自检");
      }
    }
  }

  // Report all errors if integrity check selected or runtime/cli/synthetic selected alongside
  const anyIntegrityFailure = (selected.includes("package_integrity") && !integrityOk) ||
    (selected.includes("cli_execution") && !cliOk) ||
    (selected.includes("synthetic_sample") && !syntheticOk) ||
    ((selected.includes("package_integrity") || selected.includes("runtime_node") || selected.includes("cli_execution") || selected.includes("synthetic_sample")) && !integrityOk && integrity.layout === "installed-package");
  const runtimeMissing = selected.includes("runtime_node") && !runtimeOk;
  const data = {
    checks,
    limitations,
    package: {
      layout: integrity.layout,
      productVersion: integrity.productVersion,
      sourceRevision: integrity.releaseRecord?.sourceRevision ?? null,
      sharedContentDigest: integrity.sharedContentDigest,
      hostTarget: integrity.hostTarget,
      filesChecked: integrity.filesChecked,
    },
    runtime: {
      node: opts.runtimeVersion ?? process.versions.node,
      required: integrity.runtimeRequirement ?? readEnginesRequirement(packageRoot),
    },
  };
  if (anyIntegrityFailure) {
    const first = integrity.errors[0];
    return {
      status: "failed",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.PACKAGE_INVALID,
          first?.path ? first.path.split("/").pop()! : "package",
          "after_check",
          first ? `${first.code}: ${first.message}` : "CLI/合成样例或包完整性检查失败，依赖能力受损",
        ),
      ],
    };
  }
  if (runtimeMissing) {
    return {
      status: "blocked",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.RUNTIME_MISSING,
          "runtime_node",
          "never",
          `Node.js 或内置 node:sqlite 能力不满足完整插件要求（当前 Node.js ${opts.runtimeVersion ?? process.versions.node}，要求 ${integrity.runtimeRequirement ?? "unknown"} 且具备 DatabaseSync/backup）；不自动安装依赖`,
        ),
      ],
    };
  }
  return { status: "ok", data };
}

function readEnginesRequirement(packageRoot: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      engines?: { node?: string };
    };
    return pkg.engines?.node ?? null;
  } catch {
    return null;
  }
}

function runSyntheticSample(packageRoot: string): { ok: boolean; details: Record<string, unknown> } {
  const details: Record<string, unknown> = {};
  let ok = true;
  const runCheck = (name: string, fn: () => { status: string; data?: unknown }): void => {
    try {
      const res = fn();
      const passed = res.status === "ok";
      details[name] = passed ? "ok" : `unexpected:${res.status}`;
      if (!passed) ok = false;
    } catch (err) {
      const code = err instanceof OperationError ? err.issue.code : err instanceof PathBoundaryError ? err.issue.code : "ERROR";
      details[name] = `error:${code}`;
      ok = false;
    }
  };
  const makeCtx = (op: string, input: Record<string, unknown>): OperationContext => {
    const c = syntheticOperation(op, input);
    c.packageRoot = packageRoot;
    c.hostContext = { baseDir: packageRoot };
    return c;
  };
  runCheck("schema", () => {
    const res = runVerifySchema(
      makeCtx("verify.schema", {
        schemaRef: "pkg:resources/examples/self-check/structure.schema.json",
        actualRef: "pkg:resources/examples/self-check/structure-ok.json",
      }),
    );
    return res;
  });
  runCheck("dataset", () =>
    runVerifyDataset(
      makeCtx("verify.dataset", {
        actualRef: "pkg:resources/examples/self-check/compare-actual-ok.json",
        keyFields: ["storeCode", "period"],
        rulesRef: "pkg:resources/examples/self-check/compare-rules.json",
      }),
    ),
  );
  runCheck("compare_good", () =>
    runVerifyCompare(
      makeCtx("verify.compare", {
        expectedRef: "pkg:resources/examples/self-check/compare-expected.json",
        actualRef: "pkg:resources/examples/self-check/compare-actual-ok.json",
        keyFields: ["storeCode", "period"],
        rulesRef: "pkg:resources/examples/self-check/compare-rules.json",
      }),
    ),
  );
  try {
    const bad = runVerifyCompare(
      makeCtx("verify.compare", {
        expectedRef: "pkg:resources/examples/self-check/member-expected.json",
        actualRef: "pkg:resources/examples/self-check/member-actual-bad.json",
        keyFields: ["member"],
        rulesRef: "pkg:resources/examples/self-check/member-rules.json",
      }),
    );
    const detected =
      bad.status === "failed" &&
      typeof bad.data === "object" &&
      bad.data !== null &&
      (bad.data as { mismatchCount?: number }).mismatchCount !== 0;
    details.compare_negative = detected ? "ok" : "missed_known_difference";
    if (!detected) ok = false;
  } catch (err) {
    details.compare_negative = err instanceof OperationError ? `error:${err.issue.code}` : "error";
    ok = false;
  }
  try {
    const refsRoot = resolveInsideRoot(packageRoot, "references", { scope: "references" }).realPath;
    const lookup = lookupReference({ refsRoot, query: "缺月", depth: "core" });
    const matched = lookup.matched && lookup.matchedTopics[0]?.topicId === "topic-four-stores" && !lookup.fullDocumentsLoaded;
    details.reference_lookup = matched ? "ok" : "unexpected";
    if (!matched) ok = false;
  } catch (err) {
    details.reference_lookup = err instanceof PathBoundaryError ? `error:${err.issue.code}` : "error";
    ok = false;
  }
  try {
    const refsValidation = validateReferences({ packageRoot, includeSkillsAndResources: false });
    details.reference_validation = refsValidation.ok ? "ok" : `failed:${refsValidation.errors.slice(0, 3).map((e) => e.code).join(",")}`;
    if (!refsValidation.ok) ok = false;
  } catch {
    details.reference_validation = "error";
    ok = false;
  }
  return { ok, details };
}

export function doctorCheckIds(): DoctorCheckId[] {
  return [...ALL_CHECKS];
}

export function isHostManifestPresent(packageRoot: string): boolean {
  return existsSync(join(packageRoot, "release", "release-record.json"));
}
