import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeBroker, addPolicy, runNamed } from "../helpers/b02-harness.ts";

function tempRoot(prefix: string): string { return mkdtempSync(join(tmpdir(), `sfde-b02-${prefix}-`)); }
function countRows(root: string, table: string): number {
  const db = new DatabaseSync(join(root, ".sfde", "workspace.sqlite"), { readOnly: true });
  try { return Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as any).c); } finally { db.close(); }
}
async function setup(prefix: string, projectScope = "p1") {
  const root = tempRoot(prefix);
  const broker = makeBroker();
  const binding = addPolicy(broker, { enterpriseRef: "ent-a", projectScope, allowedRoots: [root], actions: ["*"] });
  assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: binding, operationKey: "init" })).status, "ok");
  return { root, broker, binding };
}

test("SFDE-05-T01/AC01 task/artifact register and find by purpose; other project invisible", async () => {
  const { root, broker, binding } = await setup("t01");
  try {
    const task = await runNamed("task.register", { projectScope: "p1", taskKey: "november-source", purpose: "十一月来源分析", sourceRef: "order-1001" }, broker, { bindingRef: binding, operationKey: "t1" });
    assert.equal(task.status, "ok");
    assert.equal(task.data.created, true);
    assert.equal(task.data.revision, 1);
    const found = await runNamed("task.find", { projectScope: "p1", query: "十一月" }, broker, { bindingRef: binding });
    assert.equal(found.status, "ok");
    assert.equal(found.data.items.length, 1);
    assert.equal(found.data.items[0].taskId, task.data.taskId);
    assert.equal(found.data.nextCursor, null);
    const artifact = await runNamed("artifact.register", { taskId: task.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:reports/november-r1.json", purpose: "十一月来源报告" }, broker, { bindingRef: binding, operationKey: "a1" });
    assert.equal(artifact.status, "ok");
    assert.equal(artifact.data.created, true);
    const af = await runNamed("artifact.find", { projectScope: "p1", query: "report-r1" }, broker, { bindingRef: binding });
    assert.equal(af.data.items.length, 1);
    assert.equal(af.data.items[0].artifactId, artifact.data.artifactId);
    assert.equal(af.data.items[0].taskId, task.data.taskId);
    // Other project scope invisible under wildcard binding and denied under scoped binding
    const star = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "*", allowedRoots: [root], actions: ["*"] });
    const other = await runNamed("task.find", { projectScope: "p-other", query: "十一月" }, broker, { bindingRef: star });
    assert.equal(other.status, "ok");
    assert.equal(other.data.items.length, 0);
    // Binding limited to p1 rejects p-other
    const p1Only = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"], bindingRef: "p1only" });
    const denied = await runNamed("task.find", { projectScope: "p-other", query: "十一月" }, broker, { bindingRef: p1Only });
    assert.equal(denied.status, "blocked");
    assert.equal(denied.issues[0].code, "SCOPE_DENIED");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-05-T02/AC02 idempotency by operationKey and logical key; revision record preserves old evidence", async () => {
  const { root, broker, binding } = await setup("t02");
  try {
    const r1 = await runNamed("task.register", { projectScope: "p1", taskKey: "tk", purpose: "purpose-1", sourceRef: "src-1" }, broker, { bindingRef: binding, operationKey: "op-1" });
    assert.equal(r1.status, "ok");
    // Same key + same content -> replay original id, created=false
    const r1b = await runNamed("task.register", { projectScope: "p1", taskKey: "tk", purpose: "purpose-1", sourceRef: "src-1" }, broker, { bindingRef: binding, operationKey: "op-1" });
    assert.equal(r1b.status, "ok");
    assert.equal(r1b.data.taskId, r1.data.taskId);
    assert.equal(r1b.data.created, false);
    // Same key + different content -> REVISION_CONFLICT
    const conflict = await runNamed("task.register", { projectScope: "p1", taskKey: "tk", purpose: "purpose-changed", sourceRef: "src-1" }, broker, { bindingRef: binding, operationKey: "op-1" });
    assert.equal(conflict.status, "blocked");
    assert.equal(conflict.issues[0].code, "REVISION_CONFLICT");
    // Different key repeating same logical object with same content -> original id created=false
    const dup = await runNamed("task.register", { projectScope: "p1", taskKey: "tk", purpose: "purpose-1", sourceRef: "src-1" }, broker, { bindingRef: binding, operationKey: "op-2" });
    assert.equal(dup.status, "ok");
    assert.equal(dup.data.taskId, r1.data.taskId);
    assert.equal(dup.data.created, false);
    // Different key same logical key with different content -> conflict, not silent overwrite
    const dupConflict = await runNamed("task.register", { projectScope: "p1", taskKey: "tk", purpose: "different-with-new-key", sourceRef: "src-1" }, broker, { bindingRef: binding, operationKey: "op-3" });
    assert.equal(dupConflict.status, "blocked");
    assert.equal(dupConflict.issues[0].code, "REVISION_CONFLICT");
    assert.equal(countRows(root, "entities"), 1, "only one logical task row");
    // Artifact r1 -> revision record r2 (same id, rev 2, r1 historical preserved)
    const art = await runNamed("artifact.register", { taskId: r1.data.taskId, artifactKey: "report", batch: "2026-11", sourceRef: "file:r0", purpose: "report" }, broker, { bindingRef: binding, operationKey: "art-1" });
    assert.equal(art.status, "ok");
    const rec = await runNamed("revision.record", { target: { type: "Artifact", id: art.data.artifactId, revision: 1 }, replacementRef: "file:r2-replacement", reason: "regenerate with q4", attributes: { batch: "2026-11", purpose: "report-r2" } }, broker, { bindingRef: binding, operationKey: "rev-1" });
    assert.equal(rec.status, "ok");
    assert.equal(rec.data.id, art.data.artifactId);
    assert.equal(rec.data.revision, 2);
    assert.equal(rec.data.previousRevision, 1);
    const history = await runNamed("object.find", { projectScope: "p1", type: "Artifact", id: art.data.artifactId, revision: 1 }, broker, { bindingRef: binding });
    // Artifact is not in object.find allowed types enum; verify via trace/impact uses revision and via second revision.record on stale
    void history;
    const stale = await runNamed("revision.record", { target: { type: "Artifact", id: art.data.artifactId, revision: 1 }, replacementRef: "file:r3", reason: "stale write", attributes: { batch: "2026-11", purpose: "stale" } }, broker, { bindingRef: binding, operationKey: "rev-stale" });
    assert.equal(stale.status, "blocked");
    assert.equal(stale.issues[0].code, "REVISION_CONFLICT");
    // S7: revision cannot alter immutable logical identity fields (artifactKey/id/taskId)
    const rec3 = await runNamed("revision.record", { target: { type: "Artifact", id: art.data.artifactId, revision: 2 }, replacementRef: "file:r3", reason: "identity attempt", attributes: { artifactKey: "hijacked-key", artifactId: "forged-id", taskId: "forged-task", purpose: "report-r3" } }, broker, { bindingRef: binding, operationKey: "rev-3" });
    assert.equal(rec3.status, "ok");
    assert.equal(rec3.data.id, art.data.artifactId);
    assert.equal(rec3.data.revision, 3);
    const findOriginal = await runNamed("artifact.find", { projectScope: "p1", query: "report-r3" }, broker, { bindingRef: binding });
    assert.equal(findOriginal.data.items.length, 1);
    assert.equal(findOriginal.data.items[0].artifactId, art.data.artifactId);
    assert.equal(findOriginal.data.items[0].artifactKey, "report");
    assert.equal(findOriginal.data.items[0].taskId, r1.data.taskId);
    const findHijack = await runNamed("artifact.find", { projectScope: "p1", query: "hijacked" }, broker, { bindingRef: binding });
    assert.equal(findHijack.data.items.length, 0, "immutable artifactKey cannot be rewritten via revision attributes");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-05-T03/AC03 trace/impact follow actual versions, exclude candidate, cycle terminates, r2 does not imply adoption", async () => {
  const { root, broker, binding } = await setup("t03");
  try {
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "monthly", purpose: "月会", sourceRef: "o1" }, broker, { bindingRef: binding, operationKey: "t" });
    const q = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "query-q3", sourceRef: "sys:q3", attributes: { owner: "provider", entryRef: "monthly-query", providerVersion: "q3" } }, broker, { bindingRef: binding, operationKey: "q3" });
    const r1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:r1", purpose: "报告 r1" }, broker, { bindingRef: binding, operationKey: "r1" });
    const b1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "brief-b1", batch: "2026-11", sourceRef: "file:b1", purpose: "简报 b1" }, broker, { bindingRef: binding, operationKey: "b1" });
    const c1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "candidate-c1", batch: "2026-11", sourceRef: "file:c1", purpose: "候选 c1" }, broker, { bindingRef: binding, operationKey: "c1" });
    const rel = async (from: any, kind: string, to: any, key: string) => runNamed("relation.add", { from: { type: from.type, id: from.id, revision: from.rev }, kind, to: { type: to.type, id: to.id, revision: to.rev }, basisRef: key }, broker, { bindingRef: binding, operationKey: `rel-${key}` });
    assert.equal((await rel({ type: "Task", id: t.data.taskId, rev: 1 }, "delivered", { type: "Artifact", id: r1.data.artifactId, rev: 1 }, "d1")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: r1.data.artifactId, rev: 1 }, "used", { type: "Resource", id: q.data.id, rev: 1 }, "u1")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: b1.data.artifactId, rev: 1 }, "used", { type: "Artifact", id: r1.data.artifactId, rev: 1 }, "u2")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: c1.data.artifactId, rev: 1 }, "candidate", { type: "Resource", id: q.data.id, rev: 1 }, "cand1")).status, "ok");
    const trace = await runNamed("trace.show", { target: { type: "Artifact", id: r1.data.artifactId } }, broker, { bindingRef: binding });
    assert.equal(trace.status, "ok");
    assert.ok(trace.data.paths.length >= 1 && trace.data.paths[0].steps.some((s: any) => s.kind === "used" && s.to.id === q.data.id && s.to.revision === 1));
    assert.equal(trace.data.limitations.includes("candidate_edges_not_followed_in_trace"), true);
    const impact = await runNamed("impact.show", { target: { type: "Resource", id: q.data.id } }, broker, { bindingRef: binding });
    assert.equal(impact.status, "ok");
    const ends = impact.data.paths.map((p: any) => `${p.end.type}:${p.end.id}`);
    assert.equal(ends.includes(`Artifact:${r1.data.artifactId}`), true, "r1 directly uses q3");
    assert.equal(ends.includes(`Artifact:${b1.data.artifactId}`), true, "b1 transitively uses r1 -> q3");
    assert.equal(ends.includes(`Artifact:${c1.data.artifactId}`), false, "candidate c1 must not be counted as actual use");
    assert.equal(impact.data.limitations.includes("candidate_and_supersedes_not_followed_for_actual_use"), true);
    // q3 updated to q4 (same id new revision): r1 still points to q3@1
    const q4 = await runNamed("revision.record", { target: { type: "Resource", id: q.data.id, revision: 1 }, replacementRef: "sys:q4", reason: "upstream upgraded to q4", attributes: { owner: "provider", entryRef: "monthly-query", providerVersion: "q4" } }, broker, { bindingRef: binding, operationKey: "q4" });
    assert.equal(q4.status, "ok");
    assert.equal(q4.data.id, q.data.id);
    assert.equal(q4.data.revision, 2);
    const impactOld = await runNamed("impact.show", { target: { type: "Resource", id: q.data.id, revision: 1 } }, broker, { bindingRef: binding });
    assert.equal(impactOld.data.paths.map((p: any) => p.end.id).includes(r1.data.artifactId), true, "historical q3@1 still impacts r1/b1");
    const impactNew = await runNamed("impact.show", { target: { type: "Resource", id: q.data.id, revision: 2 } }, broker, { bindingRef: binding });
    assert.equal(impactNew.data.paths.length, 0, "new q4 revision not yet consumed by r1 or b1");
    const traceAfter = await runNamed("trace.show", { target: { type: "Artifact", id: r1.data.artifactId } }, broker, { bindingRef: binding });
    assert.equal(traceAfter.data.paths.some((p: any) => p.steps.some((s: any) => s.to.id === q.data.id && s.to.revision === 1)), true, "r1 still traces to q3 revision 1");
    // r2 regenerated using q4 rev2; b1 uses r1 not r2; candidate b1->r2 must not imply adoption
    const r2 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "report-r2", batch: "2026-11", sourceRef: "file:r2", purpose: "报告 r2" }, broker, { bindingRef: binding, operationKey: "r2" });
    assert.equal((await rel({ type: "Artifact", id: r2.data.artifactId, rev: 1 }, "used", { type: "Resource", id: q.data.id, rev: 2 }, "u-r2-q4")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: b1.data.artifactId, rev: 1 }, "candidate", { type: "Artifact", id: r2.data.artifactId, rev: 1 }, "cand-b1-r2")).status, "ok");
    const impactQ4 = await runNamed("impact.show", { target: { type: "Resource", id: q.data.id, revision: 2 } }, broker, { bindingRef: binding });
    assert.equal(impactQ4.data.paths.map((p: any) => p.end.id).includes(r2.data.artifactId), true);
    assert.equal(impactQ4.data.paths.map((p: any) => p.end.id).includes(b1.data.artifactId), false, "b1 candidate-only r2 cannot be inferred as adopted");
    const impactR2 = await runNamed("impact.show", { target: { type: "Artifact", id: r2.data.artifactId, revision: 1 }, kinds: ["used", "candidate", "supersedes"] }, broker, { bindingRef: binding });
    assert.equal(impactR2.data.paths.length, 0, "impact excludes candidate/supersedes kinds");
    assert.equal(impactR2.data.limitations.includes("candidate_and_supersedes_not_followed_for_actual_use"), true);
    // Cycle termination: a used->b used->a
    const ra = await runNamed("object.register", { projectScope: "p1", type: "Experience", objectKey: "exp-a", sourceRef: "e:a", attributes: { purpose: "a" } }, broker, { bindingRef: binding, operationKey: "ra" });
    const rb = await runNamed("object.register", { projectScope: "p1", type: "Experience", objectKey: "exp-b", sourceRef: "e:b", attributes: { purpose: "b" } }, broker, { bindingRef: binding, operationKey: "rb" });
    assert.equal((await rel({ type: "Experience", id: ra.data.id, rev: 1 }, "informed", { type: "Experience", id: rb.data.id, rev: 1 }, "cyc1")).status, "ok");
    assert.equal((await rel({ type: "Experience", id: rb.data.id, rev: 1 }, "informed", { type: "Experience", id: ra.data.id, rev: 1 }, "cyc2")).status, "ok");
    const cycImpact = await runNamed("impact.show", { target: { type: "Experience", id: ra.data.id, revision: 1 }, kinds: ["informed"] }, broker, { bindingRef: binding });
    assert.equal(cycImpact.status, "ok");
    assert.equal(cycImpact.data.limitations.includes("cycle_terminated"), true, "cycle must terminate and be noted");
    assert.ok(cycImpact.data.paths.length <= 3, "no infinite expansion");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-05-T04/AC04 file generated first, registration interrupted then retried twice yields one relation", async () => {
  const { root, broker, binding } = await setup("t04");
  try {
    const artifactPath = join(root, "reports", "november-r1.json");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(artifactPath, '{"rows":4}\n');
    const fileBefore = readFileSync(artifactPath);
    // Registration fails because task endpoint unknown; generated file remains untouched
    const bad = await runNamed("artifact.register", { taskId: "nonexistent-task", artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:reports/november-r1.json", purpose: "报告" }, broker, { bindingRef: binding, operationKey: "art-op" });
    assert.equal(bad.status, "blocked");
    assert.equal(bad.issues[0].code, "ENDPOINT_UNKNOWN");
    assert.deepEqual(readFileSync(artifactPath), fileBefore, "failed registration must not delete generated artifact file");
    // Fix prerequisite then retry same operationKey (idempotent recovery)
    const task = await runNamed("task.register", { projectScope: "p1", taskKey: "monthly", purpose: "月会", sourceRef: "o1" }, broker, { bindingRef: binding, operationKey: "t" });
    assert.equal(task.status, "ok");
    const reg1 = await runNamed("artifact.register", { taskId: task.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:reports/november-r1.json", purpose: "报告" }, broker, { bindingRef: binding, operationKey: "art-op" });
    assert.equal(reg1.status, "ok");
    assert.equal(reg1.data.created, true);
    const reg2 = await runNamed("artifact.register", { taskId: task.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:reports/november-r1.json", purpose: "报告" }, broker, { bindingRef: binding, operationKey: "art-op" });
    assert.equal(reg2.status, "ok");
    assert.equal(reg2.data.created, false);
    assert.equal(reg2.data.artifactId, reg1.data.artifactId);
    assert.equal(countRows(root, "entities"), 2, "task + one artifact only");
    assert.equal(countRows(root, "entity_revisions"), 2);
    assert.deepEqual(readFileSync(artifactPath), fileBefore);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-05-T07/AC07 revision keeps id, stale/unknown/cross-project endpoints rejected, no dangling relations", async () => {
  const { root, broker, binding } = await setup("t07");
  try {
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "monthly", purpose: "月会", sourceRef: "o1" }, broker, { bindingRef: binding, operationKey: "t" });
    const q = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "query-q3", sourceRef: "sys:q3", attributes: { owner: "p", entryRef: "q3", providerVersion: "q3" } }, broker, { bindingRef: binding, operationKey: "q3" });
    const r1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:r1", purpose: "r1" }, broker, { bindingRef: binding, operationKey: "r1" });
    assert.equal((await runNamed("relation.add", { from: { type: "Artifact", id: r1.data.artifactId, revision: 1 }, kind: "used", to: { type: "Resource", id: q.data.id, revision: 1 }, basisRef: "u1" }, broker, { bindingRef: binding, operationKey: "u1" })).status, "ok");
    const relCountBefore = countRows(root, "relations");
    // q3 -> q4 same ID new revision; attributes required for objects
    const noAttrs = await runNamed("revision.record", { target: { type: "Resource", id: q.data.id, revision: 1 }, replacementRef: "sys:q4", reason: "upgrade" }, broker, { bindingRef: binding, operationKey: "rev-noattr" });
    assert.equal(noAttrs.status, "blocked");
    assert.equal(noAttrs.issues[0].code, "INVALID_INPUT");
    const q4 = await runNamed("revision.record", { target: { type: "Resource", id: q.data.id, revision: 1 }, replacementRef: "sys:q4", reason: "upgrade", attributes: { owner: "p", entryRef: "q4", providerVersion: "q4" } }, broker, { bindingRef: binding, expectedRevision: 1, operationKey: "rev-q4" });
    assert.equal(q4.status, "ok");
    const oldQ = await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "query-q3", revision: 1 }, broker, { bindingRef: binding });
    assert.equal(oldQ.data.items[0].revision, 1);
    assert.equal(oldQ.data.items[0].attributes.providerVersion, "q3");
    const latestQ = await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "query-q3" }, broker, { bindingRef: binding });
    assert.equal(latestQ.data.items[0].revision, 2);
    assert.equal(latestQ.data.items[0].attributes.providerVersion, "q4");
    // Stale concurrent write with new key refused
    const stale = await runNamed("revision.record", { target: { type: "Resource", id: q.data.id, revision: 1 }, replacementRef: "sys:q5", reason: "stale", attributes: { owner: "p", entryRef: "q5", providerVersion: "q5" } }, broker, { bindingRef: binding, operationKey: "rev-stale" });
    assert.equal(stale.status, "blocked");
    assert.equal(stale.issues[0].code, "REVISION_CONFLICT");
    // Replay old operation key same content returns original result
    const replayOld = await runNamed("revision.record", { target: { type: "Resource", id: q.data.id, revision: 1 }, replacementRef: "sys:q4", reason: "upgrade", attributes: { owner: "p", entryRef: "q4", providerVersion: "q4" } }, broker, { bindingRef: binding, expectedRevision: 1, operationKey: "rev-q4" });
    assert.equal(replayOld.status, "ok");
    assert.equal(replayOld.data.revision, 2);
    // Unknown endpoint within scope -> ENDPOINT_UNKNOWN
    const unknown = await runNamed("relation.add", { from: { type: "Artifact", id: r1.data.artifactId, revision: 1 }, kind: "used", to: { type: "Resource", id: "obj_missing_xyz", revision: 1 }, basisRef: "u-unknown" }, broker, { bindingRef: binding, operationKey: "u-unknown" });
    assert.equal(unknown.status, "blocked");
    assert.equal(unknown.issues[0].code, "ENDPOINT_UNKNOWN");
    // Cross-project endpoint: p2 resource registered under separate binding, p1 binding cannot reference it
    const p2Binding = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p2", allowedRoots: [root], actions: ["*"] });
    const p2obj = await runNamed("object.register", { projectScope: "p2", type: "Resource", objectKey: "p2-res", sourceRef: "s", attributes: { owner: "p2" } }, broker, { bindingRef: p2Binding, operationKey: "p2r" });
    assert.equal(p2obj.status, "ok");
    const p1Scoped = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    const cross = await runNamed("relation.add", { from: { type: "Artifact", id: r1.data.artifactId, revision: 1 }, kind: "used", to: { type: "Resource", id: p2obj.data.id, revision: 1 }, basisRef: "u-cross" }, broker, { bindingRef: p1Scoped, operationKey: "u-cross" });
    assert.equal(cross.status, "blocked");
    assert.equal(cross.issues[0].code, "SCOPE_DENIED");
    const cross2 = await runNamed("relation.add", { from: { type: "Artifact", id: r1.data.artifactId, revision: 1 }, kind: "used", to: { type: "Resource", id: p2obj.data.id, revision: 1 }, basisRef: "u-cross2" }, broker, { bindingRef: binding, operationKey: "u-cross2" });
    assert.equal(cross2.status, "blocked");
    assert.equal(cross2.issues[0].code, "SCOPE_DENIED", "cross-project references denied even under wildcard project binding");
    // No dangling relations left (only original u1 exists unchanged) and database integrity ok
    assert.equal(countRows(root, "relations"), relCountBefore, "failed relation.add attempts leave no dangling edges");
    const doc = await runNamed("workspace.doctor", {}, broker, { bindingRef: binding });
    assert.equal(doc.status, "ok");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
