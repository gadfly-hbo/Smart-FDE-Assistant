import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBroker, addPolicy, runNamed } from "../helpers/b02-harness.ts";

function tempRoot(prefix: string): string { return mkdtempSync(join(tmpdir(), `sfde-afix34-${prefix}-`)); }

async function makePair(p: string) {
  const src = tempRoot(`${p}-src`), dst = tempRoot(`${p}-dst`);
  const broker = makeBroker();
  const bs = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [src], actions: ["*"] });
  const bd = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [dst], actions: ["*"] });
  await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bs, operationKey: "is" });
  await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bd, operationKey: "id" });
  return { src, dst, broker, bs, bd, cleanup() { rmSync(src, { recursive: true, force: true }); rmSync(dst, { recursive: true, force: true }); } };
}

async function transferManifest(env: any, manifestRel: string, sub: string) {
  const { src, dst, broker, bd } = env;
  mkdirSync(join(dst, sub), { recursive: true });
  copyFileSync(join(src, manifestRel), join(dst, sub, "manifest.json"));
  writeFileSync(join(dst, sub, "map.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
  return { manifestRef: `${sub}/manifest.json`, mappingRef: `${sub}/map.json` };
}

test("R03-T01/T02 任务与报告恢复到新库：报告关联新 taskId，新操作键重放登记幂等且真不同内容仍冲突", async () => {
  const env = await makePair("r03t12");
  try {
    const { broker, bs, bd } = env;
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "tk-r03", purpose: "月度分析", sourceRef: "order-1" }, broker, { bindingRef: bs, operationKey: "t1" });
    const a = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:reports/r1.json", purpose: "报告" }, broker, { bindingRef: bs, operationKey: "a1" });
    await runNamed("relation.add", { from: { type: "Task", id: t.data.taskId, revision: 1 }, kind: "delivered", to: { type: "Artifact", id: a.data.artifactId, revision: 1 }, basisRef: "deliver-1" }, broker, { bindingRef: bs, operationKey: "rel1" });
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }, { type: "Artifact", id: a.data.artifactId, revision: 1 }] }, targetRef: "h/m.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const refs = await transferManifest(env, "h/m.json", "in");
    const rest = await runNamed("handoff.restore", refs, broker, { bindingRef: bd, operationKey: "hr" });
    assert.equal(rest.status, "ok", JSON.stringify(rest.response));
    const localTask = (await runNamed("task.find", { projectScope: "p1", query: "tk-r03" }, broker, { bindingRef: bd })).data.items[0];
    assert.notEqual(localTask.taskId, t.data.taskId);
    const localArts = (await runNamed("artifact.find", { projectScope: "p1", query: "report-r1" }, broker, { bindingRef: bd })).data.items;
    assert.equal(localArts.length, 1);
    assert.equal(localArts[0].taskId, localTask.taskId, "restored Artifact payload taskId remapped to target task local id");
    // R03-T02: replay artifact.register using target taskId + new operationKey
    const replay = await runNamed("artifact.register", { taskId: localTask.taskId, artifactKey: "report-r1", batch: "2026-11", sourceRef: "file:reports/r1.json", purpose: "报告" }, broker, { bindingRef: bd, operationKey: "a-replay-new-key" });
    assert.equal(replay.status, "ok", JSON.stringify(replay.response));
    assert.equal(replay.data.created, false);
    assert.equal(replay.data.artifactId, localArts[0].artifactId);
    assert.equal((await runNamed("artifact.find", { projectScope: "p1", query: "report-r1" }, broker, { bindingRef: bd })).data.items.length, 1);
    // Genuinely different content still conflicts
    const diffConflict = await runNamed("artifact.register", { taskId: localTask.taskId, artifactKey: "report-r1", batch: "2026-12", sourceRef: "file:reports/r1.json", purpose: "报告" }, broker, { bindingRef: bd, operationKey: "a-diff" });
    assert.equal(diffConflict.status, "blocked");
    assert.equal(diffConflict.issues[0].code, "REVISION_CONFLICT");
  } finally { env.cleanup(); }
});

test("R03-T03/T04/T08 历史修订 q3/q4、r1/b1/r2 关系映射正确，恢复后可继续修订与追溯", async () => {
  const env = await makePair("r03rev");
  try {
    const { broker, bs, bd } = env;
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "tk-rev", purpose: "p", sourceRef: "s" }, broker, { bindingRef: bs, operationKey: "t" });
    const q = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "query-q", sourceRef: "sys:q", attributes: { owner: "prov", entryRef: "monthly", providerVersion: "q3" } }, broker, { bindingRef: bs, operationKey: "q1" });
    const q4 = await runNamed("revision.record", { target: { type: "Resource", id: q.data.id, revision: 1 }, replacementRef: "sys:q4", reason: "upgrade", attributes: { owner: "prov", entryRef: "monthly", providerVersion: "q4" } }, broker, { bindingRef: bs, operationKey: "q2" });
    assert.equal(q4.data.revision, 2);
    const r1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "report-r1", batch: "b1", sourceRef: "file:r1", purpose: "r1" }, broker, { bindingRef: bs, operationKey: "r1" });
    const r2 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "report-r2", batch: "b2", sourceRef: "file:r2", purpose: "r2" }, broker, { bindingRef: bs, operationKey: "r2" });
    const b1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "brief-b1", batch: "b1", sourceRef: "file:b1", purpose: "b1" }, broker, { bindingRef: bs, operationKey: "b1" });
    const rel = (from: any, kind: string, to: any, k: string) => runNamed("relation.add", { from, kind, to, basisRef: k }, broker, { bindingRef: bs, operationKey: k });
    await rel({ type: "Artifact", id: r1.data.artifactId, revision: 1 }, "used", { type: "Resource", id: q.data.id, revision: 1 }, "u-r1-q3");
    await rel({ type: "Artifact", id: b1.data.artifactId, revision: 1 }, "used", { type: "Artifact", id: r1.data.artifactId, revision: 1 }, "u-b1-r1");
    await rel({ type: "Artifact", id: r2.data.artifactId, revision: 1 }, "used", { type: "Resource", id: q.data.id, revision: 2 }, "u-r2-q4");
    // Select current q (rev2), r1, r2, b1; prepare should bring referenced q@1 revision needed by relation
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }, { type: "Resource", id: q.data.id, revision: 2 }, { type: "Artifact", id: r1.data.artifactId, revision: 1 }, { type: "Artifact", id: r2.data.artifactId, revision: 1 }, { type: "Artifact", id: b1.data.artifactId, revision: 1 }] }, targetRef: "h/m.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const manifest = JSON.parse(readFileSync(join(env.src, "h/m.json"), "utf8"));
    const qRevs = manifest.items.filter((i: any) => i.type === "Resource" && i.entityKey === "query-q").map((i: any) => i.revision).sort();
    assert.deepEqual(qRevs, [1, 2], "referenced historical revision q@1 included alongside selected q@2");
    const refs = await transferManifest(env, "h/m.json", "in");
    const rest = await runNamed("handoff.restore", refs, broker, { bindingRef: bd, operationKey: "hr" });
    assert.equal(rest.status, "ok", JSON.stringify(rest.response));
    const localQ = (await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "query-q" }, broker, { bindingRef: bd })).data.items[0];
    assert.equal(localQ.currentRevision, 2);
    const qLocalRev1 = (await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "query-q", revision: 1 }, broker, { bindingRef: bd })).data.items[0];
    assert.equal(qLocalRev1.attributes.providerVersion, "q3");
    assert.equal(localQ.attributes.providerVersion, "q4");
    const impQ3 = await runNamed("impact.show", { target: { type: "Resource", id: localQ.id, revision: 1 } }, broker, { bindingRef: bd });
    const q3Ends = impQ3.data.paths.map((p: any) => p.end.entityKey ?? p.end.id);
    // Match by object key via object.find local ids of r1, r2, b1
    const findArt = async (q: string) => (await runNamed("artifact.find", { projectScope: "p1", query: q }, broker, { bindingRef: bd })).data.items[0];
    const lr1 = await findArt("report-r1"), lr2 = await findArt("report-r2"), lb1 = await findArt("brief-b1");
    const endIds = impQ3.data.paths.map((p: any) => p.end.id);
    assert.ok(endIds.includes(lr1.artifactId), "q3 impacts r1");
    assert.ok(endIds.includes(lb1.artifactId), "q3 transitively impacts b1");
    assert.equal(endIds.includes(lr2.artifactId), false, "q3 does not impact r2 which used q4");
    const impQ4 = await runNamed("impact.show", { target: { type: "Resource", id: localQ.id, revision: 2 } }, broker, { bindingRef: bd });
    const end4 = impQ4.data.paths.map((p: any) => p.end.id);
    assert.ok(end4.includes(lr2.artifactId) && !end4.includes(lr1.artifactId), "q4 impacts r2 only");
    assert.ok(!end4.includes(lb1.artifactId), "b1 does not automatically switch to r2 when r2/q4 appear");
    const traceB1 = await runNamed("trace.show", { target: { type: "Artifact", id: lb1.artifactId, revision: 1 } }, broker, { bindingRef: bd });
    assert.ok(traceB1.data.paths.some((p: any) => p.steps.some((st: any) => st.to.id === lr1.artifactId)), "b1 still traces to actual r1");
    void q3Ends;
    // R03-T08: continue revision on restored q -> local rev3, new relation traceable
    const q5 = await runNamed("revision.record", { target: { type: "Resource", id: localQ.id, revision: 2 }, replacementRef: "sys:q5", reason: "continue after handoff", attributes: { owner: "prov", entryRef: "monthly", providerVersion: "q5" } }, broker, { bindingRef: bd, operationKey: "q5-local" });
    assert.equal(q5.status, "ok");
    assert.equal(q5.data.revision, 3);
    const relNew = await runNamed("relation.add", { from: { type: "Artifact", id: lr1.artifactId, revision: 1 }, kind: "candidate", to: { type: "Resource", id: localQ.id, revision: 3 }, basisRef: "cand-after-restore" }, broker, { bindingRef: bd, operationKey: "rel-after" });
    assert.equal(relNew.status, "ok");
    assert.equal((await runNamed("trace.show", { target: { type: "Artifact", id: lr1.artifactId, revision: 1 } }, broker, { bindingRef: bd })).status, "ok");
  } finally { env.cleanup(); }
});

test("R03-T05 同名不同来源对象不自动覆盖；普通字符串与结构化引用严格区分；T06 重复导入不重复", async () => {
  const env = await makePair("r03t56");
  try {
    const { broker, bs, bd } = env;
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "same-key-task", purpose: "SRC_PURPOSE", sourceRef: "s" }, broker, { bindingRef: bs, operationKey: "t" });
    const v = await runNamed("object.register", { projectScope: "p1", type: "Verification", objectKey: "ver-1", sourceRef: "run:1", attributes: { runId: "r1", caseId: "c1", target: { type: "Task", id: t.data.taskId }, expectedRef: "e", observedRef: "o", verdict: "PASS", expectedRef: t.data.taskId } }, broker, { bindingRef: bs, operationKey: "v" });
    void v;
    // Pre-existing same taskKey in dst with different purpose
    const preT = await runNamed("task.register", { projectScope: "p1", taskKey: "same-key-task", purpose: "DST_OWN_PURPOSE", sourceRef: "s-dst" }, broker, { bindingRef: bd, operationKey: "pt" });
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }] }, targetRef: "h/conf.json" }, broker, { bindingRef: bs, operationKey: "hp1" });
    assert.equal(prep.status, "ok");
    let refs = await transferManifest(env, "h/conf.json", "in1");
    const rest1 = await runNamed("handoff.restore", refs, broker, { bindingRef: bd, operationKey: "hr1" });
    assert.ok(rest1.status === "partial" || rest1.status === "blocked");
    assert.ok(rest1.data.conflicts.length >= 1 && rest1.data.unresolved.length >= 1);
    const kept = (await runNamed("task.find", { projectScope: "p1", query: "same-key-task" }, broker, { bindingRef: bd })).data.items;
    assert.equal(kept.length, 1);
    assert.equal(kept[0].purpose, "DST_OWN_PURPOSE", "existing target confirmation not overwritten");
    assert.equal(kept[0].taskId, preT.data.taskId);

    // Separate clean dst for structured ref mapping & duplicate import check
    const dst2 = tempRoot("r03dst2");
    try {
      const bd2 = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [dst2], actions: ["*"] });
      await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bd2, operationKey: "i" });
      const prep2 = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }, { type: "Verification", id: v.data.id, revision: 1 }] }, targetRef: "h/full.json" }, broker, { bindingRef: bs, operationKey: "hp2" });
      assert.equal(prep2.status, "ok");
      mkdirSync(join(dst2, "in"), { recursive: true });
      copyFileSync(join(env.src, "h/full.json"), join(dst2, "in/m.json"));
      writeFileSync(join(dst2, "in/map.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
      const rA = await runNamed("handoff.restore", { manifestRef: "in/m.json", mappingRef: "in/map.json" }, broker, { bindingRef: bd2, operationKey: "ha" });
      assert.equal(rA.status, "ok", JSON.stringify(rA.response));
      const rB = await runNamed("handoff.restore", { manifestRef: "in/m.json", mappingRef: "in/map.json" }, broker, { bindingRef: bd2, operationKey: "hb" });
      assert.equal(rB.status, "ok");
      assert.equal(rB.data.items.every((i: any) => i.created === false), true);
      assert.equal(rB.data.relationsCreated, 0);
      const localTask2 = (await runNamed("task.find", { projectScope: "p1", query: "same-key-task" }, broker, { bindingRef: bd2 })).data.items[0];
      const localV = (await runNamed("object.find", { projectScope: "p1", type: "Verification", objectKey: "ver-1" }, broker, { bindingRef: bd2 })).data.items[0];
      assert.equal(localV.attributes.target.type, "Task");
      assert.equal(localV.attributes.target.id, localTask2.taskId, "structured local target ref remapped to local task id");
      assert.equal(localV.attributes.expectedRef, t.data.taskId, "plain string identical to source id is NOT rewritten");
    } finally { rmSync(dst2, { recursive: true, force: true }); }
  } finally { env.cleanup(); }
});

test("R03-T07 部分对象无法恢复时明确列出 unresolved 且不产生悬空关系", async () => {
  const env = await makePair("r03t7");
  try {
    const { broker, bs, bd } = env;
    const t1 = await runNamed("task.register", { projectScope: "p1", taskKey: "t-included", purpose: "p", sourceRef: "s1" }, broker, { bindingRef: bs, operationKey: "t1" });
    const t2 = await runNamed("task.register", { projectScope: "p1", taskKey: "t-omitted", purpose: "p2", sourceRef: "s2" }, broker, { bindingRef: bs, operationKey: "t2" });
    const aOrphan = await runNamed("artifact.register", { taskId: t2.data.taskId, artifactKey: "art-orphan-task", batch: "b", sourceRef: "f1", purpose: "p" }, broker, { bindingRef: bs, operationKey: "ao" });
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t1.data.taskId, revision: 1 }, { type: "Artifact", id: aOrphan.data.artifactId, revision: 1 }, { type: "Task", id: "missing-endpoint-id", revision: 1 }] }, targetRef: "h/part.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    assert.equal(prep.status, "partial");
    const refs = await transferManifest(env, "h/part.json", "in");
    const rest = await runNamed("handoff.restore", refs, broker, { bindingRef: bd, operationKey: "hr" });
    assert.equal(rest.status, "partial", JSON.stringify(rest.response));
    assert.equal(rest.data.unresolved.length >= 1, true);
    const orphanLocal = await runNamed("artifact.find", { projectScope: "p1", query: "art-orphan-task" }, broker, { bindingRef: bd });
    assert.equal(orphanLocal.data.items.length, 0, "unmapped-task artifact not written with dangling/source taskId");
    assert.equal((await runNamed("task.find", { projectScope: "p1", query: "t-included" }, broker, { bindingRef: bd })).data.items.length, 1);
    assert.equal(rest.data.relationsCreated, 0, "no dangling relations created");
  } finally { env.cleanup(); }
});

test("R04-T01～T04/T08 原件验证分层：存在/缺失/不可访问/版本变化/外部待核严格区分", async () => {
  const env = await makePair("r04layers");
  try {
    const { src, dst, broker, bs, bd } = env;
    mkdirSync(join(src, "originals"), { recursive: true });
    const contentV1 = JSON.stringify({ ok: true, value: 42 });
    writeFileSync(join(src, "originals/present.json"), contentV1);
    writeFileSync(join(src, "originals/versioned.json"), contentV1);
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "r04-t", purpose: "p", sourceRef: "file:originals/present.json" }, broker, { bindingRef: bs, operationKey: "t" });
    const mkArt = async (key: string, ref: string) => (await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: key, batch: "b", sourceRef: ref, purpose: key }, broker, { bindingRef: bs, operationKey: `op-${key}` })).data.artifactId;
    const aPresent = await mkArt("a-present", "file:originals/present.json");
    const aMissing = await mkArt("a-missing", "file:originals/not-in-dst.json");
    const aVersion = await mkArt("a-version", "file:originals/versioned.json");
    const aExt = await mkArt("a-ext", "sys:external-query-v9");
    const objs = [{ type: "Task", id: t.data.taskId, revision: 1 }, { type: "Artifact", id: aPresent, revision: 1 }, { type: "Artifact", id: aMissing, revision: 1 }, { type: "Artifact", id: aVersion, revision: 1 }, { type: "Artifact", id: aExt, revision: 1 }];
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: objs }, targetRef: "h/m.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const refs = await transferManifest(env, "h/m.json", "in");
    await runNamed("handoff.restore", refs, broker, { bindingRef: bd, operationKey: "hr" });
    // Put identical original for present + versioned in dst; versioned then changes later
    mkdirSync(join(dst, "originals"), { recursive: true });
    writeFileSync(join(dst, "originals/present.json"), contentV1);
    writeFileSync(join(dst, "originals/versioned.json"), contentV1);
    writeFileSync(join(dst, "originals/inaccessible.json"), "secret");
    // Create a second manifest focused on one missing-original item that later becomes present
    const prepOne = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Artifact", id: aMissing, revision: 1 }] }, targetRef: "h/missing.json" }, broker, { bindingRef: bs, operationKey: "hp-m" });
    assert.equal(prepOne.status, "ok");
    const mOnly = await runNamed("handoff.verify", refs, broker, { bindingRef: bd });
    assert.notEqual(mOnly.status, "ok");
    assert.equal(mOnly.data.conflicts.length, 0);
    const byId = Object.fromEntries(mOnly.data.checks.map((c: any) => [c.id, c]));
    assert.equal(byId[aPresent].layers.record, "matched");
    assert.equal(byId[aPresent].layers.original, "found_verified");
    assert.equal(byId[aPresent].state, "matched");
    assert.equal(byId[aMissing].layers.record, "matched", "missing original still keeps restored record verified");
    assert.notEqual(byId[aMissing].state, "matched", "missing original must prevent full success");
    assert.equal(byId[aExt].layers.original, "record_restored_original_unverified", "external original kept pending");
    assert.equal(byId[aExt].originalState, "unverified_external_ref", "external pending not misreported missing");
    assert.ok(mOnly.data.limitations.some((l: string) => /business|反例/i.test(l)), "business recheck non-execution stated");
    assert.equal(aVersion.length > 0, true);

    // Version change case: modify target versioned file
    writeFileSync(join(dst, "originals/versioned.json"), contentV1 + "\nchanged");
    const vChanged = await runNamed("handoff.verify", refs, broker, { bindingRef: bd });
    const vItem = vChanged.data.checks.find((c: any) => c.id === aVersion);
    assert.equal(vItem.layers.version, "changed");
    assert.notEqual(vChanged.status, "ok");
    assert.ok(vChanged.issues.some((i: any) => i.code === "VERSION_CHANGED"));

    // Permission denied case (chmod 000, restore in finally)
    mkdirSync(join(src, "originals"), { recursive: true });
    writeFileSync(join(src, "originals/locked.json"), contentV1);
    const aLocked = await mkArt("a-locked", "file:originals/locked.json");
    const prepLock = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Artifact", id: aLocked, revision: 1 }] }, targetRef: "h/locked.json" }, broker, { bindingRef: bs, operationKey: "hp-l" });
    mkdirSync(join(dst, "l-in"), { recursive: true });
    copyFileSync(join(src, "h/locked.json"), join(dst, "l-in/m.json"));
    writeFileSync(join(dst, "l-in/map.json"), JSON.stringify({ format: "sfde-handoff-mapping", formatVersion: 1, mappings: {} }));
    const lockedRefs = { manifestRef: "l-in/m.json", mappingRef: "l-in/map.json" };
    await runNamed("handoff.restore", lockedRefs, broker, { bindingRef: bd, operationKey: "hr-l" });
    writeFileSync(join(dst, "originals/locked.json"), contentV1);
    chmodSync(join(dst, "originals/locked.json"), 0o000);
    try {
      const vLocked = await runNamed("handoff.verify", lockedRefs, broker, { bindingRef: bd });
      const lItem = vLocked.data.checks.find((c: any) => c.id === aLocked);
      assert.notEqual(vLocked.status, "ok");
      assert.equal(lItem.layers.original, "not_accessible", JSON.stringify(lItem));
      assert.notEqual(lItem.layers.original, "missing");
    } finally { chmodSync(join(dst, "originals/locked.json"), 0o644); }
  } finally { env.cleanup(); }
});

test("FIX-C05 部分完成与安全恢复：原件缺失保留记录与待核标记，补充原件后复验通过", async () => {
  const env = await makePair("fixc05");
  try {
    const { src, dst, broker, bs, bd } = env;
    mkdirSync(join(src, "evidence"), { recursive: true });
    const bytes = "original-evidence-bytes-123";
    writeFileSync(join(src, "evidence/orig.json"), bytes);
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "fc5-t", purpose: "p", sourceRef: "file:evidence/orig.json" }, broker, { bindingRef: bs, operationKey: "t" });
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }] }, targetRef: "h/m.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    const refs = await transferManifest(env, "h/m.json", "in");
    assert.equal((await runNamed("handoff.restore", refs, broker, { bindingRef: bd, operationKey: "hr" })).status, "ok");
    const v1 = await runNamed("handoff.verify", refs, broker, { bindingRef: bd });
    assert.equal(v1.status, "partial");
    assert.equal(v1.data.checks[0].layers.record, "matched");
    assert.equal(v1.data.checks[0].layers.original, "missing");
    // Supply authorized original in target
    mkdirSync(join(dst, "evidence"), { recursive: true });
    writeFileSync(join(dst, "evidence/orig.json"), bytes);
    const v2 = await runNamed("handoff.verify", refs, broker, { bindingRef: bd });
    assert.equal(v2.status, "ok", JSON.stringify(v2.response));
    assert.equal(v2.data.checks[0].layers.original, "found_verified");
    assert.equal((await runNamed("task.find", { projectScope: "p1", query: "fc5-t" }, broker, { bindingRef: bd })).data.items.length, 1);
  } finally { env.cleanup(); }
});

test("R04-T05/T06/T07 最小化导出与外部清单一致性检查（四操作统一）", async () => {
  const env = await makePair("r04min");
  try {
    const { src, dst, broker, bs, bd } = env;
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "abs-task", purpose: "p", sourceRef: "/example-only/team/monthly.json" }, broker, { bindingRef: bs, operationKey: "t1" });
    const t2 = await runNamed("task.register", { projectScope: "p1", taskKey: "sec-task", purpose: "p", sourceRef: "/Users/synthetic-user/private/team.json" }, broker, { bindingRef: bs, operationKey: "t2" });
    const r = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "res-sec", sourceRef: "sys:r", attributes: { owner: "provider-a", entryRef: "e1", providerVersion: "v1", purpose: "Bearer SYNTHETIC_SECRET_TOKEN_ABC123", constraints: [{ note: "/Users/private/path", password: "SYNTHETIC_PASS_999" }], extraInternalNote: "SYNTHETIC_HIDDEN_EXTRA_777" } }, broker, { bindingRef: bs, operationKey: "r1" });
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }, { type: "Task", id: t2.data.taskId, revision: 1 }, { type: "Resource", id: r.data.id, revision: 1 }] }, targetRef: "h/min.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const text = readFileSync(join(src, "h/min.json"), "utf8");
    for (const bad of ["/example-only/team/monthly.json", "/Users/", "SYNTHETIC_SECRET_TOKEN_ABC123", "SYNTHETIC_PASS_999", "SYNTHETIC_HIDDEN_EXTRA_777", "extraInternalNote"]) {
      assert.equal(text.includes(bad), false, `exported manifest must not contain ${bad}`);
    }
    assert.ok(text.includes("provider-a"), "safe business fields preserved");

    // External tampered manifest rejected consistently by inspect, restore, verify
    const refs = await transferManifest(env, "h/min.json", "in");
    const tampered = JSON.parse(readFileSync(join(src, "h/min.json"), "utf8"));
    tampered.items[0].payload.purpose = "tampered-without-digest-update";
    writeFileSync(join(dst, "in/tampered.json"), JSON.stringify(tampered));
    for (const [op, extra] of [["handoff.inspect", {}], ["handoff.restore", { operationKey: "rt" }], ["handoff.verify", {}]] as const) {
      const res = await runNamed(op, op === "handoff.inspect" ? { manifestRef: "in/tampered.json" } : { manifestRef: "in/tampered.json", mappingRef: refs.mappingRef }, broker, { bindingRef: bd, ...(extra as any) });
      assert.equal(res.status, "blocked", `${op} must block tampered manifest: ${JSON.stringify(res.response)}`);
      assert.equal(res.issues[0].code, "INVALID_INPUT");
    }
    // Manifest containing absolute path (hand-authored external) also blocked on all four? inspect/restore/verify
    const withAbs = JSON.parse(readFileSync(join(src, "h/min.json"), "utf8"));
    withAbs.items[0].sourceRef = "/example-only/other/abs.json";
    writeFileSync(join(dst, "in/abs.json"), JSON.stringify(withAbs));
    const ra = await runNamed("handoff.restore", { manifestRef: "in/abs.json", mappingRef: refs.mappingRef }, broker, { bindingRef: bd, operationKey: "rabs" });
    assert.equal(ra.status, "blocked");
    const trav = await runNamed("handoff.inspect", { manifestRef: "../../outside.json" }, broker, { bindingRef: bd });
    assert.equal(trav.status, "blocked");
  } finally { env.cleanup(); }
});

test("FIX-C03 完整工程跨环境接管：多修订/关系恢复、原件核验、重放登记、新修订与影响追踪", async () => {
  const env = await makePair("fixc03");
  try {
    const { src, dst, broker, bs, bd } = env;
    mkdirSync(join(src, "ev"), { recursive: true });
    for (const [f, c] of [["order.json", "{order:1}"], ["r1.json", "{r:1}"], ["b1.md", "# b1"], ["r2.json", "{r:2}"]]) writeFileSync(join(src, "ev", f), c);
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "fc3-t", purpose: "月会", sourceRef: "file:ev/order.json" }, broker, { bindingRef: bs, operationKey: "t" });
    const q = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "fc3-q", sourceRef: "file:ev/order.json", attributes: { owner: "prov", entryRef: "q", providerVersion: "q3" } }, broker, { bindingRef: bs, operationKey: "q" });
    const r1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "fc3-r1", batch: "11", sourceRef: "file:ev/r1.json", purpose: "r1" }, broker, { bindingRef: bs, operationKey: "r1" });
    const b1 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "fc3-b1", batch: "11", sourceRef: "file:ev/b1.md", purpose: "b1" }, broker, { bindingRef: bs, operationKey: "b1" });
    const r2 = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "fc3-r2", batch: "11b", sourceRef: "file:ev/r2.json", purpose: "r2" }, broker, { bindingRef: bs, operationKey: "r2" });
    const rel = (from: any, kind: string, to: any, k: string) => runNamed("relation.add", { from, kind, to, basisRef: k }, broker, { bindingRef: bs, operationKey: k });
    await rel({ type: "Task", id: t.data.taskId, revision: 1 }, "delivered", { type: "Artifact", id: r1.data.artifactId, revision: 1 }, "d1");
    await rel({ type: "Artifact", id: r1.data.artifactId, revision: 1 }, "used", { type: "Resource", id: q.data.id, revision: 1 }, "u1");
    await rel({ type: "Artifact", id: b1.data.artifactId, revision: 1 }, "used", { type: "Artifact", id: r1.data.artifactId, revision: 1 }, "u2");
    const q4 = await runNamed("revision.record", { target: { type: "Resource", id: q.data.id, revision: 1 }, replacementRef: "sys:q4", reason: "q4", attributes: { owner: "prov", entryRef: "q", providerVersion: "q4" } }, broker, { bindingRef: bs, operationKey: "q4" });
    await rel({ type: "Artifact", id: r2.data.artifactId, revision: 1 }, "used", { type: "Resource", id: q.data.id, revision: 2 }, "u3");
    await rel({ type: "Artifact", id: r2.data.artifactId, revision: 1 }, "supersedes", { type: "Artifact", id: r1.data.artifactId, revision: 1 }, "s1");
    void q4;
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [
      { type: "Task", id: t.data.taskId, revision: 1 }, { type: "Resource", id: q.data.id, revision: 1 }, { type: "Resource", id: q.data.id, revision: 2 },
      { type: "Artifact", id: r1.data.artifactId, revision: 1 }, { type: "Artifact", id: b1.data.artifactId, revision: 1 }, { type: "Artifact", id: r2.data.artifactId, revision: 1 },
    ] }, targetRef: "h/m.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const refs = await transferManifest(env, "h/m.json", "in");
    // Provide identical original files in target environment (authorized copies)
    for (const f of ["order.json", "r1.json", "b1.md", "r2.json"]) {
      mkdirSync(join(dst, "ev"), { recursive: true });
      copyFileSync(join(src, "ev", f), join(dst, "ev", f));
    }
    assert.equal((await runNamed("handoff.restore", refs, broker, { bindingRef: bd, operationKey: "hr" })).status, "ok");
    const ver = await runNamed("handoff.verify", refs, broker, { bindingRef: bd });
    assert.equal(ver.status, "ok", JSON.stringify(ver.response));
    const lt = (await runNamed("task.find", { projectScope: "p1", query: "fc3-t" }, broker, { bindingRef: bd })).data.items[0];
    const replay = await runNamed("artifact.register", { taskId: lt.taskId, artifactKey: "fc3-r1", batch: "11", sourceRef: "file:ev/r1.json", purpose: "r1" }, broker, { bindingRef: bd, operationKey: "replay-r1" });
    assert.equal(replay.status, "ok");
    assert.equal(replay.data.created, false);
    const lq = (await runNamed("object.find", { projectScope: "p1", type: "Resource", objectKey: "fc3-q" }, broker, { bindingRef: bd })).data.items[0];
    const lr1 = (await runNamed("artifact.find", { projectScope: "p1", query: "fc3-r1" }, broker, { bindingRef: bd })).data.items[0];
    const lb1 = (await runNamed("artifact.find", { projectScope: "p1", query: "fc3-b1" }, broker, { bindingRef: bd })).data.items[0];
    const impQ3 = await runNamed("impact.show", { target: { type: "Resource", id: lq.id, revision: 1 } }, broker, { bindingRef: bd });
    const ids = impQ3.data.paths.map((p: any) => p.end.id);
    assert.ok(ids.includes(lr1.artifactId) && ids.includes(lb1.artifactId));
    assert.ok(ids.length >= 2);
  } finally { env.cleanup(); }
});

test("R04/R03 复核收紧回归：外部清单未列字段（即使重算摘要）拒绝；悬空清单关系 verify/inspect/restore 不报 ok", async () => {
  const { stableStringify, sha256Hex } = await import("../../tools/src/workspace/runtime.ts");
  const env = await makePair("r04harden");
  try {
    const { src, dst, broker, bs, bd } = env;
    const t = await runNamed("task.register", { projectScope: "p1", taskKey: "h-t", purpose: "p", sourceRef: "s" }, broker, { bindingRef: bs, operationKey: "t" });
    // Unresolvable local structured target ref in source: item must be listed unresolved, not silently stripped
    const v = await runNamed("object.register", { projectScope: "p1", type: "Verification", objectKey: "v-h", sourceRef: "run:h", attributes: { runId: "r", caseId: "c", target: { type: "Resource", id: "nonexistent-local-resource" }, expectedRef: "e", observedRef: "o", verdict: "PASS" } }, broker, { bindingRef: bs, operationKey: "v" });
    const prepPartial = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }, { type: "Verification", id: v.data.id, revision: 1 }] }, targetRef: "h/p.json" }, broker, { bindingRef: bs, operationKey: "hp-p" });
    assert.equal(prepPartial.status, "partial");
    assert.ok(prepPartial.data.unresolved.some((u: any) => u.id === v.data.id && u.reason === "internal_reference_unresolved_in_source"));

    const a = await runNamed("artifact.register", { taskId: t.data.taskId, artifactKey: "h-a", batch: "b", sourceRef: "f", purpose: "p" }, broker, { bindingRef: bs, operationKey: "a" });
    await runNamed("relation.add", { from: { type: "Task", id: t.data.taskId, revision: 1 }, kind: "delivered", to: { type: "Artifact", id: a.data.artifactId, revision: 1 }, basisRef: "d" }, broker, { bindingRef: bs, operationKey: "r" });
    const prep = await runNamed("handoff.prepare", { selection: { projectScope: "p1", objects: [{ type: "Task", id: t.data.taskId, revision: 1 }, { type: "Artifact", id: a.data.artifactId, revision: 1 }] }, targetRef: "h/m.json" }, broker, { bindingRef: bs, operationKey: "hp" });
    assert.equal(prep.status, "ok");
    const refs = await transferManifest(env, "h/m.json", "in");
    // Add unlisted field AND recompute valid digest -> must still be rejected by allowlist
    const unlisted = JSON.parse(readFileSync(join(src, "h/m.json"), "utf8"));
    unlisted.items[0].payload.extraUnlisted = "sneaky";
    const it0 = unlisted.items[0];
    it0.payloadDigest = sha256Hex(stableStringify({ type: it0.type, entityKey: it0.entityKey, payload: it0.payload }));
    writeFileSync(join(dst, "in/unlisted.json"), JSON.stringify(unlisted));
    const resU = await runNamed("handoff.restore", { manifestRef: "in/unlisted.json", mappingRef: refs.mappingRef }, broker, { bindingRef: bd, operationKey: "ru" });
    assert.equal(resU.status, "blocked");
    assert.equal(resU.issues[0].code, "INVALID_INPUT");

    // Dangling manifest relation: remove Artifact item but keep relation
    const dangling = JSON.parse(readFileSync(join(src, "h/m.json"), "utf8"));
    dangling.items = dangling.items.filter((i: any) => i.type !== "Artifact");
    writeFileSync(join(dst, "in/dangling.json"), JSON.stringify(dangling));
    const refsD = { manifestRef: "in/dangling.json", mappingRef: refs.mappingRef };
    assert.notEqual((await runNamed("handoff.inspect", { manifestRef: refsD.manifestRef }, broker, { bindingRef: bd })).status, "ok");
    assert.notEqual((await runNamed("handoff.verify", refsD, broker, { bindingRef: bd })).status, "ok");
    const rd = await runNamed("handoff.restore", refsD, broker, { bindingRef: bd, operationKey: "rd" });
    assert.notEqual(rd.status, "ok");
    assert.equal(rd.data.relationsCreated, 0, "no dangling relation created");
  } finally { env.cleanup(); }
});
