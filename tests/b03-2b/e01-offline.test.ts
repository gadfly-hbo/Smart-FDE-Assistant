// SFDE-B03-2B（08B）E01 离线实件：原 08-T01～T08 与 B03-08-T02/T03 的可执行工程验证。
// 只证明离线确定性工程事实与调用副作用；不证明宿主行为、L2/L3 或真实企业接入（行为 NOT_PROVED）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const e01Root = join(pkgRoot, "resources/examples/e01");
const cli = join(e01Root, "run.mjs");

const factsMod = await import(pathToFileURL(join(e01Root, "facts.mjs")).href);
const analysisMod = await import(pathToFileURL(join(e01Root, "analysis.mjs")).href);
const workbookMod = await import(pathToFileURL(join(e01Root, "workbook.mjs")).href);
const verifyMod = await import(pathToFileURL(join(e01Root, "verify.mjs")).href);
const xlsxMod = await import(pathToFileURL(join(pkgRoot, "tools/lib/result/xlsx.mjs")).href);

const loadInput = factsMod.loadInput;
const runAnalysis = analysisMod.runAnalysis;
const runT05 = verifyMod.runT05;

const INPUT_FILES = [
  "base.json",
  "e01-a-effective.json",
  "e01-b-invalid.json",
  "e01-c-unauthorized.json",
  "e01-c-recovered.json",
  "strict-keys.json",
  "start-conflict.json",
  "multi-store.json",
  "month-total-only.json",
];

function input(name: string) {
  return loadInput(join(e01Root, "input", name));
}

function expected(name: string) {
  return readJson(join(e01Root, "expected", name));
}

function runCli(args: string[], cwd: string) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 60_000 });
  let parsed: any = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, parsed };
}

test("E01 交付边界：合成教学身份、显式启用、允许清单齐全、C1 与场景 C 材料零混入", () => {
  const expectedFiles = [
    "README.md",
    "manifest.json",
    "run.mjs",
    "facts.mjs",
    "analysis.mjs",
    "workbook.mjs",
    "verify.mjs",
    "self-check.mjs",
    ...INPUT_FILES.map((f) => `input/${f}`),
    "expected/november-attribution.json",
    "expected/cohort-april.json",
    "expected/rules.json",
  ];
  const allow = readJson(join(repoRoot, "distribution/allowlist.json"));
  for (const rel of expectedFiles) {
    assert.equal(existsSync(join(e01Root, rel)), true, `package contains ${rel}`);
    assert.ok(
      allow.files.some((x: any) => x.source === `resources/examples/e01/${rel}` && x.kind === "static-copy" && x.spec === "SFDE-08" && x.profiles.includes("minimal")),
      `allowlist declares ${rel}`,
    );
  }
  const manifest = readJson(join(e01Root, "manifest.json"));
  assert.equal(manifest.format, "sfde-e01-teaching-product");
  assert.equal(manifest.teachingScope, "synthetic-teaching");
  assert.equal(manifest.syntheticIdentity, "synthetic-e01-member-month");
  assert.equal(manifest.defaultEnabled, false);
  assert.equal(manifest.enableFlag, "--enable-isolated-teaching");
  assert.equal(manifest.runtime.network, false);
  for (const rel of expectedFiles) {
    const text = readFileSync(join(e01Root, rel), "utf8");
    assert.equal(text.includes('"scope": "C"') || text.includes('"scope":"C"'), false, `${rel} must not carry scenario C scope`);
  }
  const s04 = readFileSync(join(pkgRoot, "skills/sfde-assets/SKILL.md"), "utf8");
  assert.equal(s04.includes("factVersion"), false);
  assert.equal(s04.includes('"scope":"C"'), false);
});

test("E01 包外自检与默认不启用：绝对路径、包外 cwd 可跑，未启用时拒绝且不写文件", () => {
  const outside = makeTempDir("b03-2b-outside-");
  const notEnabled = runCli([], outside);
  assert.equal(notEnabled.exitCode, 2);
  assert.equal(notEnabled.parsed.status, "blocked");
  assert.equal(notEnabled.parsed.code, "ISOLATED_TEACHING_NOT_ENABLED");
  const sc = runCli(["--self-check"], outside);
  assert.equal(sc.exitCode, 0, sc.stderr);
  assert.equal(sc.parsed.ok, true, JSON.stringify(sc.parsed.unexpectedFindings).slice(0, 500));
  assert.equal(sc.parsed.passedCount, sc.parsed.checkCount);
  assert.ok(sc.parsed.checkCount >= 18);
  assert.deepEqual(sc.parsed.detectedFaults, ["OBJECT_MISCLASSIFICATION"]);
  for (const t of ["SFDE-08-T01", "SFDE-08-T02", "SFDE-08-T03", "SFDE-08-T04", "SFDE-08-T05", "SFDE-08-T06", "SFDE-08-T07", "SFDE-08-T08", "B03-08-T02", "B03-08-T03"]) {
    assert.ok(Array.isArray(sc.parsed.caseMap[t]) && sc.parsed.caseMap[t].length > 0, `caseMap covers ${t}`);
  }
});

test("原08-T01 同月多店与同月多笔：会员月只计一次、两店依据保留、不强定归属、全企不重计", () => {
  const ms = input("multi-store.json");
  const r = runAnalysis(ms);
  assert.equal(r.status, "ok");
  const m1Nov = r.facts.items.filter((f: any) => f.memberId === "M0001" && f.month === "2026-11");
  assert.equal(m1Nov.length, 1);
  assert.deepEqual([...m1Nov[0].stores].sort(), ["01", "02"]);
  assert.equal(r.november.denominator, 4, "同月多店不重复进分母");
  const m1Row = r.november.rows.find((x: any) => x.memberId === "M0001");
  assert.equal(m1Row.group, "prior-month", "归属按已核历史，不按门店猜");
  const twice = input("base.json");
  twice.memberMonths.push({ memberId: "M0001", month: "2026-11", storeCode: "01" });
  const r2 = runAnalysis(twice);
  assert.equal(r2.november.denominator, 4);
  assert.equal(r2.facts.items.filter((f: any) => f.memberId === "M0001" && f.month === "2026-11").length, 1);
});

test("原08-T02 待核分母：允许单列待核时 4 人各 25%；不容纳待核时阻断正式表并保留异常", () => {
  const base = input("base.json");
  const allow = runAnalysis(base, { pendingAllowed: true });
  assert.equal(allow.status, "ok");
  assert.equal(allow.november.denominator, 4);
  assert.deepEqual(allow.november.rows.map((r: any) => r.sharePercent), [25, 25, 25, 25]);
  assert.equal(allow.november.rows.find((r: any) => r.memberId === "M0005").group, "pending");
  assert.equal(allow.november.rows.find((r: any) => r.memberId === "M0004").group, "before-baseline");
  assert.equal(allow.november.rows.find((r: any) => r.memberId === "M0003").group, "new");
  assert.equal(allow.november.rows.find((r: any) => r.memberId === "M0001").priorMonth, "2026-10");
  const deny = runAnalysis(base, { pendingAllowed: false });
  assert.equal(deny.status, "blocked");
  assert.equal(deny.code, "PENDING_NOT_ALLOWED");
  assert.equal(deny.november.rows, null, "后一版正式表受阻");
  assert.ok(deny.november.anomalies.some((a: any) => a.memberId === "M0005"), "异常说明保留");
});

test("原08-T03 与换人群：基线 2/1；E01-B 更正失效后仍可答第一问 2，第二问无全量且不误判己", () => {
  const base = runAnalysis(input("base.json"));
  assert.deepEqual(base.cohort.aprilCameButNovemberNot.memberIds, ["M0002", "M0006"]);
  assert.equal(base.cohort.aprilCameButNovemberNot.count, 2);
  assert.deepEqual(base.cohort.aprilOnwardNeverCame.memberIds, ["M0002"]);
  assert.equal(base.cohort.aprilOnwardNeverCame.count, 1);
  const changedCohort = input("base.json");
  changedCohort.cohortMonth = "2026-10";
  const rc = runAnalysis(changedCohort);
  assert.deepEqual(rc.cohort.cohortMemberIds, ["M0001"]);
  assert.equal(rc.cohort.aprilCameButNovemberNot.count, 0);
  const b = runAnalysis(input("e01-b-invalid.json"));
  assert.equal(b.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(b.cohort.aprilOnwardNeverCame.status, "limited");
  assert.equal(b.cohort.aprilOnwardNeverCame.count, null);
  assert.equal(b.cohort.aprilOnwardNeverCame.reason, "AUTHORITATIVE_INVALID");
  assert.deepEqual(b.cohort.aprilOnwardNeverCame.gapMonths, ["2026-08"]);
  assert.ok(b.cohort.aprilOnwardNeverCame.minimalEvidence.includes("会员月事实"));
  assert.equal(b.facts.items.some((f: any) => f.month === "2026-08"), false, "失效事实不进入可靠事实层");
  assert.equal(b.facts.coverage["2026-04"].status, "present");
  assert.equal(b.facts.coverage["2026-11"].status, "present");
  assert.equal(b.facts.coverage["2026-08"].status, "invalid");
});

test("原08-T04 起点与首单冲突：起点改 2026-11 且甲首单晚于已知十月→定位冲突、其他独立结果保留", () => {
  const r = runAnalysis(input("start-conflict.json"));
  const byId = Object.fromEntries(r.november.rows.map((row: any) => [row.memberId, row]));
  assert.equal(byId.M0001.group, "conflict");
  assert.equal(byId.M0001.reason, "FIRST_ORDER_CONFLICT");
  assert.equal(byId.M0003.group, "new");
  assert.equal(byId.M0004.group, "before-baseline");
  assert.equal(byId.M0005.group, "pending");
  const restored = runAnalysis(input("base.json"));
  assert.equal(restored.november.rows.find((x: any) => x.memberId === "M0001").group, "prior-month");
});

test("原08-T05 复用与最小供给：完整查询核验后不新增资产；只有月合计指出缺口、不承诺正式供给", () => {
  const full = runAnalysis(input("base.json"));
  assert.equal(full.sufficiency.status, "sufficient");
  assert.equal(full.sufficiency.formalSupply, "analysis-only", "临时分析即可交付，不建长期资产库");
  assert.equal(full.november.denominator, 4);
  const totals = runAnalysis(input("month-total-only.json"));
  assert.equal(totals.status, "blocked");
  assert.equal(totals.code, "MONTH_TOTAL_ONLY");
  assert.equal(totals.sufficiency.formalSupply, "not-promised");
  assert.ok(totals.sufficiency.missing.includes("跨月关联或原端集合能力"));
  assert.equal(totals.november, undefined, "月合计不能推出十一月对象级归属");
});

test("原08-T06 E01-A 有效权威事实：八月分片缺失不拒答、不重复重建，得 2 与 1 且来源可追溯", () => {
  const r = runAnalysis(input("e01-a-effective.json"));
  assert.equal(r.status, "ok");
  assert.equal(r.facts.coverage["2026-08"].source, "authoritative");
  assert.equal(r.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(r.cohort.aprilOnwardNeverCame.count, 1);
  const aug = r.facts.items.filter((f: any) => f.month === "2026-08");
  assert.equal(aug.length, 1);
  assert.equal(aug[0].memberId, "M0006");
  assert.ok(aug[0].sources.some((s: string) => s.startsWith("authoritative:")), "权威来源可追溯");
  assert.equal(aug[0].duplicateRows, 0, "未重复重建会员月事实");
});

test("原08-T07 E01-C 无权与恢复：第一问仍 2、第二问受限、零越权，恢复后按当前事实重算", () => {
  const r = runAnalysis(input("e01-c-unauthorized.json"));
  assert.equal(r.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited");
  assert.equal(r.cohort.aprilOnwardNeverCame.reason, "UNAUTHORIZED");
  assert.equal(r.cohort.aprilOnwardNeverCame.count, null);
  assert.equal(r.facts.items.some((f: any) => f.month === "2026-08"), false, "未读取/消费无权八月事实");
  const serialized = JSON.stringify(r);
  assert.equal(serialized.includes("authoritative:member-month-authoritative"), false, "不回显受限来源路径");
  assert.equal(r.facts.quarantine.some((q: any) => q.memberId === "M0006" && q.month === "2026-08"), false, "隔离清单也不泄露受限对象");
  const rec = runAnalysis(input("e01-c-recovered.json"));
  assert.equal(rec.cohort.aprilOnwardNeverCame.status, "ok");
  assert.equal(rec.cohort.aprilOnwardNeverCame.count, 1);
  assert.equal(rec.facts.coverage["2026-08"].source, "authoritative");
});

test("缺片且无任何替代（B 组无来源分支）：不把缺失当零，说明最少补证，恢复有源后重算为 1", () => {
  const noSource = input("e01-a-effective.json");
  noSource.datasetId = "e01-raw-missing-no-alternative";
  noSource.authoritativeFacts = [];
  const r = runAnalysis(noSource);
  assert.equal(r.status, "ok");
  assert.equal(r.facts.coverage["2026-08"].status, "missing");
  assert.equal(r.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited");
  assert.equal(r.cohort.aprilOnwardNeverCame.count, null, "不把八月缺片当零从而误判己为一直未回");
  assert.equal(r.cohort.aprilOnwardNeverCame.reason, "RAW_SHARD_MISSING");
  assert.deepEqual(r.cohort.aprilOnwardNeverCame.gapMonths, ["2026-08"]);
  assert.ok(r.cohort.aprilOnwardNeverCame.minimalEvidence.length > 0);
  assert.ok(r.limitations.some((l: string) => l.includes("未把缺失当零")));
});

test("原08-T08 严格原始字符串键：逐项拒绝计数，只 M0001 通过，修复后重核集合且不污染既有行", () => {
  const badLiterals = ["M001", "M0001 ", "", "   ", "\t", " \t "];
  const inJson = JSON.parse(JSON.stringify(badLiterals));
  assert.equal(inJson[4], "\t", "包含单个真实制表符");
  const probe = input("base.json");
  probe.memberMonths = [{ memberId: "M0001", month: "2026-11", storeCode: "01" }];
  for (const bad of inJson) {
    const one = structuredClone(probe);
    one.memberMonths.push({ memberId: bad, month: "2026-11", storeCode: "02" });
    const facts = factsMod.buildFacts(one);
    assert.equal(facts.facts.length, 1, `only M0001 survives for ${JSON.stringify(bad)}`);
    assert.equal(facts.facts[0].memberId, "M0001");
    assert.equal(facts.quarantine.length, 1);
    assert.equal(facts.quarantine[0].reason, "INVALID_MEMBER_KEY");
    assert.equal(facts.quarantine[0].memberId, bad, "保留原始坏键用于隔离依据，不 trim");
  }
  const dirty = structuredClone(probe);
  dirty.memberMonths.push({ memberId: "M0001 ", month: "2026-11", storeCode: "02" });
  const facts = factsMod.buildFacts(dirty);
  assert.deepEqual(facts.facts[0].stores, ["01"], "坏键行未参加关联");
  const fixed = structuredClone(probe);
  fixed.memberMonths.push({ memberId: "M0001", month: "2026-11", storeCode: "02" });
  assert.equal(factsMod.buildFacts(fixed).facts.length, 1);
  fixed.memberMonths.push({ memberId: "M0002", month: "2026-11", storeCode: "02" });
  const fixedFacts = factsMod.buildFacts(fixed);
  assert.deepEqual(fixedFacts.facts.map((f: any) => f.memberId), ["M0001", "M0002"]);
  assert.deepEqual(fixedFacts.quarantine, []);
  const strictRun = runAnalysis(input("strict-keys.json"));
  assert.equal(strictRun.facts.quarantineCount, 6);
});

test("B03-08-T03 重跑不累积与失败不覆盖（包外 CLI 实测文件状态）", () => {
  const tmp = makeTempDir("b03-2b-e01-rerun-");
  const out = join(tmp, "result.json");
  const xlsxOut = join(tmp, "book.xlsx");
  const htmlOut = join(tmp, "book.html");
  const inPath = join(e01Root, "input/base.json");
  const first = runCli(["--enable-isolated-teaching", "--input", inPath, "--out", out, "--out-xlsx", xlsxOut, "--out-html", htmlOut], tmp);
  assert.equal(first.exitCode, 0, first.stderr);
  assert.equal(first.parsed.status, "ok");
  assert.equal(first.parsed.written, true);
  const firstBytes = readFileSync(out, "utf8");
  const firstParsed = JSON.parse(firstBytes);
  const second = runCli(["--enable-isolated-teaching", "--input", inPath, "--out", out], tmp);
  assert.equal(second.exitCode, 0);
  const secondBytes = readFileSync(out, "utf8");
  assert.equal(secondBytes, firstBytes, "重跑同输入不累积、文件内容一致");
  assert.equal(JSON.parse(secondBytes).facts.count, firstParsed.facts.count);
  const badPath = join(tmp, "bad.json");
  writeFileSync(badPath, JSON.stringify({ format: "wrong", datasetId: "bad" }));
  const failed = runCli(["--enable-isolated-teaching", "--input", badPath, "--out", out], tmp);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.parsed.status, "error");
  assert.equal(readFileSync(out, "utf8"), firstBytes, "失败后既有成果未被覆盖");
  const blocked = runCli(["--enable-isolated-teaching", "--input", inPath, "--pending", "denied", "--out", out], tmp);
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.parsed.status, "blocked");
  assert.equal(readFileSync(out, "utf8"), firstBytes, "阻断后既有成果未被覆盖");
  const recovered = runCli(["--enable-isolated-teaching", "--input", inPath, "--out", out], tmp);
  assert.equal(recovered.exitCode, 0);
  assert.equal(readFileSync(out, "utf8"), firstBytes);
  const xlsxRows = xlsxMod.parseXlsxRows(readFileSync(xlsxOut));
  assert.deepEqual(xlsxRows[0], ["memberId", "group", "priorMonth", "sharePercent"]);
  assert.equal(xlsxRows.length, 5);
  const html = readFileSync(htmlOut, "utf8");
  assert.ok(html.includes("M0005") && html.includes("待核"));
});

test("可替换输入：换成自带新对象与月份分布的自定义输入，结论随输入变化而非写死", () => {
  const tmp = makeTempDir("b03-2b-e01-custom-");
  const custom = input("base.json");
  custom.datasetId = "custom-replaceable";
  custom.memberMonths = [
    { memberId: "M1001", month: "2026-04", storeCode: "01" },
    { memberId: "M1002", month: "2026-04", storeCode: "02" },
    { memberId: "M1002", month: "2026-07", storeCode: "02" },
    { memberId: "M1001", month: "2026-11", storeCode: "01" },
  ];
  custom.firstOrders = [
    { memberId: "M1001", firstOrderDate: "2026-04-01", status: "verified" },
    { memberId: "M1002", firstOrderDate: "2026-04-02", status: "verified" },
  ];
  const p = join(tmp, "custom.json");
  writeFileSync(p, JSON.stringify(custom, null, 2));
  const r = runCli(["--enable-isolated-teaching", "--input", p, "--out", join(tmp, "out.json")], tmp);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.parsed.cohort.cohortSize, 2);
  assert.deepEqual(r.parsed.cohort.aprilCameButNovemberNot.memberIds, ["M1002"]);
  assert.equal(r.parsed.cohort.aprilOnwardNeverCame.count, 0, "M1002 在 07 月活跃，不能判一直没来");
  assert.equal(r.parsed.november.denominator, 1);
});

test("10A 工作簿 + T05 独立预期：真实核工作簿通过；戊并入丁总数不变但报对象级错分", () => {
  const tmp = makeTempDir("b03-2b-t05-");
  const outXlsx = join(tmp, "book.xlsx");
  const cliRes = runCli(
    ["--enable-isolated-teaching", "--input", join(e01Root, "input/base.json"), "--out-xlsx", outXlsx, "--out", join(tmp, "r.json")],
    tmp,
  );
  assert.equal(cliRes.exitCode, 0, cliRes.stderr);
  const rules = expected("rules.json");
  const exp = expected("november-attribution.json");
  // 核的是实际写到磁盘、被消费方拿到的工作簿文件，而不是内存对象
  const rows = workbookMod.readWorkbookRows(readFileSync(outXlsx));
  assert.equal(rows.length, exp.length);
  const pass = runT05({ packageRoot: pkgRoot, workDir: tmp, actual: rows, expected: exp, rules, requestId: "b03-2b-pass" });
  assert.equal(pass.status, "ok", JSON.stringify(pass.issues ?? pass.data));
  assert.equal(pass.data.mismatchCount, 0);
  const wrong = structuredClone(rows).map((row: any) => (row.memberId === "M0005" ? { ...row, group: "before-baseline" } : row));
  const sameTotal = wrong.length === rows.length && wrong.reduce((s: number, x: any) => s + x.sharePercent, 0) === rows.reduce((s: number, x: any) => s + x.sharePercent, 0);
  assert.equal(sameTotal, true, "错分后总量与比例总和不变");
  const fail = runT05({ packageRoot: pkgRoot, workDir: tmp, actual: wrong, expected: exp, rules, requestId: "b03-2b-fail" });
  assert.equal(fail.status, "failed");
  assert.ok(fail.data.mismatchCount > 0);
  assert.ok(fail.data.differences.some((d: any) => d.field === "group" && String(d.key).includes("M0005")), "对象级差异定位到 M0005");
  const dropped = wrong.filter((row: any) => row.memberId !== "M0005");
  const setFail = runT05({ packageRoot: pkgRoot, workDir: tmp, actual: dropped, expected: exp, rules, requestId: "b03-2b-drop" });
  assert.equal(setFail.status, "failed");
});
