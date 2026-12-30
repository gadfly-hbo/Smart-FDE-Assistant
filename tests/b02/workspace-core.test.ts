import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { makeBroker, addPolicy, runNamed, okData, repoRoot } from "../helpers/b02-harness.ts";

function snapTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    if (!existsSync(d)) return;
    out[rel || "."] = "dir";
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out[r] = readFileSync(p).toString("base64").slice(0, 80) + `:${statSync(p).size}`;
    }
  };
  walk(dir, "");
  return out;
}

function tempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `sfde-b02-${prefix}-`));
}

test("SFDE-04-T02/AC02 inspect and doctor never create files on uninitialized root; init is idempotent", async () => {
  const root = tempRoot("t02");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "proj-x", allowedRoots: [root], actions: ["workspace.read", "workspace.write"] });
    mkdirSync(join(root, "raw"), { recursive: true });
    writeFileSync(join(root, "raw", "definition.md"), "# definition\n");
    const before = snapTree(root);
    const insp = await runNamed("workspace.inspect", {}, broker, { bindingRef: b });
    assert.equal(insp.status, "ok");
    assert.equal(insp.data.initialized, false);
    assert.equal(insp.data.limitations.includes("not_initialized"), true);
    const doc = await runNamed("workspace.doctor", {}, broker, { bindingRef: b });
    assert.equal(doc.status, "ok");
    assert.equal(doc.data.limitations.includes("not_initialized"), true);
    assert.deepEqual(snapTree(root), before, "read-only inspect/doctor must not create directories or database");
    const init1 = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "init-1" });
    assert.equal(init1.status, "ok");
    assert.equal(init1.data.created, true);
    assert.equal(init1.data.schemaVersion, 1);
    const init2 = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "init-2" });
    assert.equal(init2.status, "ok");
    assert.equal(init2.data.created, false);
    assert.equal(init2.data.workspaceId, init1.data.workspaceId);
    const sfdeFiles = readdirSync(join(root, ".sfde")).sort();
    assert.deepEqual(sfdeFiles, ["workspace.json", "workspace.sqlite"], "exactly one minimal storage set");
    const after = await runNamed("workspace.inspect", {}, broker, { bindingRef: b });
    assert.equal(after.data.identityMatch, true);
    assert.equal(after.data.writable, true);
    assert.equal(after.data.schemaVersion, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-04-T01/AC01 same-named enterprises/projects are isolated and swapped identity leaks nothing", async () => {
  const rootA = tempRoot("t01a");
  const rootB = tempRoot("t01b");
  try {
    const broker = makeBroker();
    const ba = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "same-project", allowedRoots: [rootA], actions: ["*"] });
    const bb = addPolicy(broker, { enterpriseRef: "ent-b", projectScope: "same-project", allowedRoots: [rootB], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: ba, operationKey: "ia" })).status, "ok");
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bb, operationKey: "ib" })).status, "ok");
    const ta = await runNamed("task.register", { projectScope: "same-project", taskKey: "nov-source", purpose: "secret-name-alpha", sourceRef: "order-a" }, broker, { bindingRef: ba, operationKey: "ta" });
    const tb = await runNamed("task.register", { projectScope: "same-project", taskKey: "nov-source", purpose: "secret-name-beta", sourceRef: "order-b" }, broker, { bindingRef: bb, operationKey: "tb" });
    assert.equal(ta.status, "ok");
    assert.equal(tb.status, "ok");
    const fa = await runNamed("task.find", { projectScope: "same-project", query: "nov-source" }, broker, { bindingRef: ba });
    const fb = await runNamed("task.find", { projectScope: "same-project", query: "nov-source" }, broker, { bindingRef: bb });
    assert.equal(fa.data.items.length, 1);
    assert.equal(fa.data.items[0].purpose, "secret-name-alpha");
    assert.equal(fb.data.items.length, 1);
    assert.equal(fb.data.items[0].purpose, "secret-name-beta");
    // Exchange identity files: copy ent-b identity file over ent-a and try searching historical names.
    const idPathA = join(rootA, ".sfde", "workspace.json");
    const idPathB = join(rootB, ".sfde", "workspace.json");
    const backupIdA = readFileSync(idPathA);
    copyFileSync(idPathB, idPathA);
    const hist = await runNamed("task.find", { projectScope: "same-project", query: "secret-name-alpha" }, broker, { bindingRef: ba });
    assert.equal(hist.status, "blocked");
    assert.equal(hist.issues[0].code, "SCOPE_DENIED");
    const serialized = JSON.stringify(hist.response);
    assert.equal(serialized.includes("secret-name-alpha"), false, "cannot leak historical names");
    assert.equal(serialized.includes("secret-name-beta"), false);
    assert.equal(serialized.includes("order-a"), false);
    assert.equal(serialized.includes(rootA), false, "cannot leak historical paths");
    assert.equal(serialized.includes(rootB), false);
    const insp = await runNamed("workspace.inspect", {}, broker, { bindingRef: ba });
    assert.equal(insp.status, "blocked");
    assert.equal(JSON.stringify(insp.response).includes("secret-name"), false);
    // Also refuse conflicting re-init over swapped identity
    const reinit = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: ba, operationKey: "ia2" });
    assert.equal(reinit.status, "blocked");
    assert.equal(["SCOPE_DENIED", "IDENTITY_CONFLICT"].includes(reinit.issues[0].code), true);
    // Restore original identity file for ent-a
    writeFileSync(idPathA, backupIdA);
    const back = await runNamed("task.find", { projectScope: "same-project", query: "nov-source" }, broker, { bindingRef: ba });
    assert.equal(back.status, "ok");
    assert.equal(back.data.items[0].purpose, "secret-name-alpha");
    // Cross-enterprise binding on ent-a root denied without leaking
    const wrongEntOnA = addPolicy(broker, { enterpriseRef: "ent-b", projectScope: "same-project", allowedRoots: [rootA], actions: ["*"] });
    const cross = await runNamed("workspace.inspect", {}, broker, { bindingRef: wrongEntOnA });
    assert.equal(cross.status, "blocked");
    assert.equal(cross.issues[0].code, "SCOPE_DENIED");
    assert.equal(JSON.stringify(cross.response).includes("secret-name"), false);
  } finally { rmSync(rootA, { recursive: true, force: true }); rmSync(rootB, { recursive: true, force: true }); }
});

test("SFDE-04 binding fail-closed: missing/expired/revoked/wrong-action/wrong-enterprise bindings and ordinary CLI reject SCOPE_DENIED without writes", async () => {
  const root = tempRoot("bind");
  try {
    const broker = makeBroker();
    const noEnterprise = addPolicy(broker, { enterpriseRef: undefined, projectScope: "*", allowedRoots: [root], actions: ["*"] });
    const noEnterpriseInit = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: noEnterprise, operationKey: "x" });
    assert.equal(noEnterpriseInit.status, "blocked");
    assert.equal(noEnterpriseInit.issues[0].code, "SCOPE_DENIED");
    // Default CLI resolver (no broker): enterprise ops fail closed, no files created
    const cli = await runNamed("workspace.init", { layoutVersion: 1 }, null, { operationKey: "cli-1" });
    assert.equal(cli.status, "blocked");
    assert.equal(cli.exitCode, 3);
    assert.equal(cli.issues[0].code, "SCOPE_DENIED");
    assert.equal(existsSync(join(root, ".sfde")), false, "denied init must not create workspace dirs");
    // Self-reported enterprise in JSON input is not authority (rejected by strict schema)
    const selfClaim = await runNamed("workspace.init", { layoutVersion: 1, enterpriseRef: "ent-a", workspaceId: "ws_fake" }, broker, { bindingRef: addPolicy(broker, { enterpriseRef: "ent-a", allowedRoots: [root], actions: ["*"] }), operationKey: "self-claim" });
    assert.equal(selfClaim.status, "blocked");
    assert.equal(selfClaim.issues[0].code, "INVALID_INPUT");
    // Setup real workspace then test expired/revoked/wrong-action
    const writeBinding = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["workspace.read", "workspace.write"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: writeBinding, operationKey: "ok-init" })).status, "ok");
    const readOnlyBinding = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["workspace.read"] });
    const deniedWrite = await runNamed("task.register", { projectScope: "p1", taskKey: "k1", purpose: "p", sourceRef: "s" }, broker, { bindingRef: readOnlyBinding, operationKey: "deny-write" });
    assert.equal(deniedWrite.status, "blocked");
    assert.equal(deniedWrite.issues[0].code, "SCOPE_DENIED");
    const expired = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"], expiresAt: Date.now() - 1000 });
    const expiredRes = await runNamed("task.register", { projectScope: "p1", taskKey: "k1", purpose: "p", sourceRef: "s" }, broker, { bindingRef: expired, operationKey: "expired-write" });
    assert.equal(expiredRes.status, "blocked");
    assert.equal(expiredRes.issues[0].code, "SCOPE_DENIED");
    const toRevoke = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    broker.revoke(toRevoke);
    const revokedRes = await runNamed("workspace.inspect", {}, broker, { bindingRef: toRevoke });
    assert.equal(revokedRes.status, "blocked");
    assert.equal(revokedRes.issues[0].code, "SCOPE_DENIED");
    const wrongProject = await runNamed("task.find", { projectScope: "p2", query: "k1" }, broker, { bindingRef: writeBinding });
    assert.equal(wrongProject.status, "blocked");
    assert.equal(wrongProject.issues[0].code, "SCOPE_DENIED");
    const otherEnterprise = addPolicy(broker, { enterpriseRef: "ent-other", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    const wrongEnt = await runNamed("workspace.inspect", {}, broker, { bindingRef: otherEnterprise });
    assert.equal(wrongEnt.status, "blocked");
    assert.equal(wrongEnt.issues[0].code, "SCOPE_DENIED");
    // No task rows were created by denied writes
    const find = await runNamed("task.find", { projectScope: "p1", query: "k1" }, broker, { bindingRef: writeBinding });
    assert.equal(find.status, "ok");
    assert.equal(find.data.items.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-04-T03/AC03 two concurrent writers on same revision: exactly one succeeds, other REVISION_CONFLICT, no silent overwrite", async () => {
  const root = tempRoot("t03");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "i" })).status, "ok");
    const obj = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "query/q3", sourceRef: "sys:a", attributes: { owner: "provider-a", entryRef: "q3", providerVersion: "q3" } }, broker, { bindingRef: b, operationKey: "reg-q3" });
    assert.equal(obj.status, "ok");
    assert.equal(obj.data.revision, 1);
    const specDir = join(root, "spawn");
    mkdirSync(specDir, { recursive: true });
    const mkSpec = (name: string, attrs: Record<string, unknown>) => {
      const p = join(specDir, `${name}.json`);
      writeFileSync(p, JSON.stringify({
        policy: { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] },
        argv: ["revision", "record"],
        envelope: { contractVersion: 1, requestId: `req-${name}`, bindingRef: "placeholder", operationKey: `rev-${name}`, input: { target: { type: "Resource", id: obj.data.id, revision: 1 }, replacementRef: `${name}-ref`, reason: `${name} update`, attributes: attrs } },
      }));
      return p;
    };
    const s1 = mkSpec("w1", { owner: "provider-a", entryRef: "q4-a", providerVersion: "q4" });
    const s2 = mkSpec("w2", { owner: "provider-a", entryRef: "q4-b", providerVersion: "q4" });
    const spawnScript = join(repoRoot, "tests/helpers/b02-bound-spawn.ts");
    const runChild = (spec: string) => new Promise<{ status: number; out: string }>((resolveRun) => {
      const child = spawn(process.execPath, [spawnScript, spec], { cwd: repoRoot });
      let out = "";
      child.stdout.on("data", (d) => { out += d.toString(); });
      child.on("close", (code) => resolveRun({ status: code ?? 1, out }));
    });
    const [r1, r2] = await Promise.all([runChild(s1), runChild(s2)]);
    const parsed = [r1, r2].map((r) => JSON.parse(r.out.trim().split("\n").pop()!));
    const okCount = parsed.filter((p) => p.status === "ok").length;
    const conflictCount = parsed.filter((p) => p.status === "blocked" && p.response.issues?.[0]?.code === "REVISION_CONFLICT").length;
    assert.equal(okCount, 1, `exactly one writer succeeds: ${JSON.stringify(parsed.map((p) => [p.status, p.response.issues]))}`);
    assert.equal(conflictCount, 1, "other writer gets visible REVISION_CONFLICT");
    const latest = await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "query/q3" }, broker, { bindingRef: b });
    assert.equal(latest.data.items[0].revision, 2);
    assert.equal(["q4-a", "q4-b"].includes(latest.data.items[0].attributes.entryRef), true);
    const hist1 = await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "query/q3", revision: 1 }, broker, { bindingRef: b });
    assert.equal(hist1.data.items[0].attributes.entryRef, "q3", "old revision preserved not overwritten");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-04 incomplete or invalid workspace layout is inspected read-only and refused without partial writes", async () => {
  const root = tempRoot("partial");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    mkdirSync(join(root, ".sfde"), { recursive: true });
    writeFileSync(join(root, ".sfde", "workspace.json"), JSON.stringify({ format: "sfde-workspace-identity", formatVersion: 1, workspaceId: "ws_x", enterpriseRef: "ent-a", layoutVersion: 1, createdAt: "2025-01-01T00:00:00.000Z" }));
    const insp = await runNamed("workspace.inspect", {}, broker, { bindingRef: b });
    assert.equal(insp.status, "blocked");
    assert.equal(insp.data.limitations.includes("workspace_db_missing"), true);
    const doctor = await runNamed("workspace.doctor", {}, broker, { bindingRef: b });
    assert.equal(doctor.status, "failed");
    const init = await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "p" });
    assert.equal(init.status, "blocked");
    assert.equal(init.issues[0].code, "IDENTITY_CONFLICT");
    assert.equal(existsSync(join(root, ".sfde", "workspace.sqlite")), false, "refused init must not create partial database");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
