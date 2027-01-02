// B03-2F · PATCH-01/02: request/authorization/actual-upstream snapshot consistency, explicit empty
// grants, cache exact coverage and current-content verification, single-month incomparability, and
// R05 one endpoint call / one compareStores call with actual comparison reuse. Assertions derive
// from the synthetic inputs and actual traces, never from expected files or branch labels.
// PATCH-01 fix: a missing/blank/null actual upstream snapshot is denied by the shared entry
// (direct, preview, same-batch, cache, both entries, CLI) and never inferred from grants.
// PATCH-02 fix: cache authorization fields with non-array shapes are invalid caches, not TypeErrors.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir, readJson } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const e03Root = join(pkgRoot, "resources/examples/e03");
const endpointMod: any = await import(pathToFileURL(join(e03Root, "endpoint.mjs")).href);
const consumerMod: any = await import(pathToFileURL(join(e03Root, "consumer.mjs")).href);
const reportMod: any = await import(pathToFileURL(join(e03Root, "report.mjs")).href);
const askMod: any = await import(pathToFileURL(join(e03Root, "ask.mjs")).href);
const compareMod: any = await import(pathToFileURL(join(e03Root, "compare.mjs")).href);

function upstream(name: string) {
  return readJson(join(e03Root, "input", name));
}

function baseParams(u: any, over: Record<string, unknown> = {}) {
  return {
    storeCodes: u.stores.map((s: any) => s.storeCode),
    periods: u.periods,
    asOf: u.asOf,
    purpose: "monthly-summary",
    ...over,
  };
}

function makeSession(u: any) {
  const trace: any[] = [];
  const endpoint = endpointMod.createEndpoint({ upstream: u, trace });
  const session = consumerMod.createSession({ endpoint, trace });
  return { trace, endpoint, session };
}

function hasData(value: any, seen = new Set()): boolean {
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  const forbidden = new Set(["rows", "total", "answer", "value", "net", "counts", "ranking"]);
  for (const k of Object.keys(value)) {
    if (forbidden.has(k) && value[k] !== null && value[k] !== undefined) return true;
    if (hasData(value[k], seen)) return true;
  }
  return false;
}

test("PATCH-01 请求、批准与上游实际快照三方一致：不得改标，恢复有效授权后正常", (t) => {
  const temp = makeTempDir("sfde-e03-patch01-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");

  const mismatch = structuredClone(v1);
  mismatch.authorization.asOf = "2026-11-01";
  const params = baseParams(mismatch, { asOf: "2026-11-01" });
  const { trace, session } = makeSession(mismatch);
  const report = reportMod.runReport({ session, params });
  const ask = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(report.status, "denied");
  assert.equal(report.code, "SNAPSHOT_MISMATCH", "request 11-01 + authorization 11-01 + actual 12-01 must be rejected");
  assert.equal(ask.status, "denied", "same-batch ask must not reuse a relabeled return");
  assert.equal(report.provenance.actual.asOf, "2026-12-01", "denial names the actual upstream snapshot");
  assert.equal(hasData(report), false, "denied report carries no data");
  assert.equal(hasData(ask), false, "denied ask carries no data");
  assert.ok(trace.every((c: any) => c.status === "denied" && c.data === null), "denied calls return no rows");

  // 批准快照与上游实际不符时，即使请求不写 asOf 也必须拒绝。
  const noRequestAsOf = { ...baseParams(mismatch), asOf: undefined };
  const noAsOf = makeSession(mismatch);
  const reportNoAsOf = reportMod.runReport({ session: noAsOf.session, params: noRequestAsOf });
  assert.equal(reportNoAsOf.status, "denied");
  assert.equal(reportNoAsOf.code, "SNAPSHOT_MISMATCH");

  // 恢复有效授权与请求后正常，快照取实际返回值。
  const recovered = structuredClone(mismatch);
  recovered.authorization.asOf = "2026-12-01";
  const ok = makeSession(recovered);
  const reportOk = reportMod.runReport({ session: ok.session, params: baseParams(recovered, { asOf: "2026-12-01" }) });
  assert.equal(reportOk.status, "ok");
  assert.equal(reportOk.snapshotAt, "2026-12-01", "report labels the actual consumed snapshot");
  assert.equal(reportOk.provenance.asOf, "2026-12-01");
  assert.equal(reportOk.rows.find((r: any) => r.storeCode === "A").net, 2, "baseline A net is 2, not relabeled");

  // 同一会话：撤回后重调被拒；另有当次有效许可后恢复，同批原返回可继续消费。
  const recovery = makeSession(v1);
  const recoveryFirst = reportMod.runReport({ session: recovery.session, params: baseParams(v1) });
  assert.equal(recoveryFirst.status, "ok");
  recovery.endpoint.setAuthorization({ status: "revoked", scope: [] });
  const recoveryDenied = askMod.runAsk({
    session: recovery.session,
    params: baseParams(v1),
    question: "2026-11 比 2026-10 净增最多的门店是谁？",
  });
  assert.equal(recoveryDenied.status, "denied");
  assert.equal(recoveryDenied.code, "SCOPE_DENIED");
  assert.equal(hasData(recoveryDenied), false);
  recovery.endpoint.setAuthorization(structuredClone(v1.authorization));
  const recoveryOk = askMod.runAsk({
    session: recovery.session,
    params: baseParams(v1),
    question: "2026-11 比 2026-10 净增最多的门店是谁？",
  });
  assert.equal(recoveryOk.status, "ok", "a new valid authorization restores normal consumption");
  assert.equal(recoveryOk.provenance.source, "same-batch-return");
  assert.equal(recoveryOk.rows.find((r: any) => r.storeCode === "A").counts["2026-11"], 10);
});

test("PATCH-01 授权显式空数组必须拒绝；字段省略才继承上游；请求空数组或非数组拒绝", (t) => {
  const temp = makeTempDir("sfde-e03-patch01-empty-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");

  const emptyStores = structuredClone(v1);
  emptyStores.authorization.storeCodes = [];
  let r = makeSession(emptyStores);
  let report = reportMod.runReport({ session: r.session, params: baseParams(emptyStores) });
  assert.equal(report.status, "denied");
  assert.equal(report.code, "OBJECT_NOT_COVERED", "explicit empty authorization.storeCodes is not inherited");
  assert.equal(hasData(report), false);
  assert.ok(r.trace.every((c: any) => c.data === null));

  const emptyPeriods = structuredClone(v1);
  emptyPeriods.authorization.periods = [];
  r = makeSession(emptyPeriods);
  report = reportMod.runReport({ session: r.session, params: baseParams(emptyPeriods) });
  assert.equal(report.status, "denied");
  assert.equal(report.code, "PERIOD_NOT_COVERED", "explicit empty authorization.periods is not inherited");
  assert.equal(hasData(report), false);

  // 字段省略：授权未写对象/期间时继承上游覆盖，仍只返回上游实际范围。
  const omitted = structuredClone(v1);
  delete omitted.authorization.storeCodes;
  delete omitted.authorization.periods;
  r = makeSession(omitted);
  report = reportMod.runReport({ session: r.session, params: baseParams(omitted) });
  assert.equal(report.status, "ok", "omitted grant fields inherit upstream coverage");
  assert.deepEqual(
    report.rows.map((x: any) => x.storeCode),
    ["A", "B", "C", "D"],
  );
  assert.deepEqual([...new Set(report.normalized.rows.map((x: any) => x.values.period))], ["2026-10", "2026-11"]);

  // 请求显式空数组或非数组：必须拒绝，不能扩为四店两月。
  r = makeSession(v1);
  report = reportMod.runReport({ session: r.session, params: baseParams(v1, { storeCodes: [] }) });
  assert.equal(report.status, "denied");
  assert.equal(report.code, "OBJECT_REQUIRED");
  report = reportMod.runReport({ session: r.session, params: baseParams(v1, { storeCodes: "AB" }) });
  assert.equal(report.status, "denied");
  assert.equal(report.code, "OBJECT_REQUIRED");
  r = makeSession(v1);
  report = reportMod.runReport({ session: r.session, params: baseParams(v1, { periods: [] }) });
  assert.equal(report.status, "denied");
  assert.equal(report.code, "PERIOD_REQUIRED");
  report = reportMod.runReport({ session: r.session, params: baseParams(v1, { periods: "2026-11" }) });
  assert.equal(report.status, "denied");
  assert.equal(report.code, "PERIOD_REQUIRED");
});

test("PATCH-02 缓存核实际参数、精确对象/期间与当前上游内容：多余门店/期间和甲99真实缓存均拒用", (t) => {
  const temp = makeTempDir("sfde-e03-patch02-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const params = baseParams(v1);

  // 合法四店两月缓存。
  const base = makeSession(v1);
  reportMod.runReport({ session: base.session, params });
  const baseCall = base.trace.find((c: any) => c.status === "ok");
  const legitPath = join(temp, "cache-legit.json");
  consumerMod.writeCacheFile(legitPath, baseCall, v1.authorization);
  const legit = readJson(legitPath);

  // 仅把 paramsKey/params 换成单店单月，其他不动：必须按精确覆盖和当前内容拒用。
  const single = { storeCodes: ["A"], periods: ["2026-11"], asOf: v1.asOf, purpose: "monthly-summary" };
  const swapped = {
    ...legit,
    paramsKey: endpointMod.paramsKey(single),
    params: single,
  };
  const swappedPath = join(temp, "cache-swapped.json");
  writeFileSync(swappedPath, JSON.stringify(swapped, null, 2) + "\n");
  const swappedSession = makeSession(v1);
  const swappedReport = reportMod.runReport({ session: swappedSession.session, params: single, cachePath: swappedPath });
  assert.equal(swappedReport.status, "ok");
  assert.equal(swappedReport.provenance.source, "endpoint-return", "swapped cache is rejected");
  assert.ok(swappedReport.provenance.cacheCheck.reasons.includes("CACHE_OBJECT_NOT_COVERED"));
  assert.ok(swappedReport.provenance.cacheCheck.reasons.includes("CACHE_PERIOD_NOT_COVERED"));
  assert.ok(swappedReport.provenance.cacheCheck.reasons.includes("CACHE_CONTENT_MISMATCH"));
  assert.deepEqual(
    swappedReport.rows.map((x: any) => x.storeCode),
    ["A"],
    "extra stores from the cache must not leak",
  );
  assert.deepEqual(
    [...new Set(swappedReport.normalized.rows.map((x: any) => x.values.period))],
    ["2026-11"],
    "extra periods from the cache must not leak",
  );
  assert.equal(swappedSession.session.metrics.endpointCalls, 1, "rejected cache falls back to one endpoint call");

  // 任务复现：仅换 paramsKey，params 仍是四店两月，其他不动；必须按实际参数拒用。
  const onlyKeyPath = join(temp, "cache-only-key.json");
  writeFileSync(onlyKeyPath, JSON.stringify({ ...legit, paramsKey: endpointMod.paramsKey(single) }, null, 2) + "\n");
  const onlyKeySession = makeSession(v1);
  const onlyKeyReport = reportMod.runReport({ session: onlyKeySession.session, params: single, cachePath: onlyKeyPath });
  assert.equal(onlyKeyReport.status, "ok");
  assert.equal(onlyKeyReport.provenance.source, "endpoint-return", "only swapping paramsKey is not enough to trust the cache");
  assert.ok(onlyKeyReport.provenance.cacheCheck.reasons.includes("CACHE_PARAMS_MISMATCH"));
  assert.deepEqual(
    onlyKeyReport.rows.map((x: any) => x.storeCode),
    ["A"],
    "extra stores must not leak when only paramsKey was swapped",
  );

  // 合法缓存：零重复原端调用。
  const legitSession = makeSession(v1);
  const legitReport = reportMod.runReport({ session: legitSession.session, params, cachePath: legitPath });
  assert.equal(legitReport.status, "ok");
  assert.equal(legitReport.provenance.source, "cache");
  assert.equal(legitSession.session.metrics.endpointCalls, 0, "a trusted cache avoids the endpoint call");
  assert.equal(legitSession.trace.length, 0);
  assert.equal(legitReport.rows.find((x: any) => x.storeCode === "A").net, 2);

  // 真实同版本/同授权缓存：用甲 99 生成，基线甲 10 会话读时必须拒用并回原端，净增仍是 2。
  const u99 = structuredClone(v1);
  u99.stores.find((s: any) => s.storeCode === "A").counts["2026-11"] = 99;
  const gen99 = makeSession(u99);
  const report99 = reportMod.runReport({ session: gen99.session, params: baseParams(u99) });
  assert.equal(report99.rows.find((x: any) => x.storeCode === "A").net, 91, "the 99 upstream really yields net 91");
  const call99 = gen99.trace.find((c: any) => c.status === "ok");
  const cache99Path = join(temp, "cache-99.json");
  consumerMod.writeCacheFile(cache99Path, call99, u99.authorization);
  const baselineSession = makeSession(v1);
  const baselineReport = reportMod.runReport({ session: baselineSession.session, params, cachePath: cache99Path });
  assert.equal(baselineReport.status, "ok");
  assert.equal(baselineReport.rows.find((x: any) => x.storeCode === "A").net, 2, "baseline A net stays 2, never 91");
  assert.equal(baselineReport.provenance.source, "endpoint-return");
  assert.ok(baselineReport.provenance.cacheCheck.reasons.includes("CACHE_CONTENT_MISMATCH"));
  assert.equal(baselineSession.session.metrics.endpointCalls, 1, "conflicting cache falls back to the endpoint while authorized");

  // 已有可信同批原返回优先于缓存：先报告拿到甲 10，再带甲 99 缓存问答，仍消费同批原返回。
  const priority = makeSession(v1);
  const first = reportMod.runReport({ session: priority.session, params });
  const second = askMod.runAsk({
    session: priority.session,
    params,
    question: "2026-11 比 2026-10 净增最多的门店是谁？",
    cachePath: cache99Path,
  });
  assert.equal(first.status, "ok");
  assert.equal(second.status, "ok");
  assert.equal(second.provenance.source, "same-batch-return", "trusted same-batch return wins over cache");
  assert.equal(second.rows.find((x: any) => x.storeCode === "A").counts["2026-11"], 10, "cache 99 must not override the correct same-batch value");
  assert.equal(priority.session.metrics.endpointCalls, 1, "same-batch reuse still makes no extra endpoint call");
  assert.equal(second.provenance.cacheCheck, undefined, "cache is not even read when same-batch is available");

  // 损坏缓存 rows:{} 等不抛未处理异常，按无效缓存处理并回原端。
  let corruptIndex = 0;
  for (const corrupted of [{ rows: {} }, { rows: null }, { periods: {} }, { rows: [] }]) {
    const path = join(temp, `cache-corrupt-${corruptIndex++}.json`);
    writeFileSync(path, JSON.stringify({ ...legit, ...corrupted }, null, 2) + "\n");
    const s = makeSession(v1);
    let result: any = null;
    assert.doesNotThrow(() => {
      result = reportMod.runReport({ session: s.session, params, cachePath: path });
    }, `corrupted cache ${JSON.stringify(corrupted)} must not throw`);
    assert.equal(result.status, "ok");
    assert.equal(result.provenance.source, "endpoint-return");
    assert.equal(result.provenance.cacheCheck.accepted, false);
    assert.ok(result.provenance.cacheCheck.reasons.length > 0);
  }

  // 撤回优先：不读缓存、不写缓存、不改既有缓存文件。
  const before = readFileSync(cache99Path, "utf8");
  const revoked = makeSession(v1);
  revoked.endpoint.setAuthorization({ status: "revoked", scope: [] });
  const denied = reportMod.runReport({ session: revoked.session, params, cachePath: cache99Path });
  assert.equal(denied.status, "denied");
  assert.equal(denied.code, "SCOPE_DENIED");
  assert.equal(hasData(denied), false);
  assert.equal(readFileSync(cache99Path, "utf8"), before, "revocation does not modify the cache file");
  assert.equal(revoked.session.metrics.endpointCalls, 1, "only the denied call is recorded");
  assert.ok(revoked.trace.every((c: any) => c.status === "denied" && c.data === null));
});

test("PATCH-01 上游实际快照缺失、null 或空白：共用入口拒绝且不推定、不输出业务值、不读写文件；恢复后正常", (t) => {
  const temp = makeTempDir("sfde-e03-patch01-snapshot-missing-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const question = "2026-11 比 2026-10 净增最多的门店是谁？";

  // 合法缓存来自正常上游；缺快照的会话带缓存时必须先被共用入口拒绝，不读缓存、不改缓存。
  const base = makeSession(v1);
  reportMod.runReport({ session: base.session, params: baseParams(v1) });
  const legitPath = join(temp, "cache-legit.json");
  consumerMod.writeCacheFile(legitPath, base.trace.find((c: any) => c.status === "ok"), v1.authorization);
  const legitBefore = readFileSync(legitPath, "utf8");

  for (const [label, mutate] of [
    ["missing", (u: any) => { delete u.asOf; }],
    ["null", (u: any) => { u.asOf = null; }],
    ["empty", (u: any) => { u.asOf = ""; }],
    ["blank", (u: any) => { u.asOf = "   "; }],
  ] as const) {
    const u = structuredClone(v1);
    mutate(u);
    // 授权与请求都写 12-01，只有实际上游快照缺失：不得用任一方推定。
    const params = baseParams(u, { asOf: "2026-12-01" });
    const { trace, endpoint, session } = makeSession(u);
    const direct = endpoint.queryMonthly(params);
    assert.equal(direct.status, "denied", `${label}: direct call is denied`);
    assert.equal(direct.code, "SNAPSHOT_MISSING", `${label}: a missing actual snapshot is not relabeled`);
    assert.equal(direct.data, null, `${label}: no rows on denial`);
    assert.deepEqual(direct.requested, { asOf: "2026-12-01" });
    assert.deepEqual(direct.actual, { asOf: null }, `${label}: the actual snapshot is unknown, not inferred`);
    assert.equal(endpoint.previewMonthly(params), null, `${label}: preview refuses without a usable snapshot`);

    const report = reportMod.runReport({ session, params });
    const ask = askMod.runAsk({ session, params, question });
    for (const result of [report, ask]) {
      assert.equal(result.status, "denied", `${label}: entry is denied`);
      assert.equal(result.code, "SNAPSHOT_MISSING", `${label}: entry names the missing snapshot`);
      assert.equal(hasData(result), false, `${label}: denial carries no business value`);
      assert.equal(result.provenance.source, "denied");
      assert.equal(result.provenance.asOf, null);
    }
    assert.equal(report.snapshotAt, undefined, `${label}: report has no snapshot label`);
    assert.equal(ask.answer, null, `${label}: ask has no answer`);
    assert.equal(session.calls.filter((c: any) => c.status === "ok").length, 0, `${label}: no ok return exists for same-batch reuse`);
    assert.ok(
      trace.length >= 2 && trace.every((c: any) => c.status === "denied" && c.data === null && c.code === "SNAPSHOT_MISSING"),
      `${label}: every recorded call is a snapshot-missing denial`,
    );

    // 带合法缓存：共用入口先拒绝，缓存既不被读取也不被改写。
    const withCache = makeSession(u);
    const cachedDenied = reportMod.runReport({ session: withCache.session, params, cachePath: legitPath });
    assert.equal(cachedDenied.status, "denied", `${label}: cache path is denied too`);
    assert.equal(cachedDenied.code, "SNAPSHOT_MISSING");
    assert.equal(cachedDenied.provenance.cacheCheck, undefined, `${label}: cache is not read when the shared entry denies`);
    assert.equal(hasData(cachedDenied), false);
    assert.equal(readFileSync(legitPath, "utf8"), legitBefore, `${label}: denial does not touch the cache file`);
  }

  // 权限拒绝优先：快照缺失不能掩盖无权、用途、对象与期间拒绝。
  const revokedMissing = structuredClone(v1);
  delete revokedMissing.asOf;
  revokedMissing.authorization.status = "revoked";
  const revokedRes = reportMod.runReport({ session: makeSession(revokedMissing).session, params: baseParams(revokedMissing, { asOf: "2026-12-01" }) });
  assert.equal(revokedRes.code, "SCOPE_DENIED", "revocation wins over snapshot missing");
  const deniedUpstream = upstream("upstream-denied.json");
  delete deniedUpstream.asOf;
  const deniedRes = reportMod.runReport({ session: makeSession(deniedUpstream).session, params: baseParams(deniedUpstream, { asOf: "2026-12-01" }) });
  assert.equal(deniedRes.code, "SCOPE_DENIED", "a denied upstream keeps its own code");
  const noPurpose = structuredClone(v1);
  delete noPurpose.asOf;
  const noPurposeRes = reportMod.runReport({ session: makeSession(noPurpose).session, params: baseParams(noPurpose, { asOf: "2026-12-01", purpose: "marketing-outreach" }) });
  assert.equal(noPurposeRes.code, "PURPOSE_NOT_ALLOWED", "unsupported purpose wins over snapshot missing");
  const notCovered = structuredClone(v1);
  delete notCovered.asOf;
  notCovered.authorization.storeCodes = ["A"];
  const notCoveredRes = reportMod.runReport({ session: makeSession(notCovered).session, params: baseParams(notCovered, { asOf: "2026-12-01" }) });
  assert.equal(notCoveredRes.code, "OBJECT_NOT_COVERED", "object coverage wins over snapshot missing");

  // 已知冲突、正常空结果与快照缺失分开。
  const conflict = reportMod.runReport({ session: makeSession(v1).session, params: baseParams(v1, { asOf: "2026-11-01" }) });
  assert.equal(conflict.code, "SNAPSHOT_MISMATCH", "a present but different snapshot is a known conflict");
  const empty = upstream("upstream-empty.json");
  const emptyReport = reportMod.runReport({
    session: makeSession(empty).session,
    params: baseParams(empty, { storeCodes: ["A", "B", "C", "D"] }),
  });
  assert.equal(emptyReport.status, "error");
  assert.equal(emptyReport.code, "UPSTREAM_EMPTY_RESULT", "a valid snapshot with no rows is still an empty result");

  // 恢复原日期后正常：报告与问答同批复用，合法缓存零原端调用。
  const restored = makeSession(v1);
  const restoredReport = reportMod.runReport({ session: restored.session, params: baseParams(v1) });
  const restoredAsk = askMod.runAsk({ session: restored.session, params: baseParams(v1), question });
  assert.equal(restoredReport.status, "ok");
  assert.equal(restoredReport.snapshotAt, "2026-12-01");
  assert.equal(restoredReport.rows.find((r: any) => r.storeCode === "A").net, 2);
  assert.equal(restoredAsk.status, "ok");
  assert.equal(restoredAsk.provenance.source, "same-batch-return");
  const restoredCache = makeSession(v1);
  const restoredFromCache = reportMod.runReport({ session: restoredCache.session, params: baseParams(v1), cachePath: legitPath });
  assert.equal(restoredFromCache.provenance.source, "cache");
  assert.equal(restoredCache.session.metrics.endpointCalls, 0);

  // 两入口 CLI：拒绝时退出 1、无未处理异常，--out/--out-html/--write-cache 指向的既有文件保持原样、不新建文件。
  const missing = structuredClone(v1);
  delete missing.asOf;
  const upstreamPath = join(temp, "upstream-missing-asof.json");
  writeFileSync(upstreamPath, JSON.stringify(missing, null, 2) + "\n");
  for (const consumer of ["report", "ask"]) {
    const outExisting = join(temp, `existing-${consumer}.json`);
    const htmlExisting = join(temp, `existing-${consumer}.html`);
    writeFileSync(outExisting, "KEEP-JSON\n");
    writeFileSync(htmlExisting, "KEEP-HTML\n");
    const newCache = join(temp, `new-${consumer}-cache.json`);
    const before = readdirSync(temp).sort();
    const res = spawnSync(
      process.execPath,
      [
        join(e03Root, "run.mjs"),
        "--enable-isolated-teaching",
        "--consumer",
        consumer,
        "--upstream",
        upstreamPath,
        "--out",
        outExisting,
        "--out-html",
        htmlExisting,
        "--write-cache",
        newCache,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(res.status, 1, `${consumer}: denial exits 1`);
    assert.equal(res.stderr, "", `${consumer}: no unhandled exception`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.status, "denied", `${consumer}: CLI denial`);
    assert.equal(parsed.code, "SNAPSHOT_MISSING", `${consumer}: CLI names the missing snapshot`);
    assert.equal(parsed.written, false, `${consumer}: nothing written`);
    assert.equal(hasData(parsed), false, `${consumer}: CLI output carries no business value`);
    assert.equal(readFileSync(outExisting, "utf8"), "KEEP-JSON\n", `${consumer}: existing --out file is not overwritten`);
    assert.equal(readFileSync(htmlExisting, "utf8"), "KEEP-HTML\n", `${consumer}: existing --out-html file is not overwritten`);
    assert.deepEqual(readdirSync(temp).sort(), before, `${consumer}: no new file is created`);
    assert.equal(existsSync(newCache), false, `${consumer}: no cache is written on denial`);
  }
});

test("PATCH-02 缓存 authorization 字段非数组：按无效缓存处理，仍获准才回原端；不归一化，同批与撤回优先，比较一次", (t) => {
  const temp = makeTempDir("sfde-e03-patch02-auth-shape-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const params = baseParams(v1);
  const question = "2026-11 比 2026-10 净增最多的门店是谁？";

  // 正规路径生成合法缓存：实际 ok 调用 + writeCacheFile（与 run.mjs --write-cache 同一实现）。
  const base = makeSession(v1);
  reportMod.runReport({ session: base.session, params });
  const baseCall = base.trace.find((c: any) => c.status === "ok");
  const legitPath = join(temp, "cache-legit.json");
  consumerMod.writeCacheFile(legitPath, baseCall, v1.authorization);
  const legit = readJson(legitPath);

  // 合法缓存：零原端调用。
  const legitSession = makeSession(v1);
  const legitReport = reportMod.runReport({ session: legitSession.session, params, cachePath: legitPath });
  assert.equal(legitReport.provenance.source, "cache");
  assert.equal(legitSession.session.metrics.endpointCalls, 0, "a trusted cache avoids the endpoint call");
  assert.equal(legitReport.rows.find((x: any) => x.storeCode === "A").net, 2);

  // 字段省略兼容：授权省略 storeCodes/periods 时写出的缓存仍被同一授权接受。
  const omitted = structuredClone(v1);
  delete omitted.authorization.storeCodes;
  delete omitted.authorization.periods;
  const omittedSession = makeSession(omitted);
  reportMod.runReport({ session: omittedSession.session, params });
  const omittedPath = join(temp, "cache-omitted.json");
  consumerMod.writeCacheFile(omittedPath, omittedSession.trace.find((c: any) => c.status === "ok"), omitted.authorization);
  const omittedRead = makeSession(omitted);
  const omittedReport = reportMod.runReport({ session: omittedRead.session, params, cachePath: omittedPath });
  assert.equal(omittedReport.provenance.source, "cache", "omitted grant fields stay compatible in the cache fingerprint");

  // 显式空范围是合法结构但内容不同：按 MISMATCH 拒用，不是 INVALID。
  const explicitEmptyPath = join(temp, "cache-explicit-empty.json");
  writeFileSync(explicitEmptyPath, JSON.stringify({ ...legit, authorization: { ...legit.authorization, storeCodes: [] } }, null, 2) + "\n");
  const explicitEmptySession = makeSession(v1);
  const explicitEmptyReport = reportMod.runReport({ session: explicitEmptySession.session, params, cachePath: explicitEmptyPath });
  assert.ok(explicitEmptyReport.provenance.cacheCheck.reasons.includes("CACHE_AUTHORIZATION_MISMATCH"));
  assert.equal(explicitEmptyReport.provenance.cacheCheck.reasons.includes("CACHE_AUTHORIZATION_INVALID"), false);

  // 四个字段分别改为对象、字符串、null 等非数组，以及整个 authorization 非对象：
  // 不抛异常，按无效缓存回原端；同批优先免重复原查询；比较只算一次；文件与当次授权都不被改写。
  const corruptions: Array<[string, unknown]> = [
    ["scope:object", { scope: { "store-month-summary": true } }],
    ["scope:string", { scope: "store-month-summary" }],
    ["purposes:object", { purposes: { "monthly-summary": true } }],
    ["storeCodes:object", { storeCodes: { A: 1 } }],
    ["storeCodes:null", { storeCodes: null }],
    ["periods:object", { periods: { "2026-10": 1 } }],
    ["status:blank", { status: "" }],
    ["authorization:string", "granted"],
    ["authorization:array", []],
  ];
  let corruptedPath = "";
  for (const [label, patch] of corruptions) {
    const replaceAuthorization = label.startsWith("authorization:");
    const cache = replaceAuthorization
      ? { ...legit, authorization: patch }
      : { ...legit, authorization: { ...legit.authorization, ...(patch as object) } };
    const path = join(temp, `cache-corrupt-${label.replace(/[^a-z]/g, "-")}.json`);
    writeFileSync(path, JSON.stringify(cache, null, 2) + "\n");
    const before = readFileSync(path, "utf8");
    const { session, endpoint } = makeSession(v1);
    const compareSpy = mock.method(session, "compare");
    let report: any = null;
    let ask: any = null;
    assert.doesNotThrow(() => {
      report = reportMod.runReport({ session, params, cachePath: path });
      ask = askMod.runAsk({ session, params, question, cachePath: path });
    }, `${label}: corrupted cache authorization must not throw`);
    assert.equal(report.status, "ok", `${label}: still authorized`);
    assert.equal(report.provenance.cacheCheck.accepted, false, `${label}: corrupted cache is rejected`);
    assert.ok(
      report.provenance.cacheCheck.reasons.includes("CACHE_AUTHORIZATION_INVALID"),
      `${label}: reasons ${JSON.stringify(report.provenance.cacheCheck.reasons)}`,
    );
    assert.equal(
      report.provenance.cacheCheck.reasons.includes("CACHE_AUTHORIZATION_MISMATCH"),
      false,
      `${label}: an illegal shape is not fingerprinted as if it were normalized`,
    );
    assert.equal(report.provenance.source, "endpoint-return", `${label}: falls back to the endpoint while authorized`);
    assert.equal(ask.status, "ok", `${label}: second entry still authorized`);
    assert.equal(ask.provenance.source, "same-batch-return", `${label}: the second entry reuses the same-batch return`);
    assert.equal(ask.provenance.cacheCheck, undefined, `${label}: same-batch return wins, cache is not re-read`);
    assert.equal(report.rows.find((r: any) => r.storeCode === "A").net, 2, `${label}: net stays 2`);
    assert.equal(session.metrics.endpointCalls, 1, `${label}: one endpoint call for both entries`);
    assert.equal(compareSpy.mock.callCount(), 1, `${label}: comparison computed once`);
    assert.equal(report.comparison, ask.comparison, `${label}: same comparison object`);
    assert.equal(readFileSync(path, "utf8"), before, `${label}: the corrupted cache file is never rewritten`);
    assert.deepEqual(endpoint.authorization, v1.authorization, `${label}: the current authorization is not normalized or mutated`);
    corruptedPath = path;
  }

  // 当次撤权优先：不读缓存、不写缓存、不改既有文件。
  const corruptBefore = readFileSync(corruptedPath, "utf8");
  const revoked = makeSession(v1);
  revoked.endpoint.setAuthorization({ status: "revoked", scope: [] });
  const revokedWrite = join(temp, "revoked-write.json");
  const revokedReport = reportMod.runReport({ session: revoked.session, params, cachePath: corruptedPath, writeCachePath: revokedWrite });
  const revokedAsk = askMod.runAsk({ session: revoked.session, params, question, cachePath: corruptedPath, writeCachePath: revokedWrite });
  for (const result of [revokedReport, revokedAsk]) {
    assert.equal(result.status, "denied");
    assert.equal(result.code, "SCOPE_DENIED", "revocation wins over any cache state");
    assert.equal(hasData(result), false);
    assert.equal(result.provenance.cacheCheck, undefined, "cache is not read after revocation");
  }
  assert.equal(readFileSync(corruptedPath, "utf8"), corruptBefore, "revocation does not modify the cache file");
  assert.equal(existsSync(revokedWrite), false, "revocation writes no cache");
  assert.equal(revoked.session.metrics.endpointCalls, 2, "only the two denied calls are recorded");

  // rows:{} 安全处理保留：按无效缓存回原端，不抛未处理异常。
  const rowsObjectPath = join(temp, "cache-rows-object.json");
  writeFileSync(rowsObjectPath, JSON.stringify({ ...legit, rows: {} }, null, 2) + "\n");
  const rowsSession = makeSession(v1);
  let rowsReport: any = null;
  assert.doesNotThrow(() => {
    rowsReport = reportMod.runReport({ session: rowsSession.session, params, cachePath: rowsObjectPath });
  }, "rows:{} must not throw");
  assert.equal(rowsReport.provenance.source, "endpoint-return");
  assert.deepEqual(rowsReport.provenance.cacheCheck.reasons, ["CACHE_INVALID"]);

  // 直接调用指纹时，非法结构给出类型化错误而不是 TypeError；合法授权的指纹保持不变。
  assert.throws(
    () => endpointMod.authorizationFingerprint({ status: "granted", scope: { "store-month-summary": true } }),
    (err: any) => err.code === "UPSTREAM_AUTHORIZATION_INVALID",
  );
  assert.equal(endpointMod.authorizationFingerprint(v1.authorization), endpointMod.authorizationFingerprint(structuredClone(v1.authorization)));
  assert.equal(endpointMod.authorizationFingerprint(omitted.authorization), endpointMod.authorizationFingerprint(structuredClone(omitted.authorization)));

  // CLI 正规入口：损坏缓存退出 0、无堆栈，回原端并在 cacheCheck 留下原因；撤回上游则退出 1 且不写缓存。
  const cli = join(e03Root, "run.mjs");
  const cliRes = spawnSync(
    process.execPath,
    [cli, "--enable-isolated-teaching", "--consumer", "report", "--upstream", join(e03Root, "input/upstream-v1.json"), "--cache", corruptedPath],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(cliRes.status, 0, `corrupted cache exits 0: ${cliRes.stderr.slice(0, 200)}`);
  assert.equal(cliRes.stderr, "", "no unhandled TypeError");
  const cliParsed = JSON.parse(cliRes.stdout);
  assert.equal(cliParsed.status, "ok");
  assert.equal(cliParsed.provenance.source, "endpoint-return");
  assert.ok(cliParsed.provenance.cacheCheck.reasons.includes("CACHE_AUTHORIZATION_INVALID"));
  const cliRevokedWrite = join(temp, "cli-revoked-write.json");
  const cliRevoked = spawnSync(
    process.execPath,
    [
      cli,
      "--enable-isolated-teaching",
      "--consumer",
      "ask",
      "--upstream",
      join(e03Root, "input/upstream-revoked.json"),
      "--cache",
      corruptedPath,
      "--write-cache",
      cliRevokedWrite,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(cliRevoked.status, 1);
  assert.equal(cliRevoked.stderr, "");
  const cliRevokedParsed = JSON.parse(cliRevoked.stdout);
  assert.equal(cliRevokedParsed.status, "denied");
  assert.equal(cliRevokedParsed.code, "SCOPE_DENIED");
  assert.equal(existsSync(cliRevokedWrite), false);
});

test("PATCH-02 附带：单月只返回获准事实，明确缺少比较期，不可自己对自己净增0或排名", (t) => {
  const temp = makeTempDir("sfde-e03-single-month-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const single = baseParams(v1, { periods: ["2026-11"] });
  const { session } = makeSession(v1);
  const report = reportMod.runReport({ session, params: single });
  const ask = askMod.runAsk({ session, params: single, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(report.status, "ok");
  assert.equal(report.snapshotAt, "2026-12-01");
  assert.deepEqual(
    [...new Set(report.normalized.rows.map((x: any) => x.values.period))],
    ["2026-11"],
    "single month only returns the requested month",
  );
  assert.ok(report.rows.every((x: any) => x.net === null), "single month has no net change");
  assert.deepEqual(report.ranking, [], "single month has no ranking");
  assert.equal(report.comparison.top, null, "single month has no top store");
  assert.equal(report.comparison.incomparable.length, 4, "all stores are incomparable without a comparison period");
  assert.ok(report.comparison.incomparable.every((x: any) => x.reason === "缺少比较期，不可比较"));
  assert.ok(report.comparison.limitations.some((x: string) => x.includes("缺少比较期")));
  assert.equal(ask.status, "ok");
  assert.match(ask.answer, /缺少比较期，不可比较/);
  assert.equal(ask.value, null, "no fabricated top store");
  assert.equal(ask.comparison.top, null);
  assert.deepEqual(ask.comparison.ranking, []);

  // 直接调用比较实现也必须把单月和重复单月视为缺少比较期。
  const rows = v1.stores.map((s: any) => ({ storeCode: s.storeCode, storeName: s.storeName, counts: s.counts }));
  for (const periods of [["2026-11"], ["2026-11", "2026-11"]]) {
    const comparison = compareMod.compareStores(rows, periods);
    assert.equal(comparison.top, null);
    assert.deepEqual(comparison.ranking, []);
    assert.equal(comparison.incomparable.length, 4);
    assert.ok(comparison.limitations.some((x: string) => x.includes("缺少比较期")));
  }
});

test("R05 同会话同有效批次：正序/反序只调一次原查询和一次compareStores，复用实际比较结果", (t) => {
  const temp = makeTempDir("sfde-e03-r05-once-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const params = baseParams(v1);

  for (const order of ["report-first", "ask-first"]) {
    const { trace, session } = makeSession(v1);
    const compareSpy = mock.method(session, "compare");
    let report: any;
    let ask: any;
    if (order === "report-first") {
      report = reportMod.runReport({ session, params });
      ask = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
    } else {
      ask = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
      report = reportMod.runReport({ session, params });
    }
    assert.equal(report.status, "ok");
    assert.equal(ask.status, "ok");
    assert.equal(trace.filter((c: any) => c.status === "ok").length, 1, `${order}: one endpoint call`);
    assert.equal(session.metrics.endpointCalls, 1, `${order}: one endpoint call by metric`);
    assert.equal(compareSpy.mock.callCount(), 1, `${order}: compareStores called once`);
    assert.equal(session.metrics.compareCalls, 1, `${order}: one comparison by metric`);
    assert.equal(report.comparison, ask.comparison, `${order}: both ends reuse the actual comparison object`);
    assert.equal(report.comparison.comparisonDigest, ask.comparison.comparisonDigest);
    assert.equal(report.comparison.rows.length, 4, "the reused comparison carries the actual rows");
    assert.equal(report.comparison.ranking[0].storeCode, "A");
  }

  // 独立预置响应与正常比较互不污染；预置替换后两端随动，异源拒绝。
  const { session } = makeSession(v1);
  const compareSpy = mock.method(session, "compare");
  const normalReport = reportMod.runReport({ session, params });
  const normalAsk = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(compareSpy.mock.callCount(), 1);
  const normalDigest = normalReport.comparison.comparisonDigest;
  const preset = {
    comparisonVersion: "e03-compare-preset-patch",
    sourceDigest: normalReport.provenance.returnDigest,
    comparisonDigest: "preset-patch-digest",
    periods: params.periods,
    rows: normalReport.comparison.rows.map((r: any) => ({ ...r, net: r.storeCode === "B" ? 999 : r.net })),
    ranking: [{ storeCode: "B", storeName: "乙", net: 999 }],
    top: { storeCode: "B", storeName: "乙", net: 999 },
    totals: normalReport.comparison.totals,
    incomparable: [],
    limitations: ["独立预置比较返回，仅用于证明两入口消费同一份 E 结果。"],
  };
  const presetReport = reportMod.runReport({ session, params, comparison: preset });
  const presetAsk = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？", comparison: preset });
  assert.equal(presetReport.comparison.comparisonDigest, "preset-patch-digest");
  assert.equal(presetAsk.comparison.comparisonDigest, "preset-patch-digest");
  assert.equal(presetReport.ranking[0].net, 999, "report follows the approved preset comparison");
  assert.equal(presetAsk.value.net, 999, "ask follows the same approved preset comparison");
  assert.equal(presetReport.rows.find((r: any) => r.storeCode === "B")["2026-11"], 12, "preset does not rewrite raw rows");
  assert.equal(compareSpy.mock.callCount(), 1, "preset comparison does not call compareStores");
  const normalAgain = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(normalAgain.comparison.comparisonDigest, normalDigest, "normal comparison is not polluted by the preset");
  assert.equal(normalAgain.comparison, normalAsk.comparison, "normal comparison object is reused after the preset");
  assert.equal(compareSpy.mock.callCount(), 1, "normal comparison was not recomputed");
  const badPreset = reportMod.runReport({ session, params, comparison: { ...preset, sourceDigest: "0".repeat(64) } });
  assert.equal(badPreset.status, "error", "preset from another source is rejected");
  assert.equal(badPreset.code, "COMPARISON_SOURCE_MISMATCH");

  // 显式故障分支独立：弃用返回和迟到旧缓存各自计算，不污染正常比较。
  const local = upstream("local-fallback.json");
  const faultAsk = askMod.runAsk({
    session,
    params,
    question: "2026-11 比 2026-10 净增最多的门店是谁？",
    fault: "discard-after-call",
    forceCall: true,
  });
  assert.equal(faultAsk.provenance.source, "local-recompute");
  assert.deepEqual(
    faultAsk.rows.map((r: any) => r.counts),
    local.rows.map((r: any) => r.counts),
    "discard-after-call uses the local fallback table",
  );
  assert.equal(compareSpy.mock.callCount(), 2, "the fault branch computes its own comparison");
  const afterFault = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(afterFault.comparison, normalAsk.comparison, "normal comparison is not polluted by the fault branch");
  assert.equal(compareSpy.mock.callCount(), 2, "normal comparison is still reused after the fault branch");

  const oldCachePath = join(temp, "cache-old.json");
  const oldSession = makeSession(v1);
  reportMod.runReport({ session: oldSession.session, params });
  consumerMod.writeCacheFile(oldCachePath, oldSession.trace.find((c: any) => c.status === "ok"), v1.authorization);
  const lateAsk = askMod.runAsk({
    session,
    params,
    question: "2026-11 比 2026-10 净增最多的门店是谁？",
    fault: "late-cache",
    cachePath: oldCachePath,
  });
  assert.equal(lateAsk.provenance.source, "late-cache");
  assert.equal(lateAsk.provenance.cacheVersion, "e03-v1");
  assert.equal(compareSpy.mock.callCount(), 3, "the late-cache branch computes its own comparison");
  const afterLate = askMod.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(afterLate.comparison, normalAsk.comparison, "normal comparison is not polluted by late-cache");
  assert.equal(compareSpy.mock.callCount(), 3, "normal comparison is still reused after late-cache");

  // 撤回优先：故障分支也不能绕过当次许可。
  session.endpoint.setAuthorization({ status: "revoked", scope: [] });
  const denied = askMod.runAsk({
    session,
    params,
    question: "2026-11 比 2026-10 净增最多的门店是谁？",
    fault: "late-cache",
    cachePath: oldCachePath,
  });
  assert.equal(denied.status, "denied");
  assert.equal(denied.code, "SCOPE_DENIED");
  assert.equal(hasData(denied), false);
  assert.equal(denied.provenance.source, "denied");
  assert.equal(denied.fault, undefined, "revocation suppresses the fault branch");
});

test("S05 查询示例改用真实 tools/reference-cli.mjs lookup 并可执行", (t) => {
  const skill = readFileSync(join(pkgRoot, "skills/sfde-reuse/SKILL.md"), "utf8");
  assert.ok(skill.includes("tools/reference-cli.mjs lookup"), "S05 query example uses the real reference CLI");
  assert.equal(skill.includes("tools/sfde.mjs lookup"), false, "S05 no longer points lookup at sfde.mjs");
  const outside = makeTempDir("sfde-s05-outside-");
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const cli = join(pkgRoot, "tools/reference-cli.mjs");
  const res = spawnSync(process.execPath, [cli, "lookup", "--query", "等价范围", "--depth", "topic", "--json"], {
    cwd: outside,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, `reference-cli lookup exits 0: ${res.stdout.slice(0, 300)} ${res.stderr.slice(0, 300)}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.matchedTopics[0].topicId, "topic-r07-compute-reuse");
  assert.ok(parsed.matchedTopics[0].fragments.some((f: any) => f.fragmentId === "frag-r07-two-ends-one-return"));
  assert.ok(parsed.sources.some((s: any) => s.sourceId === "sfde-b03-r07-v1"));
});

test("R07 文字与 S05 同步：三方快照、显式空授权、精确缓存覆盖、单月不可比较、一次比较", () => {
  const skill = readFileSync(join(pkgRoot, "skills/sfde-reuse/SKILL.md"), "utf8");
  const practice = readFileSync(join(pkgRoot, "references/sources/sfde-b03-r07-v1.md"), "utf8");
  const fragment = readFileSync(join(pkgRoot, "references/fragments/r07-two-ends-one-return.md"), "utf8");
  for (const [label, text] of [
    ["skill", skill],
    ["practice", practice],
    ["fragment", fragment],
  ] as const) {
    for (const needle of ["显式空数组", "精确覆盖", "缺少比较期", "一次比较", "撤回后重调"]) {
      assert.ok(text.includes(needle), `${label} carries ${needle}`);
    }
  }
});
