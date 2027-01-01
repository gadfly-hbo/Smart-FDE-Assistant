import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
if (!existsSync(join(pkgRoot, ".mcp.json"))) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
const pkgUrl = (rel: string) => pathToFileURL(join(pkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { sendControlRequest } = await import(pkgUrl("tools/mcp-control.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));

async function fixtureC04(root: string, ent: string, grp: string, act: string, input: Record<string, unknown>, opKey: string) {
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: "fixture-p01", projectScope: "*", allowedRoots: [realRoot], actions: ["workspace.read", "workspace.write"], expiresAt: Date.now() + 60_000, enterpriseRef: ent });
  try {
    return (await runCliRequest({ registry: createDefaultRegistry(pkgRoot), argv: [grp, act], packageRoot: pkgRoot, rawInput: JSON.stringify({ contractVersion: 1, requestId: `fx-${Math.random()}`, operationKey: opKey, bindingRef: ref, input }), bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { baseDir: realRoot, allowedRoots: [realRoot] } })).response;
  } finally { broker.revoke(ref); }
}

async function seedWs(root: string, ent: string, marker: string) {
  await fixtureC04(root, ent, "workspace", "init", { layoutVersion: 1 }, `init-${root}`);
  await fixtureC04(root, ent, "task", "register", { projectScope: "shared-p", taskKey: "p01-task", purpose: `${marker} 来源任务`, sourceRef: `${marker}://src` }, `tk-${root}`);
  return realpathSync(root);
}

async function callMcp(server: any, name: string, args: Record<string, unknown>, sessionId?: string) {
  const meta = sessionId ? { _meta: { "com.qoder/turnContext.sessionId": sessionId } } : {};
  const r = await server.handleMessage({ jsonrpc: "2.0", id: `r-${Math.random()}`, method: "tools/call", params: { name, arguments: args, ...meta } });
  return JSON.parse(r.result.content[0].text);
}

function runControlCli(ctrlDir: string, args: string[], jsonMode = true): Promise<{ code: number | null; stdout: string; json: any }> {
  return new Promise((res) => {
    const ch = spawn(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), ...args, "--control-dir", ctrlDir, ...(jsonMode ? ["--json"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const timer = setTimeout(() => { try { ch.kill("SIGKILL"); } catch {} }, 20_000);
    ch.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    ch.on("close", (code) => {
      clearTimeout(timer);
      let json: any = null;
      if (jsonMode) { try { json = JSON.parse(stdout.trim() || "{}"); } catch {} }
      res({ code, stdout, json });
    });
  });
}

async function buildPair(t: any, label: string, tamperJia = true) {
  const dir = mkdtempSync(join(tmpdir(), `sfde-p01-${label}-`));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  const wsJiaDirName = `ws-jia-private-dir-${label}`;
  const wsJiaEnt = `ent-jia-secret-${label}`;
  const wsJia = await seedWs(join(dir, wsJiaDirName), wsJiaEnt, `JIA-MARK-${label}`);
  const wsYi = await seedWs(join(dir, "ws-yi-dir"), `ent-yi-synth-${label}`, `YI-MARK-${label}`);
  const ctrlDir = join(dir, "ctl");
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: true, controlDir: ctrlDir, cwd: wsJia,
    dialogRunner: async () => ({ kind: "approved" }),
  });
  t.after(() => server.stop());
  await server.startControlServer();

  const sidJia = `sess-jia-${label}`;
  const sidYi = `sess-yi-${label}`;
  // Register two independent session contexts via real MCP messages (task_find does not trigger lazy prompt dialog)
  assert.equal((await callMcp(server, "task_find", { projectScope: "shared-p", query: "p01-task" }, sidJia)).status, "blocked");
  assert.equal((await callMcp(server, "task_find", { projectScope: "shared-p", query: "p01-task" }, sidYi)).status, "blocked");

  for (const [ctx, root] of [[sidJia, wsJia], [sidYi, wsYi]] as const) {
    const ap = await runControlCli(ctrlDir, ["approve", "--pid", String(server.pid), "--context", ctx, "--preset", "history-read", "--project", "shared-p", "--root", root]);
    assert.equal(ap.code, 0, ap.stdout);
    assert.equal(ap.json.approved, true);
    assert.equal(ap.json.status.state, "active");
  }
  const jiaOldWsId = JSON.parse(readFileSync(join(wsJia, ".sfde/workspace.json"), "utf8")).workspaceId;
  assert.equal(typeof jiaOldWsId, "string");
  const jiaNeedles = [wsJia, wsJiaDirName, wsJiaEnt, jiaOldWsId];

  // Tamper Jia identity on disk WITHOUT calling status, business query or any identity-checking path
  if (tamperJia) {
    const idPath = join(wsJia, ".sfde/workspace.json");
    const idRaw = JSON.parse(readFileSync(idPath, "utf8"));
    idRaw.workspaceId = `ws_jia_tampered_${label}`;
    writeFileSync(idPath, JSON.stringify(idRaw), "utf8");
  }

  return { dir, wsJia, wsYi, ctrlDir, server, sidJia, sidYi, jiaNeedles, jiaOldWsId, wsJiaEnt };
}

function assertContextRequiredMinimal(stdout: string, json: any, jiaNeedles: string[]) {
  assert.equal(json.code, "CONTEXT_REQUIRED");
  assert.equal(json.ok, false);
  assert.equal(json.approved, false);
  assert.equal(json.transportOk, true);
  for (const n of jiaNeedles) assert.equal(stdout.includes(n), false, `CONTEXT_REQUIRED must not leak invalidated Jia detail: ${n}`);
  assert.equal(/"allowedRoot"\s*:/.test(stdout), false);
  assert.equal(/"enterpriseRef"\s*:/.test(stdout), false);
  assert.equal(/"workspaceId"\s*:/.test(stdout), false);
  assert.equal(/"state"\s*:\s*"active"/.test(stdout), false);
  assert.ok(Array.isArray(json.contexts) && json.contexts.length === 2);
  for (const c of json.contexts) assert.deepEqual(Object.keys(c), ["contextKey"], "CONTEXT_REQUIRED contexts item carries contextKey identifier only");
}

test("P01-01/03/04 身份变化后首先执行无上下文 CLI approve：拒绝且不泄露失效授权详情，随后 status 准确、独立乙会话不受误伤", async (t) => {
  const p = await buildPair(t, "approve");

  // FIRST action after identity tamper: CLI approve without --context (both --json and plain text), real socket
  const ambigJson = await runControlCli(p.ctrlDir, ["approve", "--pid", String(p.server.pid), "--preset", "history-read", "--project", "shared-p", "--root", p.wsJia], true);
  assert.equal(ambigJson.code, 1, ambigJson.stdout);
  assertContextRequiredMinimal(ambigJson.stdout, ambigJson.json, p.jiaNeedles);

  const ambigText = await runControlCli(p.ctrlDir, ["approve", "--pid", String(p.server.pid), "--preset", "history-read", "--project", "shared-p", "--root", p.wsJia], false);
  assert.equal(ambigText.code, 1);
  assert.equal(ambigText.stdout.includes("--context"), true);
  for (const n of p.jiaNeedles) assert.equal(ambigText.stdout.includes(n), false, "text CONTEXT_REQUIRED output must not leak Jia path/enterprise/workspaceId");

  // Direct socket protocol check as well (same minimal contract)
  const rawSock = await sendControlRequest(p.server.controlSocketPath, { cmd: "approve", preset: "history-read", projectScope: "shared-p", candidateRoot: p.wsJia }, 10_000);
  assertContextRequiredMinimal(JSON.stringify(rawSock), rawSock, p.jiaNeedles);

  // P01-03: subsequent normal status reflects actual current authorization state
  const stAfter = await runControlCli(p.ctrlDir, ["status", "--pid", String(p.server.pid)], true);
  assert.equal(stAfter.code, 0, stAfter.stdout);
  assert.equal(stAfter.json.results[0].result.ambiguous, true);
  const jiaEntry = stAfter.json.results[0].result.contexts.find((c: any) => c.contextKey === `sid:${p.sidJia}`);
  const yiEntry = stAfter.json.results[0].result.contexts.find((c: any) => c.contextKey === `sid:${p.sidYi}`);
  assert.equal(jiaEntry.state, "revoked_or_denied");
  assert.equal("allowedRoot" in jiaEntry, false);
  assert.equal(JSON.stringify(jiaEntry).includes(p.wsJia), false);
  assert.equal(yiEntry.state, "active");
  assert.equal(yiEntry.allowedRoot, p.wsYi);

  // P01-04: independent Yi session access remains valid & unaffected; Jia business read denied
  const yiFind = await callMcp(p.server, "task_find", { projectScope: "shared-p", query: "p01-task" }, p.sidYi);
  assert.equal(yiFind.status, "ok");
  assert.equal(JSON.stringify(yiFind).includes("YI-MARK-approve"), true);
  assert.equal(JSON.stringify(yiFind).includes("JIA-MARK-approve"), false);
  const jiaFind = await callMcp(p.server, "task_find", { projectScope: "shared-p", query: "p01-task" }, p.sidJia);
  assert.equal(jiaFind.status, "blocked");
  assert.equal(jiaFind.issues?.[0]?.code, "SCOPE_DENIED");
});

test("P01-02/03/04 独立前置条件首先执行无上下文 CLI switch：拒绝且不泄露失效授权详情，随后 status 与乙会话正常", async (t) => {
  const p = await buildPair(t, "switch");

  const swJson = await runControlCli(p.ctrlDir, ["switch", "--pid", String(p.server.pid), "--preset", "history-read", "--project", "shared-p", "--root", p.wsJia], true);
  assert.equal(swJson.code, 1, swJson.stdout);
  assertContextRequiredMinimal(swJson.stdout, swJson.json, p.jiaNeedles);

  const swText = await runControlCli(p.ctrlDir, ["switch", "--pid", String(p.server.pid), "--preset", "history-read", "--project", "shared-p", "--root", p.wsJia], false);
  assert.equal(swText.code, 1);
  for (const n of p.jiaNeedles) assert.equal(swText.stdout.includes(n), false);

  const stAfter = await runControlCli(p.ctrlDir, ["status", "--pid", String(p.server.pid)], true);
  const jiaEntry = stAfter.json.results[0].result.contexts.find((c: any) => c.contextKey === `sid:${p.sidJia}`);
  const yiEntry = stAfter.json.results[0].result.contexts.find((c: any) => c.contextKey === `sid:${p.sidYi}`);
  assert.equal(jiaEntry.state, "revoked_or_denied");
  assert.equal("allowedRoot" in jiaEntry, false);
  assert.equal(yiEntry.state, "active");
  assert.equal(yiEntry.allowedRoot, p.wsYi);

  const yiFind = await callMcp(p.server, "task_find", { projectScope: "shared-p", query: "p01-task" }, p.sidYi);
  assert.equal(yiFind.status, "ok");
});

test("P01-05 原有指定上下文的切换、撤销、重批、list 与业务读取无回归", async (t) => {
  const p = await buildPair(t, "normal", false);

  // Initial baseline: both active via targeted status
  for (const [ctx, root] of [[p.sidJia, p.wsJia], [p.sidYi, p.wsYi]] as const) {
    const st = await runControlCli(p.ctrlDir, ["status", "--pid", String(p.server.pid), "--context", ctx], true);
    assert.equal(st.json.results[0].result.status.state, "active");
    assert.equal(st.json.results[0].result.status.allowedRoot, root);
  }

  // Targeted switch of Jia context -> Yi workspace is refused/restricted? switch approves candidate root explicitly for that context -> succeeds to wsYi for ctxJia only
  const sw = await runControlCli(p.ctrlDir, ["switch", "--pid", String(p.server.pid), "--context", p.sidJia, "--preset", "history-read", "--project", "shared-p", "--root", p.wsYi], true);
  assert.equal(sw.code, 0, sw.stdout);
  assert.equal(sw.json.status.allowedRoot, p.wsYi);
  assert.equal(sw.json.status.contextKey, `sid:${p.sidJia}`);

  // Other context (Yi) unaffected by switch of Jia context (both point to wsYi allowedRoot, but contextKey remains independent)
  const stYi = await p.server.handleControlCommand({ cmd: "status", context: p.sidYi });
  assert.equal(stYi.status.contextKey, `sid:${p.sidYi}`);
  assert.equal(stYi.status.state, "active");

  // Targeted revoke of Jia context only -> Yi independent context still active
  const rv = await runControlCli(p.ctrlDir, ["revoke", "--pid", String(p.server.pid), "--context", p.sidJia], true);
  assert.equal(rv.code, 0);
  assert.equal(rv.json.ok, true);
  assert.equal(rv.json.allVerified, true);
  assert.equal(rv.json.results[0].verified, true);
  assert.equal(JSON.stringify(rv.json).includes(p.wsJia), false);

  // Re-approve Jia context to Jia workspace via CLI -> restored
  const reAp = await runControlCli(p.ctrlDir, ["approve", "--pid", String(p.server.pid), "--context", p.sidJia, "--preset", "history-read", "--project", "shared-p", "--root", p.wsJia], true);
  assert.equal(reAp.code, 0, reAp.stdout);
  assert.equal(reAp.json.approved, true);
  assert.equal(reAp.json.status.allowedRoot, p.wsJia);

  // list JSON & text: only pid/startedAt, no workspace path or cwd
  const liJ = await runControlCli(p.ctrlDir, ["list"], true);
  const liT = await runControlCli(p.ctrlDir, ["list"], false);
  assert.equal(liJ.code, 0);
  assert.equal(liJ.stdout.includes(p.wsJia), false);
  assert.equal(liT.stdout.includes(p.wsJia), false);
  for (const i of liJ.json.instances) assert.deepEqual(Object.keys(i).sort(), ["pid", "startedAt"]);

  // Both sessions business reads succeed independently with own workspace data
  const fJ = await callMcp(p.server, "task_find", { projectScope: "shared-p", query: "p01-task" }, p.sidJia);
  const fY = await callMcp(p.server, "task_find", { projectScope: "shared-p", query: "p01-task" }, p.sidYi);
  assert.equal(fJ.status, "ok");
  assert.equal(fY.status, "ok");
  assert.equal(JSON.stringify(fJ).includes("JIA-MARK-normal"), true);
  assert.equal(JSON.stringify(fY).includes("YI-MARK-normal"), true);
});
