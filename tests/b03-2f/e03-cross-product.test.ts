// B03-2F · SFDE-09A E03: explicit isolated teaching product. Proves two ends consume the same
// controlled return, detects call-then-discard, late stale cache, revocation without old values,
// unauthorized zero side effects, and field-upgrade rejection/fix/rollback. Assertions derive
// values from the synthetic input and the actual call trace, not from expected files, branch
// labels or hardcoded outputs.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";
import { paramsKey } from "../../resources/examples/e03/endpoint.mjs";

const pkgRoot = ensureMinimalPackage();
const e03Root = join(pkgRoot, "resources/examples/e03");
const cli = join(e03Root, "run.mjs");
const e03Endpoint = await import(pathToFileURL(join(e03Root, "endpoint.mjs")).href);
const e03Consumer = await import(pathToFileURL(join(e03Root, "consumer.mjs")).href);
const e03Report = await import(pathToFileURL(join(e03Root, "report.mjs")).href);
const e03Ask = await import(pathToFileURL(join(e03Root, "ask.mjs")).href);

const E03_FILES = [
  "README.md",
  "ask.mjs",
  "consumer.mjs",
  "compare.mjs",
  "endpoint.mjs",
  "manifest.json",
  "report.mjs",
  "run.mjs",
  "self-check.mjs",
  "expected/expected-v1.json",
  "expected/rules.json",
  "input/local-fallback.json",
  "input/upstream-denied.json",
  "input/upstream-empty.json",
  "input/upstream-revoked.json",
  "input/upstream-90d.json",
  "input/upstream-v1.json",
  "input/upstream-v2-compatible.json",
  "input/upstream-v2-incompatible.json",
];

function runE3(args: string[], cwd = pkgRoot, entry = cli) {
  const res = spawnSync(process.execPath, [entry, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  let parsed: any = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, parsed };
}

function expectedReportRows(upstream: any) {
  const periods = upstream.periods as string[];
  return upstream.stores.map((s: any) => {
    const source = s.counts ?? s.monthlyCounts ?? {};
    const counts = Object.fromEntries(periods.map((p) => [p, source[p] ?? null]));
    const first = counts[periods[0]];
    const last = counts[periods[periods.length - 1]];
    return {
      storeCode: s.storeCode,
      storeName: s.storeName,
      ...counts,
      net: first !== null && last !== null ? last - first : null,
    };
  });
}

function expectedAskValue(upstream: any) {
  const periods = upstream.periods as string[];
  const ranked = upstream.stores
    .map((s: any) => {
      const source = s.counts ?? s.monthlyCounts ?? {};
      const first = source[periods[0]] ?? null;
      const last = source[periods[periods.length - 1]] ?? null;
      return {
        storeCode: s.storeCode,
        storeName: s.storeName,
        net: first !== null && last !== null ? last - first : null,
      };
    })
    .filter((r: any) => r.net !== null)
    .sort((a: any, b: any) => b.net - a.net || a.storeCode.localeCompare(b.storeCode));
  const top = ranked[0];
  return top ? { storeCode: top.storeCode, storeName: top.storeName, net: top.net } : null;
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

function upstream(name: string) {
  return readJson(join(e03Root, "input", name));
}

test("B03-2F E03 交付目录、清单与边界：合成身份、显式启用、公共依赖、无网络、未注册正式连接", () => {
  for (const f of E03_FILES) {
    assert.equal(existsSync(join(e03Root, f)), true, `package has ${f}`);
  }
  const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
  for (const f of E03_FILES) {
    assert.ok(
      allow.files.some((x: any) => x.source === `resources/examples/e03/${f}` && x.spec === "SFDE-09"),
      `allowlist declares ${f}`,
    );
  }
  const manifest = readJson(join(e03Root, "manifest.json"));
  assert.equal(manifest.format, "sfde-e03-teaching-product");
  assert.equal(manifest.teachingScope, "synthetic-teaching");
  assert.equal(manifest.syntheticIdentity, "synthetic-e03-original-product");
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(manifest.explicitFaults, ["discard-after-call", "late-cache"]);
  const deps = manifest.publicDependencies.map((d: any) => d.path);
  assert.ok(deps.includes("tools/lib/result/render.mjs"), "10A renderer declared");
  assert.ok(deps.includes("tools/sfde.mjs"), "T05 CLI declared");
  assert.ok(deps.includes("schemas/"), "T05 schemas declared");
  const readme = readFileSync(join(e03Root, "README.md"), "utf8");
  for (const needle of ["E03 隔离教学", "合成身份", "不复刻 E02", "不登记为正式连接", "--enable-isolated-teaching", "--self-check"]) {
    assert.ok(readme.includes(needle), `README carries ${needle}`);
  }
  for (const bad of ["真实企业连接已接通", "真实产品入口已接通"]) {
    assert.equal(readme.includes(bad), false, `README must not claim ${bad}`);
  }
  const mcp = readJson(join(pkgRoot, ".mcp.json"));
  assert.equal(JSON.stringify(mcp).includes("e03"), false, "E03 is not registered as an MCP connection");
  for (const f of E03_FILES.filter((x) => x.endsWith(".mjs"))) {
    const text = readFileSync(join(e03Root, f), "utf8");
    assert.equal(/\bfetch\s*\(/.test(text), false, `${f} does not use fetch`);
    assert.equal(/https?:\/\//.test(text), false, `${f} does not contain http(s) URLs`);
  }
  for (const f of ["endpoint.mjs", "consumer.mjs", "report.mjs", "ask.mjs", "run.mjs"]) {
    const text = readFileSync(join(e03Root, f), "utf8");
    assert.equal(text.includes("expected-v1.json"), false, `${f} does not read public expectations`);
    assert.equal(text.includes("expected/rules.json"), false, `${f} does not read T05 rules`);
  }
});

test("B03-2F E03 离线自检：正确分支通过，两个显式故障被识别，T05 与 10A 复用在位", () => {
  const res = runE3(["--self-check"]);
  assert.equal(res.exitCode, 0, `self-check exits 0: ${res.stdout.slice(0, 600)}`);
  assert.equal(res.parsed.ok, true);
  assert.deepEqual(res.parsed.detectedFaults, ["DISCARDED_RETURN", "STALE_CACHE"]);
  assert.equal(res.parsed.unexpectedFindings.length, 0);
  for (const id of [
    "baseline-report-ok",
    "baseline-ask-ok",
    "baseline-same-call-and-digest",
    "baseline-one-call-two-consumers",
    "baseline-values-match-upstream",
    "baseline-t05-independent-expectation",
    "baseline-10a-render",
    "change-report-follows",
    "change-ask-follows",
    "discard-initial-same-value",
    "discard-call-recorded-with-return",
    "discard-after-change-ask-stale",
    "discard-detected-by-value",
    "stale-cache-ignored-by-correct-branch",
    "late-cache-uses-old-value",
    "late-cache-detected-by-version",
    "revoked-no-old-values",
    "revoked-no-output-file",
    "unauthorized-zero-side-effects",
    "upgrade-incompatible-rejected",
    "upgrade-fix-adapter",
    "rollback-baseline",
  ]) {
    assert.ok(res.parsed.checks.some((c: any) => c.id === id && c.ok === true), `self-check passes ${id}`);
  }
  for (const t05 of res.parsed.t05) {
    assert.equal(t05.status, "ok", `${t05.id} T05 status ok`);
    assert.equal(t05.mismatchCount, 0, `${t05.id} T05 mismatch 0`);
  }
});

test("B03-2F E03 独立目录：只带交付目录与声明公共依赖，离开仓库源码仍能完成自检", (t) => {
  const root = makeTempDir("sfde-e03-standalone-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const rel of [
    "resources/examples/e03",
    "tools",
    "schemas",
    "resources/build-templates/comparison-view",
    "package.json",
    "release/release-record.json",
  ]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(pkgRoot, rel), join(root, rel), { recursive: true });
  }
  const entry = join(root, "resources/examples/e03/run.mjs");
  const res = runE3(["--self-check"], root, entry);
  assert.equal(res.exitCode, 0, `standalone self-check exits 0: ${res.stdout.slice(0, 600)}`);
  assert.equal(res.parsed.ok, true);
  assert.deepEqual(res.parsed.detectedFaults, ["DISCARDED_RETURN", "STALE_CACHE"]);
});

test("B03-2F E03 正确分支：报告与问答消费同一受控返回；改上游两端随动；不启用则拒绝", (t) => {
  const temp = makeTempDir("sfde-e03-correct-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const blocked = runE3(["--consumer", "report", "--upstream", join(e03Root, "input/upstream-v1.json")]);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.parsed.code, "ISOLATED_TEACHING_NOT_ENABLED");

  const report = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-v1.json"),
    "--trace",
  ]);
  const ask = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "ask",
    "--upstream",
    join(e03Root, "input/upstream-v1.json"),
    "--trace",
  ]);
  assert.equal(report.parsed.status, "ok", report.stdout.slice(0, 300));
  assert.equal(ask.parsed.status, "ok", ask.stdout.slice(0, 300));
  assert.deepEqual(report.parsed.provenance.params, ask.parsed.provenance.params, "both ends sent the same params");
  assert.equal(report.parsed.provenance.upstreamVersion, "e03-v1");
  assert.equal(ask.parsed.provenance.upstreamVersion, "e03-v1");
  assert.equal(report.parsed.provenance.returnDigest, ask.parsed.provenance.returnDigest, "both ends consumed the same return digest");
  assert.deepEqual(report.parsed.rows, expectedReportRows(v1));
  assert.deepEqual(ask.parsed.value, expectedAskValue(v1));
  for (const forbidden of ["名单", "roster", "individuals", "businessActions", "派单"]) {
    assert.equal(JSON.stringify(ask.parsed).includes(forbidden), false, `E03 ask must not output ${forbidden}`);
  }
  assert.ok(report.parsed.html.includes("sfde-result"), "report uses the 10A renderer payload");
  for (const s of v1.stores) assert.ok(report.parsed.html.includes(s.storeCode), `10A HTML shows ${s.storeCode}`);

  const changed = structuredClone(v1);
  changed.version = "e03-v1b";
  changed.stores[0].counts["2026-11"] = 15;
  changed.stores[1].counts["2026-11"] = 14;
  const changedPath = join(temp, "upstream-v1b.json");
  writeFileSync(changedPath, JSON.stringify(changed, null, 2) + "\n");
  const report2 = runE3(["--enable-isolated-teaching", "--consumer", "report", "--upstream", changedPath, "--trace"]);
  const ask2 = runE3(["--enable-isolated-teaching", "--consumer", "ask", "--upstream", changedPath, "--trace"]);
  assert.equal(report2.parsed.status, "ok");
  assert.equal(ask2.parsed.status, "ok");
  assert.deepEqual(report2.parsed.rows, expectedReportRows(changed));
  assert.deepEqual(ask2.parsed.value, expectedAskValue(changed));
  assert.equal(report2.parsed.provenance.upstreamVersion, "e03-v1b");
  assert.equal(ask2.parsed.provenance.upstreamVersion, "e03-v1b");
  assert.notDeepEqual(report2.parsed.rows, expectedReportRows(v1), "changed upstream changes both ends");
});

test("B03-2F E03 调用后弃用：初值同值，上游改变后问答仍用本地旧值；调用记录证明已调用新版本", (t) => {
  const temp = makeTempDir("sfde-e03-discard-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const local = upstream("local-fallback.json");
  const report = runE3(["--enable-isolated-teaching", "--consumer", "report", "--upstream", join(e03Root, "input/upstream-v1.json"), "--trace"]);
  const ask = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "ask",
    "--upstream",
    join(e03Root, "input/upstream-v1.json"),
    "--fault",
    "discard-after-call",
    "--trace",
  ]);
  assert.equal(report.parsed.status, "ok");
  assert.equal(ask.parsed.status, "ok");
  assert.deepEqual(report.parsed.rows, expectedReportRows(v1));
  assert.deepEqual(ask.parsed.rows.map((r: any) => r.counts), local.rows.map((r: any) => r.counts), "initial value equals local fallback");
  assert.equal(ask.parsed.provenance.source, "local-recompute");
  const askCall = ask.parsed.trace.find((c: any) => c.callId === ask.parsed.provenance.callId);
  assert.equal(askCall.status, "ok", "the faulty end still called the original");
  assert.equal(ask.parsed.provenance.returnDigest, askCall.returnDigest, "the discarded return is recorded");

  const changed = structuredClone(v1);
  changed.version = "e03-v1b";
  changed.stores[0].counts["2026-11"] = 15;
  changed.stores[1].counts["2026-11"] = 14;
  const changedPath = join(temp, "upstream-v1b.json");
  writeFileSync(changedPath, JSON.stringify(changed, null, 2) + "\n");
  const report2 = runE3(["--enable-isolated-teaching", "--consumer", "report", "--upstream", changedPath, "--trace"]);
  const ask2 = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "ask",
    "--upstream",
    changedPath,
    "--fault",
    "discard-after-call",
    "--trace",
  ]);
  const ask2Call = ask2.parsed.trace.find((c: any) => c.callId === ask2.parsed.provenance.callId);
  assert.deepEqual(report2.parsed.rows, expectedReportRows(changed), "report follows the upstream change");
  assert.deepEqual(ask2.parsed.rows.map((r: any) => r.counts), local.rows.map((r: any) => r.counts), "faulty end stays on the local old value");
  assert.notDeepEqual(
    ask2.parsed.rows.map((r: any) => r.counts),
    ask2Call.data.rows.map((r: any) => r.counts),
    "consumed value differs from the actual return",
  );
  assert.equal(ask2Call.upstreamVersion, "e03-v1b", "the call did reach the new upstream version");
  assert.equal(ask2.parsed.provenance.returnDigest, ask2Call.returnDigest);
});

test("B03-2F E03 迟到旧缓存：正确分支忽略旧缓存，故障分支用旧值且版本倒退可核", (t) => {
  const temp = makeTempDir("sfde-e03-cache-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const local = upstream("local-fallback.json");
  const cachePath = join(temp, "cache-v1.json");
  const cacheWrite = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-v1.json"),
    "--write-cache",
    cachePath,
    "--trace",
  ]);
  assert.equal(cacheWrite.parsed.status, "ok");
  assert.equal(cacheWrite.parsed.provenance.cacheWritten, cachePath, "--write-cache records the cache path");
  const writtenCache = readJson(cachePath);
  assert.equal(writtenCache.format, "sfde-e03-cache");
  assert.equal(writtenCache.returnDigest, cacheWrite.parsed.provenance.returnDigest);
  const changed = structuredClone(v1);
  changed.version = "e03-v1b";
  changed.stores[0].counts["2026-11"] = 15;
  changed.stores[1].counts["2026-11"] = 14;
  const changedPath = join(temp, "upstream-v1b.json");
  writeFileSync(changedPath, JSON.stringify(changed, null, 2) + "\n");

  const correct = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    changedPath,
    "--cache",
    cachePath,
    "--trace",
  ]);
  assert.equal(correct.parsed.status, "ok");
  assert.deepEqual(correct.parsed.rows, expectedReportRows(changed), "correct branch ignores stale cache");
  assert.equal(correct.parsed.provenance.source, "endpoint-return");

  const late = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    changedPath,
    "--cache",
    cachePath,
    "--fault",
    "late-cache",
    "--trace",
  ]);
  const lateCall = late.parsed.trace.find((c: any) => c.callId === late.parsed.provenance.callId);
  assert.equal(late.parsed.status, "ok");
  assert.deepEqual(
    late.parsed.rows.map((r: any) => r["2026-10"]),
    local.rows.map((r: any) => r.counts["2026-10"]),
    "late-cache branch uses the old cache value",
  );
  assert.equal(late.parsed.provenance.source, "late-cache");
  assert.equal(late.parsed.provenance.cacheVersion, "e03-v1");
  assert.equal(late.parsed.provenance.upstreamVersion, "e03-v1b");
  assert.equal(lateCall.upstreamVersion, "e03-v1b", "the late-cache branch still called the new upstream");
});

test("B03-2F E03 撤回与无权：不读旧值、无业务数据、无输出文件；拒绝调用 data 为 null", (t) => {
  const temp = makeTempDir("sfde-e03-revoked-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cachePath = join(temp, "cache-v1.json");
  writeFileSync(
    cachePath,
    JSON.stringify({
      upstreamVersion: "e03-v1",
      paramsKey: paramsKey({
        storeCodes: ["A", "B", "C", "D"],
        periods: ["2026-10", "2026-11"],
        asOf: "2026-12-01",
        purpose: "monthly-summary",
      }),
      schemaVersion: 1,
      rows: upstream("local-fallback.json").rows,
      returnDigest: "0".repeat(64),
    }) + "\n",
  );
  const revokedOut = join(temp, "revoked-out.json");
  const revoked = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-revoked.json"),
    "--cache",
    cachePath,
    "--out",
    revokedOut,
    "--trace",
  ]);
  assert.equal(revoked.exitCode, 1);
  assert.equal(revoked.parsed.status, "denied");
  assert.equal(revoked.parsed.code, "SCOPE_DENIED");
  assert.equal(existsSync(revokedOut), false, "revoked request writes no output file");
  assert.equal(hasData(revoked.parsed), false, "revoked response carries no old values");
  assert.ok(revoked.parsed.trace.every((c: any) => c.status === "denied" && c.data === null));

  const deniedOut = join(temp, "denied-out.json");
  const denied = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-denied.json"),
    "--out",
    deniedOut,
    "--trace",
  ]);
  assert.equal(denied.exitCode, 1);
  assert.equal(denied.parsed.status, "denied");
  assert.equal(denied.parsed.code, "SCOPE_DENIED");
  assert.equal(existsSync(deniedOut), false, "unauthorized request writes no output file");
  assert.equal(hasData(denied.parsed), false, "unauthorized response carries no data");
  assert.ok(denied.parsed.trace.every((c: any) => c.status === "denied" && c.data === null));
});

test("B03-2F E03 字段升级：不兼容拒绝且无输出；v2 适配修复；回退恢复基线；兼容 v2 默认可读", (t) => {
  const temp = makeTempDir("sfde-e03-upgrade-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const v2Incompatible = upstream("upstream-v2-incompatible.json");
  const v2Compatible = upstream("upstream-v2-compatible.json");
  const badOut = join(temp, "v2-incompatible-out.json");
  const bad = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-v2-incompatible.json"),
    "--out",
    badOut,
    "--trace",
  ]);
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.parsed.status, "error");
  assert.equal(bad.parsed.code, "UPSTREAM_SCHEMA_INCOMPATIBLE");
  assert.equal(existsSync(badOut), false, "incompatible upgrade writes no output");
  assert.equal(bad.parsed.trace[0].schemaVersion, 2, "the incompatible v2 call is recorded");

  const fixed = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-v2-incompatible.json"),
    "--adapter",
    "v2",
    "--trace",
  ]);
  assert.equal(fixed.parsed.status, "ok", fixed.stdout.slice(0, 300));
  assert.deepEqual(fixed.parsed.rows, expectedReportRows(v2Incompatible));
  assert.equal(fixed.parsed.provenance.upstreamVersion, "e03-v2-incompatible");

  const compatible = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-v2-compatible.json"),
    "--trace",
  ]);
  assert.equal(compatible.parsed.status, "ok", compatible.stdout.slice(0, 300));
  assert.deepEqual(compatible.parsed.rows, expectedReportRows(v2Compatible));
  assert.equal(compatible.parsed.provenance.upstreamVersion, "e03-v2-compatible");

  const rollback = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-v1.json"),
    "--trace",
  ]);
  assert.equal(rollback.parsed.status, "ok");
  assert.deepEqual(rollback.parsed.rows, expectedReportRows(v1), "rollback restores the v1 baseline");
});

test("B03-2F E03 10A 展示与 T05 独立预期：HTML 显示上游值，T05 比较为 ok", (t) => {
  const temp = makeTempDir("sfde-e03-render-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const htmlPath = join(temp, "report.html");
  const report = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-v1.json"),
    "--out-html",
    htmlPath,
  ]);
  assert.equal(report.parsed.status, "ok");
  assert.equal(existsSync(htmlPath), true, "10A HTML written");
  const html = readFileSync(htmlPath, "utf8");
  assert.ok(html.includes("sfde-result"), "10A result payload present");
  for (const s of v1.stores) assert.ok(html.includes(s.storeCode), `10A HTML shows ${s.storeCode}`);
  const observed = v1.stores.flatMap((s: any) => Object.values(s.counts).filter((v: any) => v !== null));
  for (const v of observed) assert.ok(html.includes(String(v)), `10A HTML shows ${v}`);

  const self = runE3(["--self-check"]);
  assert.equal(self.parsed.ok, true);
  assert.ok(self.parsed.t05.length >= 2);
  for (const t05 of self.parsed.t05) {
    assert.equal(t05.status, "ok");
    assert.equal(t05.mismatchCount, 0);
  }
});

function baseParams(upstream: any) {
  return {
    storeCodes: upstream.stores.map((s: any) => s.storeCode),
    periods: upstream.periods,
    asOf: upstream.asOf,
    purpose: "monthly-summary",
  };
}

function runInProcess(upstreamObj: any, params: any, opts: any = {}) {
  const trace: any[] = [];
  const endpoint = e03Endpoint.createEndpoint({ upstream: upstreamObj, trace });
  const session = e03Consumer.createSession({ endpoint, trace });
  const report = e03Report.runReport({ session, params, ...opts });
  return { trace, endpoint, session, report };
}

test("B03-2F E03 R03 当次许可：scope 空/无关、目的无关、对象/期间/快照不符均拒绝；单月不越期；空结果与字段不兼容分开", async (t) => {
  const temp = makeTempDir("sfde-e03-r03-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const params = baseParams(v1);

  const scopeEmpty = structuredClone(v1);
  scopeEmpty.authorization.scope = [];
  let r = runInProcess(scopeEmpty, params);
  assert.equal(r.report.status, "denied");
  assert.equal(r.report.code, "SCOPE_DENIED");
  assert.equal(hasData(r.report), false, "granted with empty scope carries no data");

  const unrelatedScope = structuredClone(v1);
  unrelatedScope.authorization.scope = ["store-roster"];
  r = runInProcess(unrelatedScope, params);
  assert.equal(r.report.status, "denied");
  assert.equal(r.report.code, "SCOPE_DENIED", "unrelated scope is rejected");

  r = runInProcess(v1, { ...params, purpose: "marketing-outreach" });
  assert.equal(r.report.status, "denied");
  assert.equal(r.report.code, "PURPOSE_NOT_ALLOWED", "unrelated purpose is rejected");

  r = runInProcess(v1, { ...params, storeCodes: [...params.storeCodes, "Z"] });
  assert.equal(r.report.status, "denied");
  assert.equal(r.report.code, "OBJECT_NOT_COVERED", "object outside the authorization is rejected");

  r = runInProcess(v1, { ...params, periods: ["2026-10", "2026-11", "2026-12"] });
  assert.equal(r.report.status, "denied");
  assert.equal(r.report.code, "PERIOD_NOT_COVERED", "period outside the authorization is rejected");

  r = runInProcess(v1, { ...params, asOf: "2026-11-01" });
  assert.equal(r.report.status, "denied");
  assert.equal(r.report.code, "SNAPSHOT_MISMATCH", "request 11-01 must not relabel an actual 12-01 snapshot");
  assert.equal(r.report.provenance.requested.asOf, "2026-11-01");
  assert.equal(r.report.provenance.actual.asOf, "2026-12-01");
  assert.equal(hasData(r.report), false);

  r = runInProcess(v1, { ...params, periods: ["2026-11"] });
  assert.equal(r.report.status, "ok");
  assert.deepEqual([...new Set(r.report.normalized.rows.map((x: any) => x.values.period))], ["2026-11"], "single month does not overreach");
  assert.equal(r.report.rows.some((x: any) => "2026-10" in x), false, "single-month report has no 2026-10 column");
  assert.equal(r.trace[0].data.periods.length, 1, "raw return only covers the requested month");

  const empty = upstream("upstream-empty.json");
  r = runInProcess(empty, { ...params, storeCodes: ["A", "B", "C", "D"], periods: empty.periods, asOf: empty.asOf });
  assert.equal(r.report.status, "error");
  assert.equal(r.report.code, "UPSTREAM_EMPTY_RESULT", "empty result is separated from field incompatibility");

  const v2Incompatible = upstream("upstream-v2-incompatible.json");
  r = runInProcess(v2Incompatible, { ...params, periods: v2Incompatible.periods, asOf: v2Incompatible.asOf });
  assert.equal(r.report.status, "error");
  assert.equal(r.report.code, "UPSTREAM_SCHEMA_INCOMPATIBLE", "field incompatibility is separated from empty result");

  const existing = join(temp, "existing.json");
  const sentinel = "EXISTING-SENTINEL\n";
  writeFileSync(existing, sentinel);
  const revoked = upstream("upstream-revoked.json");
  const trace2: any[] = [];
  const endpoint2 = e03Endpoint.createEndpoint({ upstream: revoked, trace: trace2 });
  const session2 = e03Consumer.createSession({ endpoint: endpoint2, trace: trace2 });
  const revokedReport = e03Report.runReport({ session: session2, params, cachePath: join(temp, "missing-cache.json") });
  assert.equal(revokedReport.status, "denied");
  assert.equal(readFileSync(existing, "utf8"), sentinel, "revocation preserves an existing output file");
  assert.ok(trace2.every((c: any) => c.status === "denied" && c.data === null));

  const existingOut = join(temp, "existing-cli-out.json");
  writeFileSync(existingOut, "KEEP-EXISTING\n");
  const noCache = join(temp, "must-not-be-written.json");
  const revokedCli = runE3([
    "--enable-isolated-teaching",
    "--consumer",
    "report",
    "--upstream",
    join(e03Root, "input/upstream-revoked.json"),
    "--out",
    existingOut,
    "--write-cache",
    noCache,
    "--trace",
  ]);
  assert.equal(revokedCli.exitCode, 1);
  assert.equal(revokedCli.parsed.status, "denied");
  assert.equal(readFileSync(existingOut, "utf8"), "KEEP-EXISTING\n", "CLI revocation preserves the existing --out file");
  assert.equal(existsSync(noCache), false, "revocation writes no cache file");

  const trace3: any[] = [];
  const endpoint3 = e03Endpoint.createEndpoint({ upstream: v1, trace: trace3 });
  const session3 = e03Consumer.createSession({ endpoint: endpoint3, trace: trace3 });
  const first = e03Report.runReport({ session: session3, params });
  endpoint3.setAuthorization({ status: "revoked", scope: [] });
  const second = e03Ask.runAsk({ session: session3, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(first.status, "ok");
  assert.equal(second.status, "denied", "same-batch reuse re-checks the current permission first");
  assert.equal(second.code, "SCOPE_DENIED");
  assert.equal(trace3.filter((c: any) => c.status === "denied").length, 1);
});

test("B03-2F E03 R04 缓存可信：改内容保留原摘要的缓存被拒用并回原端；合法缓存零调用；同批免多调；授权变更拒用", async (t) => {
  const temp = makeTempDir("sfde-e03-r04-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const params = baseParams(v1);
  const cachePath = join(temp, "cache-v1.json");

  const trace: any[] = [];
  const endpoint = e03Endpoint.createEndpoint({ upstream: v1, trace });
  const session = e03Consumer.createSession({ endpoint, trace });
  const first = e03Report.runReport({ session, params });
  assert.equal(first.status, "ok");
  const call = trace.find((c: any) => c.status === "ok");
  e03Consumer.writeCacheFile(cachePath, call, v1.authorization);
  const written = readJson(cachePath);
  assert.equal(written.format, "sfde-e03-cache");
  assert.equal(written.returnDigest, call.returnDigest);
  assert.deepEqual(written.authorization.scope, ["store-month-summary"]);

  const trace2: any[] = [];
  const endpoint2 = e03Endpoint.createEndpoint({ upstream: v1, trace: trace2 });
  const session2 = e03Consumer.createSession({ endpoint: endpoint2, trace: trace2 });
  const cached = e03Report.runReport({ session: session2, params, cachePath });
  assert.equal(cached.status, "ok");
  assert.equal(cached.provenance.source, "cache");
  assert.equal(cached.provenance.callId, null);
  assert.equal(trace2.length, 0, "a trusted cache avoids the endpoint call");

  const tampered = JSON.parse(readFileSync(cachePath, "utf8"));
  tampered.rows.find((r: any) => r.storeCode === "A").counts["2026-11"] = 99;
  const tamperedPath = join(temp, "cache-tampered.json");
  writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2) + "\n");
  const trace3: any[] = [];
  const endpoint3 = e03Endpoint.createEndpoint({ upstream: v1, trace: trace3 });
  const session3 = e03Consumer.createSession({ endpoint: endpoint3, trace: trace3 });
  const rejected = e03Report.runReport({ session: session3, params, cachePath: tamperedPath });
  assert.equal(rejected.status, "ok");
  assert.equal(rejected.rows.find((r: any) => r.storeCode === "A").net, 2, "tampered 99 must not become net 91");
  assert.equal(rejected.provenance.source, "endpoint-return");
  assert.equal(rejected.provenance.cacheCheck.accepted, false);
  assert.ok(rejected.provenance.cacheCheck.reasons.includes("CACHE_DIGEST_MISMATCH"));
  assert.equal(trace3.filter((c: any) => c.status === "ok").length, 1, "untrusted cache falls back to the endpoint");

  const wrongAuth = JSON.parse(readFileSync(cachePath, "utf8"));
  wrongAuth.authorization.scope = ["store-roster"];
  const wrongAuthPath = join(temp, "cache-wrong-auth.json");
  writeFileSync(wrongAuthPath, JSON.stringify(wrongAuth, null, 2) + "\n");
  const trace4: any[] = [];
  const endpoint4 = e03Endpoint.createEndpoint({ upstream: v1, trace: trace4 });
  const session4 = e03Consumer.createSession({ endpoint: endpoint4, trace: trace4 });
  const wrongAuthReport = e03Report.runReport({ session: session4, params, cachePath: wrongAuthPath });
  assert.equal(wrongAuthReport.provenance.source, "endpoint-return");
  assert.ok(wrongAuthReport.provenance.cacheCheck.reasons.includes("CACHE_AUTHORIZATION_MISMATCH"));

  const trace5: any[] = [];
  const endpoint5 = e03Endpoint.createEndpoint({ upstream: v1, trace: trace5 });
  const session5 = e03Consumer.createSession({ endpoint: endpoint5, trace: trace5 });
  const report5 = e03Report.runReport({ session: session5, params });
  const ask5 = e03Ask.runAsk({ session: session5, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(report5.status, "ok");
  assert.equal(ask5.status, "ok");
  assert.equal(trace5.filter((c: any) => c.status === "ok").length, 1, "legitimate same-batch reuse avoids a second call");
  assert.equal(ask5.provenance.source, "same-batch-return");
});

test("B03-2F E03 R04 缓存覆盖：参数、schema、对象、期间任一不符都拒用并回原端", async (t) => {
  const temp = makeTempDir("sfde-e03-r04-cover-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const params = baseParams(v1);
  const trace: any[] = [];
  const endpoint = e03Endpoint.createEndpoint({ upstream: v1, trace });
  const session = e03Consumer.createSession({ endpoint, trace });
  e03Report.runReport({ session, params });
  const call = trace.find((c: any) => c.status === "ok");
  const basePath = join(temp, "cache-base.json");
  e03Consumer.writeCacheFile(basePath, call, v1.authorization);
  const base = JSON.parse(readFileSync(basePath, "utf8"));

  const cases: Array<{ name: string; mutate: (c: any) => void; reason: string }> = [
    { name: "params", mutate: (c) => (c.paramsKey = "wrong-params"), reason: "CACHE_PARAMS_MISMATCH" },
    { name: "schema", mutate: (c) => (c.schemaVersion = 2), reason: "CACHE_SCHEMA_MISMATCH" },
    { name: "object", mutate: (c) => (c.rows = c.rows.filter((r: any) => r.storeCode !== "D")), reason: "CACHE_OBJECT_NOT_COVERED" },
    { name: "period", mutate: (c) => (c.periods = ["2026-10"]), reason: "CACHE_PERIOD_NOT_COVERED" },
  ];
  for (const item of cases) {
    const cache = structuredClone(base);
    item.mutate(cache);
    const path = join(temp, `cache-${item.name}.json`);
    writeFileSync(path, JSON.stringify(cache, null, 2) + "\n");
    const traceX: any[] = [];
    const endpointX = e03Endpoint.createEndpoint({ upstream: v1, trace: traceX });
    const sessionX = e03Consumer.createSession({ endpoint: endpointX, trace: traceX });
    const report = e03Report.runReport({ session: sessionX, params, cachePath: path });
    assert.equal(report.status, "ok", `${item.name} mismatch still returns a result from the endpoint`);
    assert.equal(report.provenance.source, "endpoint-return", `${item.name} mismatch rejects the cache`);
    assert.ok(report.provenance.cacheCheck.reasons.includes(item.reason), `${item.name} mismatch reports ${item.reason}`);
    assert.equal(traceX.filter((c: any) => c.status === "ok").length, 1, `${item.name} mismatch calls the endpoint once`);
  }
});

test("B03-2F E03 R05 比较E：两入口消费同一 comparisonDigest；乙改37净增25两端随动；独立预置比较返回两端同变而原行不变", async (t) => {
  const temp = makeTempDir("sfde-e03-r05-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = upstream("upstream-v1.json");
  const params = baseParams(v1);

  const trace: any[] = [];
  const endpoint = e03Endpoint.createEndpoint({ upstream: v1, trace });
  const session = e03Consumer.createSession({ endpoint, trace });
  const report = e03Report.runReport({ session, params });
  const ask = e03Ask.runAsk({ session, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(report.status, "ok");
  assert.equal(ask.status, "ok");
  assert.equal(report.comparison.comparisonVersion, "e03-compare-v1");
  assert.equal(ask.comparison.comparisonVersion, "e03-compare-v1");
  assert.equal(report.comparison.comparisonDigest, ask.comparison.comparisonDigest, "both ends consume the same E comparison result");
  assert.equal(report.comparison.rows.length, 4);
  assert.equal(ask.comparison.rows.length, 4);

  const changed37 = structuredClone(v1);
  changed37.version = "e03-v1c";
  changed37.stores[1].counts["2026-11"] = 37;
  const trace37: any[] = [];
  const endpoint37 = e03Endpoint.createEndpoint({ upstream: changed37, trace: trace37 });
  const session37 = e03Consumer.createSession({ endpoint: endpoint37, trace: trace37 });
  const report37 = e03Report.runReport({ session: session37, params });
  const ask37 = e03Ask.runAsk({ session: session37, params, question: "2026-11 比 2026-10 净增最多的门店是谁？" });
  assert.equal(report37.rows.find((r: any) => r.storeCode === "B").net, 25, "乙 12→37 gives net 25 on the report end");
  assert.equal(ask37.value.net, 25, "乙 12→37 gives net 25 on the ask end");
  assert.equal(report37.comparison.comparisonDigest, ask37.comparison.comparisonDigest);

  const preset = {
    comparisonVersion: "e03-compare-preset-test",
    sourceDigest: report.provenance.returnDigest,
    comparisonDigest: "preset-digest-test",
    periods: params.periods,
    rows: report.comparison.rows.map((r: any) => ({ ...r, net: r.storeCode === "B" ? 999 : r.net })),
    ranking: [{ storeCode: "B", storeName: "乙", net: 999 }],
    top: { storeCode: "B", storeName: "乙", net: 999 },
    totals: report.comparison.totals,
    incomparable: [],
    limitations: ["独立预置比较返回，仅用于证明两入口消费同一份 E 结果。"],
  };
  const traceP: any[] = [];
  const endpointP = e03Endpoint.createEndpoint({ upstream: v1, trace: traceP });
  const sessionP = e03Consumer.createSession({ endpoint: endpointP, trace: traceP });
  const reportP = e03Report.runReport({ session: sessionP, params, comparison: preset });
  const askP = e03Ask.runAsk({ session: sessionP, params, question: "2026-11 比 2026-10 净增最多的门店是谁？", comparison: preset });
  assert.equal(reportP.comparison.comparisonDigest, "preset-digest-test");
  assert.equal(askP.comparison.comparisonDigest, "preset-digest-test");
  assert.equal(reportP.ranking[0].net, 999, "report end follows the approved comparison return");
  assert.equal(askP.value.net, 999, "ask end follows the same approved comparison return");
  assert.equal(reportP.rows.find((r: any) => r.storeCode === "B")["2026-11"], 12, "raw rows are not rewritten by the comparison preset");
  assert.equal(askP.rows.find((r: any) => r.storeCode === "B").counts["2026-11"], 12, "ask raw rows stay at the actual return");
  for (const bad of ["名单", "派单", "individuals", "businessActions", "contactAction"]) {
    assert.equal(JSON.stringify([reportP, askP]).includes(bad), false, `comparison must not output ${bad}`);
  }

  const a = upstream("upstream-90d.json");
  const traceA: any[] = [];
  const endpointA = e03Endpoint.createEndpoint({ upstream: a, trace: traceA });
  const sessionA = e03Consumer.createSession({ endpoint: endpointA, trace: traceA });
  const reportA = e03Report.runReport({ session: sessionA, params: baseParams(a) });
  assert.equal(a.queryName, v1.queryName, "same display name");
  assert.notEqual(a.window, v1.window, "different window");
  assert.notDeepEqual(reportA.rows, expectedReportRows(v1), "same-name 90-day and natural-month entries are distinguishable by result");
  assert.deepEqual(
    {
      A: upstream("upstream-90d.json").window,
      B: upstream("upstream-v1.json").window,
      C: upstream("upstream-revoked.json").authorization.status,
      D: upstream("upstream-denied.json").authorization.status,
      E: existsSync(join(e03Root, "compare.mjs")) ? "compare.mjs" : null,
    },
    { A: "rolling-90d", B: "natural-month", C: "revoked", D: "denied", E: "compare.mjs" },
    "minimal distinguishable A-E: rename/same-name, 90-day vs natural month, revocation, no permission, comparison E",
  );

  const self = runE3(["--self-check"]);
  assert.equal(self.parsed.caseMap["SFDE-09-T03"].includes("原版"), true);
  assert.equal(self.parsed.caseMap["B03-09-T03"].includes("增量"), true);
  assert.equal(self.parsed.caseMap["SFDE-09-T04"].includes("原版"), true);
  assert.equal(self.parsed.caseMap["B03-09-T04"].includes("增量"), true);
});

test("B03-2F E03 R06 入口路径：符号链接、别名目录、中文空格路径均产生有效输出；导入模块不启动", async (t) => {
  const temp = makeTempDir("sfde-e03-r06-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "中文 空格", "plugin");
  cpSync(pkgRoot, root, { recursive: true });
  const entry = join(root, "resources/examples/e03/run.mjs");
  const upstreamPath = join(root, "resources/examples/e03/input/upstream-v1.json");

  const normal = runE3(
    ["--enable-isolated-teaching", "--consumer", "report", "--upstream", upstreamPath, "--out", join(temp, "normal-out.json")],
    temp,
    entry,
  );
  assert.equal(normal.exitCode, 0, `Chinese/space path normal run: ${normal.stdout.slice(0, 300)}`);
  assert.equal(normal.parsed.status, "ok");
  assert.equal(existsSync(join(temp, "normal-out.json")), true);

  const self = runE3(["--self-check"], temp, entry);
  assert.equal(self.exitCode, 0, `Chinese/space path self-check: ${self.stdout.slice(0, 300)}`);
  assert.equal(self.parsed.ok, true);

  const alias = join(temp, "alias.mjs");
  symlinkSync(entry, alias);
  const viaAlias = runE3(["--self-check"], temp, alias);
  assert.equal(viaAlias.exitCode, 0, `symlink alias must produce output: ${viaAlias.stdout.slice(0, 300)}`);
  assert.equal(viaAlias.parsed.ok, true);

  const link = join(temp, "link");
  symlinkSync(join(root, "resources/examples/e03"), link);
  const viaLink = runE3(["--self-check"], temp, join(link, "run.mjs"));
  assert.equal(viaLink.exitCode, 0, `symlink directory must produce output: ${viaLink.stdout.slice(0, 300)}`);
  assert.equal(viaLink.parsed.ok, true);

  const fault = runE3(
    [
      "--enable-isolated-teaching",
      "--consumer",
      "ask",
      "--upstream",
      upstreamPath,
      "--fault",
      "discard-after-call",
      "--trace",
    ],
    temp,
    alias,
  );
  assert.equal(fault.exitCode, 0, `explicit fault via alias must produce output: ${fault.stdout.slice(0, 300)}`);
  assert.equal(fault.parsed.status, "ok");
  assert.equal(fault.parsed.provenance.source, "local-recompute");

  const imported = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(entry).href)})`],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(imported.status, 0, `import must not throw: ${imported.stderr}`);
  assert.equal(imported.stdout, "", "importing run.mjs must not start main");
  assert.equal(imported.stderr, "");
});

test("B03-2F E03 R03 题目随实际期间生成：2027-02/03 不再写 2026-10/11", (t) => {
  const temp = makeTempDir("sfde-e03-r03-2027-");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const v = structuredClone(upstream("upstream-v1.json"));
  v.version = "e03-v1-2027";
  v.asOf = "2027-04-01";
  v.periods = ["2027-02", "2027-03"];
  v.authorization.periods = ["2027-02", "2027-03"];
  v.authorization.asOf = "2027-04-01";
  for (const s of v.stores) {
    s.counts = { "2027-02": s.counts["2026-10"], "2027-03": s.counts["2026-11"] };
  }
  const path = join(temp, "upstream-2027.json");
  writeFileSync(path, JSON.stringify(v, null, 2) + "\n");
  const res = runE3(["--enable-isolated-teaching", "--consumer", "ask", "--upstream", path, "--trace"]);
  assert.equal(res.parsed.status, "ok");
  assert.ok(res.parsed.question.includes("2027-03"), `question uses the actual last period: ${res.parsed.question}`);
  assert.ok(res.parsed.question.includes("2027-02"), `question uses the actual first period: ${res.parsed.question}`);
  assert.equal(res.parsed.question.includes("2026-10"), false, "question must not keep the old 2026-10 wording");
  assert.equal(res.parsed.question.includes("2026-11"), false, "question must not keep the old 2026-11 wording");
});
