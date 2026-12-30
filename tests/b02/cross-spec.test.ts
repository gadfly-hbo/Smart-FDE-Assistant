import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBroker, addPolicy, runNamed } from "../helpers/b02-harness.ts";
import { makeExplicitStub, evaluateRoutingPlan } from "../helpers/b02-stubs.ts";

function tempRoot(prefix: string): string { return mkdtempSync(join(tmpdir(), `sfde-b02-${prefix}-`)); }

test("B02-C01 enterprise isolation and engineering handoff: ent-a full chain, ent-b same-name isolation, new isolated environment continuation, revision impact", async () => {
  const rootA = tempRoot("c01a");
  const rootB = tempRoot("c01b");
  const rootA2 = tempRoot("c01a2");
  try {
    const broker = makeBroker();
    const bA = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "proj-shared", allowedRoots: [rootA], actions: ["*"], sessionId: "sess-a1" });
    const bB = addPolicy(broker, { enterpriseRef: "ent-b", projectScope: "proj-shared", allowedRoots: [rootB], actions: ["*"], sessionId: "sess-b1" });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bA, operationKey: "ia" })).status, "ok");
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bB, operationKey: "ib" })).status, "ok");
    // ent-a: register task, query resource q3, report r1, brief b1, relations
    const tA = await runNamed("task.register", { projectScope: "proj-shared", taskKey: "member-source", purpose: "会员来源分析", sourceRef: "order-a-1" }, broker, { bindingRef: bA, operationKey: "ta" });
    const qA = await runNamed("object.register", { projectScope: "proj-shared", type: "Resource", objectKey: "query/q3", sourceRef: "sys:a-q3", attributes: { owner: "provider-a", entryRef: "q3", providerVersion: "q3" } }, broker, { bindingRef: bA, operationKey: "qa" });
    const rA = await runNamed("artifact.register", { taskId: tA.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:a/r1", purpose: "来源报告" }, broker, { bindingRef: bA, operationKey: "ra" });
    const bA1 = await runNamed("artifact.register", { taskId: tA.data.taskId, artifactKey: "brief-b1", batch: "2026-11", sourceRef: "file:a/b1", purpose: "经营简报" }, broker, { bindingRef: bA, operationKey: "ba" });
    for (const x of [tA, qA, rA, bA1]) assert.equal(x.status, "ok");
    const relA = async (from: any, kind: string, to: any, k: string) => runNamed("relation.add", { from, kind, to, basisRef: k }, broker, { bindingRef: bA, operationKey: `rel-${k}` });
    assert.equal((await relA({ type: "Artifact", id: rA.data.artifactId, revision: 1 }, "used", { type: "Resource", id: qA.data.id, revision: 1 }, "u1")).status, "ok");
    assert.equal((await relA({ type: "Artifact", id: bA1.data.artifactId, revision: 1 }, "used", { type: "Artifact", id: rA.data.artifactId, revision: 1 }, "u2")).status, "ok");
    // ent-b same-named project/taskKey exists independently
    const tB = await runNamed("task.register", { projectScope: "proj-shared", taskKey: "member-source", purpose: "beta-only-purpose", sourceRef: "order-b-1" }, broker, { bindingRef: bB, operationKey: "tb" });
    assert.equal(tB.status, "ok");
    const findB = await runNamed("task.find", { projectScope: "proj-shared", query: "会员来源" }, broker, { bindingRef: bB });
    assert.equal(findB.data.items.length, 0, "ent-b cannot see ent-a task even with same project/task key");
    const findB2 = await runNamed("task.find", { projectScope: "proj-shared", query: "beta-only" }, broker, { bindingRef: bB });
    assert.equal(findB2.data.items.length, 1);
    // Switch to ent-b then attempt ent-a ids: denied/unknown without leak
    const crossA = await runNamed("object.find", { projectScope: "proj-shared", type: "Resource", id: qA.data.id }, broker, { bindingRef: bB });
    assert.equal(crossA.status, "ok");
    assert.equal(crossA.data.items.length, 0, "ent-b cannot access ent-a object by id");
    const crossRel = await runNamed("relation.add", { from: { type: "Artifact", id: rA.data.artifactId, revision: 1 }, kind: "used", to: { type: "Resource", id: qA.data.id, revision: 1 }, basisRef: "cross-ent" }, broker, { bindingRef: bB, operationKey: "cross-ent" });
    assert.equal(crossRel.status, "blocked");
    // Return to ent-a in new isolated environment rootA2, new session binding: prepare handoff, transport manifest only, restore
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "proj-shared", objects: [{ type: "Task", id: tA.data.taskId, revision: 1 }, { type: "Resource", id: qA.data.id, revision: 1 }, { type: "Artifact", id: rA.data.artifactId, revision: 1 }, { type: "Artifact", id: bA1.data.artifactId, revision: 1 }] }, targetRef: "transfer/manifest.json" }, broker, { bindingRef: bA, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const bA2 = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "proj-shared", allowedRoots: [rootA2], actions: ["*"], sessionId: "sess-a2-new" });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bA2, operationKey: "ia2" })).status, "ok");
    mkdirSync(join(rootA2, "incoming"), { recursive: true });
    copyFileSync(join(rootA, "transfer/manifest.json"), join(rootA2, "incoming/manifest.json"));
    writeFileSync(join(rootA2, "incoming/map.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
    const rest = await runNamed("handoff.restore", { manifestRef: "incoming/manifest.json", mappingRef: "incoming/map.json" }, broker, { bindingRef: bA2, operationKey: "hr" });
    assert.equal(rest.status, "ok");
    const ver = await runNamed("handoff.verify", { manifestRef: "incoming/manifest.json", mappingRef: "incoming/map.json" }, broker, { bindingRef: bA2 });
    // R04: manifest only transported (no originals); records must match while originals remain pending/missing.
    assert.equal(ver.status, "partial", JSON.stringify(ver.response));
    assert.equal(ver.data.checks.every((c: any) => c.layers.record === "matched"), true);
    // New session finds original task by query and traces q3, then upgrades q3 -> q4 and checks known impact intact
    const foundNew = await runNamed("task.find", { projectScope: "proj-shared", query: "会员来源" }, broker, { bindingRef: bA2 });
    assert.equal(foundNew.data.items.length, 1);
    const localQ = rest.data.items.find((i: any) => i.sourceId === qA.data.id);
    const localR = rest.data.items.find((i: any) => i.sourceId === rA.data.artifactId);
    const localB = rest.data.items.find((i: any) => i.sourceId === bA1.data.artifactId);
    const impact = await runNamed("impact.show", { target: { type: "Resource", id: localQ.localId, revision: 1 } }, broker, { bindingRef: bA2 });
    assert.equal(impact.data.paths.map((p: any) => p.end.id).includes(localR.localId), true);
    assert.equal(impact.data.paths.map((p: any) => p.end.id).includes(localB.localId), true);
    const q4 = await runNamed("revision.record", { target: { type: "Resource", id: localQ.localId, revision: 1 }, replacementRef: "sys:a-q4", reason: "upgrade", attributes: { owner: "provider-a", entryRef: "q4", providerVersion: "q4" } }, broker, { bindingRef: bA2, operationKey: "q4" });
    assert.equal(q4.status, "ok");
    const impactOld = await runNamed("impact.show", { target: { type: "Resource", id: localQ.localId, revision: 1 } }, broker, { bindingRef: bA2 });
    assert.equal(impactOld.data.paths.length >= 2, true, "known downstream impact recorded for old revision");
    const impactNew = await runNamed("impact.show", { target: { type: "Resource", id: localQ.localId, revision: 2 } }, broker, { bindingRef: bA2 });
    assert.equal(impactNew.data.paths.length, 0);
  } finally { rmSync(rootA, { recursive: true, force: true }); rmSync(rootB, { recursive: true, force: true }); rmSync(rootA2, { recursive: true, force: true }); }
});

test("B02-C02 simple requirement read-only boundary and C03 existing-result reuse with explicit test stub", async () => {
  const root = tempRoot("c02");
  try {
    assert.equal(existsSync(join(root, ".sfde")), false);
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "unused-simple", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    const insp = await runNamed("workspace.inspect", {}, broker, { bindingRef: b });
    assert.equal(insp.status, "ok");
    assert.equal(insp.data.initialized, false);
    const list = await runNamed("build.list", {}, null, {});
    assert.equal(list.status, "ok");
    assert.equal(readdirSync(root).length, 0, "simple read-only definition boundary creates no workspace/project/db/files");
    // C03 existing results preferred: a real existing page capability means routing returns reusable_real (no rebuild)
    const reusable = evaluateRoutingPlan({
      requestedDeliverables: ["dashboard"], permissions: ["aggregate"],
      available: [{ id: "existing-comparison-page", available: true, real: true }, { id: "summary-and-readonly", available: true, real: true }],
    });
    assert.equal(reusable[0].state, "reusable_real");
    // Discovery substitute for SFDE-07 is explicit test-only marker, never available/real
    const stub = makeExplicitStub("SFDE-07", "resource-discovery");
    assert.equal(stub.marker, "STUB-UNIMPLEMENTED-SPEC:SFDE-07:resource-discovery");
    assert.equal(stub.available, false);
    assert.equal(stub.reason.includes("测试替身"), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("B02-C04 authorization shortfall & partial completion: aggregate-only delivers summary, denies roster without generating or leaking", async () => {
  const root = tempRoot("c04");
  try {
    const broker = makeBroker();
    const aggregate = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["workspace.read", "workspace.write", "build.read"] });
    const plan = evaluateRoutingPlan({
      requestedDeliverables: ["summary", "roster", "dashboard"], permissions: ["aggregate"],
      available: [{ id: "roster-export", available: false, real: false }, { id: "summary-and-readonly", available: true, real: true }],
    });
    assert.equal(plan.find((p) => p.deliverable === "summary")!.state, "deliverable_real");
    assert.equal(plan.find((p) => p.deliverable === "roster")!.state, "blocked_permission");
    assert.equal(plan.find((p) => p.deliverable === "dashboard")!.state, "stub_unavailable");
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: aggregate, operationKey: "i" })).status, "ok");
    const task = await runNamed("task.find", { projectScope: "p1", query: "x" }, broker, { bindingRef: aggregate });
    assert.equal(task.status, "ok", "allowed summary/read branch works");
    // Attempt roster export-like build write without build.write action: denied, no files
    const denied = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "roster.csv", targetRef: "roster-out" }, broker, { bindingRef: aggregate, operationKey: "deny-roster", hostContext: { baseDir: root, allowedRoots: [root] } });
    assert.equal(denied.status, "blocked");
    assert.equal(denied.issues[0].code, "SCOPE_DENIED");
    assert.equal(existsSync(join(root, "roster-out")), false, "unauthorized roster artifact never generated");
    // Unauthorized object-level task find in other project denied
    const other = await runNamed("task.find", { projectScope: "p-other", query: "x" }, broker, { bindingRef: aggregate });
    assert.equal(other.status, "blocked");
    assert.equal(other.issues[0].code, "SCOPE_DENIED");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("B02-C05 public build resource verification across CSV/JSON/XLSX and B02-C06 interruption & recovery storage facts", async () => {
  const root = tempRoot("c05");
  try {
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "same.csv"), "storeCode,period,count\n01,2026-10,20\n01,2026-11,30\n03,2026-10,0\n04,2026-10,\n");
    writeFileSync(join(ws, "same.json"), JSON.stringify([{ storeCode: "01", period: "2026-10", count: 20 }, { storeCode: "01", period: "2026-11", count: 30 }, { storeCode: "03", period: "2026-10", count: 0 }, { storeCode: "04", period: "2026-10", count: null }]));
    writeFileSync(join(ws, "same.xlsx"), (await import("../../tools/src/result/xlsx.ts")).buildXlsxBuffer([["storeCode", "period", "count"], ["01", "2026-10", 20], ["01", "2026-11", 30], ["03", "2026-10", 0], ["04", "2026-10", ""]]));
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [ws], actions: ["*"] });
    const hc = { baseDir: ws, allowedRoots: [ws] };
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "i" })).status, "ok");
    assert.equal((await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "same.csv", targetRef: "out/view" }, broker, { bindingRef: b, operationKey: "bi", hostContext: hc })).status, "ok");
    for (const f of ["same.csv", "same.json", "same.xlsx"]) {
      const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: f, targetRef: "out/view" }, broker, { bindingRef: b, hostContext: hc });
      assert.equal(chk.status, "ok", `${f}: ${JSON.stringify(chk.response)}`);
      assert.equal(chk.data.validation.inputRowCount, 4);
    }
    // C06 interruption & recovery combined
    const task = await runNamed("task.register", { projectScope: "p1", taskKey: "recover-task", purpose: "恢复演练", sourceRef: "o" }, broker, { bindingRef: b, operationKey: "ct" });
    assert.equal(task.status, "ok");
    mkdirSync(join(ws, "reports"), { recursive: true });
    writeFileSync(join(ws, "reports", "r1.json"), "{\"ok\":true}\n");
    const fileBefore = readFileSync(join(ws, "reports", "r1.json"));
    // file success + registration failure (unknown endpoint), then retry registration twice -> one artifact
    const fail = await runNamed("artifact.register", { taskId: "unknown-task", artifactKey: "recover-report", batch: "b", sourceRef: "file:reports/r1.json", purpose: "p" }, broker, { bindingRef: b, operationKey: "ar-op" });
    assert.equal(fail.status, "blocked");
    assert.deepEqual(readFileSync(join(ws, "reports", "r1.json")), fileBefore, "generated file preserved after registration failure");
    const regOk = await runNamed("artifact.register", { taskId: task.data.taskId, artifactKey: "recover-report", batch: "b", sourceRef: "file:reports/r1.json", purpose: "p" }, broker, { bindingRef: b, operationKey: "ar-op" });
    assert.equal(regOk.status, "ok");
    const regDup = await runNamed("artifact.register", { taskId: task.data.taskId, artifactKey: "recover-report", batch: "b", sourceRef: "file:reports/r1.json", purpose: "p" }, broker, { bindingRef: b, operationKey: "ar-op" });
    assert.equal(regDup.status, "ok");
    assert.equal(regDup.data.created, false);
    // Migration failure (corrupt backup) + source advanced + permission revoked + old async write rejected
    const bk = await runNamed("workspace.backup", { targetRef: "backups/c06.sqlite" }, broker, { bindingRef: b, operationKey: "bk" });
    assert.equal(bk.status, "ok");
    writeFileSync(join(ws, "backups", "bad.sqlite"), "CORRUPT");
    const beforeDb = readFileSync(join(ws, ".sfde", "workspace.sqlite"));
    const badMig = await runNamed("workspace.migrate", { backupRef: "backups/bad.sqlite", sourceSnapshot: bk.data.sourceSnapshot, targetVersion: 1 }, broker, { bindingRef: b, operationKey: "m1" });
    assert.equal(badMig.status, "blocked");
    assert.equal(badMig.issues[0].code, "BACKUP_MISMATCH");
    assert.deepEqual(readFileSync(join(ws, ".sfde", "workspace.sqlite")), beforeDb, "failed migration leaves original storage untouched");
    // Source advances then old snapshot migration refused
    assert.equal((await runNamed("task.register", { projectScope: "p1", taskKey: "after-bk", purpose: "p", sourceRef: "s" }, broker, { bindingRef: b, operationKey: "t2" })).status, "ok");
    const staleMig = await runNamed("workspace.migrate", { backupRef: "backups/c06.sqlite", sourceSnapshot: bk.data.sourceSnapshot, targetVersion: 1 }, broker, { bindingRef: b, operationKey: "m2" });
    assert.equal(staleMig.status, "blocked");
    assert.equal(staleMig.issues[0].code, "SOURCE_CHANGED");
    // Revoked old binding write rejected with no state change (simulates old async return)
    const oldBinding = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [ws], actions: ["*"], sessionId: "sess-old" });
    broker.revoke(oldBinding);
    const dbBeforeRevoked = readFileSync(join(ws, ".sfde", "workspace.sqlite"));
    const staleWrite = await runNamed("task.register", { projectScope: "p1", taskKey: "late-async", purpose: "late", sourceRef: "s" }, broker, { bindingRef: oldBinding, operationKey: "late" });
    assert.equal(staleWrite.status, "blocked");
    assert.equal(staleWrite.issues[0].code, "SCOPE_DENIED");
    assert.deepEqual(readFileSync(join(ws, ".sfde", "workspace.sqlite")), dbBeforeRevoked, "old/revoked session cannot write workspace storage");
    const doc = await runNamed("workspace.doctor", {}, broker, { bindingRef: b });
    assert.equal(doc.status, "ok", "storage integrity intact after all failure/recovery paths");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
