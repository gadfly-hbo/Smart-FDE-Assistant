import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBroker, addPolicy, runNamed } from "../helpers/b02-harness.ts";

function tempRoot(prefix: string): string { return mkdtempSync(join(tmpdir(), `sfde-b02-${prefix}-`)); }

test("SFDE-05-T05/AC05 & T06/AC06 empty workspace to full eight-object relations, handoff prepare/inspect/restore/verify across isolated workspace, conflict and permission shrink", async () => {
  const srcRoot = tempRoot("t05src");
  const dstRoot = tempRoot("t05dst");
  try {
    const broker = makeBroker();
    const srcB = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [srcRoot], actions: ["*"], sessionId: "sess-src" });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: srcB, operationKey: "i-src" })).status, "ok");
    // Complete path from empty DB using public operations only (no pre-seeded IDs)
    const task = await runNamed("task.register", { projectScope: "p1", taskKey: "monthly-handoff", purpose: "十一月来源月会", sourceRef: "order-77" }, broker, { bindingRef: srcB, operationKey: "t" });
    const q3 = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "provider/monthly-query", sourceRef: "sys:q3", attributes: { owner: "provider-a", entryRef: "monthly-query", providerVersion: "q3", purpose: "月会来源汇总", constraints: ["aggregate-only"] } }, broker, { bindingRef: srcB, operationKey: "q3" });
    const r1 = await runNamed("artifact.register", { taskId: task.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:reports/r1.json", purpose: "十一月来源报告" }, broker, { bindingRef: srcB, operationKey: "r1" });
    const b1 = await runNamed("artifact.register", { taskId: task.data.taskId, artifactKey: "brief-b1", batch: "2026-11", sourceRef: "file:reports/b1.md", purpose: "经营简报" }, broker, { bindingRef: srcB, operationKey: "b1" });
    for (const r of [task, q3, r1, b1]) assert.equal(r.status, "ok", JSON.stringify(r.response));
    const rel = async (from: any, kind: string, to: any, key: string) => runNamed("relation.add", { from, kind, to, basisRef: `basis-${key}` }, broker, { bindingRef: srcB, operationKey: `rel-${key}` });
    assert.equal((await rel({ type: "Task", id: task.data.taskId, revision: 1 }, "delivered", { type: "Artifact", id: r1.data.artifactId, revision: 1 }, "d1")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: r1.data.artifactId, revision: 1 }, "used", { type: "Resource", id: q3.data.id, revision: 1 }, "u1")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: b1.data.artifactId, revision: 1 }, "used", { type: "Artifact", id: r1.data.artifactId, revision: 1 }, "u2")).status, "ok");
    const ver = await runNamed("object.register", { projectScope: "p1", type: "Verification", objectKey: "verify-run-01", sourceRef: "run:01", attributes: { runId: "run-01", caseId: "BATCH1", target: "report-r1", expectedRef: "exp:01", observedRef: "obs:01", verdict: "PASS" } }, broker, { bindingRef: srcB, operationKey: "ver" });
    const hand = await runNamed("object.register", { projectScope: "p1", type: "Handover", objectKey: "handoff-01", sourceRef: "hof:01", attributes: { target: "engineer-b", scope: "aggregate-only", receiverRef: "eng-b", state: "proposed", remaining: ["confirm-source-owner"], confirmationRef: null } }, broker, { bindingRef: srcB, operationKey: "hand" });
    const exp = await runNamed("object.register", { projectScope: "p1", type: "Experience", objectKey: "exp-01", sourceRef: "exp:01", attributes: { purpose: "月会来源汇总", conditions: "aggregate-only", alternative: "none", costBasis: "low", recheckWhen: "provider q4" } }, broker, { bindingRef: srcB, operationKey: "exp" });
    for (const o of [ver, hand, exp]) assert.equal(o.status, "ok");
    assert.equal((await rel({ type: "Artifact", id: r1.data.artifactId, revision: 1 }, "verified-by", { type: "Verification", id: ver.data.id, revision: 1 }, "v1")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: r1.data.artifactId, revision: 1 }, "handed-over", { type: "Handover", id: hand.data.id, revision: 1 }, "h1")).status, "ok");
    assert.equal((await rel({ type: "Artifact", id: r1.data.artifactId, revision: 1 }, "informed", { type: "Experience", id: exp.data.id, revision: 1 }, "e1")).status, "ok");
    // All 8 types recoverable via real ops; proposed handover does not change resource ownership
    const allObjects = [q3, ver, hand, exp];
    for (const o of allObjects) {
      const f = await runNamed("object.find", { projectScope: "p1", type: o.data.type, id: o.data.id }, broker, { bindingRef: srcB });
      assert.equal(f.data.items.length, 1);
    }
    const resCheck = await runNamed("object.find", { projectScope: "p1", type: "Resource", id: q3.data.id }, broker, { bindingRef: srcB });
    assert.equal(resCheck.data.items[0].attributes.owner, "provider-a", "proposed handover must not alter maintenance owner");
    const traceR1 = await runNamed("trace.show", { target: { type: "Artifact", id: r1.data.artifactId, revision: 1 } }, broker, { bindingRef: srcB });
    assert.equal(traceR1.data.paths.some((p: any) => p.steps.some((s: any) => s.kind === "used" && s.to.id === q3.data.id)), true);
    assert.equal(traceR1.data.paths.some((p: any) => p.steps.some((s: any) => s.kind === "verified-by" && s.to.id === ver.data.id)), true);
    // Revision q3 -> q4 keeps old revision
    const q4 = await runNamed("revision.record", { target: { type: "Resource", id: q3.data.id, revision: 1 }, replacementRef: "sys:q4", reason: "provider upgraded", attributes: { owner: "provider-a", entryRef: "monthly-query", providerVersion: "q4", purpose: "月会来源汇总", constraints: ["aggregate-only"] } }, broker, { bindingRef: srcB, operationKey: "q4" });
    assert.equal(q4.data.revision, 2);
    assert.equal(q4.data.id, q3.data.id);
    const impactQ3 = await runNamed("impact.show", { target: { type: "Resource", id: q3.data.id, revision: 1 } }, broker, { bindingRef: srcB });
    assert.equal(impactQ3.data.paths.map((p: any) => p.end.id).includes(b1.data.artifactId), true);
    // Permission shrink: no export action -> prepare blocked and no manifest written
    const noExport = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [srcRoot], actions: ["workspace.read", "workspace.write"] });
    const selection = { projectScope: "p1", objects: [
      { type: "Task", id: task.data.taskId, revision: 1 }, { type: "Resource", id: q3.data.id, revision: 1 },
      { type: "Artifact", id: r1.data.artifactId, revision: 1 }, { type: "Artifact", id: b1.data.artifactId, revision: 1 },
      { type: "Verification", id: ver.data.id, revision: 1 }, { type: "Handover", id: hand.data.id, revision: 1 }, { type: "Experience", id: exp.data.id, revision: 1 },
    ] };
    const deniedPrep = await runNamed("handoff.prepare", { selection, targetRef: "handoff/denied.json" }, broker, { bindingRef: noExport, operationKey: "hp-denied" });
    assert.equal(deniedPrep.status, "blocked");
    assert.equal(deniedPrep.issues[0].code, "SCOPE_DENIED");
    assert.equal(existsSync(join(srcRoot, "handoff", "denied.json")), false, "unauthorized export must not generate manifest file");
    // Prepare manifest
    const prep = await runNamed("handoff.prepare", { selection, targetRef: "handoff/manifest-01.json" }, broker, { bindingRef: srcB, operationKey: "hp-1" });
    assert.equal(prep.status, "ok", JSON.stringify(prep.response));
    assert.equal(prep.data.unresolved.length, 0);
    assert.equal(prep.data.items.length, 7);
    const manifestText = readFileSync(join(srcRoot, "handoff/manifest-01.json"), "utf8");
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.format, "sfde-handoff");
    assert.equal(manifestText.includes(srcRoot), false, "manifest must not carry absolute path");
    assert.equal(manifestText.includes("/Users/"), false);
    assert.equal(manifest.exclusions.includes("credentials"), true);
    // Simulate cross-environment transport: manually copy ONLY manifest file to isolated target root (no auto transfer)
    mkdirSync(join(dstRoot, "incoming"), { recursive: true });
    copyFileSync(join(srcRoot, "handoff/manifest-01.json"), join(dstRoot, "incoming/manifest-01.json"));
    writeFileSync(join(dstRoot, "incoming/mapping-new.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
    const dstB = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [dstRoot], actions: ["*"], sessionId: "sess-dst-new", bindingRef: undefined });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: dstB, operationKey: "i-dst" })).status, "ok");
    // New session inspect previews content without conflicts
    const insp = await runNamed("handoff.inspect", { manifestRef: "incoming/manifest-01.json" }, broker, { bindingRef: dstB });
    assert.equal(insp.status, "ok");
    assert.equal(insp.data.items.length, 7);
    assert.equal(insp.data.conflicts.length, 0);
    // Restore under target binding: new local IDs, relations rebuilt
    const restore1 = await runNamed("handoff.restore", { manifestRef: "incoming/manifest-01.json", mappingRef: "incoming/mapping-new.json" }, broker, { bindingRef: dstB, operationKey: "hr-1" });
    assert.equal(restore1.status, "ok", JSON.stringify(restore1.response));
    assert.equal(restore1.data.items.every((i: any) => i.created === true && i.localId !== i.sourceId), true, "new local IDs issued, not pre-seeded source IDs");
    assert.ok(restore1.data.relationsCreated >= 6);
    // Restore replay same operationKey -> created=false; new operationKey duplicate -> no duplicates
    const replay = await runNamed("handoff.restore", { manifestRef: "incoming/manifest-01.json", mappingRef: "incoming/mapping-new.json" }, broker, { bindingRef: dstB, operationKey: "hr-1" });
    assert.equal(replay.status, "ok");
    assert.equal(replay.data.items.every((i: any) => i.created === false), true);
    const dup = await runNamed("handoff.restore", { manifestRef: "incoming/manifest-01.json", mappingRef: "incoming/mapping-new.json" }, broker, { bindingRef: dstB, operationKey: "hr-2" });
    assert.equal(dup.status, "ok");
    assert.equal(dup.data.items.every((i: any) => i.created === false), true);
    const verify = await runNamed("handoff.verify", { manifestRef: "incoming/manifest-01.json", mappingRef: "incoming/mapping-new.json" }, broker, { bindingRef: dstB });
    // R04: cross-env records/relations all restored, but originals were not transported (external refs unverified / local files absent) -> partial, never full ok.
    assert.equal(verify.status, "partial", JSON.stringify(verify.response));
    assert.equal(verify.data.checks.every((c: any) => c.layers.record === "matched"), true);
    assert.ok(verify.data.unresolved.length > 0, "unverified/missing originals explicitly listed");
    // New session finds original task by purpose query and traces to restored query resource
    const findTask = await runNamed("task.find", { projectScope: "p1", query: "月会" }, broker, { bindingRef: dstB });
    assert.equal(findTask.data.items.length, 1);
    assert.equal(findTask.data.items[0].taskKey, "monthly-handoff");
    const restoreRead = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [dstRoot], actions: ["workspace.read"] });
    const deniedRestore = await runNamed("handoff.restore", { manifestRef: "incoming/manifest-01.json", mappingRef: "incoming/mapping-new.json" }, broker, { bindingRef: restoreRead, operationKey: "hr-deny" });
    assert.equal(deniedRestore.status, "blocked");
    assert.equal(deniedRestore.issues[0].code, "SCOPE_DENIED");
    // Conflict: pre-existing same logicalKey with differing content must not be overwritten
    const conflictRoot = tempRoot("t05c");
    const cB = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [conflictRoot], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: cB, operationKey: "ic" })).status, "ok");
    const existing = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "provider/monthly-query", sourceRef: "other:sys", attributes: { owner: "other-local-owner", entryRef: "different" } }, broker, { bindingRef: cB, operationKey: "ce" });
    assert.equal(existing.status, "ok");
    mkdirSync(join(conflictRoot, "incoming"), { recursive: true });
    copyFileSync(join(srcRoot, "handoff/manifest-01.json"), join(conflictRoot, "incoming/manifest.json"));
    writeFileSync(join(conflictRoot, "incoming/mapping.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
    const cInsp = await runNamed("handoff.inspect", { manifestRef: "incoming/manifest.json" }, broker, { bindingRef: cB });
    assert.equal(cInsp.data.conflicts.length, 1);
    assert.equal(cInsp.data.conflicts[0].entityKey, "provider/monthly-query");
    const cRestore = await runNamed("handoff.restore", { manifestRef: "incoming/manifest.json", mappingRef: "incoming/mapping.json" }, broker, { bindingRef: cB, operationKey: "cr" });
    assert.equal(cRestore.status, "partial");
    assert.equal(cRestore.issues.some((i: any) => i.code === "REVISION_CONFLICT"), true);
    assert.equal(cRestore.data.conflicts.length, 1);
    const kept = await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "provider/monthly-query" }, broker, { bindingRef: cB });
    assert.equal(kept.data.items[0].attributes.owner, "other-local-owner", "conflict must keep original target confirmation, no silent overwrite");
    rmSync(conflictRoot, { recursive: true, force: true });
    // Verify against a manifest not yet restored reports missing/unresolved (partial/blocked with REFERENCE_MISSING)
    const emptyRoot = tempRoot("t05v");
    const vB = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [emptyRoot], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: vB, operationKey: "iv" })).status, "ok");
    mkdirSync(join(emptyRoot, "incoming"), { recursive: true });
    copyFileSync(join(srcRoot, "handoff/manifest-01.json"), join(emptyRoot, "incoming/manifest.json"));
    writeFileSync(join(emptyRoot, "incoming/mapping.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
    const vMiss = await runNamed("handoff.verify", { manifestRef: "incoming/manifest.json", mappingRef: "incoming/mapping.json" }, broker, { bindingRef: vB });
    assert.equal(vMiss.status, "blocked");
    assert.equal(vMiss.issues[0].code, "REFERENCE_MISSING");
    rmSync(emptyRoot, { recursive: true, force: true });
  } finally { rmSync(srcRoot, { recursive: true, force: true }); rmSync(dstRoot, { recursive: true, force: true }); }
});
