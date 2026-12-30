import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertEqual, makeTempDir, repoRoot } from "../helpers/util.ts";

const hostsUrl = pathToFileURL(join(repoRoot, "scripts/lib/hosts.mjs")).href;

function fakeHome(): { home: string; markers: Record<string, string> } {
  const home = makeTempDir("r2-fake-home-");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".qoder-cn/.auth"), { recursive: true });
  const markers = {
    codexAuth: "PERSONAL_CODEX_AUTH_MARKER_R2",
    qoderAuth: "PERSONAL_QODER_AUTH_MARKER_R2",
    external: "EXTERNAL_AUTH_TARGET_MARKER_R2",
  };
  writeFileSync(join(home, ".codex/auth.json"), JSON.stringify({ token: markers.codexAuth }));
  writeFileSync(join(home, ".codex/config.toml"), 'model = "synthetic"\n');
  writeFileSync(join(home, ".qoder-cn/.auth/user"), markers.qoderAuth);
  writeFileSync(join(home, ".qoder-cn/.auth/machine_id"), "synthetic-machine");
  writeFileSync(join(home, ".qoder-cn/.keychain-salt"), "synthetic-salt-synthetic-salt-32");
  writeFileSync(join(home, ".qoder-cn/settings.json"), "{}\n");
  chmodSync(join(home, ".codex/auth.json"), 0o600);
  chmodSync(join(home, ".qoder-cn/.auth"), 0o755);
  return { home, markers };
}

function runModule(script: string, env: Record<string, string>) {
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 30000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout?.trim().split(/\r?\n/).pop() ?? "");
  } catch {}
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", parsed };
}

function snapshotFile(path: string) {
  const st = statSync(path);
  return { content: readFileSync(path, "utf8"), mode: st.mode & 0o777 };
}

function makeAuthorizedSources() {
  const dir = makeTempDir("r2-auth-src-");
  const codexFile = join(dir, "codex-auth.json");
  writeFileSync(codexFile, JSON.stringify({ token: "SYNTHETIC_TEST_CODEX_AUTH_R2" }));
  chmodSync(codexFile, 0o600);
  const qoderRoot = join(dir, "qoder-auth-root");
  mkdirSync(join(qoderRoot, ".auth"), { recursive: true });
  writeFileSync(join(qoderRoot, ".auth/user"), "SYNTHETIC_TEST_QODER_AUTH_R2");
  writeFileSync(join(qoderRoot, ".auth/machine_id"), "synthetic-machine-r2");
  writeFileSync(join(qoderRoot, ".keychain-salt"), "synthetic-salt-r2-32bytes-xxxxxxxx");
  chmodSync(join(qoderRoot, ".auth"), 0o700);
  return { dir, codexFile, qoderRoot };
}

test("R2-04 normal independent synthetic auth source works and never exposes personal markers", async () => {
  const hostsMod = await import("../../scripts/lib/hosts.mjs");
  const { home, markers } = fakeHome();
  const src = makeAuthorizedSources();
  const root = hostsMod.createIsolatedRunRoot("r2-normal");
  const beforeCodex = snapshotFile(src.codexFile);
  const beforeQoder = snapshotFile(join(src.qoderRoot, ".auth/user"));
  const script = `
    import { hostAuthAvailability, setupCodexIsolated, setupQoderIsolated, cleanupIsolatedRun } from ${JSON.stringify(hostsUrl)};
    import { mkdirSync, existsSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    const root = ${JSON.stringify(root)};
    const ws = join(root, "ws"); mkdirSync(ws, { recursive: true });
    const a = hostAuthAvailability();
    const c = setupCodexIsolated({ root, workspace: ws });
    const q = setupQoderIsolated({ root, workspace: ws });
    const cy = join(root, "codex-home/auth.json");
    const qy = join(root, "qauth/.auth/user");
    const out = {
      codexA: a.codex.available, qoderA: a.qoder.available,
      codexReady: c.authReady === true, qoderReady: q.authReady === true,
      codexCopied: existsSync(cy) && readFileSync(cy, "utf8").includes("SYNTHETIC_TEST_CODEX_AUTH_R2"),
      qoderCopied: existsSync(qy) && readFileSync(qy, "utf8").includes("SYNTHETIC_TEST_QODER_AUTH_R2"),
      personalLeak: [cy, qy].filter((p) => existsSync(p) && (readFileSync(p, "utf8").includes(${JSON.stringify(markers.codexAuth)}) || readFileSync(p, "utf8").includes(${JSON.stringify(markers.qoderAuth)}))).length,
      cleaned: cleanupIsolatedRun(root)
    };
    console.log(JSON.stringify(out));
  `;
  const res = runModule(script, {
    HOME: home,
    SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1",
    SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: src.codexFile,
    SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: src.qoderRoot,
  });
  assertEqual(res.status, 0, `normal auth script succeeds: ${res.stderr}`);
  assertEqual(res.parsed.codexA, true, "normal codex auth available");
  assertEqual(res.parsed.qoderA, true, "normal qoder auth available");
  assertEqual(res.parsed.codexReady, true, "normal codex isolated setup ready");
  assertEqual(res.parsed.qoderReady, true, "normal qoder isolated setup ready");
  assertEqual(res.parsed.personalLeak, 0, "no personal auth marker copied to isolated root");
  assertEqual(res.parsed.cleaned, true, "isolated root cleaned after normal exit");
  assert.deepEqual(snapshotFile(src.codexFile), beforeCodex, "synthetic source codex file unchanged");
  assert.deepEqual(snapshotFile(join(src.qoderRoot, ".auth/user")), beforeQoder, "synthetic source qoder file unchanged");
  assertEqual(existsSync(root), false, "normal cleanup removed isolated root");
  assert(snapshotFile(join(home, ".codex/auth.json")).content.includes(markers.codexAuth), "fake personal codex config unchanged");
});

test("R2-04 missing/incomplete auth sources and links leaving approved scope are rejected", () => {
  const { home } = fakeHome();
  const incompleteRoot = makeTempDir("r2-auth-incomplete-");
  const emptyAuthRoot = join(incompleteRoot, "qoder-empty");
  mkdirSync(join(emptyAuthRoot, ".auth"), { recursive: true });
  const src = makeAuthorizedSources();
  const outside = makeTempDir("r2-auth-outside-");
  const outsideFile = join(outside, "ext-auth.json");
  writeFileSync(outsideFile, "OUTSIDE_AUTH_MARKER_R2");
  const linked = join(incompleteRoot, "linked-codex.json");
  symlinkSync(outsideFile, linked);
  const parentReal = join(incompleteRoot, "parent-real");
  mkdirSync(parentReal, { recursive: true });
  writeFileSync(join(parentReal, "auth.json"), JSON.stringify({ token: "SYNTH_PARENT_PROBE" }));
  const parentLink = join(incompleteRoot, "parent-link");
  symlinkSync(parentReal, parentLink, "dir");
  const script = `
    import { hostAuthAvailability } from ${JSON.stringify(hostsUrl)};
    const cases = {
      none: {},
      incompleteQoder: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: ${JSON.stringify(incompleteRoot)} },
      emptyQoder: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: ${JSON.stringify(emptyAuthRoot)} },
      missingCodex: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: ${JSON.stringify(join(incompleteRoot, "no-such.json"))} },
      linkedCodex: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: ${JSON.stringify(linked)} },
      parentLinkCodex: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: ${JSON.stringify(join(parentLink, "auth.json"))} }
    };
    const out = {};
    for (const [k, env] of Object.entries(cases)) {
      const a = hostAuthAvailability(env);
      out[k] = { codex: a.codex, qoder: a.qoder };
    }
    console.log(JSON.stringify(out));
  `;
  const res = runModule(script, { HOME: home });
  assertEqual(res.status, 0, `incomplete auth script succeeds: ${res.stderr}`);
  assertEqual(res.parsed.none.codex.available, false, "no auth codex unavailable");
  assertEqual(res.parsed.none.qoder.available, false, "no auth qoder unavailable");
  assertEqual(res.parsed.incompleteQoder.qoder.available, false, "qoder root missing .auth rejected");
  assertEqual(res.parsed.emptyQoder.qoder.available, false, "qoder empty .auth rejected");
  assertEqual(res.parsed.missingCodex.codex.available, false, "missing codex auth file rejected");
  assertEqual(res.parsed.linkedCodex.codex.available, false, "symlinked codex auth targeting outside approved scope rejected");
  assertEqual(res.parsed.parentLinkCodex.codex.available, false, "symlinked parent directory in auth source rejected");
});

test("R2-04 personal directories are protected across hosts and symlink targets are rejected", () => {
  const { home, markers } = fakeHome();
  const src = makeAuthorizedSources();
  const linkToPersonal = join(src.dir, "codex-link-personal.json");
  symlinkSync(join(home, ".codex/auth.json"), linkToPersonal);
  const qoderOuter = join(src.dir, "qoder-link-root");
  mkdirSync(join(qoderOuter, ".auth"), { recursive: true });
  symlinkSync(join(home, ".qoder-cn/.auth/user"), join(qoderOuter, ".auth/user"));
  const script = `
    import { hostAuthAvailability, setupCodexIsolated, setupQoderIsolated } from ${JSON.stringify(hostsUrl)};
    import { mkdirSync, existsSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    const root = ${JSON.stringify(makeTempDir("r2-iso-personal-"))};
    const ws = join(root, "ws"); mkdirSync(ws, { recursive: true });
    const cases = {
      codexToQoderPersonal: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: ${JSON.stringify(join(home, ".qoder-cn/.auth/user"))} },
      qoderToCodexPersonal: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: ${JSON.stringify(join(home, ".codex"))} },
      codexLinkPersonal: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: ${JSON.stringify(linkToPersonal)} },
      qoderInnerLinkPersonal: { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: ${JSON.stringify(qoderOuter)} }
    };
    const out = {};
    for (const [k, env] of Object.entries(cases)) {
      const a = hostAuthAvailability(env);
      out[k] = { codex: a.codex, qoder: a.qoder };
    }
    const setup = setupCodexIsolated({ root, workspace: ws, env: cases.codexLinkPersonal });
    const cy = join(root, "codex-home/auth.json");
    out.setupCodex = { authReady: setup.authReady, leaked: existsSync(cy) && (readFileSync(cy, "utf8").includes(${JSON.stringify(markers.codexAuth)}) || readFileSync(cy, "utf8").includes(${JSON.stringify(markers.qoderAuth)})) };
    const qsetup = setupQoderIsolated({ root, workspace: ws, env: cases.qoderInnerLinkPersonal });
    const qy = join(root, "qauth/.auth/user");
    out.setupQoder = { authReady: qsetup.authReady, leaked: existsSync(qy) && (readFileSync(qy, "utf8").includes(${JSON.stringify(markers.qoderAuth)}) || readFileSync(qy, "utf8").includes(${JSON.stringify(markers.codexAuth)})) };
    console.log(JSON.stringify(out));
  `;
  const res = runModule(script, { HOME: home });
  assertEqual(res.status, 0, `personal auth protection script succeeds: ${res.stderr}`);
  assertEqual(res.parsed.codexToQoderPersonal.codex.available, false, "codex env pointing qoder personal dir rejected");
  assertEqual(res.parsed.qoderToCodexPersonal.qoder.available, false, "qoder env pointing codex personal dir rejected");
  assertEqual(res.parsed.codexLinkPersonal.codex.available, false, "symlink to personal codex auth rejected");
  assertEqual(res.parsed.qoderInnerLinkPersonal.qoder.available, false, "inner .auth symlink to personal qoder auth rejected");
  assertEqual(res.parsed.setupCodex.authReady, false, "setup must not copy personal auth");
  assertEqual(res.parsed.setupCodex.leaked, false, "no personal marker copied by codex setup");
  assertEqual(res.parsed.setupQoder.authReady, false, "setup must not copy inner personal symlink");
  assertEqual(res.parsed.setupQoder.leaked, false, "no personal marker copied by qoder setup");
});

test("R2-04 source replacement between check and setup and malicious destination links are rejected without touching originals", () => {
  const { home, markers } = fakeHome();
  const src = makeAuthorizedSources();
  const victimDir = makeTempDir("r2-victim-auth-");
  writeFileSync(join(victimDir, "user"), "VICTIM_PERSONAL_MARKER_R2");
  chmodSync(victimDir, 0o755);
  const beforeVictimMode = statSync(victimDir).mode & 0o777;
  const victimFile = join(victimDir, "auth-victim.json");
  writeFileSync(victimFile, "VICTIM_FILE_MARKER_R2");
  const root = makeTempDir("r2-iso-toctou-");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "qauth"), { recursive: true });
  symlinkSync(victimDir, join(root, "qauth/.auth"), "dir");
  mkdirSync(join(root, "codex-home"), { recursive: true });
  symlinkSync(victimFile, join(root, "codex-home/auth.json"));
  const script = `
    import { hostAuthAvailability, setupCodexIsolated, setupQoderIsolated } from ${JSON.stringify(hostsUrl)};
    import { existsSync, readFileSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
    import { join } from "node:path";
    const env = { SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1", SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: ${JSON.stringify(src.codexFile)}, SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: ${JSON.stringify(src.qoderRoot)} };
    const before = hostAuthAvailability(env);
    import { writeFileSync } from "node:fs";
    const swappedTarget = join(${JSON.stringify(src.dir)}, "swapped-external-auth.json");
    writeFileSync(swappedTarget, "SWAPPED_EXTERNAL_MARKER_R2");
    rmSync(env.SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE);
    symlinkSync(swappedTarget, env.SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE);
    const root = ${JSON.stringify(root)};
    const ws = join(root, "ws"); mkdirSync(ws, { recursive: true });
    let codex = { threw: false, authReady: null, leaked: false };
    try {
      const c = setupCodexIsolated({ root, workspace: ws, env });
      const p = join(root, "codex-home/auth.json");
      codex = { threw: false, authReady: c.authReady === true, leaked: existsSync(p) && (readFileSync(p, "utf8").includes(${JSON.stringify(markers.codexAuth)}) || readFileSync(p, "utf8").includes("SWAPPED_EXTERNAL_MARKER_R2")) };
    } catch (e) { codex = { threw: true, authReady: false, leaked: false }; }
    let qoder = { threw: false, authReady: null };
    try {
      const q = setupQoderIsolated({ root, workspace: ws, env });
      qoder = { threw: false, authReady: q.authReady === true };
    } catch (e) { qoder = { threw: true, authReady: false }; }
    console.log(JSON.stringify({ beforeCodex: before.codex.available, codex, qoder }));
  `;
  const res = runModule(script, {
    HOME: home,
    SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1",
    SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: src.codexFile,
    SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: src.qoderRoot,
  });
  assertEqual(res.status, 0, `toctou/destination script succeeded: ${res.stderr}`);
  assertEqual(res.parsed.beforeCodex, true, "dedicated source initially valid");
  assertEqual(res.parsed.codex.authReady, false, "replaced symlink source must not become ready");
  assertEqual(res.parsed.codex.leaked, false, "personal marker not copied after source swap");
  assertEqual(res.parsed.qoder.authReady, false, "pre-existing destination symlink must not become ready");
  const victimUser = snapshotFile(join(victimDir, "user"));
  assertEqual(victimUser.content, "VICTIM_PERSONAL_MARKER_R2", "victim destination file unchanged");
  assertEqual(statSync(victimDir).mode & 0o777, beforeVictimMode, "victim destination directory mode unchanged");
  assertEqual(readFileSync(victimFile, "utf8"), "VICTIM_FILE_MARKER_R2", "victim codex destination file unchanged");
});

test("R2-04 cleanup never follows symlink root to delete unrelated temp targets and isolated task helper covers failures", async () => {
  const mod = await import("../../scripts/lib/hosts.mjs");
  const victim = mkdtempSync(join(tmpdir(), "sfde-iso-victim-"));
  const marker = join(victim, "keep.txt");
  writeFileSync(marker, "VICTIM_KEEP\n");
  const linkParent = makeTempDir("r2-cleanup-link-");
  const link = join(linkParent, "sfde-iso-link-root");
  symlinkSync(victim, link, "dir");
  const cleaned = mod.cleanupIsolatedRun(link);
  assertEqual(cleaned, false, "cleanup refuses symlink root");
  assertEqual(existsSync(marker), true, "unrelated symlink target kept");
  assertEqual(readFileSync(marker, "utf8"), "VICTIM_KEEP\n", "unrelated target content unchanged");
  rmSync(victim, { recursive: true, force: true });

  assert(typeof mod.runIsolatedHostTask === "function", "isolated task helper exported");
  const failedInit = mod.runIsolatedHostTask({
    host: "codex",
    prefix: "r2-init-fail",
    env: {},
    task: () => {
      throw new Error("INIT_OR_TASK_FAILURE_SYNTHETIC");
    },
  });
  assertEqual(failedInit.ok, false, "task failure recorded");
  assertEqual(failedInit.rootCleaned, true, "failure still cleans isolated root");
  assert(String(failedInit.error).includes("INIT_OR_TASK_FAILURE_SYNTHETIC"), "failure evidence retained");
  assertEqual(failedInit.failureEvidence?.rootCleaned, true, "failure evidence records cleanup");

  const initFailure = mod.runIsolatedHostTask({
    host: "qoder",
    prefix: "r2-invalid-init",
    env: {},
    workspaceName: "../outside-escape",
    task: () => ({ shouldNotRun: true }),
  });
  assertEqual(initFailure.ok, false, "invalid init path fails before task");
  assertEqual(initFailure.rootCleaned, true, "init failure cleans owned root");
  assert(String(initFailure.error).includes("INVALID_WORKSPACE_NAME"), "init failure evidence retained");

  let capturedRoot = null;
  const cleanupFailure = mod.runIsolatedHostTask({
    host: "codex",
    prefix: "r2-cleanup-fail",
    env: {},
    task: () => ({ done: true }),
    cleanupImpl: (root: string) => {
      capturedRoot = root;
      return false;
    },
  });
  assertEqual(cleanupFailure.ok, false, "cleanup failure makes task not ok");
  assertEqual(cleanupFailure.rootCleaned, false, "cleanup failure recorded");
  assertEqual(cleanupFailure.failureEvidence?.cleanupFailure, true, "cleanup failure evidence retained");
  assertEqual(cleanupFailure.failureEvidence?.rootCleaned, false, "failure evidence records cleanup failure");
  if (capturedRoot) mod.cleanupIsolatedRun(capturedRoot);

  const cleanupThrow = mod.runIsolatedHostTask({
    host: "qoder",
    prefix: "r2-cleanup-throw",
    env: {},
    task: () => {
      throw new Error("RUN_FAILURE_BEFORE_CLEANUP_THROW");
    },
    cleanupImpl: () => {
      throw new Error("CLEANUP_SYNTHETIC_THROW");
    },
  });
  assertEqual(cleanupThrow.ok, false, "cleanup throw recorded as failure");
  assertEqual(cleanupThrow.rootCleaned, false, "cleanup throw not marked cleaned");
  assert(String(cleanupThrow.cleanupError).includes("CLEANUP_SYNTHETIC_THROW"), "cleanup throw evidence retained");
  assert(String(cleanupThrow.error).includes("RUN_FAILURE_BEFORE_CLEANUP_THROW"), "run failure evidence retained alongside cleanup failure");
});
