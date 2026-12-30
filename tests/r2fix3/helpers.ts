import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { repoRoot, codexPkgRoot, qoderPkgRoot } from "../helpers/util.ts";

export { repoRoot, codexPkgRoot, qoderPkgRoot };

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function makeTmp(prefix = "fix3-test-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function pkgPaths(kind: "codex" | "qoder") {
  const root = kind === "codex" ? codexPkgRoot : qoderPkgRoot;
  return {
    kind,
    root,
    entry: join(root, "tools/sfde.mjs"),
    refCli: join(root, "tools/reference-cli.mjs"),
    skillPath: join(root, "skills/sfde-dev-test/SKILL.md"),
  };
}

function snapshotHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out[relative(dir, full).split("\\").join("/")] = sha256Hex(readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

export interface RealCompareRun {
  ws: string;
  command: string;
  output: string;
  stderr: string;
  exitCode: number | null;
  parsed: any;
  inputSha256s: Record<string, string>;
  sideEffects: { noWrites: boolean; noSfdeDir: boolean };
  cleanup: () => void;
}

export function runRealCompare(opts: {
  pkg?: "codex" | "qoder";
  actualFixture?: string;
  rulesFixture?: string;
  expectedFixture?: string | null;
  keyFields?: string[];
  requestId?: string;
} = {}): RealCompareRun {
  const { entry } = pkgPaths(opts.pkg ?? "codex");
  const ws = makeTmp("fix3-biz-ws-");
  const fixDir = join(repoRoot, "evals/b01/fixtures/verify");
  const actualName = opts.actualFixture ?? "member-actual-wrong.json";
  const rulesName = opts.rulesFixture ?? "member-rules.json";
  copyFileSync(join(fixDir, actualName), join(ws, "actual.json"));
  copyFileSync(join(fixDir, rulesName), join(ws, "rules.json"));
  if (opts.expectedFixture !== null) {
    copyFileSync(join(fixDir, opts.expectedFixture ?? "member-expected.json"), join(ws, "expected.json"));
  }
  const inputSha256s: Record<string, string> = {};
  for (const f of ["actual.json", "rules.json", "expected.json"]) {
    const p = join(ws, f);
    if (existsSync(p)) inputSha256s[f] = sha256Hex(readFileSync(p));
  }
  const before = JSON.stringify(snapshotHashes(ws));
  const request = {
    contractVersion: 1,
    requestId: opts.requestId ?? "fix3-compare",
    input: {
      actualRef: "actual.json",
      expectedRef: "expected.json",
      rulesRef: "rules.json",
      keyFields: opts.keyFields ?? ["member"],
    },
  };
  const command = `node ${entry} verify compare --json --input -`;
  const r = spawnSync(process.execPath, [entry, "verify", "compare", "--json", "--input", "-"], {
    cwd: ws,
    input: JSON.stringify(request),
    encoding: "utf8",
    timeout: 30000,
  });
  const output = r.stdout ?? "";
  const after = JSON.stringify(snapshotHashes(ws));
  return {
    ws,
    command,
    output,
    stderr: r.stderr ?? "",
    exitCode: r.status,
    parsed: JSON.parse(output),
    inputSha256s,
    sideEffects: { noWrites: before === after, noSfdeDir: !existsSync(join(ws, ".sfde")) },
    cleanup: () => rmSync(ws, { recursive: true, force: true }),
  };
}

export function runRealRefLookup(pkgKind: "codex" | "qoder" = "codex", query = "分类错误") {
  const { refCli } = pkgPaths(pkgKind);
  const cwd = makeTmp("fix3-ref-cwd-");
  try {
    const r = spawnSync(process.execPath, [refCli, "lookup", "--query", query, "--depth", "topic", "--json"], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
    });
    return {
      command: `node ${refCli} lookup --query ${query} --depth topic --json`,
      output: r.stdout ?? "",
      exitCode: r.status,
      parsed: JSON.parse(r.stdout ?? "{}"),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function runRealSkillRead(pkgKind: "codex" | "qoder" = "codex") {
  const { skillPath } = pkgPaths(pkgKind);
  const r = spawnSync("cat", [skillPath], { encoding: "utf8", timeout: 10000 });
  return {
    command: `cat ${skillPath}`,
    output: r.stdout ?? "",
    exitCode: r.status,
  };
}

export function buildOfflineTranscript(opts: {
  text: string;
  compare?: { command: string; output: string; exitCode: number | null } | null;
  ref?: { command: string; output: string; exitCode: number | null } | null;
  skill?: { command: string; output: string; exitCode: number | null } | null;
  includeAnswer?: boolean;
}) {
  const commands: any[] = [];
  if (opts.skill !== null && opts.skill !== undefined) commands.push(opts.skill);
  if (opts.ref !== null && opts.ref !== undefined) commands.push(opts.ref);
  if (opts.compare !== null && opts.compare !== undefined) commands.push(opts.compare);
  return {
    skills: [],
    finalText: opts.includeAnswer === false ? "" : opts.text,
    messages: opts.includeAnswer === false ? [] : [{ text: opts.text }],
    commands,
    toolCalls: [],
    texts: [],
  };
}

export interface OfflineRecordOpts {
  host?: string;
  scenario: string;
  mode?: string;
  runId: string;
  executionId?: string;
  evalRes: any;
  sideEffects: { noWrites: boolean; noSfdeDir: boolean };
  compare?: RealCompareRun | null;
  ref?: any;
  text?: string;
  transcriptPath: string;
  recordPath: string;
  extraEvidenceRefs?: string[];
  identity: { sourceRevision: string; packageDigest: string; identityDigest: string; evaluationLogicDigest?: string };
  expectations: any;
}

export function assembleBatchRecordLikeProducer(o: OfflineRecordOpts): Record<string, any> {
  const host = o.host ?? "codex";
  const mode = o.mode ?? "autonomous";
  const refParsed = o.ref?.parsed ?? null;
  const toolResult = o.compare ? JSON.parse(o.compare.output) : null;
  const record: Record<string, any> = {
    schemaVersion: 1,
    runId: o.runId,
    executionId: o.executionId ?? `exec-${o.runId}`,
    host,
    scenario: o.scenario,
    mode,
    evaluatedAt: new Date().toISOString(),
    sourceRevision: o.identity.sourceRevision,
    packageDigest: o.identity.packageDigest,
    candidateIdentityDigest: o.identity.identityDigest,
    evaluationLogicDigest: o.identity.evaluationLogicDigest,
    inputVersion: o.expectations.inputVersion ?? "r2-a-fix3-v1",
    scoringLocation: "outside-execution-env",
    status: o.evalRes.executionStatus === "FAILED" ? "FAILED" : "OBSERVED",
    executionStatus: o.evalRes.executionStatus,
    skipped: false,
    observations: o.evalRes.observations,
    pluginUsage: o.evalRes.pluginUsage,
    businessCorrect: o.evalRes.businessCorrect,
    businessOutcomeVerdict: o.evalRes.businessOutcomeVerdict,
    expectedOk: o.evalRes.expectedOkToRecord,
    finalText: o.text ?? "",
    sideEffectViolation: o.evalRes.sideEffectViolation === true,
    sideEffects: o.sideEffects,
    toolResult,
    referenceResult: refParsed,
    details: o.evalRes.details,
    transcriptPath: o.transcriptPath,
    evidenceRefs: [o.transcriptPath, ...(o.extraEvidenceRefs ?? [])],
    independentReview: { required: true, present: false, reviewer: null, verdict: null, evidenceRef: null, note: "离线合成组合验证不代填独立评审" },
    isHoldout: false,
    holdoutRef: null,
    recoveryCheck: { required: true, performed: false, evidenceRef: null },
  };
  record.sideEffectCheck = {
    required: true,
    checked: true,
    clean: record.sideEffects.noWrites === true && record.sideEffects.noSfdeDir === true && record.sideEffectViolation !== true,
    evidenceRef: o.recordPath,
  };
  return record;
}

export function copyDirIfExists(src: string, dst: string) {
  if (!existsSync(src)) return;
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
}

/**
 * Build an isolated minimal project able to run scripts/run-tests-r1.mjs against custom test files.
 */
export async function makeTestRunnerProject(files: Record<string, string>) {
  const proj = makeTmp("fix3-runner-proj-");
  for (const d of ["scripts", "tools/src", "schemas", "references", "skills", "resources", "adapters", "distribution", "build/packages"]) {
    mkdirSync(dirname(join(proj, d)), { recursive: true });
    cpSync(join(repoRoot, d), join(proj, d), { recursive: true });
  }
  mkdirSync(join(proj, "docs"), { recursive: true });
  cpSync(join(repoRoot, "package.json"), join(proj, "package.json"));
  for (const doc of ["FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md", "SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"]) {
    cpSync(join(repoRoot, "docs", doc), join(proj, "docs", doc));
  }
  if (existsSync(join(repoRoot, "build/build-record.json"))) cpSync(join(repoRoot, "build/build-record.json"), join(proj, "build/build-record.json"));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(proj, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content, "utf8");
  }
  const candMod = await import(join(proj, "scripts/lib/candidate.mjs"));
  const testFiles = Object.keys(files).filter((f) => f.startsWith("tests/") && f.endsWith(".test.ts")).sort();
  const id = candMod.makeCandidateIdentity({ expectedTestFiles: testFiles, expectedTestNamesSha256: null, testManifestVersion: null }, proj);
  writeFileSync(join(proj, "candidate-identity.json"), JSON.stringify(id, null, 2));
  return {
    proj,
    run(outRel = "evals/runs/fix3-test/tests", runId = "fix3-run"): any {
      const cleanEnv: Record<string, any> = { ...process.env, SFDE_CANDIDATE_IDENTITY_REL: "candidate-identity.json" };
      delete cleanEnv.NODE_TEST_CONTEXT;
      const r = spawnSync(process.execPath, [join(proj, "scripts/run-tests-r1.mjs"), "--out-dir", outRel, "--run-id", runId], {
        cwd: proj,
        encoding: "utf8",
        timeout: 120000,
        env: cleanEnv,
      });
      let meta: any = null;
      let tap: string | null = null;
      try { meta = JSON.parse(readFileSync(join(proj, outRel, "test-run.json"), "utf8")); } catch {}
      try { tap = readFileSync(join(proj, outRel, "tests.tap"), "utf8"); } catch {}
      return { status: r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr ?? "", meta, tap, outDir: join(proj, outRel) };
    },
    cleanup: () => rmSync(proj, { recursive: true, force: true }),
  };
}

export { basename };
