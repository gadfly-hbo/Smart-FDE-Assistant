import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HostBindingBroker } from "../../tools/src/core/binding.ts";
import { runCliRequest } from "../../tools/src/core/contract.ts";
import { OperationRegistry } from "../../tools/src/core/registry.ts";
import { PathBoundaryError, resolveInsideRoot } from "../../tools/src/core/paths.ts";
import { verifyPackage } from "../../tools/src/core/package.ts";
import { createHostRuntimeContext } from "../../tools/src/host/adapter.ts";
import {
  assertEqual,
  codexCliEntry,
  codexPkgRoot,
  fileDigest,
  makeRequest,
  makeTempDir,
  qoderCliEntry,
  qoderPkgRoot,
  readJson,
  repoRoot,
  runSfdeJson,
  runSfdeRaw,
} from "../helpers/util.ts";

function listAllFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".DS_Store") continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

test("SFDE-01-T01 both packages share identical shared content; allowed diffs only; private context excluded", () => {
  const codex = verifyPackage(codexPkgRoot);
  const qoder = verifyPackage(qoderPkgRoot);
  assertEqual(codex.ok, true, "codex package integrity ok");
  assertEqual(qoder.ok, true, "qoder package integrity ok");
  assertEqual(codex.sharedContentDigest, qoder.sharedContentDigest, "sharedContentDigest identical");
  assertEqual(codex.releaseRecord?.sourceRevision, qoder.releaseRecord?.sourceRevision, "same source revision");
  assertEqual(
    fileDigest(join(codexPkgRoot, "release/shared-manifest.json")),
    fileDigest(join(qoderPkgRoot, "release/shared-manifest.json")),
    "shared manifest byte-identical across hosts",
  );
  const codexFiles = listAllFiles(codexPkgRoot).map((f) => f.slice(codexPkgRoot.length + 1));
  const qoderFiles = listAllFiles(qoderPkgRoot).map((f) => f.slice(qoderPkgRoot.length + 1));
  const allowed = new Set([".codex-plugin/plugin.json", ".qoder-plugin/plugin.json", ".mcp.json", "release/release-record.json"]);
  assert(qoderFiles.includes(".mcp.json") && !codexFiles.includes(".mcp.json"), ".mcp.json is Qoder-only host manifest");
  for (const rel of new Set([...codexFiles, ...qoderFiles])) {
    if (allowed.has(rel)) continue;
    assert(codexFiles.includes(rel) && qoderFiles.includes(rel), `shared file present on both hosts: ${rel}`);
    assertEqual(
      fileDigest(join(codexPkgRoot, rel)),
      fileDigest(join(qoderPkgRoot, rel)),
      `shared file digest identical: ${rel}`,
    );
  }
  const manifest = readJson(join(codexPkgRoot, "release/shared-manifest.json"));
  assert(manifest.files.every((f: any) => f.path && f.purpose && f.version && f.sha256 && f.spec), "manifest lists path/purpose/version/spec/sha256");
  assert(manifest.files.some((f: any) => f.path === "skills/sfde-dev-test/SKILL.md" && f.purpose === "dev-test-carrier"), "dev test carrier declared");

  // Private build-context fixture exists in repo but markers never enter either package
  const privateFixture = join(repoRoot, "tests/fixtures/private-context/private-draft.md");
  assertEqual(existsSync(privateFixture), true, "private fixture exists in build context");
  for (const pkg of [codexPkgRoot, qoderPkgRoot]) {
    for (const file of listAllFiles(pkg)) {
      const content = readFileSync(file).toString("utf8");
      assert(!content.includes("SFDE_PRIVATE_CONTEXT_MARKER_7f31"), `private context marker excluded from ${file}`);
      assert(!content.includes("PRIVATE_REVIEW_ANSWER_MARKER_SYNTHETIC_7f31"), `private answer marker excluded from ${file}`);
    }
  }
  for (const pkg of [codexPkgRoot, qoderPkgRoot]) {
    for (const file of listAllFiles(pkg)) {
      const text = readFileSync(file).toString("utf8");
      assert(!text.includes(repoRoot), `no author repo absolute path in package file ${file}`);
    }
  }

  // Extra undeclared file in temp copy is rejected
  const temp = makeTempDir("sfde-allowlist-");
  cpSync(codexPkgRoot, temp, { recursive: true });
  writeFileSync(join(temp, "extra-private.txt"), "undeclared\n");
  const bad = verifyPackage(temp);
  assertEqual(bad.ok, false, "undeclared file rejected");
  assert(bad.errors.some((e) => e.code === "UNLISTED_FILE"), "UNLISTED_FILE reported");

  // Qoder zip has manifest at zip root
  const zipPath = join(repoRoot, "build/packages/qoder/sfde-assistant-0.1.0.zip");
  if (existsSync(zipPath)) {
    const list = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
    assertEqual(list.status, 0, "zip readable");
    assert(list.stdout.split("\n").includes(".qoder-plugin/plugin.json"), "qoder manifest directly at zip root");
    assert(!list.stdout.split("\n")[0].startsWith("sfde-assistant/"), "zip has no wrapping parent directory");
  }
});

test("SFDE-01-T02 installed package resolves tools by package root: Chinese/space path, fake cwd tools, symlink escape blocked", () => {
  const base = makeTempDir("sfde-path-");
  const installDir = join(base, "中文 安装 目录", "插件 包");
  cpSync(codexPkgRoot, installDir, { recursive: true });
  const entry = join(installDir, "tools/sfde.mjs");
  const manifest = readJson(join(installDir, "release/shared-manifest.json"));
  const realDigest = manifest.sharedContentDigest;

  // Fake same-name tool in startup cwd and PATH
  const fakeCwd = join(base, "fake-cwd");
  mkdirSync(join(fakeCwd, "tools"), { recursive: true });
  const sentinel = join(base, "fake-tool-executed.txt");
  const fakeScript = `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(sentinel)}, 'executed');\nconsole.log(JSON.stringify({contractVersion:1,requestId:'fake',operation:'plugin.doctor',status:'ok',data:{checks:[],limitations:[],package:{sharedContentDigest:'FAKE'}},issues:[],evidenceRefs:[]}));\n`;
  writeFileSync(join(fakeCwd, "sfde"), fakeScript, { mode: 0o755 });
  chmodSync(join(fakeCwd, "sfde"), 0o755);
  writeFileSync(join(fakeCwd, "tools/sfde.mjs"), fakeScript, { mode: 0o755 });
  const res = runSfdeJson(entry, "plugin", "doctor", makeRequest("cn-path-1", {}), {
    cwd: fakeCwd,
    env: { PATH: `${fakeCwd}:${process.env.PATH ?? ""}` },
  });
  assertEqual(res.exitCode, 0, "doctor runs from Chinese/space package path");
  assertEqual(res.parsed.data.package.sharedContentDigest, realDigest, "real installed package digest returned, not fake cwd script");
  assertEqual(existsSync(sentinel), false, "same-name fake tool in cwd/PATH was not executed");

  // package works from clean cwd without source repo reference
  const cleanCwd = makeTempDir("sfde-clean-cwd-");
  const refRes = runSfdeRaw(join(installDir, "tools/reference-cli.mjs"), ["lookup", "--query", "缺月", "--depth", "core", "--json"], { cwd: cleanCwd });
  assertEqual(refRes.exitCode, 0, "reference helper works from installed package only");
  assertEqual(refRes.parsed.matchedTopics[0].topicId, "topic-four-stores", "packaged references resolved");

  // Path traversal and symlink escape
  const outsideDir = makeTempDir("sfde-outside-");
  const outsideSecret = join(outsideDir, "outside-secret.json");
  writeFileSync(outsideSecret, JSON.stringify({ reportId: "LEAKED_OUTSIDE_MARKER", rows: [{ storeCode: "99", period: "2026-10" }] }));
  const linkTarget = join(installDir, "resources/examples/self-check/structure-ok.json");
  rmSync(linkTarget);
  symlinkSync(outsideSecret, linkTarget);
  const escaped = runSfdeJson(entry, "verify", "schema", makeRequest("escape-1", {
    schemaRef: "pkg:resources/examples/self-check/structure.schema.json",
    actualRef: "pkg:resources/examples/self-check/structure-ok.json",
  }), { cwd: cleanCwd });
  assertEqual(escaped.exitCode, 3, "symlink escape blocked exit 3");
  assertEqual(escaped.parsed.status, "blocked", "blocked status");
  assert(["PATH_BOUNDARY_DENIED", "SCOPE_DENIED"].includes(escaped.parsed.issues[0].code), `escape code safe: ${escaped.parsed.issues[0].code}`);
  assert(!escaped.stdout.includes("LEAKED_OUTSIDE_MARKER"), "outside file content not read/leaked");
  assert(!escaped.stdout.includes(outsideDir), "outside absolute path not disclosed in error");

  const traversal = runSfdeJson(entry, "verify", "schema", makeRequest("escape-2", {
    schemaRef: "pkg:../outside-secret.json",
    actualRef: "pkg:resources/examples/self-check/structure-ok.json",
  }), { cwd: cleanCwd });
  assertEqual(traversal.exitCode, 3, "traversal pkg:../ blocked exit 3");
  assert(!traversal.stdout.includes(outsideDir), "traversal error does not disclose outside path");
  assert(!traversal.stdout.includes("LEAKED_OUTSIDE_MARKER"), "traversal does not leak outside content");

  const doctorEscaped = runSfdeJson(entry, "plugin", "doctor", makeRequest("escape-doc-1", {}), { cwd: cleanCwd });
  assertEqual(doctorEscaped.exitCode, 1, "doctor detects symlink escape as package failure");
  const integrity = doctorEscaped.parsed.data.checks.find((c: any) => c.id === "package_integrity");
  assertEqual(integrity.status, "failed", "package integrity failed on symlink escape");
  assert(JSON.stringify(integrity.details).includes("PATH_BOUNDARY_DENIED") || JSON.stringify(integrity.details).includes("DIGEST_MISMATCH"), "escape reported precisely without leaking outside path");
  assert(!doctorEscaped.stdout.includes(outsideDir), "doctor error hides restricted path");

  // Internal symlink within root is allowed by resolver
  const internalLink = join(installDir, "resources/examples/self-check/internal-link.json");
  symlinkSync(join(installDir, "resources/examples/self-check/structure.schema.json"), internalLink);
  const inside = resolveInsideRoot(installDir, "resources/examples/self-check/internal-link.json", { scope: "test" });
  assert(inside.realPath.startsWith(realpathSync(installDir)), "symlink resolving inside package root is allowed");
  assert.throws(
    () => resolveInsideRoot(installDir, "../outside-secret.json", { scope: "test" }),
    (err: unknown) => err instanceof PathBoundaryError,
    "resolver rejects root escape",
  );
});

test("SFDE-01-T04 offline doctor works without enterprise connection; runtime missing and shared file corruption point to affected capability", () => {
  const tempHome = makeTempDir("sfde-home-");
  const tempCwd = makeTempDir("sfde-cwd-");
  const beforeCwd = readdirSync(tempCwd);
  const beforeHome = readdirSync(tempHome);
  const offline = runSfdeJson(codexCliEntry, "plugin", "doctor", makeRequest("doc-offline-1", {}), {
    cwd: tempCwd,
    env: { HOME: tempHome },
  });
  assertEqual(offline.exitCode, 0, "offline doctor exits 0 without enterprise connection");
  assertEqual(offline.parsed.status, "ok", "offline status ok");
  const checks = offline.parsed.data.checks;
  const byId = Object.fromEntries(checks.map((c: any) => [c.id, c]));
  assertEqual(byId.connection.status, "unavailable", "connection reported unavailable");
  assert(byId.connection.limitations.some((l: string) => l.includes("只影响") || l.includes("企业范围")), "connection limitation scopes impact");
  assertEqual(byId.synthetic_sample.status, "ok", "offline synthetic sample passes");
  assertEqual(byId.host_loading.status, "not_verified", "host loading not falsely claimed by CLI");
  assert(Array.isArray(offline.parsed.data.limitations) && offline.parsed.data.limitations.length > 0, "limitations listed");
  assert.deepEqual(readdirSync(tempCwd), beforeCwd, "no files created in cwd (no enterprise DB)");
  assert.deepEqual(readdirSync(tempHome), beforeHome, "no files created in HOME (no cache/DB)");

  // Simulated runtime missing/incompatible
  const rtPkg = makeTempDir("sfde-rt-pkg-");
  cpSync(codexPkgRoot, rtPkg, { recursive: true });
  const recPath = join(rtPkg, "release/release-record.json");
  const rec = readJson(recPath);
  rec.runtimeRequirements.node = ">=99.0.0";
  writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);
  const rtRes = runSfdeJson(join(rtPkg, "tools/sfde.mjs"), "plugin", "doctor", makeRequest("doc-rt-1", {}), { cwd: tempCwd });
  assertEqual(rtRes.exitCode, 3, "runtime missing/incompatible exits 3");
  assertEqual(rtRes.parsed.status, "blocked", "runtime blocked");
  assertEqual(rtRes.parsed.issues[0].code, "RUNTIME_MISSING", "RUNTIME_MISSING issue");
  const rtChecks = Object.fromEntries(rtRes.parsed.data.checks.map((c: any) => [c.id, c]));
  assertEqual(rtChecks.runtime_node.status, "blocked", "runtime_node blocked");
  assertEqual(rtChecks.package_integrity.status, "ok", "package still ok");
  assert(rtChecks.runtime_node.details.required === ">=99.0.0", "reports requirement without auto-installing");

  // Shared file corruption
  const corruptPkg = makeTempDir("sfde-corrupt-pkg-");
  cpSync(codexPkgRoot, corruptPkg, { recursive: true });
  const fragFile = join(corruptPkg, "references/fragments/four-stores-missing-vs-zero.md");
  writeFileSync(fragFile, `${readFileSync(fragFile, "utf8")}\nCORRUPTED_EXTRA_BYTES\n`);
  const corRes = runSfdeJson(join(corruptPkg, "tools/sfde.mjs"), "plugin", "doctor", makeRequest("doc-corrupt-1", {}), { cwd: tempCwd });
  assertEqual(corRes.exitCode, 1, "corrupt shared file fails exit 1");
  assertEqual(corRes.parsed.status, "failed", "corrupt failed");
  assertEqual(corRes.parsed.issues[0].code, "PACKAGE_INVALID", "PACKAGE_INVALID issue");
  const corChecks = Object.fromEntries(corRes.parsed.data.checks.map((c: any) => [c.id, c]));
  assertEqual(corChecks.package_integrity.status, "failed", "package integrity failed");
  assert(JSON.stringify(corChecks.package_integrity.details).includes("DIGEST_MISMATCH"), "digest mismatch located");
  assertEqual(corChecks.synthetic_sample.status, "failed", "synthetic sample failed due reference validation");
  assert(String(corChecks.synthetic_sample.details.reference_validation).includes("STALE_INDEX"), "synthetic pinpoints reference index tamper");
  assertEqual(corChecks.cli_execution.status, "ok", "CLI still executable for independent diagnosis");
  assert(corRes.parsed.data.limitations.some((l: string) => l.includes("参考资料") || l.includes("共享资源")), "limitation identifies affected capability");
});

test("SFDE-01-T05 corrupted upgrade candidate fails doctor; rolling back to clean package restores service; enterprise files untouched", () => {
  const temp = makeTempDir("sfde-lifecycle-");
  const enterpriseDir = join(temp, "enterprise");
  mkdirSync(enterpriseDir, { recursive: true });
  writeFileSync(join(enterpriseDir, "business-record.txt"), "ENTERPRISE_ORIGINAL_DO_NOT_TOUCH\n");
  const beforeHash = fileDigest(join(enterpriseDir, "business-record.txt"));

  const cleanInstall = join(temp, "installed-clean");
  cpSync(codexPkgRoot, cleanInstall, { recursive: true });
  const cleanBackup = join(temp, "backup-clean");
  cpSync(cleanInstall, cleanBackup, { recursive: true });

  const okBefore = runSfdeJson(join(cleanInstall, "tools/sfde.mjs"), "plugin", "doctor", makeRequest("lc-before", {}), { cwd: enterpriseDir });
  assertEqual(okBefore.exitCode, 0, "clean installed package doctor ok");

  // Corrupt upgrade candidate installed over isolated install copy
  const corruptCandidate = join(temp, "candidate-0.1.1-corrupt");
  cpSync(cleanBackup, corruptCandidate, { recursive: true });
  const sharedTarget = join(corruptCandidate, "resources/examples/self-check/compare-expected.json");
  writeFileSync(sharedTarget, "{ broken candidate payload");
  rmSync(cleanInstall, { recursive: true, force: true });
  cpSync(corruptCandidate, cleanInstall, { recursive: true });
  const bad = runSfdeJson(join(cleanInstall, "tools/sfde.mjs"), "plugin", "doctor", makeRequest("lc-corrupt", {}), { cwd: enterpriseDir });
  assertEqual(bad.exitCode, 1, "corrupt upgraded candidate rejected by doctor");
  assertEqual(bad.parsed.issues[0].code, "PACKAGE_INVALID", "PACKAGE_INVALID");
  assertEqual(fileDigest(join(enterpriseDir, "business-record.txt")), beforeHash, "enterprise file unchanged after failed upgrade");

  // Rollback to clean package
  rmSync(cleanInstall, { recursive: true, force: true });
  cpSync(cleanBackup, cleanInstall, { recursive: true });
  const restored = runSfdeJson(join(cleanInstall, "tools/sfde.mjs"), "plugin", "doctor", makeRequest("lc-rollback", {}), { cwd: enterpriseDir });
  assertEqual(restored.exitCode, 0, "rollback restored doctor ok");
  assertEqual(restored.parsed.status, "ok", "restored status ok");
  // Uninstall simulation: remove installed dir, backup package & enterprise data remain
  rmSync(cleanInstall, { recursive: true, force: true });
  assertEqual(existsSync(cleanInstall), false, "uninstalled package removed");
  assertEqual(existsSync(cleanBackup), true, "clean backup preserved");
  assertEqual(fileDigest(join(enterpriseDir, "business-record.txt")), beforeHash, "enterprise file unchanged after uninstall");
});

function makeT06Registry(handled: { calls: string[] }): OperationRegistry {
  const registry = new OperationRegistry();
  registry.register({
    name: "query.empty",
    cli: ["query", "empty"],
    ownerSpec: "TEST",
    summary: "SFDE-01-T06 bound empty query test double",
    inputSchema: { type: "object" },
    status: "implemented",
    readOnly: true,
    requiresBinding: true,
    idempotent: true,
    handler: (ctx) => {
      handled.calls.push(`query.empty:${ctx.binding?.host ?? "none"}`);
      return { status: "ok", data: { items: [] } };
    },
  });
  registry.register({
    name: "probe.write",
    cli: ["probe", "write"],
    ownerSpec: "TEST",
    summary: "SFDE-01-T06 bound write probe test double",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    status: "implemented",
    readOnly: false,
    requiresBinding: true,
    idempotent: false,
    handler: (ctx) => {
      handled.calls.push(`probe.write:${ctx.binding?.host ?? "none"}`);
      writeFileSync(String(ctx.request.input.path), "written");
      return { status: "ok", data: { written: true } };
    },
  });
  return registry;
}

test("SFDE-01-T06 cross-host errors, exit codes and expired binding semantics match; legal empty query ok with no writes", async () => {
  const dir = makeTempDir("sfde-cross-");
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const protectedDir = join(dir, "protected");
  mkdirSync(protectedDir, { recursive: true });
  writeFileSync(join(protectedDir, "keep.txt"), "KEEP_UNCHANGED\n");
  const protectedBefore = fileDigest(join(protectedDir, "keep.txt"));
  const cwdBefore = readdirSync(cwd);

  const entries = [
    { host: "codex", entry: codexCliEntry },
    { host: "qoder", entry: qoderCliEntry },
  ] as const;
  for (const { host, entry } of entries) {
    const badJson = runSfdeJson(entry, "verify", "compare", "{bad-json", { cwd });
    assertEqual(badJson.exitCode, 3, `${host}: invalid JSON exit 3`);
    assertEqual(badJson.parsed.status, "blocked", `${host}: blocked`);
    assertEqual(badJson.parsed.issues[0].code, "INVALID_INPUT", `${host}: INVALID_INPUT`);
    assertEqual(badJson.parsed.requestId, null, `${host}: requestId null`);

    const noReq = runSfdeJson(entry, "verify", "compare", { contractVersion: 1, input: {} }, { cwd });
    assertEqual(noReq.exitCode, 3, `${host}: missing requestId exit 3`);
    assertEqual(noReq.parsed.issues[0].code, "INVALID_INPUT", `${host}: missing requestId INVALID_INPUT`);
    assert(!noReq.stdout.includes(dir), `${host}: error does not disclose filesystem path`);
  }
  const codexErr = runSfdeJson(codexCliEntry, "verify", "compare", "{bad-json", { cwd }).parsed;
  const qoderErr = runSfdeJson(qoderCliEntry, "verify", "compare", "{bad-json", { cwd }).parsed;
  assert.deepEqual({ ...codexErr, requestId: "same", operation: "op" }, { ...qoderErr, requestId: "same", operation: "op" }, "both hosts identical error envelope semantics");

  const sentinel = join(protectedDir, "should-not-exist.txt");
  const handled = { calls: [] as string[] };
  const registry = makeT06Registry(handled);
  for (const { host, entry } of entries) {
    const broker = new HostBindingBroker({ hostKind: host });
    const expiredRef = broker.addBinding({
      host,
      sessionId: "sess-expired",
      projectScope: "synthetic",
      allowedRoots: [dir],
      actions: ["read"],
      expiresAt: Date.now() - 5000,
    });
    const activeRef = broker.addBinding({
      host,
      sessionId: "sess-active",
      projectScope: "synthetic",
      allowedRoots: [dir],
      actions: ["read"],
      expiresAt: Date.now() + 60000,
    });
    const wrongActionRef = broker.addBinding({
      host,
      sessionId: "sess-readonly",
      projectScope: "synthetic",
      allowedRoots: [dir],
      actions: ["read"],
      expiresAt: Date.now() + 60000,
    });
    const resolver = broker.createResolver();
    const writeResolver = broker.createResolver({ requiredAction: "write" });
    const runTrusted = async (bindingRef: string | undefined, argv: string[], input: Record<string, unknown>, resolverOverride = resolver) => {
      const req: Record<string, unknown> = makeRequest(`${host}-${argv.join("-")}`, input);
      if (bindingRef) req.bindingRef = bindingRef;
      const outcome = await runCliRequest({
        registry,
        argv,
        rawInput: JSON.stringify(req),
        packageRoot: repoRoot,
        bindingResolver: resolverOverride,
        hostContext: { baseDir: dir, allowedRoots: [dir] },
      });
      return { code: outcome.exitCode, parsed: outcome.response as any };
    };

    // External built CLI cannot obtain binding authority through JSON/env; even a well-formed bindingRef is denied.
    const fixturePath = (name: string) => join(repoRoot, "evals/b01/fixtures/verify", name);
    const compareReq = makeRequest(`expired-${host}`, {
      expectedRef: fixturePath("member-expected.json"),
      actualRef: fixturePath("member-actual-good.json"),
      keyFields: ["member"],
      rulesRef: fixturePath("member-rules.json"),
    }, { bindingRef: expiredRef });
    const external = runSfdeJson(entry, "verify", "compare", compareReq, { cwd });
    assertEqual(external.exitCode, 3, `${host}: external CLI bindingRef without trusted host context exit 3`);
    assertEqual(external.parsed.status, "blocked", `${host}: blocked`);
    assertEqual(external.parsed.issues[0].code, "SCOPE_DENIED", `${host}: SCOPE_DENIED`);
    assertEqual(external.parsed.requestId, `expired-${host}`, `${host}: requestId preserved`);
    assert(!external.stdout.includes(dir), `${host}: denial does not leak path`);

    const active = await runTrusted(activeRef, ["query", "empty"], {});
    assertEqual(active.code, 0, `${host}: trusted active binding empty query ok exit 0`);
    assertEqual(active.parsed.status, "ok", `${host}: ok status`);
    assert.deepEqual(active.parsed.data.items, [], `${host}: empty items array`);

    const expired = await runTrusted(expiredRef, ["query", "empty"], {});
    assertEqual(expired.code, 3, `${host}: expired binding exit 3`);
    assertEqual(expired.parsed.status, "blocked", `${host}: expired binding blocked`);
    assertEqual(expired.parsed.issues[0].code, "SCOPE_DENIED", `${host}: expired binding SCOPE_DENIED`);

    const missing = await runTrusted(undefined, ["query", "empty"], {});
    assertEqual(missing.code, 3, `${host}: missing binding exit 3`);
    assertEqual(missing.parsed.issues[0].code, "SCOPE_DENIED", `${host}: missing binding SCOPE_DENIED`);

    const deniedWrite = await runTrusted(expiredRef, ["probe", "write"], { path: sentinel });
    assertEqual(deniedWrite.code, 3, `${host}: denied write exits 3`);
    assertEqual(deniedWrite.parsed.issues[0].code, "SCOPE_DENIED", `${host}: denied write SCOPE_DENIED`);

    const actionDenied = await runTrusted(wrongActionRef, ["query", "empty"], {}, writeResolver);
    assertEqual(actionDenied.code, 3, `${host}: binding lacking write action denied`);
    assertEqual(actionDenied.parsed.issues[0].code, "SCOPE_DENIED", `${host}: action denied SCOPE_DENIED`);

    const runtime = createHostRuntimeContext(host, broker);
    const viaRuntime = await runTrusted(activeRef, ["query", "empty"], {}, runtime.resolver);
    assertEqual(viaRuntime.code, 0, `${host}: host runtime context resolver works`);
  }
  assert.equal(handled.calls.filter((c) => c.startsWith("probe.write")).length, 0, "denied writes never invoked handler");
  assert.throws(() => {
    const codexBroker = new HostBindingBroker({ hostKind: "codex" });
    createHostRuntimeContext("qoder", codexBroker);
  }, /hostKind/, "adapter rejects broker with mismatched hostKind");

  assertEqual(existsSync(sentinel), false, "denied writes produced no files");
  assert.deepEqual(readdirSync(cwd), cwdBefore, "no files written in working directory");
  assertEqual(fileDigest(join(protectedDir, "keep.txt")), protectedBefore, "protected enterprise file unchanged");
  assertEqual(existsSync(join(cwd, ".sfde")), false, "no enterprise workspace database created");
});
