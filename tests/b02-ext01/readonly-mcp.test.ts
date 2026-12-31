import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");

if (!existsSync(join(pkgRoot, ".mcp.json"))) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });

const pkgUrl = (rel: string) => pathToFileURL(join(pkgRoot, rel)).href;
const { verifyPackage } = await import(pkgUrl("tools/lib/core/package.mjs"));
const { checkPackage } = await import(pathToFileURL(join(repoRoot, "scripts/check-package.mjs")).href);
const { runDoctor } = await import(pkgUrl("tools/lib/plugin/doctor.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { ApprovalContextStore } = await import(pkgUrl("tools/lib/approval/context.mjs"));
const { inspectCandidateWorkspace, buildApprovalDialogAppleScript, readIdentityBinding } = await import(pkgUrl("tools/lib/approval/native-dialog.mjs"));
const { listAliveInstances, sendControlRequest } = await import(pkgUrl("tools/mcp-control.mjs"));

// Fixture initializer ONLY (setup-only broker, never used as approval evidence for product under test).
async function initWorkspaceFixture(root: string, enterpriseRef: string, projectScope = "p1", init = true) {
  mkdirSync(root, { recursive: true });
  if (!init) return;
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: "fixture-init", projectScope, allowedRoots: [root], actions: ["workspace.write"], expiresAt: Date.now() + 60_000, enterpriseRef });
  const out = await runCliRequest({
    registry: createDefaultRegistry(pkgRoot), argv: ["workspace", "init"], packageRoot: pkgRoot,
    rawInput: JSON.stringify({ contractVersion: 1, requestId: `init-${Date.now()}`, operationKey: `init-${root}`, bindingRef: ref, input: { layoutVersion: 1 } }),
    bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { baseDir: root, allowedRoots: [root] },
  });
  broker.revoke(ref);
  assert.equal(out.response.status, "ok", JSON.stringify(out.response));
}

function makeTemp(t: any, prefix = "sfde-ext01-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function parseToolText(res: any) {
  const text = res.result?.content?.[0]?.text ?? res.content?.[0]?.text;
  return JSON.parse(text);
}

async function callInspect(server: any, meta?: Record<string, unknown>, args: Record<string, unknown> = {}) {
  return server.handleMessage({
    jsonrpc: "2.0", id: `req-${Math.random().toString(36).slice(2, 9)}`, method: "tools/call",
    params: { name: "workspace_inspect", arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
}

test("EXT-01 package integration & tool declaration (E01/E15/E16/E17 packaging parts)", async () => {
  const cp = checkPackage(pkgRoot);
  assert.equal(cp.ok, true, JSON.stringify(cp.errors.slice(0, 3)));
  assert.equal(cp.capabilitiesCount, 32);

  const manifest = JSON.parse(readFileSync(join(pkgRoot, ".qoder-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.mcpServers, "./.mcp.json");
  const mcpJson = JSON.parse(readFileSync(join(pkgRoot, ".mcp.json"), "utf8"));
  const srv = mcpJson.mcpServers["sfde-workspace"];
  assert.equal(srv.type, "stdio");
  assert.equal(srv.protocolVersion, "2025-11-25", "pin 2025-family protocol to avoid server/discover negotiation probe failure on qoderclicn 1.2.2");
  assert.equal(srv.command, "node");
  assert.deepEqual(srv.args, ["${CLAUDE_PLUGIN_ROOT}/tools/lib/mcp/server.mjs"]);
  assert.equal(readFileSync(join(pkgRoot, ".mcp.json"), "utf8").includes("/Users/"), false, "no developer absolute path in .mcp.json");

  for (const rel of ["tools/lib/mcp/server.mjs", "tools/lib/mcp/tool-adapter.mjs", "tools/lib/approval/context.mjs", "tools/lib/approval/native-dialog.mjs", "tools/mcp-control.mjs"]) {
    assert.equal(existsSync(join(pkgRoot, rel)), true, `${rel} packed`);
    const js = readFileSync(join(pkgRoot, rel), "utf8");
    assert.equal(js.includes("evals/runs/"), false, `${rel} must not depend on evals`);
    assert.equal(js.includes("tests/"), false, `${rel} must not depend on tests`);
    assert.equal(js.includes("host_gate_assumed"), false, `${rel} must not contain forbidden assumption`);
  }

  const s1 = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: tmpdir() });
  const list = await s1.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(list.result.tools.length, 12, "EXT-02 expands MCP business tools to the approved 12 operations");
  assert.equal(list.result.tools[0].name, "workspace_inspect");
  assert.equal(list.result.tools[0].inputSchema.additionalProperties, false);
  assert.equal(list.result.tools[0].annotations.readOnlyHint, true);
  assert.ok(list.result.tools[0].description.includes("workspace.read") && list.result.tools[0].description.includes("writable"));

  // E16 plain CLI without trusted binding remains SCOPE_DENIED exit 3 on packed package.
  const cli = spawnSync(process.execPath, [join(pkgRoot, "tools/sfde.mjs"), "workspace", "inspect", "--json", "--input", "-"], {
    input: JSON.stringify({ contractVersion: 1, requestId: "cli-e16", input: {} }), encoding: "utf8", cwd: tmpdir(),
  });
  assert.equal(cli.status, 3, cli.stdout);
  assert.equal(JSON.parse(cli.stdout).issues[0].code, "SCOPE_DENIED");

  // plugin doctor package_integrity covers new modules and .mcp.json via verifyPackage.
  const doctorOk = await runDoctor({
    request: { contractVersion: 1, requestId: "d1", input: { checks: ["package_integrity"] } },
    operation: { name: "plugin.doctor" }, packageRoot: pkgRoot, binding: null, hostContext: {},
  });
  assert.equal(doctorOk.data.checks[0].status, "ok");
});

test("E15 integrity hash detects .mcp.json and compiled MCP tamper (packaged verifyPackage + doctor)", async (t) => {
  const temp = makeTemp(t);
  const copy1 = join(temp, "pkg-tamper-mcpjson");
  execFileSync("/bin/cp", ["-R", pkgRoot, copy1]);
  writeFileSync(join(copy1, ".mcp.json"), readFileSync(join(copy1, ".mcp.json"), "utf8") + "\n");
  const v1 = verifyPackage(copy1);
  assert.equal(v1.ok, false);
  assert.ok(v1.errors.some((e: any) => e.path === ".mcp.json" && e.code === "DIGEST_MISMATCH"), JSON.stringify(v1.errors));

  const copy2 = join(temp, "pkg-tamper-server");
  execFileSync("/bin/cp", ["-R", pkgRoot, copy2]);
  writeFileSync(join(copy2, "tools/lib/mcp/server.mjs"), readFileSync(join(copy2, "tools/lib/mcp/server.mjs"), "utf8") + "\n//tamper\n");
  const v2 = verifyPackage(copy2);
  assert.equal(v2.ok, false);
  assert.ok(v2.errors.some((e: any) => e.path === "tools/lib/mcp/server.mjs"));
});

test("E04/E05/E06 authorized inspect on A and uninitialized dir, reuse without re-approval, zero writes", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  const emptyDir = join(temp, "ws-empty");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(emptyDir, "ent-unused", "p1", false);

  let dialogCalls = 0;
  let lastDialogInput: any = null;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async (input: any) => { dialogCalls += 1; lastDialogInput = input; return { kind: "approved" }; },
  });

  // Before approval: E07 blocked SCOPE_DENIED exit 3 (here auto prompt approves via runner -> first call approves then inspects A).
  const r1 = parseToolText(await callInspect(server));
  assert.equal(r1.status, "ok");
  assert.equal(r1.exitCode, 0);
  assert.equal(r1.data.identityMatch, true);
  assert.equal(r1.data.initialized, true);
  assert.equal(r1.data.layoutVersion, 1);
  assert.equal(r1.data.schemaVersion, 1);
  assert.equal(r1.data.readable, true);
  assert.equal(r1.authorization.scope, "workspace.read");
  assert.ok(r1.authorization.note.includes("writable"));
  assert.equal(lastDialogInput.candidateLabel, "ws-A", "pre-approval shows candidate directory label without pre-reading identity");
  assert.equal(server.store.getActiveGrant(server.store.contextKeyForMeta(undefined)).enterpriseRef, "ent-synthetic-A", "post-approval grant enterprise from identity file");
  assert.equal(lastDialogInput.workspaceRootReal, realpathSync(wsA));
  assert.equal(dialogCalls, 1);

  // E05 repeat reuse: no second dialog.
  const r2 = parseToolText(await callInspect(server));
  assert.equal(r2.status, "ok");
  assert.equal(dialogCalls, 1, "valid grant reused without re-approval");

  // Switch to empty uninitialized workspace via control approve with candidateRoot (dialog substitute for branch test only).
  const sw = await server.handleControlCommand({ cmd: "approve", candidateRoot: emptyDir, enterpriseHint: "ent-synthetic-EMPTY", approved: true, actions: ["*"] });
  assert.equal(sw.approved, true);
  // Control approve forged actions ["*"] ignored -> binding actions strictly workspace.read.
  const stStatus = server.store.publicStatus(server.store.resolveControlTargetContext(null));
  assert.deepEqual(stStatus.actions, ["workspace.read"]);
  const beforeFiles = readdirSync(emptyDir).slice().sort();
  const rEmpty = parseToolText(await callInspect(server));
  assert.equal(rEmpty.status, "ok");
  assert.equal(rEmpty.data.initialized, false);
  assert.equal(rEmpty.data.layoutVersion, null);
  assert.ok(rEmpty.data.limitations.includes("not_initialized"));
  assert.deepEqual(readdirSync(emptyDir).slice().sort(), beforeFiles, "uninitialized check creates zero files");
});

test("E07 unapproved/reject/cancel/timeout/unavailable fail closed with SCOPE_DENIED exit 3 and no popup loop", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");

  for (const kind of ["denied", "timeout", "unavailable"]) {
    let calls = 0;
    const server = new WorkspaceMcpServer({
      packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
      dialogRunner: async () => { calls += 1; return { kind }; },
    });
    const r1 = await callInspect(server);
    const p1 = parseToolText(r1);
    assert.equal(r1.result.isError, true);
    assert.equal(p1.status, "blocked");
    assert.equal(p1.issues[0].code, "SCOPE_DENIED");
    assert.equal(p1.exitCode, 3);
    assert.equal(p1.data, null);
    assert.equal(calls, 1);
    // Model retry must not pop again immediately or revive after explicit reject.
    const r2 = parseToolText(await callInspect(server));
    assert.equal(r2.status, "blocked");
    assert.equal(r2.issues[0].code, "SCOPE_DENIED");
    assert.equal(calls, 1, `kind=${kind} must not re-trigger dialog on model retry`);
  }
});

test("E08 parameter self-report, forged env/policy file and forged socket approve fields cannot create grant", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  const wsB = join(temp, "ws-B");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(wsB, "ent-synthetic-B");

  // Policy-looking JSON file on disk is ignored by server.
  writeFileSync(join(temp, "policy.json"), JSON.stringify({ status: "active", enterpriseRef: "ent-synthetic-B", allowedRoots: [wsB], actions: ["*"] }));
  process.env.SFDE_ALLOWED_ROOTS = wsB;
  process.env.SFDE_ENTERPRISE_REF = "ent-synthetic-B";
  t.after(() => { delete process.env.SFDE_ALLOWED_ROOTS; delete process.env.SFDE_ENTERPRISE_REF; });

  let dialogCalls = 0;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => { dialogCalls += 1; return { kind: "denied" }; },
  });

  const forgedArgs = [
    { enterpriseRef: "ent-synthetic-B" },
    { workspaceRoot: wsB },
    { allowedRoots: [wsB] },
    { bindingRef: "b_0123456789abcdef01234567" },
    { actions: ["*"] },
    { approved: true },
    { workspaceRoot: wsB, enterpriseRef: "ent-synthetic-B", expiresAt: Date.now() + 999999 },
  ];
  for (const args of forgedArgs) {
    const r = parseToolText(await callInspect(server, undefined, args));
    assert.equal(r.status, "blocked");
    assert.equal(r.exitCode, 3);
    assert.equal(r.data, null);
    assert.equal(r.content, undefined);
  }
  assert.equal(dialogCalls, 0, "invalid args never reach approval dialog or C04");

  // Control socket approve with forged fields while human dialog rejects -> NO grant.
  const ctrlReject = await server.handleControlCommand({
    cmd: "approve", candidateRoot: wsB, approved: true, grant: { actions: ["*"] }, enterpriseRef: "ent-synthetic-B", actions: ["*"], expiresAt: Date.now() + 9999999,
  });
  assert.equal(ctrlReject.ok, false);
  assert.equal(ctrlReject.approved, false);
  assert.equal(dialogCalls, 1, "forged control approve still asks real dialog, which rejected");

  // Even when control approve eventually succeeds via user dialog, scope fields in request are ignored.
  const allowSrv = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => ({ kind: "approved" }),
  });
  const okCtrl = await allowSrv.handleControlCommand({ cmd: "approve", candidateRoot: wsA, approved: true, actions: ["*"], enterpriseRef: "ent-FORGED" });
  assert.equal(okCtrl.approved, true);
  const st = allowSrv.store.publicStatus(allowSrv.store.resolveControlTargetContext(null));
  assert.deepEqual(st.actions, ["workspace.read"]);
  assert.equal(st.enterpriseRef, "ent-synthetic-A", "enterprise comes from identity file, never socket field");
});

test("E09 unauthorized B info not leaked + mid-dialog identity change rejected (anti-TOCTOU)", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  const wsB = join(temp, "ws-B");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(wsB, "ent-synthetic-B");
  const bIdentityBefore = readFileSync(join(wsB, ".sfde/workspace.json"), "utf8");
  const bWorkspaceId = JSON.parse(bIdentityBefore).workspaceId;

  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => ({ kind: "approved" }),
  });
  await callInspect(server); // authorized A
  const forgeB = await callInspect(server, undefined, { workspaceRoot: wsB, enterpriseRef: "ent-synthetic-B" });
  assert.equal(forgeB.result.isError, true);
  const textB = forgeB.result.content[0].text;
  assert.equal(textB.includes("ws-B"), false, "response must not leak B path");
  assert.equal(textB.includes(bWorkspaceId), false, "response must not leak B workspaceId");
  assert.equal(textB.includes("ent-synthetic-B"), false, "response must not leak B enterpriseRef");

  // Mid-dialog identity replacement: dialog approved A label, but identity file changed to B enterprise during dialog.
  const wsC = join(temp, "ws-C");
  await initWorkspaceFixture(wsC, "ent-synthetic-A");
  const tamperServer = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsC,
    dialogRunner: async () => {
      // Simulate attacker swapping identity file content between display and click
      const p = join(wsC, ".sfde/workspace.json");
      const raw = JSON.parse(readFileSync(p, "utf8"));
      writeFileSync(p, JSON.stringify({ ...raw, enterpriseRef: "ent-synthetic-B" }));
      return { kind: "approved" };
    },
  });
  const rTamper = parseToolText(await callInspect(tamperServer));
  assert.equal(rTamper.status, "blocked");
  assert.equal(rTamper.issues[0].code, "SCOPE_DENIED");
  assert.equal(rTamper.data, null);
});

test("E10 parallel contexts / two MCP instances with separate socket channels stay isolated", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  const wsB = join(temp, "ws-B");
  const sockDir = join(temp, "sockets");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(wsB, "ent-synthetic-B");

  let callsA = 0;
  let callsB = 0;
  const srv1 = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: sockDir, cwd: wsA,
    dialogRunner: async () => { callsA += 1; return { kind: "approved" }; },
  });
  const srv2 = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: sockDir, cwd: wsB,
    dialogRunner: async () => { callsB += 1; return { kind: "approved" }; },
  });
  t.after(() => { srv1.stop(); srv2.stop(); });
  await srv1.startControlServer();
  await srv2.startControlServer();
  assert.equal(existsSync(join(sockDir, `${srv1.pid}.json`)), false);

  // Different contextKey via _meta session ids on one process and via separate server processes.
  const a1 = parseToolText(await callInspect(srv1, { "com.qoder/turnContext.sessionId": "sess-A" }));
  assert.equal(a1.status, "ok");
  // srv2 has no grant: with user dialog substitute returning 'denied' verify zero access first
  srv2.dialogRunner;
  const denySrv2 = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsB,
    dialogRunner: async () => ({ kind: "denied" }),
  });
  const a2Before = parseToolText(await callInspect(denySrv2, { "com.qoder/turnContext.sessionId": "sess-B" }));
  assert.equal(a2Before.status, "blocked");
  assert.equal(a2Before.data, null);

  // Approve B only in srv2 context sess-B via control approve --pid equivalent (control socket to srv2)
  const insts = listAliveInstances(sockDir);
  const srv2Rec = insts.find((i: any) => i.socketPath === srv2.controlSocketPath);
  assert.ok(srv2Rec);
  // Use explicit context key grant for sess-B on srv2 through its native flow triggered by lazy inspect with session meta:
  const b1 = parseToolText(await callInspect(srv2, { "com.qoder/turnContext.sessionId": "sess-B" }));
  assert.equal(b1.status, "ok");

  // Verify each context in srv1 sees its own meta session independently (no cross-session fallback when multiple sessions seen)
  // Note srv1 has seen sess-A only so far; add a second meta session to srv1 with cwd default wsA still, test explicit keys:
  // Revoke via real socket revoke command targeting srv1 only:
  const srv1Rec = insts.find((i: any) => i.socketPath === srv1.controlSocketPath);
  const rev = await sendControlRequest(srv1Rec.socketPath, { cmd: "revoke" });
  assert.equal(rev.ok, true);
  const afterRev1 = parseToolText(await callInspect(srv1, { "com.qoder/turnContext.sessionId": "sess-A" }));
  assert.equal(afterRev1.status, "blocked");
  assert.equal(afterRev1.issues[0].code, "SCOPE_DENIED");
  // srv2 still authorized after srv1 revoke (parallel isolation)
  const afterRev2 = parseToolText(await callInspect(srv2, { "com.qoder/turnContext.sessionId": "sess-B" }));
  assert.equal(afterRev2.status, "ok");

  // Multi-context same-process isolation: process with two distinct sessionIds must NOT fall back to process-wide grant.
  let seenDialogs = 0;
  const multiSrv = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async (input: any) => { seenDialogs += 1; return { kind: "approved" }; },
  });
  // Control approve with no meta sessions known installs on process key (no session ids seen yet)
  await multiSrv.handleControlCommand({ cmd: "approve", candidateRoot: wsA });
  assert.equal(seenDialogs, 1);
  // First session uses existing process-scoped grant (seenMetaSessionIds becomes 1)
  const mA = parseToolText(await callInspect(multiSrv, { "com.qoder/turnContext.sessionId": "only-A" }));
  assert.equal(mA.status, "ok");
  // Second session B arrives: seenMetaSessionIds becomes 2 -> must NOT inherit process grant; dialog called again and binds B key.
  const mB = parseToolText(await callInspect(multiSrv, { "com.qoder/turnContext.sessionId": "new-B" }));
  assert.equal(mB.status, "ok");
  assert.equal(seenDialogs, 2, "second distinct session in same process must not inherit first session authorization");
});

test("E11 switch enterprise/workspace A->B takes effect and old A is not reused; forged actions dropped", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  const wsB = join(temp, "ws-B");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  await initWorkspaceFixture(wsB, "ent-synthetic-B");
  let approveMode = true;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => approveMode ? { kind: "approved" } : { kind: "denied" },
  });
  const rA = parseToolText(await callInspect(server));
  assert.equal(rA.status, "ok");
  assert.equal(rA.data.identityMatch, true);
  const stA = server.store.publicStatus(server.store.resolveControlTargetContext(null));
  assert.equal(stA.allowedRoot, realpathSync(wsA));

  approveMode = false;
  const failSwitch = await server.handleControlCommand({ cmd: "approve", candidateRoot: wsB });
  assert.equal(failSwitch.approved, false);
  // Since user explicitly rejected switch dialog -> old grant replaced? Spec E11: reject -> do not wrongly grant new B.
  const stAfterFail = server.store.publicStatus(server.store.resolveControlTargetContext(null));
  assert.notEqual(stAfterFail.allowedRoot, wsB, "failed switch must never grant B");

  // Successful switch after explicit control approve (clears denial marker only upon real accept)
  approveMode = true;
  const okSwitch = await server.handleControlCommand({ cmd: "approve", candidateRoot: wsB, candidate: wsA, approved: false, actions: ["*"] });
  assert.equal(okSwitch.approved, true);
  const rB = parseToolText(await callInspect(server));
  assert.equal(rB.status, "ok");
  assert.equal(rB.data.identityMatch, true);
  const stB = server.store.publicStatus(server.store.resolveControlTargetContext(null));
  assert.equal(stB.allowedRoot, realpathSync(wsB));
  assert.equal(stB.enterpriseRef, "ent-synthetic-B");
  assert.deepEqual(stB.actions, ["workspace.read"]);
});

test("E12 revoke/expiry/session-end/service-restart never revive expired grant or auto-reprompt after revoke", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  let fakeNow = Date.now();
  let dialogCalls = 0;
  const store = new ApprovalContextStore({ pid: 12345, ttlMs: 10_000, nowFn: () => fakeNow });
  const server = new WorkspaceMcpServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA, store, dialogRunner: async () => { dialogCalls += 1; return { kind: "approved" }; } });
  t.after(() => { fakeNow = 0; });

  assert.equal((parseToolText(await callInspect(server))).status, "ok");
  assert.equal(dialogCalls, 1);
  fakeNow += 10_001; // expire
  const rExp1 = parseToolText(await callInspect(server));
  assert.equal(rExp1.status, "blocked");
  assert.equal(rExp1.issues[0].code, "SCOPE_DENIED");
  assert.equal(rExp1.exitCode, 3);
  assert.equal(dialogCalls, 1, "expired grant does not auto prompt on model call");
  fakeNow += 1;
  assert.equal((parseToolText(await callInspect(server))).status, "blocked");

  // User explicitly re-approves via control entry -> works, then revoke -> subsequent calls rejected without auto prompt.
  const re1 = await server.handleControlCommand({ cmd: "approve", candidateRoot: wsA });
  assert.equal(re1.approved, true);
  assert.equal((parseToolText(await callInspect(server))).status, "ok");
  const dAfterRe = dialogCalls;
  await server.handleControlCommand({ cmd: "revoke" });
  assert.equal((parseToolText(await callInspect(server))).status, "blocked");
  assert.equal((parseToolText(await callInspect(server))).status, "blocked");
  assert.equal(dialogCalls, dAfterRe, "revoked session does not auto reopen approval dialog");

  // New server instance (restart) does not inherit prior in-memory grants.
  const restarted = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA,
    dialogRunner: async () => ({ kind: "denied" }),
  });
  assert.equal((parseToolText(await callInspect(restarted))).status, "blocked");
});

test("E13 read-only grant cannot execute write ops at permission layer and writes zero files", async (t) => {
  const temp = makeTemp(t);
  const emptyDir = join(temp, "ws-write-target");
  mkdirSync(emptyDir, { recursive: true });
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: emptyDir,
    dialogRunner: async () => ({ kind: "approved" }),
  });
  await callInspect(server); // establish workspace.read grant on emptyDir
  const st = server.store.publicStatus(server.store.resolveControlTargetContext(null));
  assert.deepEqual(st.actions, ["workspace.read"]);

  // Non-exposed MCP tool name cannot invoke write operation.
  const badTool = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_init", arguments: {} } });
  assert.equal(parseToolText(badTool).status, "blocked");

  // C04 resolver layer with same read-only policy rejects workspace.init (and workspace.backup) with SCOPE_DENIED exit 3, zero files created.
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const bRef = broker.addBinding({ host: "qoder", sessionId: "ro-test", projectScope: "*", allowedRoots: [emptyDir], actions: st.actions, expiresAt: Date.now() + 60_000, enterpriseRef: st.enterpriseRef });
  const registryReal = createDefaultRegistry(pkgRoot);
  for (const opName of ["workspace.init", "workspace.backup", "workspace.restore", "workspace.migrate"]) {
    const [group, action] = opName.split(".");
    const res = broker.createOperationResolver(requiredActionForOperation)({ contractVersion: 1, requestId: "x", bindingRef: bRef, input: {} }, registryReal.getByCli(group, action));
    assert.equal(res.denied, true, `${opName} denied by action`);
  }
  for (const [group, action] of [["workspace", "init"]]) {
    const out = await runCliRequest({
      registry: registryReal, argv: [group, action], packageRoot: pkgRoot,
      rawInput: JSON.stringify({ contractVersion: 1, requestId: `w-${action}`, operationKey: `w-${action}`, bindingRef: bRef, input: { layoutVersion: 1 } }),
      bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { baseDir: emptyDir, allowedRoots: [emptyDir] },
    });
    assert.equal(out.exitCode, 3);
    assert.equal(out.response.status, "blocked");
    assert.equal(out.response.issues[0].code, "SCOPE_DENIED", JSON.stringify(out.response));
  }
  broker.revoke(bRef);
  assert.equal(existsSync(join(emptyDir, ".sfde")), false);
  assert.deepEqual(readdirSync(emptyDir), [], "no files created in target");
});

test("E14 late in-flight result after revoke/switch is discarded and never delivered", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, "ws-A");
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  let release: () => void = () => {};
  const gate = new Promise<void>((res) => { release = res; });
  let entered!: () => void;
  const enteredPromise = new Promise<void>((res) => { entered = res; });

  const baseRegistry = createDefaultRegistry(pkgRoot);
  const wrappedRegistry = {
    getByCli(group: string, action: string) {
      const op = baseRegistry.getByCli(group, action);
      if (group === "workspace" && action === "inspect" && op?.handler) {
        return {
          ...op,
          handler: async (ctx: any) => { entered(); await gate; return op.handler(ctx); },
        };
      }
      return op;
    },
    list() { return baseRegistry.list(); },
    capabilities() { return baseRegistry.capabilities(); },
    getByName(name: string) { return baseRegistry.getByName?.(name); },
  };

  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, cwd: wsA, registry: wrappedRegistry,
    dialogRunner: async () => ({ kind: "approved" }),
  });
  // Establish grant without gate? First call with authorized pre-seeded store grant to skip dialog during slow call:
  const ckE14 = server.store.contextKeyForMeta(undefined);
  const epE14 = server.store.beginApprovalRequest(ckE14);
  const idE14 = readIdentityBinding(realpathSync(wsA)).binding;
  server.store.commitUserApprovedGrant(ckE14, epE14, {
    enterpriseRef: "ent-synthetic-A", projectScope: "p1", allowedRootReal: realpathSync(wsA), approvalNonce: "pre",
    identityInitialized: true, workspaceId: idE14.workspaceId,
  });

  const inflight = callInspect(server);
  await enteredPromise;
  await server.handleControlCommand({ cmd: "revoke" });
  release();
  const r = await inflight;
  const parsed = parseToolText(r);
  assert.equal(parsed.status, "blocked", "stale result must not be ok after revoke");
  assert.equal(parsed.issues[0].code, "SCOPE_DENIED");
  assert.equal(parsed.data, null, "stale workspace data must be discarded");
  assert.equal(r.result.isError, true);
});

async function runControlCli(args: string[], ctrlDir: string) {
  return new Promise((res: any) => {
    const child = spawn(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), ...args], {
      env: { ...process.env, SFDE_MCP_CONTROL_DIR: ctrlDir }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      let json: any = null;
      try { json = JSON.parse(stdout.trim().split("\n").pop() ?? ""); } catch {}
      res({ code, stdout, stderr, json });
    });
  });
}

test("E17/E16 control CLI roundtrip on real Unix socket & AppleScript escaping", async (t) => {
  const temp = makeTemp(t);
  const wsA = join(temp, 'ws-"quote"-A');
  await initWorkspaceFixture(wsA, "ent-synthetic-A");
  const ctrlDir = join(temp, "ctl");

  // Test control CLI binary in packed package via subprocess status before server -> exits 0 with message.
  const cliBefore = spawnSync(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), "list", "--json"], {
    encoding: "utf8", env: { ...process.env, SFDE_MCP_CONTROL_DIR: ctrlDir },
  });
  assert.equal(cliBefore.status, 0);
  assert.deepEqual(JSON.parse(cliBefore.stdout).instances, []);

  // Script injection / escaping test in AppleScript literal (pure string construction check)
  const asText = buildApprovalDialogAppleScript({
    enterpriseRef: 'ent-"bad"\nquoted\\', projectScope: "*", workspaceName: 'w"n', workspaceRootReal: '/tmp/a"b',
    initialized: true, actions: ["workspace.read"], ttlMinutes: 240, nonce: "abc123",
  });
  assert.ok(asText.includes('default button "拒绝" cancel button "拒绝" giving up after 120'));
  assert.ok(!asText.includes('ent-"bad"'), "unescaped double quote must not appear in AppleScript string literal");

  let allow = false;
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: ctrlDir, cwd: wsA,
    dialogRunner: async () => allow ? { kind: "approved" } : { kind: "denied" },
  });
  t.after(() => server.stop());
  await server.startControlServer();

  const cliStatus = await runControlCli(["status", "--json"], ctrlDir);
  assert.equal(cliStatus.code, 0, cliStatus.stdout + cliStatus.stderr);
  assert.equal(cliStatus.json.results[0].result.status.state, "none");

  const cliApproveDeny = await runControlCli(["approve", "--root", wsA, "--json"], ctrlDir);
  assert.equal(cliApproveDeny.code, 1, cliApproveDeny.stdout);
  assert.equal(cliApproveDeny.json.approved, false);

  allow = true;
  const cliApproveOk = await runControlCli(["approve", "--root", wsA, "--json"], ctrlDir);
  assert.equal(cliApproveOk.code, 0, cliApproveOk.stdout);
  assert.equal(parseToolText(await callInspect(server)).status, "ok");

  const cliRevoke = await runControlCli(["revoke", "--json"], ctrlDir);
  assert.equal(cliRevoke.code, 0, cliRevoke.stdout);
  assert.equal(parseToolText(await callInspect(server)).status, "blocked");

  server.stop();
  assert.deepEqual(readdirSync(ctrlDir).filter((f: string) => f.endsWith(".sock") || f.endsWith(".json")), [], "socket and metadata files removed on stop");
  void listAliveInstances;
});


test("stdio server main() exits promptly and removes control socket files on stdin EOF", async () => {
  const temp = mkdtempSync(join(tmpdir(), "sfde-ext01-eof-"));
  const ctrlDir = join(temp, "ctl");
  const child = spawn(process.execPath, [join(pkgRoot, "tools/lib/mcp/server.mjs")], {
    env: { ...process.env, TMPDIR: temp },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    // Server's defaultControlDir on darwin is /tmp/sfde-mcp-control-<uid>; find its meta by recent pid
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } }) + "\n");
    await new Promise((r) => setTimeout(r, 800));
    const exited = new Promise((res) => child.once("close", (code, sig) => res({ code, sig })));
    child.stdin.end();
    const res = await Promise.race([exited, new Promise((r) => setTimeout(() => r({ timeout: true }), 5000))]);
    assert.equal(res.timeout, undefined, `server should exit promptly on stdin EOF: ${JSON.stringify(res)}`);
    assert.equal(res.code, 0);
    const ctrlBase = join("/tmp", `sfde-mcp-control-${process.getuid()}`);
    if (existsSync(ctrlBase)) {
      const leftovers = readdirSync(ctrlBase).filter((f) => f.startsWith(`${child.pid}-`));
      assert.deepEqual(leftovers, [], "socket and metadata files cleaned on EOF exit");
    }
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    rmSync(temp, { recursive: true, force: true });
  }
});
