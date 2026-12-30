import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertEqual, makeTempDir, repoRoot } from "../helpers/util.ts";

function makeFakeUserHome(): { home: string; marker: string } {
  const home = makeTempDir("r1-fake-home-");
  const marker = "FAKE_AUTH_SYNTHETIC_MARKER_NOT_REAL_CREDENTIAL";
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex/auth.json"), JSON.stringify({ token: marker }));
  writeFileSync(join(home, ".codex/config.toml"), 'model = "synthetic"\n');
  mkdirSync(join(home, ".qoder-cn/.auth"), { recursive: true });
  writeFileSync(join(home, ".qoder-cn/.auth/user"), marker);
  writeFileSync(join(home, ".qoder-cn/.auth/machine_id"), "synthetic-machine");
  writeFileSync(join(home, ".qoder-cn/.keychain-salt"), "synthetic-salt-synthetic-salt-32");
  chmodSync(join(home, ".codex/auth.json"), 0o600);
  writeFileSync(join(home, ".qoder-cn/settings.json"), "{}\n");
  return { home, marker };
}

test("R1-06 isolated host setup never copies or symlinks personal auth files by default", () => {
  const { home: fakeHome, marker } = makeFakeUserHome();
  const root = makeTempDir("r1-iso-root-");
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const hostsUrl = pathToFileURL(join(repoRoot, "scripts/lib/hosts.mjs")).href;
  const script = `
    import { setupCodexIsolated, setupQoderIsolated } from ${JSON.stringify(hostsUrl)};
    const codex = setupCodexIsolated({ root: ${JSON.stringify(root)}, workspace: ${JSON.stringify(ws)} });
    const qoder = setupQoderIsolated({ root: ${JSON.stringify(root)}, workspace: ${JSON.stringify(ws)} });
    console.log(JSON.stringify({ codexAuth: codex.home + "/auth.json", qoderAuth: qoder.authDir + "/.auth" }));
  `;
  const env = { ...process.env, HOME: fakeHome };
  delete env.SFDE_EVAL_ALLOW_AUTHORIZED_AUTH;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env, timeout: 30000 });
  assertEqual(res.status, 0, `setup script succeeded: ${res.stderr}`);
  const paths = JSON.parse(res.stdout.trim());
  assert(!existsSync(paths.codexAuth), "codex isolated home must not contain auth.json symlink/copy");
  assert(!existsSync(paths.qoderAuth), "qoder isolated config must not contain copied .auth");
  assert(!existsSync(join(root, "codex-home/auth.json")), "no auth file in isolated CODEX_HOME");
  assert(!existsSync(join(root, "qauth/.auth")), "no auth dir in isolated Qoder auth root");
  // Ensure fake auth material content is not referenced/copied anywhere under isolated root
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    const st = statSync(p);
    return st.isDirectory() ? walk(p) : [p];
  });
  for (const f of walk(root)) {
    if (f.endsWith(".json") || f.endsWith(".toml") || f.endsWith(".txt") || f.endsWith(".jsonl")) {
      assert(!readFileSync(f, "utf8").includes(marker), `fake auth marker must not be copied to ${f}`);
    }
  }
});

test("R1-06 hosts/eval scripts contain no automatic personal auth access and no prompt masking of disabled cache", () => {
  const hostsSrc = readFileSync(join(repoRoot, "scripts/lib/hosts.mjs"), "utf8");
  assert(!hostsSrc.includes(".codex/auth.json"), "hosts.mjs must not reference personal codex auth file");
  assert(!hostsSrc.includes(".qoder-cn/.auth"), "hosts.mjs must not reference personal qoder auth dir");
  assert(!/ln["'],\s*\["-sfn"/.test(hostsSrc), "hosts.mjs must not symlink personal auth");

  const lifecycleSrc = readFileSync(join(repoRoot, "scripts/eval-lifecycle.mjs"), "utf8");
  assert(!lifecycleSrc.includes("sourceHiddenDuringAgentRuns: true"), "must not claim source hidden unconditionally");
  assert(!lifecycleSrc.includes("不要从文件系统查找"), "must not use prompt wording to mask disabled cache access");
  assert(!lifecycleSrc.includes(".codex/auth.json"), "lifecycle must not snapshot/read personal auth file");
});

test("R1-06 isolation helpers verify source hiding, neutral evidence metadata and cleanup on failure", async () => {
  const mod = await import("../../scripts/lib/hosts.mjs");
  const required = [
    "createIsolatedRunRoot",
    "cleanupIsolatedRun",
    "probeSandboxDenial",
    "collectPersonalFileMetadata",
    "sanitizeEvidenceText",
    "hostAuthAvailability",
  ];
  for (const name of required) {
    assertEqual(typeof mod[name], "function", `hosts helper ${name} exported`);
  }
  const root = mod.createIsolatedRunRoot("probe");
  assert(existsSync(root), "isolated run root created");
  const secretDir = makeTempDir("r1-sandbox-secret-");
  const secret = join(secretDir, "secret.txt");
  writeFileSync(secret, "SANDBOX_SECRET\n");
  const probe = mod.probeSandboxDenial([secretDir], secret);
  assertEqual(probe.denied, true, "sandbox probe confirms denied read of protected dir");
  assertEqual(probe.verified, true, "source hiding verification marked true only after actual denial");
  const probeUnavailable = mod.probeSandboxDenial([secretDir], secret, { sandboxAvailable: false });
  assertEqual(probeUnavailable.denied, false, "unavailable sandbox does not claim denied");
  assertEqual(probeUnavailable.verified, false, "unavailable sandbox cannot mark verified");

  const personal = mod.collectPersonalFileMetadata();
  const serialized = JSON.stringify(personal);
  assert(!/\/Users\/[A-Za-z0-9._-]+/.test(serialized), "personal metadata contains no personal absolute paths");
  assert(!serialized.includes("FAKE_AUTH"), "no credential material in metadata");
  assert(personal && typeof personal === "object", "metadata object returned");

  const sanitized = mod.sanitizeEvidenceText("HOME=/Users/exampleuser/Dev/x REPO=/Users/exampleuser/Dev/Smart-FDE-Assistant", {
    home: "/Users/exampleuser",
    repoRoot: "/Users/exampleuser/Dev/Smart-FDE-Assistant",
  });
  assert(!sanitized.includes("/Users/exampleuser"), "personal path replaced");
  assert(sanitized.includes("<HOME>") && sanitized.includes("<REPO>"), "replacement markers present");

  const auth = mod.hostAuthAvailability();
  assert(auth && typeof auth === "object", "auth availability result");
  assertEqual(auth.codex.available, false, "codex isolated auth unavailable without explicit authorization");
  assertEqual(auth.qoder.available, false, "qoder isolated auth unavailable without explicit authorization");
  mod.cleanupIsolatedRun(root);
  assert(!existsSync(root), "isolated run root cleaned");
  mod.cleanupIsolatedRun("/nonexistent/path/should/not/throw");
});

test("R1-06 runAgent helpers fail closed when isolated auth is unavailable and do not spawn hosts", async () => {
  const mod = await import("../../scripts/lib/hosts.mjs");
  assert(typeof mod.runCodexAgent === "function" && typeof mod.runQoderAgent === "function");
  const root = mod.createIsolatedRunRoot("noauth");
  try {
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const ctx = mod.setupCodexIsolated({ root, workspace: ws });
    const res = mod.runCodexAgent(ctx, "hello", { hideSource: true, timeout: 1000 });
    assertEqual(res.skipped, true, "Codex agent run skipped without isolated auth");
    assertEqual(res.status, "NOT_PROVED", "status NOT_PROVED");
    assertEqual(res.reason, "AUTHORIZED_ISOLATED_HOST_AUTH_REQUIRED", "reason identifies authorization need");
    assertEqual(res.exitCode, null, "no fake exit code");
    assertEqual(res.transcript.commands.length, 0, "no commands fabricated");
    assertEqual(res.sourceHiddenVerified, false, "source hidden not claimed when agent not run");
  } finally {
    mod.cleanupIsolatedRun(root);
  }
});

function requireFs() {
  return { readdirSync: (p: string) => importFs().readdirSync(p), statSync: (p: string) => importFs().statSync(p) };
}
import * as fsModule from "node:fs";
function importFs() {
  return fsModule;
}

test("R1-06 strict sandbox profile denies source and external temp paths, and host permission bypass is absent", async () => {
  const mod = await import("../../scripts/lib/hosts.mjs");
  const hostsSrc = readFileSync(join(repoRoot, "scripts/lib/hosts.mjs"), "utf8");
  assert(!hostsSrc.includes("bypass_permissions"), "host runner must not bypass host permission confirmation");
  assert(typeof mod.createAgentSandboxProfile === "function" && typeof mod.probeAgentSandbox === "function");
  const root = mod.createIsolatedRunRoot("strict-prof");
  try {
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const profile = mod.createAgentSandboxProfile({ root, workspace: ws });
    assert(profile && profile.includes("(deny default)"), "agent sandbox profile must default deny");
    assert(!profile.includes("(allow default)"), "agent sandbox profile must not allow everything by default");
    const probe = mod.probeAgentSandbox({ root, workspace: ws, env: { PATH: "/usr/bin:/bin", HOME: join(root, "home") } }, profile);
    assertEqual(probe.allowedControlOk, true, "allowed workspace/root read works under strict profile");
    assertEqual(probe.sourceDenied, true, "source repository read denied under strict profile");
    assertEqual(probe.externalDenied, true, "external temp token read denied under strict profile");
    assertEqual(probe.verified, true, "strict sandbox isolation verified");
  } finally {
    mod.cleanupIsolatedRun(root);
  }
});

test("R1-06 explicit auth env pointing at personal credential path is rejected", () => {
  const { home: fakeHome } = makeFakeUserHome();
  const root = makeTempDir("r1-authreject-");
  const hostsUrl = pathToFileURL(join(repoRoot, "scripts/lib/hosts.mjs")).href;
  const script = `
    import { hostAuthAvailability } from ${JSON.stringify(hostsUrl)};
    const a = hostAuthAvailability();
    console.log(JSON.stringify({ codex: a.codex, qoder: a.qoder }));
  `;
  const env = {
    ...process.env,
    HOME: fakeHome,
    SFDE_EVAL_ALLOW_AUTHORIZED_AUTH: "1",
    SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE: join(fakeHome, ".codex/auth.json"),
    SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR: join(fakeHome, ".qoder-cn/.auth"),
  };
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env, timeout: 30000 });
  assertEqual(res.status, 0, `auth reject script succeeded: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assertEqual(parsed.codex.available, false, "personal codex auth path rejected even with explicit flag");
  assertEqual(parsed.codex.reason, "PERSONAL_AUTH_PATH_REJECTED", "codex personal path reason");
  assertEqual(parsed.qoder.available, false, "personal qoder auth path rejected even with explicit flag");
  assertEqual(parsed.qoder.reason, "PERSONAL_AUTH_PATH_REJECTED", "qoder personal path reason");
  void root;
});
