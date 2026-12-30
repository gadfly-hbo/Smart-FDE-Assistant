import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync, statSync, chmodSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { acquireWorkspaceLock, WORKSPACE_LOCK_REL } from "../../tools/src/workspace/store.ts";
import { makeBroker, addPolicy, runNamed, okData, repoRoot } from "../helpers/b02-harness.ts";

function tempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `sfde-b02-${prefix}-`));
}
function fileSha(p: string): string {
  return readFileSync(p).toString("base64").length + ":" + statSync(p).size + ":" + readFileSync(p).subarray(0, 64).toString("hex");
}
function sfdeEntries(root: string): string[] {
  return existsSync(join(root, ".sfde")) ? readdirSync(join(root, ".sfde")).sort() : [];
}

test("SFDE-04-T06/AC06 doctor read-only, backup denied without permission, backup contains sourceSnapshot and schemaVersion", async () => {
  const root = tempRoot("t06");
  try {
    const broker = makeBroker();
    const full = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: full, operationKey: "i" })).status, "ok");
    assert.equal((await runNamed("task.register", { projectScope: "p1", taskKey: "t1", purpose: "purpose", sourceRef: "s1" }, broker, { bindingRef: full, operationKey: "t" })).status, "ok");
    const dbPath = join(root, ".sfde", "workspace.sqlite");
    const beforeEntries = sfdeEntries(root);
    const beforeDb = readFileSync(dbPath);
    const doctor = await runNamed("workspace.doctor", {}, broker, { bindingRef: full });
    assert.equal(doctor.status, "ok");
    assert.equal(doctor.data.schemaVersion, 1);
    assert.equal(doctor.data.checks.every((c: any) => c.status === "ok"), true);
    assert.deepEqual(sfdeEntries(root), beforeEntries, "doctor creates no new files");
    assert.deepEqual(readFileSync(dbPath), beforeDb, "doctor does not modify db bytes");
    const noBackupAction = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["workspace.read", "workspace.write"] });
    const denied = await runNamed("workspace.backup", { targetRef: "backups/b1.sqlite" }, broker, { bindingRef: noBackupAction, operationKey: "bk-deny" });
    assert.equal(denied.status, "blocked");
    assert.equal(denied.issues[0].code, "SCOPE_DENIED");
    assert.equal(existsSync(join(root, "backups", "b1.sqlite")), false, "unauthorized backup must not create files");
    const ok = await runNamed("workspace.backup", { targetRef: "backups/b1.sqlite" }, broker, { bindingRef: full, operationKey: "bk-1" });
    assert.equal(ok.status, "ok");
    assert.equal(ok.data.backupRef, "backups/b1.sqlite");
    assert.equal(ok.data.schemaVersion, 1);
    assert.match(ok.data.sourceSnapshot, /^[0-9a-f]{64}$/);
    const bkDb = new DatabaseSync(join(root, "backups", "b1.sqlite"), { readOnly: true });
    const meta = new Map((bkDb.prepare("SELECT key, value FROM workspace_meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
    bkDb.close();
    assert.equal(meta.get("backup_source_snapshot"), ok.data.sourceSnapshot);
    assert.equal(meta.get("enterprise_ref"), "ent-a");
    // Replay same op key same request returns created=false without rewriting target; different content same key conflicts
    const replay = await runNamed("workspace.backup", { targetRef: "backups/b1.sqlite" }, broker, { bindingRef: full, operationKey: "bk-1" });
    assert.equal(replay.status, "ok");
    assert.equal(replay.data.created, false);
    const conflict = await runNamed("workspace.backup", { targetRef: "backups/b2.sqlite" }, broker, { bindingRef: full, operationKey: "bk-1" });
    assert.equal(conflict.status, "blocked");
    assert.equal(conflict.issues[0].code, "REVISION_CONFLICT");
    // Expired binding denied without creating files
    const expired = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"], expiresAt: Date.now() - 500 });
    const expRes = await runNamed("workspace.migrate", { backupRef: "backups/b1.sqlite", sourceSnapshot: ok.data.sourceSnapshot, targetVersion: 1 }, broker, { bindingRef: expired, operationKey: "m-exp" });
    assert.equal(expRes.status, "blocked");
    assert.equal(expRes.issues[0].code, "SCOPE_DENIED");
    assert.equal(existsSync(join(root, "backups", "b2.sqlite")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-04-T04/AC04 migrate requires consistent copy: SOURCE_CHANGED on advanced source, corrupt backup rejected, old plugin refuses newer schema", async () => {
  const root = tempRoot("t04");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "i" })).status, "ok");
    const bk = await runNamed("workspace.backup", { targetRef: "backups/snap1.sqlite" }, broker, { bindingRef: b, operationKey: "b1" });
    assert.equal(bk.status, "ok");
    // Source advances after backup
    assert.equal((await runNamed("task.register", { projectScope: "p1", taskKey: "after-snap", purpose: "p", sourceRef: "s" }, broker, { bindingRef: b, operationKey: "t-after" })).status, "ok");
    const dbPath = join(root, ".sfde", "workspace.sqlite");
    const before = readFileSync(dbPath);
    const stale = await runNamed("workspace.migrate", { backupRef: "backups/snap1.sqlite", sourceSnapshot: bk.data.sourceSnapshot, targetVersion: 1 }, broker, { bindingRef: b, operationKey: "m-stale" });
    assert.equal(stale.status, "blocked");
    assert.equal(stale.issues[0].code, "SOURCE_CHANGED");
    assert.deepEqual(readFileSync(dbPath), before, "stale migration must not overwrite source");
    assert.equal(sfdeEntries(root).some((n) => n.startsWith(".migrate-tmp")), false, "no temp files left");
    // Corrupt backup rejected
    mkdirSync(join(root, "backups"), { recursive: true });
    writeFileSync(join(root, "backups", "corrupt.sqlite"), "NOT A SQLITE FILE");
    const corrupt = await runNamed("workspace.migrate", { backupRef: "backups/corrupt.sqlite", sourceSnapshot: bk.data.sourceSnapshot, targetVersion: 1 }, broker, { bindingRef: b, operationKey: "m-corrupt" });
    assert.equal(corrupt.status, "blocked");
    assert.equal(corrupt.issues[0].code, "BACKUP_MISMATCH");
    assert.deepEqual(readFileSync(dbPath), before);
    // B1 regression: caller passes CURRENT active snapshot while backupRef points to an older stale snapshot.
    // Must reject SOURCE_CHANGED; active DB (T1 + T2) must remain intact with no silent data loss.
    assert.equal((await runNamed("task.register", { projectScope: "p1", taskKey: "after-snap-2", purpose: "p", sourceRef: "s2" }, broker, { bindingRef: b, operationKey: "t-after-2" })).status, "ok");
    const bkCurrent = await runNamed("workspace.backup", { targetRef: "backups/snap-current.sqlite" }, broker, { bindingRef: b, operationKey: "b-current" });
    assert.equal(bkCurrent.status, "ok");
    const beforeStaleExploit = readFileSync(dbPath);
    const staleBackupExploit = await runNamed("workspace.migrate", { backupRef: "backups/snap1.sqlite", sourceSnapshot: bkCurrent.data.sourceSnapshot, targetVersion: 1 }, broker, { bindingRef: b, operationKey: "m-stale-backup" });
    assert.equal(staleBackupExploit.status, "blocked", JSON.stringify(staleBackupExploit.response));
    assert.equal(staleBackupExploit.issues[0].code, "SOURCE_CHANGED");
    assert.deepEqual(readFileSync(dbPath), beforeStaleExploit, "stale backup must never replace active db");
    const intactAfterExploit = await runNamed("task.find", { projectScope: "p1", query: "" }, broker, { bindingRef: b });
    assert.deepEqual(intactAfterExploit.data.items.map((i: any) => i.taskKey).sort(), ["after-snap", "after-snap-2"], "active records preserved after rejected stale migration");
    // Unsupported target version rejected
    const bk2 = await runNamed("workspace.backup", { targetRef: "backups/snap2.sqlite" }, broker, { bindingRef: b, operationKey: "b2" });
    assert.equal(bk2.status, "ok");
    const beforeV99 = readFileSync(dbPath);
    const v99 = await runNamed("workspace.migrate", { backupRef: "backups/snap2.sqlite", sourceSnapshot: bk2.data.sourceSnapshot, targetVersion: 99 }, broker, { bindingRef: b, operationKey: "m-99" });
    assert.equal(v99.status, "blocked");
    assert.equal(v99.issues[0].code, "SCHEMA_INCOMPATIBLE");
    assert.deepEqual(readFileSync(dbPath), beforeV99);
    assert.deepEqual(readFileSync(dbPath), beforeV99, "rejected v99 migration preserves active records");
    // Legacy v0 backup whose business state equals active workspace migrates 0->1 on consistent copy and preserves state
    const legacyRoot = tempRoot("t04legacy");
    try {
      const bl = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [legacyRoot], actions: ["*"] });
      assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bl, operationKey: "il" })).status, "ok");
      const baseBk = await runNamed("workspace.backup", { targetRef: "backups/base.sqlite" }, broker, { bindingRef: bl, operationKey: "bl-bk" });
      assert.equal(baseBk.status, "ok");
      copyFileSync(join(legacyRoot, "backups", "base.sqlite"), join(legacyRoot, "backups", "legacy-v0.sqlite"));
      const legacyDb = new DatabaseSync(join(legacyRoot, "backups", "legacy-v0.sqlite"));
      legacyDb.exec("PRAGMA journal_mode = DELETE; DROP TABLE entities; DROP TABLE entity_revisions; DROP TABLE relations; DROP TABLE operation_receipts; DROP TABLE handoff_manifests;");
      legacyDb.prepare("UPDATE workspace_meta SET value = '0' WHERE key = 'schema_version'").run();
      legacyDb.close();
      const legacyMig = await runNamed("workspace.migrate", { backupRef: "backups/legacy-v0.sqlite", sourceSnapshot: baseBk.data.sourceSnapshot, targetVersion: 1 }, broker, { bindingRef: bl, operationKey: "m-legacy" });
      assert.equal(legacyMig.status, "ok", JSON.stringify(legacyMig.response));
      assert.equal(legacyMig.data.previousVersion, 0);
      assert.equal(legacyMig.data.schemaVersion, 1);
      assert.equal(legacyMig.data.checks.every((c: any) => c.status === "ok"), true);
      assert.equal((await runNamed("workspace.doctor", {}, broker, { bindingRef: bl })).status, "ok");
      assert.equal((await runNamed("task.register", { projectScope: "p1", taskKey: "post-mig", purpose: "p", sourceRef: "s" }, broker, { bindingRef: bl, operationKey: "t-post" })).status, "ok");
    } finally { rmSync(legacyRoot, { recursive: true, force: true }); }
    // Old tool opening newer schema db: simulate a newer DB copy (schema_version=99)
    const newerDir = tempRoot("t04newer");
    copyFileSync(join(root, ".sfde", "workspace.json"), join(newerDir, "ws.json.tmp"));
    mkdirSync(join(newerDir, ".sfde"), { recursive: true });
    copyFileSync(join(newerDir, "ws.json.tmp"), join(newerDir, ".sfde", "workspace.json"));
    rmSync(join(newerDir, "ws.json.tmp"));
    copyFileSync(dbPath, join(newerDir, ".sfde", "workspace.sqlite"));
    const newerDb = new DatabaseSync(join(newerDir, ".sfde", "workspace.sqlite"));
    newerDb.prepare("UPDATE workspace_meta SET value = '99' WHERE key = 'schema_version'").run();
    newerDb.close();
    const newerBinding = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [newerDir], actions: ["*"] });
    const newerBytes = readFileSync(join(newerDir, ".sfde", "workspace.sqlite"));
    const inspNewer = await runNamed("workspace.inspect", {}, broker, { bindingRef: newerBinding });
    assert.equal(inspNewer.status, "ok");
    assert.equal(inspNewer.data.writable, false);
    assert.equal(inspNewer.data.limitations.includes("schema_newer_than_tool"), true);
    const writeNewer = await runNamed("task.register", { projectScope: "p1", taskKey: "x", purpose: "p", sourceRef: "s" }, broker, { bindingRef: newerBinding, operationKey: "newer-write" });
    assert.equal(writeNewer.status, "blocked");
    assert.equal(writeNewer.issues[0].code, "SCHEMA_INCOMPATIBLE");
    const docNewer = await runNamed("workspace.doctor", {}, broker, { bindingRef: newerBinding });
    assert.equal(docNewer.status, "blocked");
    assert.equal(docNewer.issues[0].code, "SCHEMA_INCOMPATIBLE");
    assert.deepEqual(readFileSync(join(newerDir, ".sfde", "workspace.sqlite")), newerBytes, "old tool must not write newer schema db");
    rmSync(newerDir, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SFDE-04-T05/AC05 restore: valid backup verified, foreign-enterprise backup rejected, corrupt rejected, missing-db scattered files list unrecoverable", async () => {
  const root = tempRoot("t05");
  const foreignRoot = tempRoot("t05f");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    const bf = addPolicy(broker, { enterpriseRef: "ent-b", projectScope: "p1", allowedRoots: [foreignRoot], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "i" })).status, "ok");
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bf, operationKey: "if" })).status, "ok");
    const t0 = await runNamed("task.register", { projectScope: "p1", taskKey: "original-task", purpose: "before backup", sourceRef: "s" }, broker, { bindingRef: b, operationKey: "t0" });
    assert.equal(t0.status, "ok");
    const bk1 = await runNamed("workspace.backup", { targetRef: "backups/v1.sqlite" }, broker, { bindingRef: b, operationKey: "b1" });
    assert.equal(bk1.status, "ok");
    const t1 = await runNamed("task.register", { projectScope: "p1", taskKey: "unique-after-backup", purpose: "only in target", sourceRef: "s" }, broker, { bindingRef: b, operationKey: "t1" });
    assert.equal(t1.status, "ok");
    const bk2 = await runNamed("workspace.backup", { targetRef: "backups/v2.sqlite" }, broker, { bindingRef: b, operationKey: "b2" });
    assert.equal(bk2.status, "ok");
    // Foreign enterprise backup
    const fbk = await runNamed("workspace.backup", { targetRef: "backups/foreign.sqlite" }, broker, { bindingRef: bf, operationKey: "fb" });
    assert.equal(fbk.status, "ok");
    copyFileSync(join(foreignRoot, "backups", "foreign.sqlite"), join(root, "backups", "foreign.sqlite"));
    const dbPath = join(root, ".sfde", "workspace.sqlite");
    const beforeBytes = readFileSync(dbPath);
    const foreignRes = await runNamed("workspace.restore", { backupRef: "backups/foreign.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: bk2.data.sourceSnapshot }, broker, { bindingRef: b, operationKey: "r-foreign" });
    assert.equal(foreignRes.status, "blocked");
    assert.equal(foreignRes.issues[0].code, "BACKUP_MISMATCH");
    assert.deepEqual(readFileSync(dbPath), beforeBytes, "foreign backup must not alter target workspace");
    assert.equal(JSON.stringify(foreignRes.response).includes("ent-b"), false, "cannot leak other enterprise identity");
    // Wrong source snapshot refused
    const wrongSnap = await runNamed("workspace.restore", { backupRef: "backups/v1.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: "0".repeat(64) }, broker, { bindingRef: b, operationKey: "r-wrong" });
    assert.equal(wrongSnap.status, "blocked");
    assert.equal(wrongSnap.issues[0].code, "SOURCE_CHANGED");
    assert.deepEqual(readFileSync(dbPath), beforeBytes);
    // Corrupt backup refused
    writeFileSync(join(root, "backups", "corrupt.sqlite"), "GARBAGE");
    const corruptRes = await runNamed("workspace.restore", { backupRef: "backups/corrupt.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: bk2.data.sourceSnapshot }, broker, { bindingRef: b, operationKey: "r-corrupt" });
    assert.equal(corruptRes.status, "blocked");
    assert.equal(corruptRes.issues[0].code, "BACKUP_MISMATCH");
    assert.deepEqual(readFileSync(dbPath), beforeBytes);
    // Incompatible backup schema refused
    copyFileSync(join(root, "backups", "v2.sqlite"), join(root, "backups", "future.sqlite"));
    const fdb = new DatabaseSync(join(root, "backups", "future.sqlite"));
    fdb.prepare("UPDATE workspace_meta SET value = '77' WHERE key = 'schema_version'").run();
    fdb.close();
    const futureRes = await runNamed("workspace.restore", { backupRef: "backups/future.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: bk2.data.sourceSnapshot }, broker, { bindingRef: b, operationKey: "r-future" });
    assert.equal(futureRes.status, "blocked");
    assert.equal(futureRes.issues[0].code, "SCHEMA_INCOMPATIBLE");
    assert.deepEqual(readFileSync(dbPath), beforeBytes);
    // B2 regression: restore from read-only (0444) backup must succeed, restore writable db, receipt written before rename.
    chmodSync(join(root, "backups", "v1.sqlite"), 0o444);
    assert.equal(statSync(join(root, "backups", "v1.sqlite")).mode & 0o222, 0, "backup file is read-only");
    const restore = await runNamed("workspace.restore", { backupRef: "backups/v1.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: bk2.data.sourceSnapshot }, broker, { bindingRef: b, operationKey: "r-valid" });
    assert.equal(restore.status, "partial", JSON.stringify(restore.response));
    assert.ok(restore.data.unresolved.some((u: any) => u.kind === "entity" && u.id === t1.data.taskId), "unique-after-backup listed unrecoverable");
    assert.equal(restore.data.unresolved.some((u: any) => u.id === t0.data.taskId), false);
    assert.equal((statSync(dbPath).mode & 0o600), 0o600, "restored db file must be owner-writable (0644)");
    const list = await runNamed("task.find", { projectScope: "p1", query: "" }, broker, { bindingRef: b });
    assert.equal(list.data.items.some((i: any) => i.taskKey === "original-task"), true);
    assert.equal(list.data.items.some((i: any) => i.taskKey === "unique-after-backup"), false, "restored state matches backup");
    assert.equal(sfdeEntries(root).some((n) => n.startsWith(".restore-tmp")), false);
    // Restored workspace remains writable and receipt replay is idempotent
    const postRestore = await runNamed("task.register", { projectScope: "p1", taskKey: "post-restore-task", purpose: "after restore", sourceRef: "s" }, broker, { bindingRef: b, operationKey: "t-post-restore" });
    assert.equal(postRestore.status, "ok", JSON.stringify(postRestore.response));
    const replayRestore = await runNamed("workspace.restore", { backupRef: "backups/v1.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: bk2.data.sourceSnapshot }, broker, { bindingRef: b, operationKey: "r-valid" });
    assert.equal(replayRestore.status, "partial", "restore replay returns recorded result");
    assert.equal(replayRestore.data.unresolved.some((u: any) => u.id === t1.data.taskId), true);
    // Scattered originals only: no db/backup -> explicit unresolved workspace records
    const scattered = tempRoot("t05s");
    const bs = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [scattered], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: bs, operationKey: "is" })).status, "ok");
    rmSync(join(scattered, ".sfde", "workspace.sqlite"));
    mkdirSync(join(scattered, "scattered"), { recursive: true });
    writeFileSync(join(scattered, "scattered", "raw-report.json"), "{}\n");
    const miss = await runNamed("workspace.restore", { backupRef: "backups/none.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: "absent" }, broker, { bindingRef: bs, operationKey: "rs" });
    assert.equal(miss.status, "blocked");
    assert.equal(miss.issues[0].code, "BACKUP_MISMATCH");
    assert.ok(Array.isArray(miss.data.unresolved) && miss.data.unresolved.length > 0 && miss.data.unresolved[0].kind === "workspace_records");
    assert.equal(readFileSync(join(scattered, "scattered", "raw-report.json"), "utf8"), "{}\n", "scattered originals untouched");
    rmSync(scattered, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(foreignRoot, { recursive: true, force: true }); }
});

test("SFDE-04-T03/B3 cross-process lock serializes writers with restore/migrate swaps: no silent record loss", async () => {
  const root = tempRoot("b3");
  try {
    const broker = makeBroker();
    const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
    assert.equal((await runNamed("workspace.init", { layoutVersion: 1 }, broker, { bindingRef: b, operationKey: "i" })).status, "ok");
    const baseTask = await runNamed("task.register", { projectScope: "p1", taskKey: "base-task", purpose: "base", sourceRef: "s" }, broker, { bindingRef: b, operationKey: "t-base" });
    assert.equal(baseTask.status, "ok");
    // Synthetic large resource widens the copy window without external data
    const bigBlob = "x".repeat(5 * 1024 * 1024);
    const big = await runNamed("object.register", { projectScope: "p1", type: "Resource", objectKey: "big-res", sourceRef: "sys:big", attributes: { owner: "provider", entryRef: "big", providerVersion: "v1", blob: bigBlob } }, broker, { bindingRef: b, operationKey: "big-1" });
    assert.equal(big.status, "ok");
    const v1 = await runNamed("workspace.backup", { targetRef: "backups/v1.sqlite" }, broker, { bindingRef: b, operationKey: "b1" });
    assert.equal(v1.status, "ok");
    const v2Task = await runNamed("task.register", { projectScope: "p1", taskKey: "v2-task", purpose: "only v2", sourceRef: "s2" }, broker, { bindingRef: b, operationKey: "t-v2" });
    assert.equal(v2Task.status, "ok");
    const v2 = await runNamed("workspace.backup", { targetRef: "backups/v2.sqlite" }, broker, { bindingRef: b, operationKey: "b2" });
    assert.equal(v2.status, "ok");
    const specDir = join(root, "spawn");
    mkdirSync(specDir, { recursive: true });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const spawnScript = join(repoRoot, "tests/helpers/b02-bound-spawn.ts");
    const spawnSpec = (name: string, argv: [string, string], envelope: Record<string, unknown>) => {
      const specPath = join(specDir, `${name}.json`);
      writeFileSync(specPath, JSON.stringify({
        policy: { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] },
        argv,
        envelope: { contractVersion: 1, requestId: `req-${name}`, bindingRef: "placeholder", ...envelope },
      }));
      return new Promise<{ status: string; exitCode: number; response: any }>((resolveRun) => {
        const child = spawn(process.execPath, [spawnScript, specPath], { cwd: repoRoot });
        let out = "";
        child.stdout.on("data", (d) => { out += d.toString(); });
        child.on("close", (code) => {
          const line = out.trim().split("\n").pop() ?? "";
          try { resolveRun(JSON.parse(line)); } catch { resolveRun({ status: "spawn-error", exitCode: code ?? 1, response: { raw: out.slice(0, 300) } }); }
        });
      });
    };
    // 1. Deterministic serialization: a held workspace lock blocks a separate writer process until release
    const held = await acquireWorkspaceLock(root, "test-holder");
    let writerSettled = false;
    const writerP = spawnSpec("lock-writer", ["task", "register"], { operationKey: "lock-writer-op", input: { projectScope: "p1", taskKey: "queued-task", purpose: "waits for lock", sourceRef: "s" } });
    writerP.then(() => { writerSettled = true; });
    await sleep(300);
    assert.equal(writerSettled, false, "writer must wait while workspace lock is held");
    held.release();
    const writerRes = await writerP;
    assert.equal(writerRes.status, "ok", JSON.stringify(writerRes.response));
    const queued = await runNamed("task.find", { projectScope: "p1", query: "queued-task" }, broker, { bindingRef: b });
    assert.equal(queued.data.items.length, 1, "queued writer persisted after lock release");
    // 1b. B4 regression: a live owner must never be preempted by lock-file age (backdated mtime > 60s)
    const lockPath = join(root, WORKSPACE_LOCK_REL);
    const heldAged = await acquireWorkspaceLock(root, "test-aged-holder");
    const past = new Date(Date.now() - 120000);
    utimesSync(lockPath, past, past);
    let agedSettled = false;
    const agedP = spawnSpec("aged-writer", ["task", "register"], { operationKey: "aged-writer-op", input: { projectScope: "p1", taskKey: "aged-queued", purpose: "waits for aged live lock", sourceRef: "s" } });
    agedP.then(() => { agedSettled = true; });
    await sleep(350);
    assert.equal(agedSettled, false, "live owner lock must not be preempted by age");
    assert.equal(existsSync(lockPath), true, "lock remains owned while holder is alive");
    heldAged.release();
    const agedRes = await agedP;
    assert.equal(agedRes.status, "ok", JSON.stringify(agedRes.response));
    const agedFind = await runNamed("task.find", { projectScope: "p1", query: "aged-queued" }, broker, { bindingRef: b });
    assert.equal(agedFind.data.items.length, 1, "writer persisted after aged live lock released");
    // 1c. Dead owner lock (pid no longer alive) is reclaimed atomically and operation proceeds
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, token: "dead-owner", at: Date.now() - 120000 }));
    const deadRes = await spawnSpec("dead-reclaim", ["task", "register"], { operationKey: "dead-reclaim-op", input: { projectScope: "p1", taskKey: "dead-reclaimed", purpose: "dead lock reclaimed", sourceRef: "s" } });
    assert.equal(deadRes.status, "ok", JSON.stringify(deadRes.response));
    const deadFind = await runNamed("task.find", { projectScope: "p1", query: "dead-reclaimed" }, broker, { bindingRef: b });
    assert.equal(deadFind.data.items.length, 1, "dead-owner lock reclaimed and writer succeeded");
    assert.equal(existsSync(lockPath), false, "lock cleaned after dead-owner reclaim");
    assert.equal(existsSync(`${lockPath}.reclaim`), false, "reclaim guard cleaned");
    // 2. Restore and writer racing as separate processes: writer success must never silently disappear
    for (let i = 0; i < 3; i++) {
      const snap = await runNamed("workspace.backup", { targetRef: `backups/race-snap-${i}.sqlite` }, broker, { bindingRef: b, operationKey: `race-snap-${i}` });
      assert.equal(snap.status, "ok");
      const [r, w] = await Promise.all([
        spawnSpec(`restore-${i}`, ["workspace", "restore"], { operationKey: `restore-race-${i}`, input: { backupRef: "backups/v1.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: snap.data.sourceSnapshot } }),
        spawnSpec(`writer-${i}`, ["task", "register"], { operationKey: `writer-race-${i}`, input: { projectScope: "p1", taskKey: `race-task-${i}`, purpose: "concurrent", sourceRef: "s" } }),
      ]);
      const finalFind = await runNamed("task.find", { projectScope: "p1", query: `race-task-${i}` }, broker, { bindingRef: b });
      const present = finalFind.data.items.length === 1;
      if (w.status === "ok") {
        if (r.status === "blocked") {
          assert.equal(present, true, `restore blocked (${r.response.issues?.[0]?.code}) but successful writer record lost`);
        } else {
          const listed = Array.isArray(r.response?.data?.unresolved) && r.response.data.unresolved.some((u: any) => u.id === w.response?.data?.taskId && u.kind === "entity");
          assert.equal(present || listed, true, `writer succeeded and restore ${r.status} but record neither present nor listed unresolved`);
          assert.ok(["ok", "partial"].includes(r.status), JSON.stringify(r.response));
        }
      } else {
        assert.equal(w.status, "blocked", `unexpected writer status ${w.status} ${JSON.stringify(w.response)}`);
      }
    }
    // 3. Migrate vs writer race: successful writer must persist or migrate must refuse stale source
    for (let i = 0; i < 3; i++) {
      const snapBk = await runNamed("workspace.backup", { targetRef: `backups/mig-base-${i}.sqlite` }, broker, { bindingRef: b, operationKey: `mig-base-${i}` });
      assert.equal(snapBk.status, "ok", JSON.stringify(snapBk.response));
      const [m, w] = await Promise.all([
        spawnSpec(`migrate-${i}`, ["workspace", "migrate"], { operationKey: `migrate-race-${i}`, input: { backupRef: `backups/mig-base-${i}.sqlite`, sourceSnapshot: snapBk.data.sourceSnapshot, targetVersion: 1 } }),
        spawnSpec(`mig-writer-${i}`, ["task", "register"], { operationKey: `mig-writer-${i}`, input: { projectScope: "p1", taskKey: `mig-task-${i}`, purpose: "concurrent migrate", sourceRef: "s" } }),
      ]);
      const find = await runNamed("task.find", { projectScope: "p1", query: `mig-task-${i}` }, broker, { bindingRef: b });
      const present = find.data.items.length === 1;
      if (w.status === "ok") {
        if (m.status === "ok") {
          assert.equal(present, true, "writer succeeded and migrate swapped but record lost");
        } else {
          assert.equal(m.status, "blocked");
          assert.equal(present, true, "migrate blocked but writer record lost");
        }
      } else {
        assert.equal(w.status, "blocked", JSON.stringify(w.response));
      }
      assert.equal(existsSync(join(root, WORKSPACE_LOCK_REL)), false, "lock file cleaned after operations");
      assert.equal(sfdeEntries(root).some((n) => n.startsWith(".migrate-tmp") || n.startsWith(".restore-tmp") || n === ".workspace.lock"), false, "no temp/lock files remain");
    }
    // 4. Deterministic serialization for swap operations: held lock blocks restore child until release
    const holderSnap = await runNamed("workspace.backup", { targetRef: "backups/holder-snap.sqlite" }, broker, { bindingRef: b, operationKey: "holder-snap" });
    assert.equal(holderSnap.status, "ok");
    const heldSwap = await acquireWorkspaceLock(root, "test-holder-swap");
    let restoreSettled = false;
    const restoreP = spawnSpec("holder-restore", ["workspace", "restore"], { operationKey: "holder-restore-op", input: { backupRef: "backups/v1.sqlite", targetRef: ".sfde/workspace.sqlite", sourceSnapshot: holderSnap.data.sourceSnapshot } });
    restoreP.then(() => { restoreSettled = true; });
    await sleep(300);
    assert.equal(restoreSettled, false, "restore must wait while workspace lock is held");
    heldSwap.release();
    const restoreRes = await restoreP;
    assert.ok(["ok", "partial"].includes(restoreRes.status), JSON.stringify(restoreRes.response));
    assert.equal(sfdeEntries(root).some((n) => n.startsWith(".restore-tmp") || n === ".workspace.lock"), false, "no temp/lock files remain after restore");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
