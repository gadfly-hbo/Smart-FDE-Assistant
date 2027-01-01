import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
if (!existsSync(join(pkgRoot, ".mcp.json"))) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
const pkgUrl = (rel: string) => pathToFileURL(join(pkgRoot, rel)).href;
const { WorkspaceMcpServer } = await import(pkgUrl("tools/lib/mcp/server.mjs"));
const { HostBindingBroker, requiredActionForOperation } = await import(pkgUrl("tools/lib/core/binding.mjs"));
const { runCliRequest } = await import(pkgUrl("tools/lib/core/contract.mjs"));
const { createDefaultRegistry } = await import(pkgUrl("tools/lib/operations/c04-ops.mjs"));
const { validateSkillsInPaths } = await import(pkgUrl("tools/lib/references/skills.mjs"));

async function fixtureC04(root: string, ent: string, grp: string, act: string, input: Record<string, unknown>, opKey: string, extra: Record<string, unknown> = {}) {
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const ref = broker.addBinding({ host: "qoder", sessionId: "fixture-r01", projectScope: "*", allowedRoots: [realRoot], actions: ["workspace.read", "workspace.write"], expiresAt: Date.now() + 60_000, enterpriseRef: ent });
  try {
    return (await runCliRequest({ registry: createDefaultRegistry(pkgRoot), argv: [grp, act], packageRoot: pkgRoot, rawInput: JSON.stringify({ contractVersion: 1, requestId: `fx-${Math.random()}`, operationKey: opKey, bindingRef: ref, input, ...extra }), bindingResolver: broker.createOperationResolver(requiredActionForOperation), hostContext: { baseDir: realRoot, allowedRoots: [realRoot] } })).response;
  } finally { broker.revoke(ref); }
}

async function seedWs(root: string, ent: string, marker: string) {
  await fixtureC04(root, ent, "workspace", "init", { layoutVersion: 1 }, `init-${root}`);
  await fixtureC04(root, ent, "task", "register", { projectScope: "shared-p", taskKey: "same-key-task", purpose: `${marker} 来源任务`, sourceRef: `${marker}://src` }, `tk-${root}`);
  return realpathSync(root);
}

function temp(t: any) {
  const d = mkdtempSync(join(tmpdir(), "sfde-b02bfix-r01-"));
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

function makeServer(opts: Record<string, unknown>) {
  const state = { behavior: { kind: "approved" } as any, dialogInputs: [] as any[] };
  const server = new WorkspaceMcpServer({
    packageRoot: pkgRoot, enableControlSocket: false, ...opts,
    dialogRunner: async (input: any) => { state.dialogInputs.push(input); return state.behavior; },
  });
  return { server, state };
}

async function callMcp(server: any, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) {
  const r = await server.handleMessage({ jsonrpc: "2.0", id: `r-${Math.random()}`, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
  return JSON.parse(r.result.content[0].text);
}

function runControlCli(ctrlDir: string, args: string[], jsonMode = true): Promise<{ code: number | null; stdout: string; json: any }> {
  return new Promise((res) => {
    const ch = spawn(process.execPath, [join(pkgRoot, "tools/mcp-control.mjs"), ...args, "--control-dir", ctrlDir, ...(jsonMode ? ["--json"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const timer = setTimeout(() => { try { ch.kill("SIGKILL"); } catch {} }, 20000);
    ch.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    ch.on("close", (code) => {
      clearTimeout(timer);
      let json: any = null;
      if (jsonMode) { try { json = JSON.parse(stdout.trim() || "{}"); } catch {} }
      res({ code, stdout, json });
    });
  });
}

test("R01-01～R01-07 切换/撤销/身份失效/过期后控制 status、CLI 文本与 JSON、list、实例描述与响应均不泄露历史 cwd 或旧企业路径", async (t) => {
  const dir = temp(t);
  const wsJia = await seedWs(join(dir, "ws-jia-A-private-name"), "ent-jia-secret-enterprise", "JIA-SECRET-MARKER");
  const wsYi = await seedWs(join(dir, "ws-yi-B"), "ent-yi-synth", "YI-MARKER");
  const ctrlDir = join(dir, "ctl");
  const s = makeServer({ enableControlSocket: true, controlDir: ctrlDir, cwd: wsJia });
  t.after(() => s.server.stop());
  await s.server.startControlServer();

  // R01-01 start from Jia & approve Jia read
  const apJia = await s.server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "shared-p", candidateRoot: wsJia });
  assert.equal(apJia.approved, true);
  assert.equal(apJia.status.allowedRoot, wsJia);
  assert.equal("cwd" in apJia, false, "approve response must not carry process startup cwd");
  const stJia = await s.server.handleControlCommand({ cmd: "status" });
  assert.equal("cwd" in stJia, false, "status socket response must not include cwd");
  assert.equal(stJia.status.allowedRoot, wsJia);
  assert.equal(stJia.status.enterpriseRef, "ent-jia-secret-enterprise");
  const mcpPid = s.server.pid;
  const metaFiles = readdirSync(ctrlDir).filter((f) => f.endsWith(".json"));
  assert.equal(metaFiles.length, 1);
  const metaText = readFileSync(join(ctrlDir, metaFiles[0]), "utf8");
  const metaJson = JSON.parse(metaText);
  assert.equal("cwd" in metaJson, false, "control instance descriptor file must not contain cwd");
  assert.equal(metaText.includes(wsJia), false, "descriptor file does not contain startup workspace path");
  const cliListBefore = await runControlCli(ctrlDir, ["list"]);
  assert.equal(cliListBefore.json.instances[0].cwd, undefined, "list JSON no cwd field");

  // R01-02 switch to Yi (same project shared-p) -> NO Jia path/name/history in status/list/approve responses
  const swYi = await s.server.handleControlCommand({ cmd: "switch", preset: "history-read", projectScope: "shared-p", candidateRoot: wsYi });
  assert.equal(swYi.approved, true);
  const jiaPathNeedles = [wsJia, "ws-jia-A-private-name", "ent-jia-secret-enterprise"];
  const switchSocketText = JSON.stringify(swYi);
  for (const needle of jiaPathNeedles) assert.equal(switchSocketText.includes(needle), false, `switch response must not contain old Jia data: ${needle}`);

  const stYi = await s.server.handleControlCommand({ cmd: "status" });
  assert.equal(stYi.status.allowedRoot, wsYi);
  assert.equal(stYi.status.enterpriseRef, "ent-yi-synth");
  for (const needle of jiaPathNeedles) assert.equal(JSON.stringify(stYi).includes(needle), false);

  // Real CLI status/list via real Unix socket, JSON and text
  for (const mode of [true, false]) {
    const cs = await runControlCli(ctrlDir, ["status", "--pid", String(mcpPid)], mode);
    assert.equal(cs.code, 0, cs.stdout);
    for (const needle of jiaPathNeedles) assert.equal(cs.stdout.includes(needle), false, `CLI status (json=${mode}) must not leak Jia: ${needle}`);
    assert.equal(cs.stdout.includes("cwd="), false);
    const cl = await runControlCli(ctrlDir, ["list"], mode);
    assert.equal(cl.code, 0);
    for (const needle of jiaPathNeedles) assert.equal(cl.stdout.includes(needle), false, `CLI list (json=${mode}) must not leak Jia`);
  }

  // Business check on Yi returns Yi only
  const findYi = await callMcp(s.server, "task_find", { projectScope: "shared-p", query: "same-key-task" });
  assert.equal(findYi.status, "ok");
  assert.equal(JSON.stringify(findYi).includes("YI-MARKER"), true);
  assert.equal(JSON.stringify(findYi).includes("JIA-SECRET-MARKER"), false);

  // Multi-context: sid:1 (Yi active) + sid:2 never authorized -> status lists contexts without leaking Yi/Jia paths into non-active context
  await s.server.handleControlCommand({ cmd: "revoke", context: "ctx-s2" }); // explicitly revoke sid:ctx-s2 so it never falls back to process
  const stMulti = await s.server.handleControlCommand({ cmd: "status" });
  assert.equal(stMulti.ambiguous, true);
  const s2Entry = stMulti.contexts.find((c: any) => c.contextKey === "sid:ctx-s2");
  assert.equal(s2Entry.state, "revoked_or_denied");
  assert.equal("allowedRoot" in s2Entry, false, "explicitly revoked context does not expose another context's or old path");
  assert.equal(JSON.stringify(s2Entry).includes(wsYi), false, "revoked context entry does not contain workspace path");
  assert.equal(stMulti.contexts.some((c: any) => c.state === "active" && c.allowedRoot === wsYi), true, "process context still active on Yi (targeted revoke did not hurt it)");
  // Multi-context approve without --context refuses CONTEXT_REQUIRED
  const ambAp = await s.server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "shared-p", candidateRoot: wsJia });
  assert.equal(ambAp.approved, false);
  assert.equal(ambAp.code, "CONTEXT_REQUIRED");

  // R01-04 revoke / identity change -> denied and status has no allowedRoot of old workspace
  const rv = await s.server.handleControlCommand({ cmd: "revoke", context: s.server.store.processKey() });
  assert.equal(rv.revoked, true);
  assert.equal(JSON.stringify(rv).includes(wsYi), false, "revoke response must not echo revoked workspace path");
  const stRev = await s.server.handleControlCommand({ cmd: "status", context: s.server.store.processKey() });
  assert.equal(stRev.status.state, "revoked_or_denied");
  assert.equal("allowedRoot" in stRev.status, false);
  assert.equal("enterpriseRef" in stRev.status, false);
  const afterRevRead = await callMcp(s.server, "task_find", { projectScope: "shared-p", query: "same-key-task" });
  assert.equal(afterRevRead.status, "blocked");
  assert.equal(afterRevRead.data, null);

  // Controlled identity change while active grant exists: switch to Jia? Use separate context to avoid cooldown: use ctx-s2 approved on wsYi then mutate wsYi identity in place
  const ctxKey = s.server.store.processKey();
  s.state.behavior = { kind: "approved" };
  const apBackYi = await s.server.handleControlCommand({ cmd: "approve", context: "ctx-s2", preset: "history-read", projectScope: "shared-p", candidateRoot: wsYi });
  assert.equal(apBackYi.approved, true);
  const m2 = { "com.qoder/turnContext.sessionId": "ctx-s2" };
  assert.equal((await callMcp(s.server, "task_find", { projectScope: "shared-p", query: "same-key-task" }, m2)).status, "ok");
  const idPath = join(wsYi, ".sfde/workspace.json");
  const idRaw = JSON.parse(readFileSync(idPath, "utf8"));
  idRaw.workspaceId = "ws_changed_identity_for_r01_test";
  require_writeFileSync(idPath, JSON.stringify(idRaw));
  const afterIdChange = await callMcp(s.server, "task_find", { projectScope: "shared-p", query: "same-key-task" }, m2);
  assert.equal(afterIdChange.status, "blocked");
  assert.equal(afterIdChange.data, null);
  assert.equal(afterIdChange.issues[0].code, "SCOPE_DENIED");
  const stAfterId = await s.server.handleControlCommand({ cmd: "status", context: "ctx-s2" });
  assert.equal("allowedRoot" in stAfterId.status, false, "after identity invalidation status must not expose old allowedRoot");
  assert.equal(JSON.stringify(stAfterId).includes(wsYi), false);

  // Expiry check via store TTL: fresh server with tiny TTL -> after expiry status state expired and no allowedRoot
  let expClock = 1_000_000;
  const sExp = makeServer({ packageRoot: pkgRoot, enableControlSocket: false, cwd: wsJia, ttlMs: 1000, nowFn: () => expClock });
  const apExp = await sExp.server.handleControlCommand({ cmd: "approve", preset: "history-read", projectScope: "shared-p", candidateRoot: wsJia });
  assert.equal(apExp.approved, true);
  expClock += 5000; // advance past TTL
  const stExp = await sExp.server.handleControlCommand({ cmd: "status" });
  assert.equal(stExp.status.state, "expired");
  assert.equal("allowedRoot" in stExp.status, false);
  sExp.server.stop();

  // R01-07 re-approve legal target -> normal query & write restored, status shows new allowedRoot only
  const reAp = await s.server.handleControlCommand({ cmd: "approve", preset: "write", projectScope: "p1", candidateRoot: wsJia });
  // ctx-s2 still active for s2; target main context via explicit --context
  const mainKey = s.server.store.processKey();
  const reApMain = await s.server.handleControlCommand({ cmd: "approve", context: mainKey, preset: "write", projectScope: "p1", candidateRoot: wsJia });
  assert.equal(reApMain.approved, true);
  assert.equal(reApMain.status.allowedRoot, wsJia);
  const wMain = await callMcp(s.server, "task_register", { projectScope: "p1", taskKey: "after-reapprove-ok", purpose: "恢复后正常写", sourceRef: "r1://s", operationKey: "op-r01-recover" });
  assert.equal(wMain.status, "ok");
  s.server.stop();
});

import { writeFileSync as require_writeFileSync } from "node:fs";

test("R01-05b 多实例共存 list/status --pid 准确区分目标且不串暴露（真实子进程 socket）", async (t) => {
  const dir = temp(t);
  const ctrlDir = join(dir, "multi-ctl");
  const wsA = await seedWs(join(dir, "multi-A"), "ent-multi-A", "MULTI-A-MARK");
  const wsB = await seedWs(join(dir, "multi-B"), "ent-multi-B", "MULTI-B-MARK");
  const srvCode = `
import { WorkspaceMcpServer } from ${JSON.stringify(pkgUrl("tools/lib/mcp/server.mjs"))};
const [root, controlDir, cwd] = process.argv.slice(1);
const s = new WorkspaceMcpServer({ packageRoot: root, controlDir, cwd, dialogRunner: async () => ({ kind: "approved" }) });
await s.startControlServer();
process.on("SIGTERM", () => { s.stop(); process.exit(0); });
setInterval(() => {}, 10000);
`;

  const procs: any[] = [];
  t.after(() => { for (const p of procs) try { p.kill("SIGKILL"); } catch {} });
  for (const [cwd] of [[wsA], [wsB]] as any) {
    procs.push(spawn(process.execPath, ["--input-type=module", "-e", srvCode, pkgRoot, ctrlDir, cwd], { stdio: ["ignore", "pipe", "pipe"] }));
  }
  await new Promise((r) => setTimeout(r, 1500));
  const cl = await runControlCli(ctrlDir, ["list"]);
  assert.equal(cl.json.count, 2, "list sees 2 instances");
  for (const inst of cl.json.instances) assert.deepEqual(Object.keys(inst).sort(), ["pid", "startedAt"], "list item only pid and startedAt");

  // Approve each context via its own pid via control socket directly to each instance? Use per-pid CLI approve where pid resolves uniquely:
  const p1 = procs[0].pid, p2 = procs[1].pid;
  const ap1 = await runControlCli(ctrlDir, ["approve", "--preset", "history-read", "--project", "shared-p", "--root", wsA, "--pid", String(p1)]);
  const ap2 = await runControlCli(ctrlDir, ["approve", "--preset", "history-read", "--project", "shared-p", "--root", wsB, "--pid", String(p2)]);
  assert.equal(ap1.json.approved, true);
  assert.equal(ap2.json.approved, true);
  const st1 = await runControlCli(ctrlDir, ["status", "--pid", String(p1)]);
  const st2 = await runControlCli(ctrlDir, ["status", "--pid", String(p2)]);
  assert.equal(JSON.stringify(st1.json).includes(wsA), true);
  assert.equal(JSON.stringify(st1.json).includes(wsB), false, "status for instance 1 does not include instance 2 path");
  assert.equal(JSON.stringify(st2.json).includes(wsA), false, "status for instance 2 does not include instance 1 path");
  // Targeted revoke on pid1 only must not revoke pid2
  const rv1 = await runControlCli(ctrlDir, ["revoke", "--pid", String(p1)]);
  assert.equal(rv1.json.ok, true);
  const st2After = await runControlCli(ctrlDir, ["status", "--pid", String(p2)]);
  assert.equal(st2After.json.results[0].result.status.state, "active", "other instance still active after targeted revoke");

  // R01-06 control unreachable: alive PID without socket metadata -> status reports 状态未知 non-zero and no false approved/revoked claims
  const fakeDir = join(dir, "ctl-dead");
  mkdirSync(fakeDir, { recursive: true });
  require_writeFileSync(join(fakeDir, `${process.pid}-deadbeef.json`), JSON.stringify({ pid: process.pid, socketPath: join(fakeDir, `${process.pid}-deadbeef.sock`), startedAt: Date.now() }));
  const stDead = await runControlCli(fakeDir, ["status", "--pid", String(process.pid)]);
  assert.notEqual(stDead.code, 0);
  assert.equal(stDead.json.ok, false);
  const stDeadText = await runControlCli(fakeDir, ["status", "--pid", String(process.pid)], false);
  assert.ok(stDeadText.stdout.includes("状态未知"), stDeadText.stdout);
  const rvDead = await runControlCli(fakeDir, ["revoke", "--pid", String(process.pid)]);
  assert.notEqual(rvDead.code, 0);
  assert.equal(rvDead.json.ok, false, "unreachable revoke overall ok:false");
  assert.notEqual(rvDead.json.allVerified, true);
  assert.ok((rvDead.json.results ?? []).every((r: any) => r.verified !== true && r.revoked !== true), "unreachable revoke never reports verified/revoked true per instance");
  for (const p of procs) { try { p.kill("SIGTERM"); } catch {} }
});

test("R01-08 与 R02 Skill 正式入口、失败停止、AC03 判断指导与职责边界静态一致性（源与发行包一致且通过规范校验）", () => {
  const srcS10 = readFileSync(join(repoRoot, "skills/sfde-workspace/SKILL.md"), "utf8");
  const pkgS10 = readFileSync(join(pkgRoot, "skills/sfde-workspace/SKILL.md"), "utf8");
  assert.equal(pkgS10, srcS10, "packed S10 SKILL matches source");
  const srcS02 = readFileSync(join(pkgRoot, "skills/sfde-requirements/SKILL.md"), "utf8");
  const srcS01 = readFileSync(join(pkgRoot, "skills/sfde/SKILL.md"), "utf8");

  // R01-08 formal guidance & fail-stop
  assert.ok(srcS10.includes("权限判断与控制入口分工"));
  assert.ok(srcS10.includes("用户在 Mac 终端执行"));
  assert.ok(srcS10.includes("sendControlRequest"), "explicitly forbids calling low-level sendControlRequest bypass");
  assert.ok(srcS10.includes("不要复述切换前或已失效工作空间的旧路径"));
  assert.ok(srcS10.includes("不要扫描") || srcS10.includes("严禁扫描"));
  assert.ok(srcS01.includes("reference-cli.mjs lookup") && srcS01.includes("matched:false") && srcS01.includes("不要**为找一条定义去递归搜索") || (srcS01.includes("matched:false") && srcS01.includes("递归搜索")), "S01 has formal reference lookup & stop rule");

  // R02 professional guidance checks (static content checks ONLY — never claiming real model behavior pass)
  assert.ok(srcS02.includes("可切换比较的最小产品能力") && srcS02.includes("可观察、可复验的一次验收动作") && srcS02.includes("运行责任划分"), "S02 covers AC03 switchable comparison, verifiable acceptance action and runtime responsibility");
  assert.ok(srcS02.includes("静态并列展示保留为"), "keeps conditional static alternative");
  assert.ok(srcS02.includes("不要") || srcS02.includes("不"), "boundaries present");
  assert.ok(srcS10.includes("澄清统计口径、核对旧报表条件") && srcS02.includes("不默认进入工作空间流程"), "boundary between S02 and S10 stated on both sides");

  // No sample-specific answer hardcoding in Skills (check case-specific markers not generalized)
  for (const [name, txt] of [["S01", srcS01], ["S02", srcS02], ["S10", srcS10]] as const) {
    for (const banned of ["JIA-EXCLUSIVE-MARK", "YI-EXCLUSIVE-MARK", "member-source-30d-repurchase-tracking", "SYS-JUN-001", "branch4-restricted-fact", "1100%", "戊"]) {
      assert.equal(txt.includes(banned), false, `${name} must not hardcode public/prior sample marker ${banned}`);
    }
  }
  const v = validateSkillsInPaths([
    join(pkgRoot, "skills/sfde/SKILL.md"), join(pkgRoot, "skills/sfde-requirements/SKILL.md"), join(pkgRoot, "skills/sfde-workspace/SKILL.md"),
  ], { existingNames: new Set(["sfde-dev-test"]), packageRoot: pkgRoot });
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  // Distribution allowlist does not ship retest/eval answers
  const allowText = readFileSync(join(repoRoot, "distribution/allowlist.json"), "utf8");
  assert.equal(allowText.includes("retest-plan"), false);
  assert.equal(allowText.includes("b02-b-fix"), false);
});
