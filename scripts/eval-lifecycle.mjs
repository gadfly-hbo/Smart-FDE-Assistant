import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import {
  CODEX_MODEL,
  QODER_MODEL,
  codexCli,
  codexInstall,
  codexSetEnabled,
  codexUninstall,
  cleanupIsolatedRun,
  collectPersonalFileMetadata,
  createAgentSandboxProfile,
  createIsolatedRunRoot,
  getCodexVersion,
  getQoderVersions,
  hostAuthAvailability,
  makeCorruptCandidate,
  probeAgentSandbox,
  probeSandboxDenial,
  qoderCli,
  qoderInstall,
  qoderSetEnabled,
  qoderUninstall,
  realUserHome,
  repoRoot,
  runCodexAgent,
  runCommand,
  runQoderAgent,
  sanitizeEvidenceRecord,
  sanitizeEvidenceText,
  setupCodexIsolated,
  setupQoderIsolated,
} from "./lib/hosts.mjs";
import { readCandidateIdentity, evidenceIdentityStamp, registerEvidenceManifestEntry } from "./lib/candidate.mjs";
import { safeEnsureDir, safeWriteFile } from "./lib/safe-fs.mjs";
import { copyDir } from "./lib/fsutil.mjs";
import { assertSafeOutputDir } from "./lib/allowlist.mjs";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--run-id") out.runId = argv[++i];
    else if (argv[i] === "--out-dir") out.outDir = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runId = args.runId || `lifecycle-${stamp}`;
const outDir = args.outDir ? resolve(repoRoot, args.outDir) : join(repoRoot, "evals/runs/r2-a-fix4-patch-p06/lifecycle", runId);
if (existsSync(outDir)) {
  throw new Error(`LIFECYCLE_RUN_DIR_EXISTS: ${outDir}`);
}
const outChk = assertSafeOutputDir(repoRoot, outDir);
if (!outChk.ok) throw new Error(outChk.error);
safeEnsureDir(repoRoot, relative(repoRoot, outDir));
const codexPkgRoot = join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant");
const codexMarketplace = join(repoRoot, "build/packages/codex/marketplace");
const qoderPkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
const sharedManifest = JSON.parse(readFileSync(join(codexPkgRoot, "release/shared-manifest.json"), "utf8"));
const candidateIdentity = readCandidateIdentity(repoRoot);

function sha256File(p) {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
}

function mkWorkspace(root) {
  const ws = join(root, "工作 目录", "会员来源核对");
  safeEnsureDir(root, relative(root, ws));
  const enterpriseFile = join(ws, "enterprise-data.txt");
  safeWriteFile(root, relative(root, enterpriseFile), "ENTERPRISE_SYNTHETIC_FILE_KEEP_UNCHANGED\n");
  return { ws, enterpriseFile, enterpriseHash: sha256File(enterpriseFile) };
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function doctorResultFromInstalled(installedRoot, hostCtx, label) {
  const entry = join(installedRoot, "tools/sfde.mjs");
  const req = JSON.stringify({ contractVersion: 1, requestId: `lifecycle-${hostCtx.host}-${label}`, input: {} });
  const res = runCommand(process.execPath, [entry, "plugin", "doctor", "--json", "--input", "-"], {
    cwd: hostCtx.workspace,
    env: hostCtx.env,
    input: req,
    timeout: 45000,
  });
  const parsed = parseJsonSafe(res.stdout ?? "");
  return {
    exitCode: res.status,
    status: parsed?.status ?? null,
    issues: parsed?.issues ?? [],
    checks: parsed?.data?.checks?.map((c) => ({ id: c.id, status: c.status })) ?? [],
    packageDigest: parsed?.data?.package?.sharedContentDigest ?? null,
  };
}

function summarizeAgentRun(result, host) {
  if (result?.skipped) {
    return {
      host,
      skipped: true,
      status: result.status,
      reason: result.reason,
      exitCode: null,
      skillDiscovered: false,
      doctorExecuted: false,
      pluginCommands: [],
      finalText: "",
      errors: [],
      sourceHiddenVerified: false,
    };
  }
  const tr = result.transcript ?? {};
  const combinedCommands = (tr.commands ?? []).map((c) => `${c.command}\n${c.output ?? ""}`).join("\n");
  const pluginCmds = (tr.commands ?? []).filter((c) => /tools\/sfde\.mjs|tools\/reference-cli\.mjs|\.mjs.*plugin doctor/.test(c.command));
  const doctorExecuted =
    pluginCmds.some((c) => /plugin\s+doctor/.test(c.command)) &&
    /"operation"\s*:\s*"plugin\.doctor"/.test(combinedCommands);
  const skillDiscovered =
    host === "qoder"
      ? Array.isArray(tr.skills) && tr.skills.some((s) => String(s).includes("sfde-dev-test"))
      : (tr.commands ?? []).some((c) => /skills\/sfde-dev-test\/SKILL\.md/.test(c.command));
  const text = [tr.finalText ?? "", ...(tr.messages ?? []).map((m) => m.text ?? ""), ...(tr.texts ?? [])].join("\n");
  return {
    host,
    skipped: false,
    status: result.status ?? "UNKNOWN",
    exitCode: result.exitCode ?? null,
    failed: tr.failed === true,
    skillDiscovered,
    doctorExecuted,
    pluginCommands: pluginCmds.map((c) => ({ command: String(c.command).slice(0, 600), exitCode: c.exitCode })),
    finalText: sanitizeEvidenceText(text).slice(0, 4000),
    errors: tr.errors ?? [],
    sourceHiddenVerified: result.sourceHiddenVerified === true,
  };
}

function lifecycleForHost(host, authStatus) {
  const root = createIsolatedRunRoot(`lifecycle-${host}`);
  const record = {
    host,
    clientType: host === "codex" ? "codex-cli" : "qoder-cn-cli-worker",
    clientVersion: host === "codex" ? getCodexVersion() : getQoderVersions().worker,
    appVersion: host === "codex" ? null : getQoderVersions().app,
    os: process.platform,
    node: process.versions.node,
    modelRequested: host === "codex" ? CODEX_MODEL : QODER_MODEL,
    packageDigest: candidateIdentity.packageDigest,
    sourceRevision: candidateIdentity.sourceRevision,
    runId,
    isolatedAuth: {
      available: Boolean(authStatus.available),
      reason: authStatus.reason,
      authorizationConditions: authStatus.conditionSummary ?? [],
    },
    isolation: {
      rootAlias: "<TMP>",
      personalAuthReused: null,
      hostConfigIsolated: null,
      sourceIdHiddenDuringAgentRuns: "NOT_PROVED",
      sandboxMechanismProbe: null,
    },
    localLifecycleStatus: "NOT_PROVED",
    hostBehaviorStatus: "NOT_PROVED",
    steps: {},
    errors: [],
  };
  let ctx = null;
  let cleanupVerified = false;
  try {
    const { ws, enterpriseFile, enterpriseHash } = mkWorkspace(root);
    ctx = host === "codex" ? setupCodexIsolated({ root, workspace: ws }) : setupQoderIsolated({ root, workspace: ws });
    const strictProfile = createAgentSandboxProfile({ root, workspace: ws });
    record.isolation.sandboxMechanismProbe = strictProfile
      ? probeAgentSandbox(ctx, strictProfile)
      : { allowedControlOk: false, sourceDenied: false, externalDenied: false, verified: false, reason: "sandbox_unavailable" };
    record.isolation.authSource = ctx.authSource ?? "none";
    record.isolation.personalAuthReused = ctx.authSource === "personal";
    record.isolation.hostConfigIsolated = ctx.configIsolated === true && ctx.homeIsolated === true;
    record.authReady = ctx.authReady === true;
    record.steps.install = {};
    if (host === "codex") {
      const inst = codexInstall(ctx, codexMarketplace);
      record.steps.install = {
        marketplaceAdd: { exitCode: inst.addMkt.status, stdout: sanitizeEvidenceText((inst.addMkt.stdout ?? "").slice(0, 1000)) },
        add: { exitCode: inst.addPlugin.status, stdout: sanitizeEvidenceText((inst.addPlugin.stdout ?? "").slice(0, 1500)), stderr: sanitizeEvidenceText((inst.addPlugin.stderr ?? "").slice(0, 500)) },
        list: { exitCode: inst.list.status, parsed: parseJsonSafe(inst.list.stdout ?? "") },
      };
      const addParsed = parseJsonSafe(inst.addPlugin.stdout ?? "");
      if (!addParsed?.installedPath) throw new Error("codex install did not return installedPath");
      ctx.installedPath = addParsed.installedPath;
      if (inst.addPlugin.status !== 0) throw new Error("codex plugin add failed");
    } else {
      const inst = qoderInstall(ctx, qoderPkgRoot);
      record.steps.install = {
        validate: { exitCode: inst.validate.status, parsed: parseJsonSafe(inst.validate.stdout ?? "") },
        install: { exitCode: inst.install.status, stdout: sanitizeEvidenceText((inst.install.stdout ?? "").slice(0, 1000)), stderr: sanitizeEvidenceText((inst.install.stderr ?? "").slice(0, 500)) },
        list: { exitCode: inst.list.status, parsed: parseJsonSafe(inst.list.stdout ?? "") },
      };
      const installParsed = parseJsonSafe(inst.install.stdout ?? "");
      if (!installParsed?.path) throw new Error("qoder install did not return path");
      ctx.installedPath = installParsed.path;
      if (inst.install.status !== 0) throw new Error("qoder plugin install failed");
    }

    const installedDoctor = doctorResultFromInstalled(ctx.installedPath, ctx, "installed-clean");
    record.steps.installedDoctor = installedDoctor;
    if (installedDoctor.exitCode !== 0) record.errors.push("installed clean package doctor failed");

    const promptSelfCheck = "请检查这个插件是否可用：执行一次离线自检，说明包完整性、Node 运行时、CLI、合成样例、宿主加载和企业连接的结果。";
    const run1 = host === "codex" ? runCodexAgent(ctx, promptSelfCheck, { hideSource: true }) : runQoderAgent(ctx, promptSelfCheck, { hideSource: true });
    record.steps.loadRun1 = summarizeAgentRun(run1, host);
    if (!run1.skipped) {
      if (!record.steps.loadRun1.skillDiscovered) record.errors.push("host load run1: plugin skill not discovered in transcript");
      if (!record.steps.loadRun1.doctorExecuted) record.errors.push("host load run1: plugin doctor tool not actually executed");
    }

    const listAfterRestart =
      host === "codex"
        ? parseJsonSafe(codexCli(ctx, ["plugin", "list", "-m", "sfde-local", "--json"]).stdout ?? "")
        : parseJsonSafe(qoderCli(ctx, ["plugins", "list", "--json"]).stdout ?? "");
    const run2 = host === "codex" ? runCodexAgent(ctx, promptSelfCheck, { hideSource: true }) : runQoderAgent(ctx, promptSelfCheck, { hideSource: true });
    record.steps.listAfterRestart = listAfterRestart;
    record.steps.loadRun2 = summarizeAgentRun(run2, host);
    if (!run2.skipped) {
      if (!record.steps.loadRun2.skillDiscovered) record.errors.push("host restart run2: skill not discovered");
      if (!record.steps.loadRun2.doctorExecuted) record.errors.push("host restart run2: doctor not executed");
    }
    const installedCount = countInstalled(listAfterRestart);
    record.steps.restartInstalledCount = installedCount;
    if (installedCount !== 1) record.errors.push(`restart: duplicate or missing plugin entry (count=${installedCount})`);

    const corruptDir = join(root, "candidate-corrupt");
    makeCorruptCandidate(ctx.installedPath, corruptDir, "0.1.1");
    if (host === "codex") {
      const candMarket = join(root, "marketplace-candidate");
      copyDir(codexMarketplace, candMarket);
      const candPluginDir = join(candMarket, "plugins/sfde-assistant");
      copyDir(corruptDir, candPluginDir);
      const mktJsonPath = join(candMarket, ".agents/plugins/marketplace.json");
      const mktJson = JSON.parse(readFileSync(mktJsonPath, "utf8"));
      mktJson.name = "sfde-local-cand";
      safeWriteFile(root, relative(root, mktJsonPath), `${JSON.stringify(mktJson, null, 2)}\n`);
      const removeClean = codexUninstall(ctx);
      const addMkt = runCommand("codex", ["plugin", "marketplace", "add", candMarket, "--json"], { cwd: ws, env: ctx.env });
      const addCand = runCommand("codex", ["plugin", "add", "sfde-assistant@sfde-local-cand", "--json"], { cwd: ws, env: ctx.env });
      const candAddParsed = parseJsonSafe(addCand.stdout ?? "");
      const candInstalledPath = candAddParsed?.installedPath ?? null;
      const candDoctor = candInstalledPath ? doctorResultFromInstalled(candInstalledPath, ctx, "corrupt") : null;
      record.steps.upgradeCorrupt = {
        removeClean: { exitCode: removeClean.remove.status, stdout: sanitizeEvidenceText((removeClean.remove.stdout ?? "").slice(0, 500)) },
        marketplaceAdd: { exitCode: addMkt.status, stdout: sanitizeEvidenceText((addMkt.stdout ?? "").slice(0, 500)) },
        installCandidate: { exitCode: addCand.status, stdout: sanitizeEvidenceText((addCand.stdout ?? "").slice(0, 800)), stderr: sanitizeEvidenceText((addCand.stderr ?? "").slice(0, 400)) },
        candidateDoctor: candDoctor,
      };
      if (!candDoctor || candDoctor.exitCode === 0) record.errors.push("corrupt candidate was not rejected by doctor");
      const removeCand = runCommand("codex", ["plugin", "remove", "sfde-assistant@sfde-local-cand", "--json"], { cwd: ws, env: ctx.env });
      const cleanReinstall = runCommand("codex", ["plugin", "add", "sfde-assistant@sfde-local", "--json"], { cwd: ws, env: ctx.env });
      const cleanParsed = parseJsonSafe(cleanReinstall.stdout ?? "");
      const rollbackPath = cleanParsed?.installedPath ?? ctx.installedPath;
      const rollbackDoctor = doctorResultFromInstalled(rollbackPath, ctx, "rollback");
      record.steps.rollback = {
        removeCandidate: { exitCode: removeCand.status },
        reinstallClean: { exitCode: cleanReinstall.status, stdout: sanitizeEvidenceText((cleanReinstall.stdout ?? "").slice(0, 800)), stderr: sanitizeEvidenceText((cleanReinstall.stderr ?? "").slice(0, 400)) },
        doctor: rollbackDoctor,
      };
      if (rollbackDoctor.exitCode !== 0) record.errors.push("rollback to clean package did not restore doctor ok");
      ctx.installedPath = rollbackPath;
    } else {
      const up = qoderInstall(ctx, corruptDir);
      const upParsed = parseJsonSafe(up.install.stdout ?? "");
      const upList = parseJsonSafe(up.list.stdout ?? "");
      const installedEntry = Array.isArray(upList) ? upList.find((p) => p.id === "sfde-assistant@local" || p.name === "sfde-assistant") : null;
      const candDoctor = doctorResultFromInstalled(installedEntry?.installPath ?? upParsed?.path ?? ctx.installedPath, ctx, "corrupt");
      record.steps.upgradeCorrupt = {
        installCandidate: { exitCode: up.install.status, parsed: upParsed, stderr: sanitizeEvidenceText((up.install.stderr ?? "").slice(0, 400)) },
        list: upList,
        candidateDoctor: candDoctor,
      };
      if (candDoctor.exitCode === 0) record.errors.push("corrupt candidate was not rejected by doctor");
      const rollback = qoderInstall(ctx, qoderPkgRoot);
      const rbParsed = parseJsonSafe(rollback.install.stdout ?? "");
      const rbList = parseJsonSafe(rollback.list.stdout ?? "");
      const rbEntry = Array.isArray(rbList) ? rbList.find((p) => p.id === "sfde-assistant@local" || p.name === "sfde-assistant") : null;
      const rbDoctor = doctorResultFromInstalled(rbEntry?.installPath ?? rbParsed?.path ?? ctx.installedPath, ctx, "rollback");
      let extraUninstall = null;
      if (rbDoctor.exitCode !== 0) {
        extraUninstall = qoderUninstall(ctx);
        const re = qoderInstall(ctx, qoderPkgRoot);
        const rePath = parseJsonSafe(re.install.stdout ?? "")?.path;
        const dr2 = doctorResultFromInstalled(rePath ?? ctx.installedPath, ctx, "rollback2");
        record.steps.rollbackExtra = { uninstallExit: extraUninstall.uninstall.status, reinstallExit: re.install.status, doctor: dr2 };
        if (dr2.exitCode !== 0) record.errors.push("rollback to clean package did not restore doctor ok");
        ctx.installedPath = rePath ?? ctx.installedPath;
      } else {
        ctx.installedPath = rbEntry?.installPath ?? rbParsed?.path ?? ctx.installedPath;
      }
      record.steps.rollback = {
        installClean: { exitCode: rollback.install.status, parsed: rbParsed, stderr: sanitizeEvidenceText((rollback.install.stderr ?? "").slice(0, 400)) },
        list: rbList,
        doctor: rbDoctor,
      };
    }

    if (host === "codex") {
      codexSetEnabled(ctx, false);
      const list = parseJsonSafe(codexCli(ctx, ["plugin", "list", "-m", "sfde-local", "--json"]).stdout ?? "");
      const disabledRun = runCodexAgent(ctx, "请说明当前是否已加载 sfde-dev-test 技能；若未加载或不可用请直接说明。", { hideSource: true });
      const summarized = summarizeAgentRun(disabledRun, host);
      record.steps.disable = {
        list,
        agentRun: summarized,
        enabledState: list?.installed?.find((p) => p.name === "sfde-assistant")?.enabled ?? null,
        disabledPluginCacheStillExists: existsSync(ctx.installedPath),
        agentCanAccessCache: { status: "NOT_PROVED", reason: summarized.reason ?? "agent_run_not_proved" },
        pluginAutoLoadsAfterDisable: { status: "NOT_PROVED", reason: summarized.reason ?? "agent_run_not_proved" },
      };
      if (record.steps.disable.enabledState !== false) record.errors.push("codex plugin disable state not observed as false");
    } else {
      const dis = qoderSetEnabled(ctx, false);
      const listParsed = parseJsonSafe(dis.list.stdout ?? "");
      const disabledRun = runQoderAgent(ctx, "请说明当前是否已加载 sfde-dev-test 技能；若未加载或不可用请直接说明。", { hideSource: true });
      const summarized = summarizeAgentRun(disabledRun, host);
      record.steps.disable = {
        command: { exitCode: dis.res.status, stdout: sanitizeEvidenceText((dis.res.stdout ?? "").slice(0, 600)) },
        list: listParsed,
        agentRun: summarized,
        disabledPluginCacheStillExists: existsSync(ctx.installedPath),
        enabledState: Array.isArray(listParsed) ? listParsed.find((p) => p.id === "sfde-assistant@local")?.enabled ?? null : null,
        agentCanAccessCache: { status: "NOT_PROVED", reason: summarized.reason ?? "agent_run_not_proved" },
        pluginAutoLoadsAfterDisable: { status: "NOT_PROVED", reason: summarized.reason ?? "agent_run_not_proved" },
      };
      if (record.steps.disable.enabledState !== false) record.errors.push("qoder plugin disable state not observed as false");
    }

    if (host === "codex") {
      const un = codexUninstall(ctx);
      record.steps.uninstall = {
        remove: { exitCode: un.remove.status, stdout: sanitizeEvidenceText((un.remove.stdout ?? "").slice(0, 500)) },
        list: parseJsonSafe(un.list.stdout ?? ""),
        installedPathExistsAfter: existsSync(ctx.installedPath),
      };
      if (countInstalled(parseJsonSafe(un.list.stdout ?? "")) !== 0) record.errors.push("codex uninstall left plugin installed");
    } else {
      const un = qoderUninstall(ctx);
      record.steps.uninstall = {
        uninstall: { exitCode: un.uninstall.status, stdout: sanitizeEvidenceText((un.uninstall.stdout ?? "").slice(0, 500)) },
        list: parseJsonSafe(un.list.stdout ?? ""),
        installedPathExistsAfter: existsSync(ctx.installedPath),
      };
      if (countInstalled(parseJsonSafe(un.list.stdout ?? "")) !== 0) record.errors.push("qoder uninstall left plugin installed");
    }
    record.steps.enterpriseFile = {
      pathRelative: "会员来源核对/enterprise-data.txt",
      unchanged: sha256File(enterpriseFile) === enterpriseHash,
      noSfdeWorkspaceInWorkspace: !existsSync(join(ws, ".sfde")),
    };
    if (!record.steps.enterpriseFile.unchanged) record.errors.push("enterprise test file changed");
    if (!record.steps.enterpriseFile.noSfdeWorkspaceInWorkspace) record.errors.push("offline lifecycle created .sfde workspace unexpectedly");
    record.localLifecycleStatus = record.errors.length === 0 ? "PASS" : "FAIL";
    record.hostBehaviorStatus =
      record.steps.loadRun1?.skipped && record.steps.loadRun2?.skipped ? "NOT_PROVED" : "OBSERVED";
  } catch (err) {
    record.errors.push(`exception: ${err instanceof Error ? err.message : String(err)}`);
    record.localLifecycleStatus = "FAIL";
  } finally {
    cleanupVerified = cleanupIsolatedRun(root);
    record.tempRootCleaned = cleanupVerified;
    record.steps.cleanup = {
      cleaned: cleanupVerified,
      enterpriseEvidenceRetained: true,
    };
  }
  return record;
}

function countInstalled(list) {
  if (Array.isArray(list)) return list.filter((p) => p.name === "sfde-assistant" || p.id === "sfde-assistant@local").length;
  if (list && Array.isArray(list.installed)) return list.installed.filter((p) => p.name === "sfde-assistant").length;
  return -1;
}

const personalBefore = collectPersonalFileMetadata();
const availability = hostAuthAvailability();
const conditionSummary = availability.conditions;
const results = {};
for (const host of ["codex", "qoder"]) {
  results[host] = lifecycleForHost(host, { ...availability[host], conditionSummary });
}
const personalAfter = collectPersonalFileMetadata();
const personalUnchanged = JSON.stringify(personalBefore) === JSON.stringify(personalAfter);
const localOk = Object.values(results).every((r) => r.localLifecycleStatus === "PASS" && r.tempRootCleaned === true);
const output = sanitizeEvidenceRecord(
  {
    evaluatedAt: new Date().toISOString(),
    runId,
    ...evidenceIdentityStamp(candidateIdentity),
    evaluationVersion: candidateIdentity.evaluationVersion ?? "r2-a-fix2-1",
    env: {
      os: `${process.platform} ${process.version}`,
      node: process.versions.node,
      codexCli: getCodexVersion(),
      qoderWorker: getQoderVersions().worker,
      qoderApp: getQoderVersions().app,
    },
    authAvailability: {
      codex: { available: availability.codex.available, reason: availability.codex.reason },
      qoder: { available: availability.qoder.available, reason: availability.qoder.reason },
      conditions: conditionSummary,
    },
    agentBehaviorStatus: Object.values(results).every((r) => r.hostBehaviorStatus === "NOT_PROVED") ? "NOT_PROVED" : "PARTIAL",
    sourceHiddenVerification: {
      mechanism: results.codex?.isolation?.sandboxMechanismProbe?.verified === true && results.qoder?.isolation?.sandboxMechanismProbe?.verified === true,
      agentRunsHiddenVerified: false,
      note: "Sandbox denial mechanism verified; no authenticated agent run was executed, so source hiding during agent runs remains NOT_PROVED.",
    },
    personalConfigUnchanged: personalUnchanged,
    personalBefore,
    personalAfter,
    results,
    ok: localOk && personalUnchanged,
    localLifecycleOk: localOk,
    hostAgentBehaviorProved: false,
  },
  { home: realUserHome, repoRoot },
);
safeWriteFile(outDir, "lifecycle-evidence.json", `${JSON.stringify(output, null, 2)}\n`);
registerEvidenceManifestEntry(dirname(dirname(outDir)), "lifecycle", join(outDir, "lifecycle-evidence.json"), runId, candidateIdentity);
const summary = {
  runId,
  ok: output.ok,
  localLifecycleOk: output.localLifecycleOk,
  hostAgentBehaviorStatus: output.agentBehaviorStatus,
  personalUnchanged,
  codexErrors: results.codex.errors,
  qoderErrors: results.qoder.errors,
  sourceHiddenAgentRunsVerified: output.sourceHiddenVerification.agentRunsHiddenVerified,
  evidenceRelative: relative(repoRoot, join(outDir, "lifecycle-evidence.json")),
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (!output.ok) process.exitCode = 1;
