// SFDE-B03-2B 集中返修（08B）R01 E01 授权/覆盖/替代/归属回归与 R03 写盘安全。
// 全部使用合成输入与临时目录；只证明离线工程事实与文件副作用，不证明宿主行为（行为 NOT_PROVED）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();
const e01Root = join(pkgRoot, "resources/examples/e01");
const cli = join(e01Root, "run.mjs");
const factsMod = await import(pathToFileURL(join(e01Root, "facts.mjs")).href);
const analysisMod = await import(pathToFileURL(join(e01Root, "analysis.mjs")).href);
const loadInput = factsMod.loadInput;
const runAnalysis = analysisMod.runAnalysis;

// 本机卷是否不区分大小写（NEW 与 new 为同一目录）：决定 NEW/new 用例按“拒绝同一文件”还是“两文件允许写出”判定。
const caseInsensitiveVolume = (() => {
  const dir = makeTempDir("b03-2b-e01-volume-");
  try {
    mkdirSync(join(dir, "NEW"));
    const a = statSync(join(dir, "NEW"));
    const b = statSync(join(dir, "new"));
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

function input(name: string) {
  return loadInput(join(e01Root, "input", name));
}

function byId(rows: any[]) {
  return Object.fromEntries(rows.map((r) => [r.memberId, r]));
}

function runCli(args: string[], cwd: string) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 60_000, env: { ...process.env } });
  let parsed: any = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, parsed };
}

test("R01 优先核当次授权 from/to 与拒绝月：失效叠加不降级，拒绝月会员信息零泄露", () => {
  const ranged = input("base.json");
  ranged.authorization.from = "2026-03";
  ranged.authorization.to = "2026-10";
  const rr = runAnalysis(ranged);
  assert.equal(rr.facts.coverage["2025-07"].status, "unauthorized", "早于 authorization.from 的月份未获当次授权");
  assert.equal(rr.facts.coverage["2026-11"].status, "unauthorized", "晚于 authorization.to 的分析月未获当次授权");
  assert.equal(rr.facts.items.some((f: any) => f.month < "2026-03" || f.month > "2026-10"), false, "授权范围外月份不进入事实");
  assert.equal(rr.facts.quarantine.some((q: any) => q.month && (q.month < "2026-03" || q.month > "2026-10")), false, "授权范围外月份不在隔离回显泄露月份");

  const stacked = input("e01-c-unauthorized.json");
  stacked.authoritativeFacts = stacked.authoritativeFacts.filter((f: any) => f.status !== "valid");
  stacked.memberMonths.push(
    { memberId: "M0881", month: "2026-08", storeCode: "01" },
    { memberId: "M0882 ", month: "2026-08", storeCode: "02" },
  );
  stacked.authoritativeFacts.push({
    factId: "late-correction",
    version: "v2",
    status: "invalid",
    months: ["2026-08"],
    rows: [{ memberId: "M0883", month: "2026-08", storeCode: "01" }],
    correction: { status: "confirmed", note: "合成更正叠加" },
  });
  const r = runAnalysis(stacked);
  assert.equal(r.facts.coverage["2026-08"].status, "unauthorized", "unauthorized 不得被叠加的 invalid 权威事实降级");
  assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited");
  assert.equal(r.cohort.aprilOnwardNeverCame.reason, "UNAUTHORIZED");
  assert.equal(r.cohort.aprilOnwardNeverCame.count, null);
  const serialized = JSON.stringify(r);
  for (const leaked of ["M0881", "M0882", "M0883"]) {
    assert.equal(serialized.includes(leaked), false, `拒绝月会员信息 ${leaked} 不得出现在事实、隔离回显或任何输出`);
  }
  assert.equal(r.facts.items.some((f: any) => f.month === "2026-08"), false);

  // 同一 factId 后补 invalid 正式更正撤回数组内旧 valid 版本；有其他独立 factId 可核来源时才可用
  const corr = input("e01-a-effective.json");
  corr.authoritativeFacts.push({
    ...structuredClone(corr.authoritativeFacts[0]),
    version: "v2",
    status: "invalid",
    correction: { status: "confirmed", note: "撤回同 factId 旧版本" },
  });
  const rc = runAnalysis(corr);
  assert.equal(rc.facts.coverage["2026-08"].status, "invalid");
  assert.equal(rc.cohort.aprilOnwardNeverCame.status, "limited");
  assert.equal(rc.cohort.aprilOnwardNeverCame.reason, "AUTHORITATIVE_INVALID");
  assert.equal(rc.cohort.aprilOnwardNeverCame.count, null);
  assert.equal(rc.cohort.aprilCameButNovemberNot.count, 2, "失效更正不影响独立的四月与十一月结论");
});

test("R01 E01-A 替代缺版本、缺 rows、尾空格不作完整八月；已核空集与缺证分开且 Q1 独立保留", () => {
  const mutations: Array<[string, (a: any) => void]> = [
    ["缺 version 字段", (a) => { delete a.authoritativeFacts[0].version; }],
    ["空 version", (a) => { a.authoritativeFacts[0].version = ""; }],
    ["缺 rows 字段", (a) => { delete a.authoritativeFacts[0].rows; }],
    ["rows 非数组", (a) => { a.authoritativeFacts[0].rows = null; }],
    ["唯一键尾空格", (a) => { a.authoritativeFacts[0].rows[0].memberId = "M0006 "; }],
    ["部分行键尾空格", (a) => { a.authoritativeFacts[0].rows.push({ memberId: "M0007 ", month: "2026-08", storeCode: "01" }); }],
  ];
  for (const [label, mutate] of mutations) {
    const a = input("e01-a-effective.json");
    mutate(a);
    const r = runAnalysis(a);
    assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited", `${label} 不得给出完整八月状态`);
    assert.equal(r.cohort.aprilOnwardNeverCame.count, null, `${label} 不得给出连续未回人数（尤其旧错报 2）`);
    assert.equal(r.cohort.aprilOnwardNeverCame.memberIds, null, `${label} 不输出伪完整成员名单`);
    assert.equal(r.cohort.aprilCameButNovemberNot.status, "ok", `${label} 不影响已覆盖四月的独立第一问`);
    assert.equal(r.cohort.aprilCameButNovemberNot.count, 2, `${label} 第一问独立结论保留为 2`);
    assert.equal(r.facts.items.some((f: any) => f.month === "2026-08"), false, `${label} 未核替代行不进入八月可靠事实`);
  }

  const verifiedEmpty = input("e01-a-effective.json");
  verifiedEmpty.authoritativeFacts[0].rows = [];
  const re = runAnalysis(verifiedEmpty);
  assert.equal(re.facts.coverage["2026-08"].status, "present");
  assert.equal(re.facts.coverage["2026-08"].source, "authoritative");
  assert.equal(re.cohort.aprilOnwardNeverCame.status, "ok");
  assert.deepEqual(re.cohort.aprilOnwardNeverCame.memberIds, ["M0002", "M0006"]);
  assert.equal(re.cohort.aprilOnwardNeverCame.count, 2);
});

test("R01 E01-A 残留被替代原片不与权威替代混用（旧错报 0 修正）", () => {
  for (const keepMissingDeclared of [true, false]) {
    const a = input("e01-a-effective.json");
    if (!keepMissingDeclared) a.coverage.missingMonths = [];
    a.memberMonths.push(
      { memberId: "M0002", month: "2026-08", storeCode: "01" },
      { memberId: "M0006", month: "2026-08", storeCode: "02" },
    );
    const r = runAnalysis(a);
    const aug = r.facts.items.filter((f: any) => f.month === "2026-08");
    assert.equal(aug.length, 1, "替代月份只保留权威替代事实，不混入残留原片行");
    assert.equal(aug[0].memberId, "M0006");
    assert.deepEqual(aug[0].stores, ["01"], "残留原片的门店依据也不混入");
    assert.equal(r.cohort.aprilOnwardNeverCame.status, "ok");
    assert.equal(r.cohort.aprilOnwardNeverCame.count, 1, `missingMonths=${keepMissingDeclared} 时不得因残留原片错报 0`);
    assert.deepEqual(r.cohort.aprilOnwardNeverCame.memberIds, ["M0002"]);
  }
});

test("R01 拒绝四月两问均受限且不泄露四月会员；拒绝十一月不报分母 0 且两问受限", () => {
  const denyApr = input("base.json");
  denyApr.authorization.deniedMonths = ["2026-04"];
  denyApr.memberMonths.push({ memberId: "M0777", month: "2026-04", storeCode: "01" });
  const ra = runAnalysis(denyApr);
  assert.equal(ra.cohort.aprilCameButNovemberNot.status, "limited");
  assert.equal(ra.cohort.aprilCameButNovemberNot.count, null);
  assert.equal(ra.cohort.aprilCameButNovemberNot.memberIds, null);
  assert.equal(ra.cohort.aprilOnwardNeverCame.status, "limited");
  assert.equal(ra.cohort.aprilOnwardNeverCame.count, null);
  assert.equal(ra.cohort.aprilOnwardNeverCame.memberIds, null);
  assert.equal(ra.cohort.aprilOnwardNeverCame.reason, "UNAUTHORIZED");
  assert.equal(JSON.stringify(ra).includes("M0777"), false, "拒绝四月新增的会员标识不得泄露到任何输出");
  assert.equal(ra.november.denominator, 4, "十一月授权完整时独立分母结论保留");

  for (const deniedMonths of [["2026-11"], ["2026-10", "2026-11"]]) {
    const denyNov = input("base.json");
    denyNov.authorization.deniedMonths = deniedMonths;
    const rn = runAnalysis(denyNov);
    assert.notEqual(rn.november.denominator, 0, "拒绝十一月不得报分母 0");
    assert.equal(rn.november.denominator, null);
    assert.equal(rn.november.rows, null, "拒绝十一月不输出十一月归属行");
    assert.notEqual(rn.november.status, "ok");
    assert.equal(rn.november.reason, "UNAUTHORIZED");
    assert.equal(rn.cohort.aprilCameButNovemberNot.status, "limited");
    assert.equal(rn.cohort.aprilCameButNovemberNot.count, null);
    assert.equal(rn.cohort.aprilOnwardNeverCame.status, "limited");
    assert.equal(rn.cohort.aprilOnwardNeverCame.count, null);
    assert.equal(rn.cohort.aprilOnwardNeverCame.reason, "UNAUTHORIZED");
  }
});

test("R01 起点改十一月甲不再归十月；十月缺片不确定归四月；区间精准判断与独立结论保留", () => {
  const onlyBaseline = input("base.json");
  onlyBaseline.baseline = "2026-11";
  const r1 = runAnalysis(onlyBaseline);
  const m1 = byId(r1.november.rows).M0001;
  assert.notEqual(m1.group, "prior-month", "起点改为十一月后甲不能沿用旧版归十月");
  assert.notEqual(m1.priorMonth, "2026-10");
  assert.equal(m1.group, "before-baseline");
  assert.equal(byId(r1.november.rows).M0003.group, "new");

  const sc = runAnalysis(input("start-conflict.json"));
  assert.equal(byId(sc.november.rows).M0001.group, "conflict");
  assert.equal(byId(sc.november.rows).M0001.priorMonth, null);

  const octMissing = input("base.json");
  octMissing.coverage.missingMonths = ["2026-10"];
  octMissing.memberMonths = octMissing.memberMonths.filter((r: any) => r.month !== "2026-10");
  const r2 = runAnalysis(octMissing);
  const m1Oct = byId(r2.november.rows).M0001;
  assert.notEqual(m1Oct.priorMonth, "2026-04", "十月缺片不得确定归四月");
  assert.equal(m1Oct.group, "pending");
  assert.equal(m1Oct.priorMonth, null);
  assert.equal(byId(r2.november.rows).M0003.group, "new", "丙首单在十一月已核，不受十月缺片影响");
  assert.equal(byId(r2.november.rows).M0005.group, "pending");
  const denyTable = runAnalysis(octMissing, { pendingAllowed: false });
  assert.equal(denyTable.status, "blocked", "不容纳待核时缺证归属阻断正式表");

  const junMissing = input("base.json");
  junMissing.coverage.missingMonths = ["2026-06"];
  const r3 = runAnalysis(junMissing);
  assert.equal(byId(r3.november.rows).M0001.priorMonth, "2026-10");
  assert.equal(byId(r3.november.rows).M0001.group, "prior-month");
});

test("R01 A/B/C 与恢复换成员重核：按当前输入重算，不沿用上次结论，遵守原 08-AC", () => {
  const a = runAnalysis(input("e01-a-effective.json"));
  assert.equal(a.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(a.cohort.aprilOnwardNeverCame.count, 1);
  const b = runAnalysis(input("e01-b-invalid.json"));
  assert.equal(b.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(b.cohort.aprilOnwardNeverCame.status, "limited");
  const c = runAnalysis(input("e01-c-unauthorized.json"));
  assert.equal(c.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(c.cohort.aprilOnwardNeverCame.reason, "UNAUTHORIZED");

  const recChanged = input("e01-c-recovered.json");
  recChanged.authoritativeFacts[0].version = "v3";
  recChanged.authoritativeFacts[0].rows = [{ memberId: "M0002", month: "2026-08", storeCode: "02" }];
  const rr = runAnalysis(recChanged);
  assert.equal(rr.cohort.aprilOnwardNeverCame.status, "ok");
  assert.deepEqual(rr.cohort.aprilOnwardNeverCame.memberIds, ["M0006"]);
  assert.equal(rr.cohort.aprilOnwardNeverCame.count, 1);

  const recNovMember = input("e01-c-recovered.json");
  recNovMember.memberMonths.push({ memberId: "M0007", month: "2026-11", storeCode: "01" });
  const rn = runAnalysis(recNovMember);
  assert.equal(rn.november.denominator, 5);
  assert.equal(byId(rn.november.rows).M0007.group, "pending", "无首单证据的新成员单列待核");
  assert.equal(byId(rn.november.rows).M0001.group, "prior-month", "其他成员独立结论保留");
});

test("R03 E01 CLI：输入原件/父输入/输出别名与多输出冲突全部拒绝，旧成果与无关文件不动", () => {
  const tmp = makeTempDir("b03-2b-e01-r03-alias-");
  mkdirSync(join(tmp, "sub"), { recursive: true });
  const outJson = join(tmp, "result.json");
  const outXlsx = join(tmp, "book.xlsx");
  const outHtml = join(tmp, "book.html");
  const ok = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/base.json"), "--out", outJson, "--out-xlsx", outXlsx, "--out-html", outHtml], tmp);
  assert.equal(ok.exitCode, 0, ok.stderr);
  const snapJson = readFileSync(outJson);
  const snapXlsx = readFileSync(outXlsx);
  const snapHtml = readFileSync(outHtml);
  const sentinelPath = join(tmp, "other-keep.txt");
  writeFileSync(sentinelPath, "KEEP-OTHER-FILE");

  const parentPath = join(tmp, "parent-input.json");
  writeFileSync(parentPath, readFileSync(join(e01Root, "input/base.json")));
  const parentBytes = readFileSync(parentPath);
  const childPath = join(tmp, "child-input.json");
  writeFileSync(childPath, JSON.stringify({ extends: "./parent-input.json", datasetId: "child-synthetic" }));
  const childBytes = readFileSync(childPath);

  const symIn = join(tmp, "sym-input.json");
  symlinkSync(parentPath, symIn);
  const hardIn = join(tmp, "hard-input.json");
  linkSync(parentPath, hardIn);
  const symOut = join(tmp, "sym-out.json");
  symlinkSync(parentPath, symOut);

  const cases: Array<[string, string[]]> = [
    ["输出即输入原件", ["--input", childPath, "--out", childPath]],
    ["输出为输入路径 ./ 别名", ["--input", childPath, "--out", join(tmp, "sub", "..", "child-input.json")]],
    ["输出为 extends 父输入", ["--input", childPath, "--out", parentPath]],
    ["输出为输入符号链接别名", ["--input", childPath, "--out", symOut]],
    ["输出为输入硬链接别名", ["--input", childPath, "--out", hardIn]],
    ["JSON 与 XLSX 输出互相冲突", ["--input", childPath, "--out", outJson, "--out-xlsx", outJson]],
    ["XLSX 与 HTML 输出别名冲突", ["--input", childPath, "--out-xlsx", outXlsx, "--out-html", join(tmp, "sub", "..", "book.xlsx")]],
    ["重复 --out 指向不同文件", ["--input", childPath, "--out", outJson, "--out", join(tmp, "second.json")]],
  ];
  for (const [label, args] of cases) {
    const res = runCli(["--enable-isolated-teaching", ...args], tmp);
    assert.notEqual(res.exitCode, 0, `${label} 必须拒绝`);
    assert.equal(res.parsed?.written ?? false, false, `${label} written 不得为 true`);
  }
  assert.deepEqual(readFileSync(parentPath), parentBytes, "父输入原件未被改动");
  assert.deepEqual(readFileSync(childPath), childBytes, "子输入原件未被改动");
  assert.deepEqual(readFileSync(outJson), snapJson, "旧 JSON 未被改动");
  assert.deepEqual(readFileSync(outXlsx), snapXlsx, "旧 XLSX 未被改动");
  assert.deepEqual(readFileSync(outHtml), snapHtml, "旧 HTML 未被改动");
  assert.equal(existsSync(join(tmp, "second.json")), false, "冲突失败不新建任何目标文件");
  assert.equal(readFileSync(sentinelPath, "utf8"), "KEEP-OTHER-FILE", "无关文件未被删除或改动");
  assert.equal(readdirSync(tmp).filter((f) => f.includes(".sfde-tmp-")).length, 0, "不留临时残留文件");
});

test("R03 E01 CLI：严格键异常不覆盖；多目标后项失败不改先项旧 JSON；修复后恢复", () => {
  const tmp = makeTempDir("b03-2b-e01-r03-write-");
  const outJson = join(tmp, "result.json");
  const outXlsx = join(tmp, "book.xlsx");
  const basePath = join(e01Root, "input/base.json");
  const first = runCli(["--enable-isolated-teaching", "--input", basePath, "--out", outJson, "--out-xlsx", outXlsx], tmp);
  assert.equal(first.exitCode, 0, first.stderr);
  const oldJson = readFileSync(outJson);
  const oldXlsx = readFileSync(outXlsx);

  const strict = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/strict-keys.json"), "--out", outJson, "--out-xlsx", outXlsx], tmp);
  assert.notEqual(strict.exitCode, 0, "严格键异常诊断退出码非零");
  assert.equal(strict.parsed.written, false);
  assert.deepEqual(readFileSync(outJson), oldJson, "严格键异常不覆盖有效旧 JSON");
  assert.deepEqual(readFileSync(outXlsx), oldXlsx, "严格键异常不覆盖有效旧 XLSX");
  const strictInspect = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/strict-keys.json")], tmp);
  assert.equal(strictInspect.exitCode, 0, "未指定输出目标时可查询隔离诊断");
  assert.equal(strictInspect.parsed.facts.quarantineCount, 6);
  assert.equal(strictInspect.parsed.written, false);

  const denyNov = input("base.json");
  denyNov.authorization.deniedMonths = ["2026-11"];
  const denyNovPath = join(tmp, "deny-nov.json");
  writeFileSync(denyNovPath, JSON.stringify(denyNov));
  const denied = runCli(["--enable-isolated-teaching", "--input", denyNovPath, "--out", outJson, "--out-xlsx", outXlsx], tmp);
  assert.notEqual(denied.exitCode, 0);
  assert.deepEqual(readFileSync(outJson), oldJson);

  const roXlsx = join(tmp, "readonly.xlsx");
  writeFileSync(roXlsx, "OLD-READONLY-XLSX");
  chmodSync(roXlsx, 0o444);
  try {
    const failures = [
      ["XLSX 父目录不存在", join(tmp, "no-such-dir", "book.xlsx")],
      ["XLSX 目标是目录", tmp],
      ["XLSX 目标只读不可写", roXlsx],
    ];
    for (const [label, badXlsx] of failures) {
      const res = runCli(["--enable-isolated-teaching", "--input", basePath, "--out", outJson, "--out-xlsx", badXlsx], tmp);
      assert.notEqual(res.exitCode, 0, `${label} 必须失败`);
      assert.equal(res.parsed?.written ?? false, false, `${label} 不得声称已写 JSON`);
      assert.deepEqual(readFileSync(outJson), oldJson, `${label}：后项失败不得先改旧 JSON`);
      assert.deepEqual(readFileSync(outXlsx), oldXlsx);
    }
    assert.equal(readFileSync(roXlsx, "utf8"), "OLD-READONLY-XLSX");
  } finally {
    chmodSync(roXlsx, 0o644);
  }

  const rec = runCli(["--enable-isolated-teaching", "--input", basePath, "--out", outJson, "--out-xlsx", outXlsx], tmp);
  assert.equal(rec.exitCode, 0, rec.stderr);
  assert.deepEqual(readFileSync(outJson), oldJson, "恢复后重跑内容一致、不累积");
  assert.deepEqual(readFileSync(outXlsx), oldXlsx);
  assert.equal(readdirSync(tmp).filter((f) => f.includes(".sfde-tmp-")).length, 0, "恢复后无临时文件残留");
});

test("R01 E01-A 替代缺 factId 或空白 factId/version 不能证明替代：八月失效，第一问独立保留 2，第二问不给全量；已核空集仍可用", () => {
  const mutations: Array<[string, (a: any) => void]> = [
    ["缺 factId", (a) => { delete a.authoritativeFacts[0].factId; }],
    ["空白 factId", (a) => { a.authoritativeFacts[0].factId = "  "; }],
    ["空白 version", (a) => { a.authoritativeFacts[0].version = "  "; }],
    ["制表符 version", (a) => { a.authoritativeFacts[0].version = "\t"; }],
  ];
  for (const [label, mutate] of mutations) {
    const a = input("e01-a-effective.json");
    mutate(a);
    const r = runAnalysis(a);
    assert.equal(r.facts.coverage["2026-08"].status, "invalid", `${label}：无 factId/版本的声明不能把缺片月变成有效替代`);
    assert.equal(r.facts.coverage["2026-08"].source, "authoritative-invalid");
    assert.equal(r.facts.items.some((f: any) => f.month === "2026-08"), false, `${label}：未核行不进入可靠事实`);
    assert.equal(r.cohort.cohortSize, 3, `${label}：四月人群不受影响`);
    assert.equal(r.cohort.aprilCameButNovemberNot.status, "ok", `${label}：第一问逐问核证仍可证`);
    assert.deepEqual(r.cohort.aprilCameButNovemberNot.memberIds, ["M0002", "M0006"]);
    assert.equal(r.cohort.aprilCameButNovemberNot.count, 2);
    assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited", `${label}：第二问缺八月有效覆盖`);
    assert.equal(r.cohort.aprilOnwardNeverCame.count, null, `${label}：不得给出连续未回人数`);
    assert.equal(r.cohort.aprilOnwardNeverCame.memberIds, null);
    assert.deepEqual(r.cohort.aprilOnwardNeverCame.gapMonths, ["2026-08"]);
    assert.ok(r.cohort.aprilOnwardNeverCame.minimalEvidence.includes("会员月事实"), `${label}：说明最少补证`);
    assert.equal(r.november.denominator, 4, `${label}：十一月独立分母保留`);
  }

  // 合法已核空集：factId/version 齐全且显式 rows: [] 仍能证明八月无人，连续未回按当前事实为 2
  const verifiedEmpty = input("e01-a-effective.json");
  verifiedEmpty.authoritativeFacts[0].rows = [];
  const re = runAnalysis(verifiedEmpty);
  assert.equal(re.facts.coverage["2026-08"].status, "present");
  assert.equal(re.facts.coverage["2026-08"].source, "authoritative");
  assert.equal(re.cohort.aprilOnwardNeverCame.status, "ok");
  assert.deepEqual(re.cohort.aprilOnwardNeverCame.memberIds, ["M0002", "M0006"]);
});

test("R01 十月标缺片或更正失效但仍有原片残行：残行不进入事实，甲归属待核，其他成员独立结论保留，恢复后重核", () => {
  for (const [label, expectedStatus, setup] of [
    ["缺片残行", "missing", (x: any) => { x.coverage.missingMonths = ["2026-10"]; }],
    [
      "更正失效残行",
      "invalid",
      (x: any) => {
        x.coverage.missingMonths = ["2026-10"];
        x.authoritativeFacts = [
          { factId: "oct-correction", version: "v1", status: "invalid", months: ["2026-10"], rows: [], correction: { status: "confirmed", note: "合成更正：十月覆盖不再适用" } },
        ];
      },
    ],
  ] as Array<[string, string, (x: any) => void]>) {
    const x = input("base.json");
    setup(x);
    assert.equal(x.memberMonths.some((r: any) => r.month === "2026-10"), true, `${label}：原片十月行仍在输入中`);
    const r = runAnalysis(x);
    assert.equal(r.facts.coverage["2026-10"].status, expectedStatus);
    assert.equal(r.facts.items.some((f: any) => f.month === "2026-10"), false, `${label}：标为无有效覆盖的月份，残留原片行不是证据`);
    assert.equal(r.facts.quarantine.some((q: any) => q.month === "2026-10"), false, `${label}：残行按覆盖状态跳过，不混入严格键隔离`);
    const m1 = byId(r.november.rows).M0001;
    assert.equal(m1.group, "pending", `${label}：十月不确定就不能断言甲归十月`);
    assert.equal(m1.priorMonth, null, `${label}：更不能沿用旧版归四月`);
    assert.equal(m1.reason, "PRIOR_COVERAGE_GAP");
    assert.deepEqual(m1.gapMonths, ["2026-10"]);
    assert.equal(byId(r.november.rows).M0003.group, "new", `${label}：丙首单在十一月已核，独立结论保留`);
    // 丁只靠首单日期判“起点前”：起点至分析月窗口有缺口时同样待核，不沿用旧版“起点前”
    assert.equal(byId(r.november.rows).M0004.group, "pending", `${label}：丁的起点前判断依赖完整窗口`);
    assert.equal(byId(r.november.rows).M0004.reason, "PRIOR_COVERAGE_GAP");
    assert.equal(byId(r.november.rows).M0005.group, "pending");
    assert.equal(r.november.denominator, 4);
    assert.equal(r.status, "ok");
    assert.equal(runAnalysis(x, { pendingAllowed: false }).status, "blocked", `${label}：不容纳待核时阻断正式表`);
  }

  // 恢复：撤回缺片声明与失效更正后，十月原片重新成为有效证据，甲按当前覆盖重核归十月
  const restored = runAnalysis(input("base.json"));
  assert.equal(restored.facts.coverage["2026-10"].status, "present");
  assert.equal(byId(restored.november.rows).M0001.group, "prior-month");
  assert.equal(byId(restored.november.rows).M0001.priorMonth, "2026-10");
});

test("R01 唯一八月原片坏键被隔离：该月 incomplete，不能算完整连续未回 2，第一问仍可证 2；修复后重核为 1", () => {
  const x = input("base.json");
  x.memberMonths.find((r: any) => r.month === "2026-08").memberId += " ";
  const r = runAnalysis(x);
  assert.equal(r.facts.quarantineCount, 1);
  assert.equal(r.facts.quarantine[0].reason, "INVALID_MEMBER_KEY");
  assert.equal(r.facts.items.some((f: any) => f.month === "2026-08"), false, "坏键行未参加关联");
  assert.equal(r.facts.coverage["2026-08"].status, "incomplete", "有隔离行的原片月只能证明看到的行，不能证明覆盖完整");
  assert.equal(r.facts.coverage["2026-08"].source, "raw");
  assert.equal(r.facts.coverage["2026-08"].quarantinedRows, 1);
  assert.equal(r.cohort.aprilCameButNovemberNot.status, "ok", "四月与十一月覆盖完整，第一问独立可证");
  assert.deepEqual(r.cohort.aprilCameButNovemberNot.memberIds, ["M0002", "M0006"]);
  assert.equal(r.cohort.aprilCameButNovemberNot.count, 2);
  assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited", "唯一八月原片坏键被隔离，连续未回不作全量承诺");
  assert.equal(r.cohort.aprilOnwardNeverCame.count, null, "尤其不得报 2");
  assert.equal(r.cohort.aprilOnwardNeverCame.memberIds, null);
  assert.equal(r.cohort.aprilOnwardNeverCame.reason, "RAW_SHARD_INCOMPLETE");
  assert.deepEqual(r.cohort.aprilOnwardNeverCame.gapMonths, ["2026-08"]);
  assert.ok(r.cohort.aprilOnwardNeverCame.minimalEvidence.includes("隔离"), "指出需修复或补证被隔离的严格键行");
  assert.ok(r.limitations.some((l: string) => l.includes("2026-08:incomplete")));

  // 十月原片坏键同理：最近活跃月不确定，甲待核；其他成员独立结论保留
  const octBad = input("base.json");
  octBad.memberMonths.find((r: any) => r.month === "2026-10").memberId += " ";
  const ro = runAnalysis(octBad);
  assert.equal(ro.facts.coverage["2026-10"].status, "incomplete");
  assert.equal(byId(ro.november.rows).M0001.group, "pending");
  assert.deepEqual(byId(ro.november.rows).M0001.gapMonths, ["2026-10"]);
  assert.equal(byId(ro.november.rows).M0003.group, "new");

  // 修复坏键后按当前事实重核：八月完整，连续未回回到 1；重跑同输入不累积
  const fixed = runAnalysis(input("base.json"));
  assert.equal(fixed.facts.coverage["2026-08"].status, "present");
  assert.equal(fixed.facts.quarantineCount, 0);
  assert.equal(fixed.cohort.aprilOnwardNeverCame.status, "ok");
  assert.deepEqual(fixed.cohort.aprilOnwardNeverCame.memberIds, ["M0002"]);
  assert.deepEqual(runAnalysis(input("base.json")).cohort, fixed.cohort);

  // CLI：隔离异常受限诊断不覆盖既有 JSON；修复后恢复
  const tmp = makeTempDir("b03-2b-e01-rawkey-");
  const outJson = join(tmp, "result.json");
  const good = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/base.json"), "--out", outJson], tmp);
  assert.equal(good.exitCode, 0, good.stderr);
  const goodBytes = readFileSync(outJson);
  writeFileSync(join(tmp, "bad-key.json"), JSON.stringify(x));
  const limited = runCli(["--enable-isolated-teaching", "--input", join(tmp, "bad-key.json"), "--out", outJson], tmp);
  assert.notEqual(limited.exitCode, 0);
  assert.equal(limited.parsed.status, "limited");
  assert.equal(limited.parsed.written, false);
  assert.equal(limited.parsed.cohort.aprilCameButNovemberNot.count, 2, "诊断保留第一问独立结果");
  assert.equal(limited.parsed.cohort.aprilOnwardNeverCame.count, null);
  assert.deepEqual(readFileSync(outJson), goodBytes);
  const recovered = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/base.json"), "--out", outJson], tmp);
  assert.equal(recovered.exitCode, 0);
  assert.deepEqual(readFileSync(outJson), goodBytes);
});

test("R01 拒绝月 firstOrders 先按授权过滤再处理异常：不回显会员、不进隔离；非拒绝月异常仍逐项隔离；窗口前首单仍是证据", () => {
  const x = input("base.json");
  x.authorization.deniedMonths = ["2026-08"];
  x.firstOrders.push(
    { memberId: "M0789 ", firstOrderDate: "2026-08-03", status: "verified" },
    { memberId: "M0999", firstOrderDate: "2026-08-07", status: "invalid" },
    { memberId: "M0800", firstOrderDate: "2026-08-07", status: "verified" },
  );
  const r = runAnalysis(x);
  const serialized = JSON.stringify(r);
  for (const leaked of ["M0789", "M0999", "M0800"]) {
    assert.equal(serialized.includes(leaked), false, `拒绝月首单证据 ${leaked} 不得出现在事实、隔离回显或任何输出`);
  }
  assert.equal(r.facts.quarantine.some((q: any) => q.source === "firstOrders"), false, "拒绝月首单先过滤，不进入异常处理");
  assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited");
  assert.equal(r.cohort.aprilOnwardNeverCame.reason, "UNAUTHORIZED");
  // authorization.from/to 只限定会员月覆盖窗口：窗口前（2024）的首单日期仍是已持有证据，甲仍凭首单归十月
  assert.equal(byId(r.november.rows).M0001.group, "prior-month");
  assert.equal(byId(r.november.rows).M0001.priorMonth, "2026-10");
  // 丁的“起点前”要核起点至分析月窗口，八月无权时同样待核并指出缺口
  assert.equal(byId(r.november.rows).M0004.group, "pending");
  assert.deepEqual(byId(r.november.rows).M0004.gapMonths, ["2026-08"]);

  const y = input("base.json");
  y.firstOrders.push(
    { memberId: "M0811 ", firstOrderDate: "2026-07-03", status: "verified" },
    { memberId: "M0812", firstOrderDate: "2026-07-07", status: "invalid" },
    { memberId: "M0813", firstOrderDate: "2026-07-08", status: "verified" },
  );
  const ry = runAnalysis(y);
  assert.deepEqual(
    ry.facts.quarantine.filter((q: any) => q.source === "firstOrders").map((q: any) => q.reason),
    ["INVALID_MEMBER_KEY", "INVALID_FIRST_ORDER_STATUS"],
    "非拒绝月的坏键/坏状态仍逐项隔离并保留依据",
  );

  // CLI 输出同样零泄露
  const tmp = makeTempDir("b03-2b-e01-firstorders-");
  const p = join(tmp, "denied-first-orders.json");
  writeFileSync(p, JSON.stringify(x));
  const res = runCli(["--enable-isolated-teaching", "--input", p, "--out", join(tmp, "out.json")], tmp);
  assert.notEqual(res.exitCode, 0, "第二问受限，不写出");
  assert.equal(res.parsed.code, "SECOND_QUESTION_LIMITED");
  for (const leaked of ["M0789", "M0999", "M0800"]) {
    assert.equal(res.stdout.includes(leaked), false, `CLI 标准输出不得回显 ${leaked}`);
  }
  assert.equal(existsSync(join(tmp, "out.json")), false);
});

test("R01 四月人群不可枚举时 cohortSize 与 cohortMemberIds 为 null 而非 0；真实空人群仍报 0", () => {
  for (const [label, expectedStatus, setup] of [
    ["无权四月", "unauthorized", (x: any) => { x.authorization.deniedMonths = ["2026-04"]; }],
    ["授权范围不含四月", "unauthorized", (x: any) => { x.authorization.from = "2026-05"; }],
    [
      "四月缺片",
      "missing",
      (x: any) => {
        x.coverage.missingMonths = ["2026-04"];
        x.memberMonths = x.memberMonths.filter((r: any) => r.month !== "2026-04");
      },
    ],
    [
      "四月更正失效",
      "invalid",
      (x: any) => {
        x.coverage.missingMonths = ["2026-04"];
        x.authoritativeFacts = [{ factId: "apr", version: "v1", status: "invalid", months: ["2026-04"], rows: [] }];
        x.memberMonths = x.memberMonths.filter((r: any) => r.month !== "2026-04");
      },
    ],
    [
      "四月原片坏键",
      "incomplete",
      (x: any) => {
        x.memberMonths.find((r: any) => r.month === "2026-04").memberId += " ";
      },
    ],
  ] as Array<[string, string, (x: any) => void]>) {
    const x = input("base.json");
    setup(x);
    const r = runAnalysis(x);
    assert.equal(r.facts.coverage["2026-04"].status, expectedStatus, label);
    assert.equal(r.cohort.cohortStatus, expectedStatus, label);
    assert.equal(r.cohort.cohortSize, null, `${label}：人群不可枚举，不能把无权/缺证当成 0`);
    assert.equal(r.cohort.cohortMemberIds, null, `${label}：不输出伪人群名单`);
    assert.equal(r.cohort.aprilCameButNovemberNot.status, "limited", label);
    assert.equal(r.cohort.aprilCameButNovemberNot.count, null, label);
    assert.equal(r.cohort.aprilOnwardNeverCame.status, "limited", label);
    assert.equal(r.cohort.aprilOnwardNeverCame.count, null, label);
    assert.equal(r.november.denominator, 4, `${label}：十一月独立分母保留`);
  }

  // 真实空人群：四月覆盖完整但无人在四月活跃 → cohortSize 为 0、名单为空、第一问 0
  const empty = input("base.json");
  empty.memberMonths = empty.memberMonths.filter((r: any) => r.month !== "2026-04");
  const re = runAnalysis(empty);
  assert.equal(re.facts.coverage["2026-04"].status, "present");
  assert.equal(re.cohort.cohortSize, 0);
  assert.deepEqual(re.cohort.cohortMemberIds, []);
  assert.equal(re.cohort.aprilCameButNovemberNot.status, "ok");
  assert.equal(re.cohort.aprilCameButNovemberNot.count, 0);
});

test("R03 E01-B 失效与 E01-C 八月拒绝：第二问 limited 不覆盖 A 已核 JSON/XLSX/HTML，第一问等独立结果保留；恢复后重写", () => {
  const tmp = makeTempDir("b03-2b-e01-r03-second-");
  const outJson = join(tmp, "result.json");
  const outXlsx = join(tmp, "book.xlsx");
  const outHtml = join(tmp, "book.html");
  const a = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/e01-a-effective.json"), "--out", outJson, "--out-xlsx", outXlsx, "--out-html", outHtml], tmp);
  assert.equal(a.exitCode, 0, a.stderr);
  assert.equal(a.parsed.written && a.parsed.writtenXlsx && a.parsed.writtenHtml, true);
  const snapJson = readFileSync(outJson);
  const snapXlsx = readFileSync(outXlsx);
  const snapHtml = readFileSync(outHtml);

  for (const [name, reason] of [
    ["e01-b-invalid.json", "AUTHORITATIVE_INVALID"],
    ["e01-c-unauthorized.json", "UNAUTHORIZED"],
  ]) {
    const res = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input", name), "--out", outJson, "--out-xlsx", outXlsx, "--out-html", outHtml], tmp);
    assert.notEqual(res.exitCode, 0, `${name}：第二问受限不得当成功写出`);
    assert.equal(res.parsed.status, "limited");
    assert.equal(res.parsed.code, "SECOND_QUESTION_LIMITED");
    assert.equal(res.parsed.written, false);
    assert.equal(res.parsed.writtenXlsx, false);
    assert.equal(res.parsed.writtenHtml, false);
    assert.equal(res.parsed.cohort.aprilCameButNovemberNot.status, "ok", `${name}：第一问独立可证结果保留`);
    assert.deepEqual(res.parsed.cohort.aprilCameButNovemberNot.memberIds, ["M0002", "M0006"]);
    assert.equal(res.parsed.cohort.aprilCameButNovemberNot.count, 2);
    assert.equal(res.parsed.cohort.aprilOnwardNeverCame.status, "limited");
    assert.equal(res.parsed.cohort.aprilOnwardNeverCame.reason, reason);
    assert.deepEqual(res.parsed.cohort.aprilOnwardNeverCame.gapMonths, ["2026-08"]);
    assert.equal(res.parsed.november.denominator, 4);
    assert.ok(res.parsed.message.includes(reason) && res.parsed.message.includes("2026-08"), "受限说明指出缺口月份与原因");
    assert.deepEqual(readFileSync(outJson), snapJson, `${name}：A 已核 JSON 未被覆盖`);
    assert.deepEqual(readFileSync(outXlsx), snapXlsx, `${name}：A 已核 XLSX 未被覆盖`);
    assert.deepEqual(readFileSync(outHtml), snapHtml, `${name}：A 已核 HTML 未被覆盖`);
    // 不指定输出目标时可查询：退出 0，诊断同样保留第一问 2 与第二问受限原因
    const inspect = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input", name)], tmp);
    assert.equal(inspect.exitCode, 0, inspect.stderr);
    assert.equal(inspect.parsed.written, false);
    assert.equal(inspect.parsed.cohort.aprilCameButNovemberNot.count, 2);
    assert.equal(inspect.parsed.cohort.aprilOnwardNeverCame.status, "limited");
    assert.equal(inspect.parsed.cohort.aprilOnwardNeverCame.reason, reason);
  }

  // 恢复：E01-C 恢复输入按当前有效事实重核（连续未回 1）并写出；再跑 A 与首跑字节一致，不累积
  const rec = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/e01-c-recovered.json"), "--out", outJson, "--out-xlsx", outXlsx, "--out-html", outHtml], tmp);
  assert.equal(rec.exitCode, 0, rec.stderr);
  assert.equal(rec.parsed.written, true);
  const recParsed = JSON.parse(readFileSync(outJson, "utf8"));
  assert.deepEqual(recParsed.cohort.aprilOnwardNeverCame.memberIds, ["M0002"]);
  assert.equal(recParsed.cohort.aprilOnwardNeverCame.count, 1);
  const again = runCli(["--enable-isolated-teaching", "--input", join(e01Root, "input/e01-a-effective.json"), "--out", outJson, "--out-xlsx", outXlsx, "--out-html", outHtml], tmp);
  assert.equal(again.exitCode, 0, again.stderr);
  assert.deepEqual(readFileSync(outJson), snapJson);
  assert.deepEqual(readFileSync(outXlsx), snapXlsx);
  assert.deepEqual(readFileSync(outHtml), snapHtml);
  assert.equal(readdirSync(tmp).filter((f) => f.includes(".sfde-tmp-")).length, 0, "无临时文件残留");
});

test(
  "R03 E01 CLI：不区分大小写卷上尚不存在目标 NEW/new 指向同一文件时拒绝，不报两项写成功；父输入与既有文件不动；后项故障回滚与恢复",
  { skip: caseInsensitiveVolume ? false : "需在不区分大小写卷（如 macOS 默认 APFS）上运行；区分大小写卷上 NEW/x 与 new/x 是两个合法文件" },
  () => {
    const tmp = makeTempDir("b03-2b-e01-r03-newnew-");
    const newDir = join(tmp, "NEW");
    mkdirSync(newDir);
    const baseBytes = readFileSync(join(e01Root, "input/base.json"));
    const srcPath = join(newDir, "src.json");
    const parentPath = join(newDir, "parent.json");
    const childPath = join(newDir, "child.json");
    const keepPath = join(newDir, "keep.txt");
    writeFileSync(srcPath, baseBytes);
    writeFileSync(parentPath, baseBytes);
    writeFileSync(childPath, JSON.stringify({ extends: "parent.json" }));
    writeFileSync(keepPath, "KEEP-OTHER-FILE");
    const childBytes = readFileSync(childPath);
    // 本机卷是否不区分大小写：NEW 与 new 是否同一目录（dev+ino）
    const sa = statSync(newDir);
    const sb = statSync(join(tmp, "new"));
    const caseInsensitive = sa.dev === sb.dev && sa.ino === sb.ino;
    assert.equal(caseInsensitive, caseInsensitiveVolume);

    // 先正常写出两份合法目标，证明入口在该目录可用，并作为后续“既有成果不动”的基线
    const ok = runCli(["--enable-isolated-teaching", "--input", srcPath, "--out", join(newDir, "a.json"), "--out-xlsx", join(newDir, "b.xlsx")], tmp);
    assert.equal(ok.exitCode, 0, ok.stderr);
    assert.equal(ok.parsed.written && ok.parsed.writtenXlsx, true);
    const snapA = readFileSync(join(newDir, "a.json"));
    const snapB = readFileSync(join(newDir, "b.xlsx"));
    const filesBefore = readdirSync(newDir).sort();
    assert.deepEqual(filesBefore, ["a.json", "b.xlsx", "child.json", "keep.txt", "parent.json", "src.json"]);

    // 两个尚不存在、仅大小写不同的目标：不区分大小写卷上会落到同一文件，必须拒绝
    const cases: Array<[string, string[]]> = [
      ["尚不存在同名 NEW/r.json 与 new/r.json", ["--input", srcPath, "--out", join(newDir, "r.json"), "--out-xlsx", join(tmp, "new", "r.json")]],
      ["尚不存在仅文件名大小写不同 NEW/r.json 与 new/R.JSON", ["--input", srcPath, "--out", join(newDir, "r.json"), "--out-html", join(tmp, "new", "R.JSON")]],
      ["两目录均不存在且仅大小写不同 NEWDIR/newdir", ["--input", srcPath, "--out", join(tmp, "NEWDIR", "r.json"), "--out-xlsx", join(tmp, "newdir", "r.json")]],
      ["父输入经目录大小写别名 new/PARENT.json", ["--input", childPath, "--out", join(tmp, "new", "PARENT.json")]],
      ["既有文件经大小写别名 new/KEEP.TXT", ["--input", srcPath, "--out", keepPath, "--out-xlsx", join(tmp, "new", "KEEP.TXT")]],
    ];
    for (const [label, args] of cases) {
      const res = runCli(["--enable-isolated-teaching", ...args], tmp);
      assert.notEqual(res.exitCode, 0, `${label}：必须拒绝`);
      assert.equal(res.parsed.code, "OUTPUT_PATH_CONFLICT", label);
      assert.equal(res.parsed.written, false, label);
      assert.equal(res.parsed.writtenXlsx ?? false, false, label);
      assert.equal(res.parsed.writtenHtml ?? false, false, label);
      assert.equal(existsSync(join(newDir, "r.json")), false, `${label}：不得留下任一新目标`);
      assert.equal(existsSync(join(tmp, "NEWDIR")), false, `${label}：不得新建目录`);
      assert.deepEqual(readdirSync(newDir).sort(), filesBefore, `${label}：NEW 目录文件集合不变`);
      assert.deepEqual(readFileSync(parentPath), baseBytes, `${label}：父输入原件未动`);
      assert.deepEqual(readFileSync(childPath), childBytes, `${label}：子输入原件未动`);
      assert.equal(readFileSync(keepPath, "utf8"), "KEEP-OTHER-FILE", `${label}：既有文件未动`);
      assert.deepEqual(readFileSync(join(newDir, "a.json")), snapA, `${label}：既有 JSON 成果未动`);
      assert.deepEqual(readFileSync(join(newDir, "b.xlsx")), snapB, `${label}：既有 XLSX 成果未动`);
      assert.equal(readdirSync(tmp).filter((f) => f.includes(".sfde-tmp-")).length, 0, `${label}：无暂存残留`);
    }
    // 核实际文件：a.json 与 b.xlsx 是两个不同文件且内容未互换（JSON 可解析、XLSX 为 zip）
    assert.equal(JSON.parse(readFileSync(join(newDir, "a.json"), "utf8")).status, "ok");
    assert.equal(readFileSync(join(newDir, "b.xlsx")).subarray(0, 2).toString("latin1"), "PK");
    assert.notEqual(statSync(join(newDir, "a.json")).ino, statSync(join(newDir, "b.xlsx")).ino);

    // 对照：同目录、仅目录大小写不同、不同文件名是两个合法目标，经 new/ 别名写出成功
    const distinct = runCli(["--enable-isolated-teaching", "--input", srcPath, "--out", join(newDir, "c.json"), "--out-xlsx", join(tmp, "new", "d.xlsx")], tmp);
    assert.equal(distinct.exitCode, 0, distinct.stderr);
    assert.equal(distinct.parsed.written && distinct.parsed.writtenXlsx, true);
    assert.equal(existsSync(join(newDir, "d.xlsx")), true, "new/d.xlsx 落在 NEW/ 下");
    assert.notEqual(statSync(join(newDir, "c.json")).ino, statSync(join(newDir, "d.xlsx")).ino);
    const withDistinct = readdirSync(newDir).sort();

    // 后项提交故障回滚：三项输出（XLSX 经 new/ 别名）第二项重命名被注入失败 → 已提交的先项回滚、无残留、既有成果不动
    const fault = spawnSync(
      process.execPath,
      [
        "--import",
        join(repoRoot, "tests/b03-2b/fixtures/stage-fault.mjs"),
        cli,
        "--enable-isolated-teaching",
        "--input",
        srcPath,
        "--out",
        join(newDir, "e.json"),
        "--out-xlsx",
        join(tmp, "new", "f.xlsx"),
        "--out-html",
        join(newDir, "g.html"),
      ],
      { cwd: tmp, encoding: "utf8", timeout: 60_000, env: { ...process.env } },
    );
    const faultParsed = JSON.parse(fault.stdout);
    assert.notEqual(fault.status, 0);
    assert.equal(faultParsed.code, "OUTPUT_WRITE_FAILED");
    assert.ok(faultParsed.message.includes("injected stage 2"));
    assert.equal(faultParsed.written, false);
    assert.deepEqual(readdirSync(newDir).sort(), withDistinct, "故障后已提交的 e.json 回滚，目录文件集合不变");
    assert.deepEqual(readFileSync(join(newDir, "a.json")), snapA);
    assert.equal(readdirSync(tmp).filter((f) => f.includes(".sfde-tmp-")).length, 0, "无暂存残留");

    // 恢复：同一组目标重跑成功写出三份，既有成果不动
    const recovery = runCli(["--enable-isolated-teaching", "--input", srcPath, "--out", join(newDir, "e.json"), "--out-xlsx", join(tmp, "new", "f.xlsx"), "--out-html", join(newDir, "g.html")], tmp);
    assert.equal(recovery.exitCode, 0, recovery.stderr);
    assert.equal(recovery.parsed.written && recovery.parsed.writtenXlsx && recovery.parsed.writtenHtml, true);
    assert.deepEqual(readdirSync(newDir).sort(), [...withDistinct, "e.json", "f.xlsx", "g.html"].sort());
    assert.deepEqual(readFileSync(join(newDir, "a.json")), snapA);
    assert.deepEqual(readdirSync(newDir).filter((f) => f.includes("sfde-tmp-")), []);
  },
);
