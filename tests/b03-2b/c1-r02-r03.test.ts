// SFDE-B03-2B 集中返修（08B）R02 C1 transform-facts 对账与替代/增量及 R03 CLI 写盘安全。
// 全部离线合成材料；只验证确定性转换、对账闭合与文件副作用，不改变 C 基线增量契约。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { transformC1Facts } from "./c1/transform-facts.mjs";

const c1Dir = join(repoRoot, "tests/b03-2b/fixtures/c1");
const cli = join(repoRoot, "tests/b03-2b/c1/transform-facts.mjs");
const input = (name: string) => readJson(join(c1Dir, name));

function assertRowClosure(f: any) {
  const r = f.reconciliation;
  assert.equal(
    r.sourceRows,
    r.validEventRows + r.quarantinedRows + r.resendDropped + r.supersededDropped,
    `来源行必须闭合：sourceRows=${r.sourceRows}, got ${JSON.stringify(r)}`,
  );
}

function runC1Cli(args: string[], cwd: string) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  let parsed: any = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, parsed };
}

test("R02 删除来源确认（status）不得 complete=true，补齐确认后恢复且原输入不变", () => {
  const raw = input("raw-c1.json");
  const noStatus = structuredClone(raw);
  delete noStatus.status;
  const snap = JSON.stringify(noStatus);
  const f = transformC1Facts(noStatus);
  assert.equal(f.reconciliation.complete, false, "缺来源确认不得 complete=true");
  assert.notEqual(f.status, "ok");
  assert.ok(f.issues.some((i: any) => i.code === "SOURCE_NOT_CONFIRMED"));
  assert.equal(JSON.stringify(noStatus), snap, "不修改调用方输入");

  for (const badStatus of [null, "pending", "unconfirmed", ""]) {
    const v = structuredClone(raw);
    v.status = badStatus;
    const fv = transformC1Facts(v);
    assert.equal(fv.reconciliation.complete, false, `status=${badStatus} 不得 complete=true`);
  }

  const restored = structuredClone(noStatus);
  restored.status = "confirmed";
  const fr = transformC1Facts(restored);
  assert.equal(fr.status, "ok");
  assert.equal(fr.reconciliation.complete, true);
  assert.deepEqual(fr.events, transformC1Facts(raw).events);
});

test("R02 最新修订同版冲突不把旧版放回当前 events；冲突候选行参与对账且数量闭合", () => {
  const latestConflict = input("raw-c1.json");
  latestConflict.rows.push(
    { id: "b", revision: "2", store: "甲", date: "2026-01-31", type: "sale", amountMinor: 6500, originalSaleDate: null, package: "更正", lineNo: 2 },
    { id: "b", revision: "2", store: "甲", date: "2026-01-31", type: "sale", amountMinor: 7000, originalSaleDate: null, package: "更正", lineNo: 3 },
  );
  const f = transformC1Facts(latestConflict);
  assert.equal(f.events.some((e: any) => e.id === "b"), false, "最新修订冲突时旧修订 rev1 不得放回当前 events");
  assert.deepEqual(f.events.map((e: any) => e.id), ["a", "c", "d", "e"], "无冲突独立事件保留");
  const ci = f.issues.filter((i: any) => i.code === "SAME_REVISION_CONFLICT" && i.id === "b");
  assert.equal(ci.length, 1);
  assert.equal(ci[0].revision, "2");
  assert.equal(ci[0].candidates.length, 2);
  assert.equal(f.status, "limited");
  assert.equal(f.reconciliation.complete, false);
  assertRowClosure(f);

  const olderConflict = input("raw-c1.json");
  olderConflict.rows.push(
    { id: "b", revision: "1", store: "甲", date: "2026-01-31", type: "sale", amountMinor: 6100, originalSaleDate: null, package: "冲突旧包", lineNo: 1 },
    { id: "b", revision: "2", store: "甲", date: "2026-01-31", type: "sale", amountMinor: 6500, originalSaleDate: null, package: "更正", lineNo: 2 },
  );
  const fo = transformC1Facts(olderConflict);
  assert.equal(fo.events.find((e: any) => e.id === "b")?.revision, "2");
  assert.equal(fo.events.find((e: any) => e.id === "b")?.amountMinor, 6500);
  assert.equal(fo.status, "limited");
  assert.equal(fo.reconciliation.complete, false);
  assertRowClosure(fo);

  for (const name of ["raw-c1.json", "changed-c1.json", "conflict-c1.json", "pending-c1.json", "date-mapping-c1.json", "increment-c1.json", "zero-return-c1.json", "recovery-c1.json"]) {
    assertRowClosure(transformC1Facts(input(name)));
  }
  const cf = transformC1Facts(input("conflict-c1.json"));
  assert.equal(cf.events.some((e: any) => e.id === "b"), false);
  assert.equal(cf.reconciliation.conflictEvents, 1);
});

test("R02 按 B03-08-T03：同输入已核完整替代 vs 增量对照、边界、异常与恢复", () => {
  const incBase = input("increment-c1.json");
  const inc = transformC1Facts(structuredClone(incBase));
  assert.deepEqual(inc.events.map((e: any) => e.id), ["a", "b", "c"]);
  assert.equal(inc.status, "ok");
  assert.equal(inc.reconciliation.complete, true);
  assertRowClosure(inc);

  const fullInput = structuredClone(incBase);
  fullInput.supplementNature = "full-replacement";
  fullInput.replacementScope = { dates: ["2026-01-31"] };
  const full = transformC1Facts(fullInput);
  assert.deepEqual(full.events.map((e: any) => e.id), ["c"], "已核完整替代范围内旧批 a/b 被整段替换而非按增量保留");
  assert.equal(full.status, "ok");
  assert.equal(full.reconciliation.complete, true);
  assertRowClosure(full);

  for (const scope of [undefined, {}, { dates: [] }]) {
    const unverified = structuredClone(incBase);
    unverified.supplementNature = "full-replacement";
    if (scope !== undefined) unverified.replacementScope = scope;
    const fu = transformC1Facts(unverified);
    assert.equal(fu.status, "limited");
    assert.equal(fu.reconciliation.complete, false);
    assert.ok(fu.issues.some((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED"));
    assert.deepEqual(fu.events.map((e: any) => e.id), ["a", "b", "c"], "未核替代范围不得破坏性清空旧事件");
  }
  const unk = structuredClone(incBase);
  unk.supplementNature = "unknown";
  const fu2 = transformC1Facts(unk);
  assert.equal(fu2.reconciliation.complete, false);
  assert.ok(fu2.issues.some((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED"));

  const r04Rows = [
    { id: "a", revision: "1", store: "甲", date: "2026-05-08", type: "sale", amountMinor: 200, originalSaleDate: null, package: "主表", lineNo: 1 },
    { id: "b", revision: "1", store: "甲", date: "2026-05-10", type: "sale", amountMinor: 300, originalSaleDate: null, package: "主表", lineNo: 2 },
    { id: "e", revision: "1", store: "乙", date: "2026-05-10", type: "sale", amountMinor: 400, originalSaleDate: null, package: "主表", lineNo: 3 },
    { id: "b", revision: "1", store: "甲", date: "2026-05-10", type: "sale", amountMinor: 300, originalSaleDate: null, package: "补包", lineNo: 1 },
    { id: "c", revision: "1", store: "甲", date: "2026-05-10", type: "sale", amountMinor: 250, originalSaleDate: null, package: "补包", lineNo: 2 },
  ];
  const r04Inc = transformC1Facts({ scope: "C", batch: "C1", currency: "CNY", factVersion: "r04-inc", status: "confirmed", supplementNature: "increment", rows: structuredClone(r04Rows) });
  assert.deepEqual(r04Inc.events.map((e: any) => e.id), ["a", "b", "c", "e"], "增量不整日删除主表 e");
  assert.equal(r04Inc.reconciliation.resendDropped, 1);
  assert.equal(r04Inc.reconciliation.complete, true);
  assertRowClosure(r04Inc);

  const makeR04Full = () => ({
    scope: "C",
    batch: "C1",
    currency: "CNY",
    factVersion: "r04-full",
    status: "confirmed",
    supplementNature: "full-replacement",
    replacementScope: { dates: ["2026-05-10"], package: "补包" },
    rows: structuredClone(r04Rows),
  });
  const r04FullInput = makeR04Full();
  const r04FullSnap = JSON.stringify(r04FullInput);
  const r04Full = transformC1Facts(r04FullInput);
  assert.deepEqual(r04Full.events.map((e: any) => e.id), ["a", "b", "c"], "5 月 8 日边界外 a 保留，5 月 10 日未在补包的 e 被替代");
  assert.equal(r04Full.reconciliation.complete, true);
  assert.equal(r04Full.status, "ok");
  assertRowClosure(r04Full);
  assert.equal(JSON.stringify(r04FullInput), r04FullSnap, "原件输入不被修改");
  assert.deepEqual(transformC1Facts(makeR04Full()), r04Full, "同输入重复执行无累积、结果一致");

  const broken = makeR04Full();
  broken.rows.push({ id: "bad-row", revision: "1", store: "未核门店", date: "2026-05-10", type: "sale", amountMinor: 100, originalSaleDate: null, package: "补包", lineNo: 3 });
  const fb = transformC1Facts(broken);
  assert.equal(fb.status, "limited");
  assert.equal(fb.reconciliation.complete, false);
  assert.ok(fb.issues.some((i: any) => i.code === "STORE_INVALID"));
  assertRowClosure(fb);
  const recovered = makeR04Full();
  assert.deepEqual(transformC1Facts(recovered), r04Full, "恢复后复算回到完整替代结果");
});

test("R03 C1 CLI：输入别名拒绝、受限/pending 不覆盖旧成果、不可写失败保护旧文件并恢复", () => {
  const tmp = makeTempDir("b03-2b-c1-r03-");
  const rawIn = join(tmp, "raw-input.json");
  writeFileSync(rawIn, readFileSync(join(c1Dir, "raw-c1.json")));
  const rawInBytes = readFileSync(rawIn);
  const out = join(tmp, "facts.json");
  const keepOther = join(tmp, "other-keep.txt");
  writeFileSync(keepOther, "C1-KEEP-OTHER");

  const ok = runC1Cli(["--input", rawIn, "--out", out], tmp);
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).events.length, 5);
  const oldOut = readFileSync(out);

  const sym = join(tmp, "sym.json");
  symlinkSync(rawIn, sym);
  const hard = join(tmp, "hard.json");
  linkSync(rawIn, hard);
  for (const badOut of [rawIn, join(tmp, ".", "raw-input.json"), sym, hard]) {
    const res = runC1Cli(["--input", rawIn, "--out", badOut], tmp);
    assert.notEqual(res.exitCode, 0, `别名输出 ${badOut} 必须拒绝`);
    assert.deepEqual(readFileSync(rawIn), rawInBytes, "输入原件字节不变");
  }
  assert.deepEqual(readFileSync(out), oldOut, "别名拒绝不影响已有 --out 成果");

  const noStatusPath = join(tmp, "no-status.json");
  const ns = input("raw-c1.json");
  delete ns.status;
  writeFileSync(noStatusPath, JSON.stringify(ns));
  for (const diagInput of [join(c1Dir, "pending-c1.json"), join(c1Dir, "conflict-c1.json"), noStatusPath]) {
    const res = runC1Cli(["--input", diagInput, "--out", out], tmp);
    assert.notEqual(res.exitCode, 0, `非 ok 诊断退出码非零：${diagInput}`);
    assert.deepEqual(readFileSync(out), oldOut, `受限/pending 诊断不得覆盖有效成果：${diagInput}`);
    const inspect = runC1Cli(["--input", diagInput], tmp);
    assert.equal(inspect.exitCode, 0, "未指定 --out 时诊断可正常查询");
    assert.notEqual(inspect.parsed.status, "ok");
  }

  const roOut = join(tmp, "ro-facts.json");
  writeFileSync(roOut, oldOut);
  chmodSync(roOut, 0o444);
  try {
    for (const badOut of [roOut, tmp, join(tmp, "missing-dir", "out.json")]) {
      const res = runC1Cli(["--input", rawIn, "--out", badOut], tmp);
      assert.notEqual(res.exitCode, 0, `不可写目标必须失败：${badOut}`);
    }
    assert.deepEqual(readFileSync(roOut), oldOut, "只读旧成果未被改动");
  } finally {
    chmodSync(roOut, 0o644);
  }

  const rec = runC1Cli(["--input", rawIn, "--out", out], tmp);
  assert.equal(rec.exitCode, 0);
  assert.deepEqual(readFileSync(out), oldOut, "恢复重跑字节一致");
  assert.equal(readFileSync(keepOther, "utf8"), "C1-KEEP-OTHER", "勿删其他文件");
  assert.deepEqual(readFileSync(rawIn), rawInBytes);
  assert.equal(readdirSync(tmp).filter((f) => f.includes(".tmp-")).length, 0, "无临时文件残留");
});

test("R02 完整替代先核实际收到的指定补包：包名选不出新行时不排除原行、不用 0 行替代；显式已核空集可用；CLI 限用保留旧文件并可恢复", () => {
  const raw = input("raw-c1.json");
  const baseline = transformC1Facts(structuredClone(raw));
  assert.deepEqual(baseline.events.map((e: any) => e.id), ["a", "b", "c", "d", "e"], "已核基线 5 事件");

  // 混合包指定错误包名：按包名选不出任何新行，说明指定补包并未收到；不能排除全部原行再用 0 行替代
  const wrongPackage = structuredClone(raw);
  wrongPackage.sourceNote = "synthetic";
  wrongPackage.supplementNature = "full-replacement";
  wrongPackage.replacementScope = { dates: ["2026-01-31", "2026-02-01"], package: "补包X" };
  const snap = JSON.stringify(wrongPackage);
  const wrong = transformC1Facts(wrongPackage);
  assert.equal(wrong.status, "limited");
  assert.equal(wrong.reconciliation.complete, false, "指定补包未收到不得 complete=true");
  assert.deepEqual(wrong.events, baseline.events, "原六行已核 5 事件原样保留，不被 0 行替代覆盖");
  assert.equal(wrong.reconciliation.supersededDropped, 0, "未核替代不排除任何原行");
  assert.equal(wrong.reconciliation.resendDropped, 1);
  const issue = wrong.issues.find((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED");
  assert.ok(issue, "写 SUPPLEMENT_NATURE_UNVERIFIED");
  assert.equal(issue.reason, "REPLACEMENT_PACKAGE_NOT_RECEIVED");
  assert.deepEqual(issue.detail, { packages: ["补包X"] });
  assertRowClosure(wrong);
  assert.equal(JSON.stringify(wrongPackage), snap, "不修改调用方输入");

  // 多包名全部不在本批：同样视为未收到
  const wrongPackages = structuredClone(raw);
  wrongPackages.supplementNature = "full-replacement";
  wrongPackages.replacementScope = { dates: ["2026-01-31"], packages: ["补包一", "补包二"] };
  const wp = transformC1Facts(wrongPackages);
  assert.equal(wp.reconciliation.complete, false);
  assert.deepEqual(wp.events, baseline.events);
  assert.equal(wp.issues.find((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED").reason, "REPLACEMENT_PACKAGE_NOT_RECEIVED");
  assert.deepEqual(wp.issues.find((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED").detail, { packages: ["补包一", "补包二"] });
  assertRowClosure(wp);

  // 单包批次指定本批没有的包名：不能把整批当替代批，也不能清空
  const singlePackage = structuredClone(raw);
  singlePackage.supplementNature = "full-replacement";
  singlePackage.rows = singlePackage.rows.filter((r: any) => r.package === "月包");
  singlePackage.replacementScope = { dates: ["2026-01-31"], package: "补包" };
  const sp = transformC1Facts(singlePackage);
  assert.equal(sp.reconciliation.complete, false);
  assert.deepEqual(sp.events.map((e: any) => e.id), ["a", "b"], "原月包 a/b 保留");
  assert.equal(sp.issues.find((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED").reason, "REPLACEMENT_PACKAGE_NOT_RECEIVED");
  assertRowClosure(sp);

  // 区别明确已核空集：显式给出 baseRows 与 newRows: [] 是已核的空替代，不是“包未收到”，行数闭合
  const verifiedEmpty = transformC1Facts({
    scope: "C",
    batch: "C1",
    currency: "CNY",
    factVersion: "f1",
    status: "confirmed",
    supplementNature: "full-replacement",
    replacementScope: { dates: ["2026-01-31", "2026-02-01"] },
    rows: [],
    baseRows: structuredClone(raw.rows),
    newRows: [],
  });
  assert.deepEqual(verifiedEmpty.events, []);
  assert.deepEqual(verifiedEmpty.issues, []);
  assert.equal(verifiedEmpty.status, "ok");
  assert.equal(verifiedEmpty.reconciliation.complete, true);
  assert.equal(verifiedEmpty.reconciliation.supersededDropped, 6, "范围内 6 行旧批被已核空集整段替代");
  assert.equal(verifiedEmpty.reconciliation.validEventRows, 0);
  assertRowClosure(verifiedEmpty);

  // 指定包名正确且实际收到：已核完整替代照常生效（两日范围内月包 a/b 被补包 b/c/d/e 整段替换）
  const rightPackage = structuredClone(raw);
  rightPackage.supplementNature = "full-replacement";
  rightPackage.replacementScope = { dates: ["2026-01-31", "2026-02-01"], package: "补包" };
  const right = transformC1Facts(rightPackage);
  assert.deepEqual(right.events.map((e: any) => e.id), ["b", "c", "d", "e"]);
  assert.equal(right.status, "ok");
  assert.equal(right.reconciliation.complete, true);
  assertRowClosure(right);

  // CLI：指定错误包名时拒绝写出并保留旧成果；恢复用已核原料重跑字节一致
  const tmp = makeTempDir("b03-2b-c1-r02-package-");
  const out = join(tmp, "facts.json");
  const rawIn = join(tmp, "raw-input.json");
  writeFileSync(rawIn, JSON.stringify(raw));
  const ok = runC1Cli(["--input", rawIn, "--out", out], tmp);
  assert.equal(ok.exitCode, 0, ok.stderr);
  const oldOut = readFileSync(out);
  assert.equal(JSON.parse(oldOut.toString("utf8")).events.length, 5);
  const wrongPath = join(tmp, "wrong-package.json");
  writeFileSync(wrongPath, JSON.stringify(wrongPackage));
  const limited = runC1Cli(["--input", wrongPath, "--out", out], tmp);
  assert.notEqual(limited.exitCode, 0, "指定补包未收到：拒绝写出");
  assert.equal(limited.parsed.status, "limited");
  assert.equal(limited.parsed.written, false);
  assert.equal(limited.parsed.reconciliation.complete, false);
  assert.equal(limited.parsed.reconciliation.supersededDropped, 0);
  assert.deepEqual(limited.parsed.events, baseline.events);
  assert.deepEqual(readFileSync(out), oldOut, "已核 5 事件的旧成果未被 0 行替代覆盖");
  const inspect = runC1Cli(["--input", wrongPath], tmp);
  assert.equal(inspect.exitCode, 0, "未指定 --out 时诊断可查询");
  assert.notEqual(inspect.parsed.status, "ok");
  const recovered = runC1Cli(["--input", rawIn, "--out", out], tmp);
  assert.equal(recovered.exitCode, 0);
  assert.deepEqual(readFileSync(out), oldOut, "恢复重跑字节一致");
  assert.equal(readdirSync(tmp).filter((f) => f.includes(".tmp-")).length, 0);
});

test("R02 FINAL 按包名指定的替代批逐包核实到齐：任一包未到即限用、不先排除原行、不覆盖旧文件；两种行序、同包多行不凑数、包名缺失、补齐重算、只给旧批路径与合法替代", () => {
  // 合成 C1：旧包 A/B/C（B、C 在替代范围内），替代批声明 packages:['east','west']，范围外 A 必须保留。
  const row = (id: string, pkg: string, date: string, amountMinor: number) => ({
    id, revision: "1", store: "乙", date, type: "sale", amountMinor, originalSaleDate: null, package: pkg,
  });
  const prev = [row("A", "旧包", "2026-01-10", 500), row("B", "旧包", "2026-01-11", 700), row("C", "旧包", "2026-01-12", 900)];
  const east = row("X", "east", "2026-01-11", 777);
  const eastAgain = row("X2", "east", "2026-01-12", 778);
  const west = row("Y", "west", "2026-01-12", 997);
  const make = (rows: any[], extra: Record<string, unknown> = {}) => ({
    scope: "C", batch: "C1", currency: "CNY", factVersion: "f1", status: "confirmed",
    supplementNature: "full-replacement",
    replacementScope: { from: "2026-01-11", to: "2026-01-12", packages: ["east", "west"] },
    rows, ...extra,
  });
  const ids = (f: any) => f.events.map((e: any) => e.id);
  const unverified = (f: any) => f.issues.find((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED");

  // 两包齐到：两种行序（旧行在前 / 新行在前）均完整替代范围内 B/C，范围外 A 保留 → A,X,Y
  const completeExpected = ["A", "X", "Y"];
  for (const [label, rows] of [["old-first", [...prev, east, west]], ["new-first", [east, west, ...prev]]] as const) {
    const input = make(structuredClone([...rows]));
    const snap = JSON.stringify(input);
    const f = transformC1Facts(input);
    assert.deepEqual(ids(f), completeExpected, `${label}：两包齐到应完整替代`);
    assert.equal(f.status, "ok", label);
    assert.equal(f.reconciliation.complete, true, label);
    assert.equal(f.reconciliation.supersededDropped, 2, `${label}：范围内 B/C 两旧行被替代`);
    assert.equal(f.reconciliation.sourceRows, 5, label);
    assertRowClosure(f);
    assert.equal(JSON.stringify(input), snap, `${label}：不修改调用方输入`);
  }

  // 缺 package 字段的行不属于任何包，不能替 west 凑数
  const noPackage = { id: "N", revision: "1", store: "乙", date: "2026-01-11", type: "sale", amountMinor: 1, originalSaleDate: null };

  // 只到 east：旧代码把“选中任意一条”当成两包均到，complete=true 并丢掉 Y 所在的替代；
  // 现应限用，旧行 A,B,C 一行不排除，已到的 east 行照常进入受限事实，west 列为未到齐。
  for (const [label, rows, missing, expectedIds] of [
    ["missing-west-old-first", [...prev, east], ["west"], ["A", "B", "C", "X"]],
    ["missing-west-new-first", [east, ...prev], ["west"], ["A", "B", "C", "X"]],
    ["same-package-twice-not-counted", [...prev, east, eastAgain], ["west"], ["A", "B", "C", "X", "X2"]],
    ["row-without-package-not-counted", [...prev, east, noPackage], ["west"], ["A", "B", "C", "N", "X"]],
  ] as const) {
    const input = make(structuredClone([...rows]) as any[]);
    const snap = JSON.stringify(input);
    const f = transformC1Facts(input);
    assert.equal(f.status, "limited", label);
    assert.equal(f.reconciliation.complete, false, `${label}：任一包未到不得 complete=true`);
    assert.deepEqual(ids(f), [...expectedIds], `${label}：未到齐不得先排除原行`);
    assert.equal(f.reconciliation.supersededDropped, 0, `${label}：未核替代不计被替代行`);
    assert.equal(f.reconciliation.sourceRows, rows.length, `${label}：全部来源行仍参与对账`);
    const issue = unverified(f);
    assert.ok(issue, `${label}：写 SUPPLEMENT_NATURE_UNVERIFIED`);
    assert.equal(issue.reason, "REPLACEMENT_PACKAGE_NOT_RECEIVED", label);
    assert.deepEqual(issue.detail, { packages: missing }, `${label}：detail 列出未到齐的包名`);
    assert.equal(f.issues.filter((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED").length, 1, label);
    assertRowClosure(f);
    assert.equal(JSON.stringify(input), snap, `${label}：不修改调用方输入`);
  }

  // 两包都未到：仍按原逻辑列全部包名
  const noneIn = make(structuredClone(prev));
  const noneF = transformC1Facts(noneIn);
  assert.equal(noneF.reconciliation.complete, false);
  assert.deepEqual(ids(noneF), ["A", "B", "C"]);
  assert.deepEqual(unverified(noneF).detail, { packages: ["east", "west"] });

  // 包名写错（本批没有的包名）：与未到齐同样处理，detail 只列本批选不出的名字
  const typoIn = make(structuredClone([...prev, east, west]));
  typoIn.replacementScope.packages = ["east", "west", "wset"];
  const typoF = transformC1Facts(typoIn);
  assert.equal(typoF.reconciliation.complete, false);
  assert.deepEqual(ids(typoF), ["A", "B", "C", "X", "Y"]);
  assert.deepEqual(unverified(typoF).detail, { packages: ["wset"] });
  assert.equal(typoF.reconciliation.supersededDropped, 0);
  assertRowClosure(typoF);

  // 无日期范围、仅 replacesPackage：同样先逐包核实；齐到则旧包整段被 X,Y 替代，只到 east 则限用
  const pkgOnly = (rows: any[]) => ({ ...make(rows), replacementScope: { packages: ["east", "west"], replacesPackage: "旧包" } });
  const pkgOnlyFull = transformC1Facts(pkgOnly(structuredClone([east, west, ...prev])));
  assert.deepEqual(ids(pkgOnlyFull), ["X", "Y"], "仅包名范围：两包齐到整段替代旧包");
  assert.equal(pkgOnlyFull.reconciliation.complete, true);
  assert.equal(pkgOnlyFull.reconciliation.supersededDropped, 3);
  assertRowClosure(pkgOnlyFull);
  const pkgOnlyMissing = transformC1Facts(pkgOnly(structuredClone([east, ...prev])));
  assert.equal(pkgOnlyMissing.reconciliation.complete, false, "仅包名范围：只到 east 不得 complete=true");
  assert.deepEqual(ids(pkgOnlyMissing), ["A", "B", "C", "X"]);
  assert.equal(pkgOnlyMissing.reconciliation.supersededDropped, 0);
  assert.deepEqual(unverified(pkgOnlyMissing).detail, { packages: ["west"] });
  assertRowClosure(pkgOnlyMissing);

  // 只给旧批（baseRows）而未给 newRows 时 rows 即替代批：声明了包名同样逐包核实，不能先排除旧批
  const baseOnly = (newRows: any[]) => make(structuredClone(newRows), { baseRows: structuredClone(prev) });
  const baseOnlyMissing = transformC1Facts(baseOnly([east]));
  assert.equal(baseOnlyMissing.reconciliation.complete, false, "只给旧批：只到 east 不得 complete=true");
  assert.deepEqual(ids(baseOnlyMissing), ["A", "B", "C", "X"], "只给旧批：未到齐保留全部旧批并计入本批");
  assert.deepEqual(unverified(baseOnlyMissing).detail, { packages: ["west"] });
  assert.equal(baseOnlyMissing.reconciliation.supersededDropped, 0);
  assert.equal(baseOnlyMissing.reconciliation.sourceRows, 4, "只给旧批：旧批 + 本批全部行参与对账");
  assertRowClosure(baseOnlyMissing);
  const baseOnlyFull = transformC1Facts(baseOnly([east, west]));
  assert.deepEqual(ids(baseOnlyFull), completeExpected, "只给旧批：两包齐到完整替代");
  assert.equal(baseOnlyFull.reconciliation.complete, true);
  assert.equal(baseOnlyFull.reconciliation.supersededDropped, 2);
  assertRowClosure(baseOnlyFull);

  // 显式 newRows 仍是明确给出的替代批内容，不受逐包核实影响（含已核空集）
  const explicitNew = transformC1Facts(make(structuredClone(prev), { newRows: [structuredClone(east), structuredClone(west)] }));
  assert.deepEqual(ids(explicitNew), completeExpected, "显式 newRows：替代批内容照常生效");
  assert.equal(explicitNew.reconciliation.complete, true);
  const explicitEmpty = transformC1Facts(make([], { baseRows: structuredClone(prev), newRows: [] }));
  assert.deepEqual(ids(explicitEmpty), ["A"], "显式 newRows:[] 是已核空替代：范围内 B/C 被清、范围外 A 保留");
  assert.equal(explicitEmpty.reconciliation.complete, true);
  assert.equal(explicitEmpty.reconciliation.supersededDropped, 2);
  assert.deepEqual(explicitEmpty.issues, []);
  assertRowClosure(explicitEmpty);

  // 补齐重算：把缺的 west 补上后与两包齐到结果逐字段一致；重跑不累积
  const replenished = make(structuredClone([east, ...prev, west]));
  const replenishedF = transformC1Facts(replenished);
  assert.deepEqual(replenishedF, transformC1Facts(make(structuredClone([...prev, east, west]))), "补齐后重算回到同一完整替代结果");
  assert.deepEqual(transformC1Facts(replenished), replenishedF, "同输入重复执行无累积");
  assert.equal(transformC1Facts(make(structuredClone([east, ...prev]))).reconciliation.complete, false, "补齐前仍限用");

  // CLI：先落盘完整 A,X,Y；只到 east 时拒绝写出且旧成果字节不变；补齐后重写字节一致，无暂存残留
  const tmp = makeTempDir("b03-2b-c1-r02-final-package-");
  const out = join(tmp, "facts.json");
  const keep = join(tmp, "keep.txt");
  writeFileSync(keep, "C1-KEEP");
  const fullIn = join(tmp, "full.json");
  writeFileSync(fullIn, JSON.stringify(make([...prev, east, west])));
  const ok = runC1Cli(["--input", fullIn, "--out", out], tmp);
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.equal(ok.parsed.written, true);
  const okBytes = readFileSync(out);
  assert.deepEqual(JSON.parse(okBytes.toString("utf8")).events.map((e: any) => e.id), completeExpected);

  const missingIn = join(tmp, "missing-west.json");
  const missingBytes = Buffer.from(JSON.stringify(make([east, ...prev])));
  writeFileSync(missingIn, missingBytes);
  const limited = runC1Cli(["--input", missingIn, "--out", out], tmp);
  assert.notEqual(limited.exitCode, 0, "只到 east：拒绝写出");
  assert.equal(limited.parsed.written, false);
  assert.equal(limited.parsed.status, "limited");
  assert.equal(limited.parsed.reconciliation.complete, false);
  assert.equal(limited.parsed.reconciliation.supersededDropped, 0);
  assert.deepEqual(limited.parsed.events.map((e: any) => e.id), ["A", "B", "C", "X"], "限用事实保留全部旧行与已到 east 行");
  assert.equal(unverified(limited.parsed).reason, "REPLACEMENT_PACKAGE_NOT_RECEIVED");
  assert.deepEqual(unverified(limited.parsed).detail, { packages: ["west"] });
  assert.deepEqual(readFileSync(out), okBytes, "只到 east：旧成果未被 A,X 覆盖而丢 Y");
  assert.deepEqual(readFileSync(missingIn), missingBytes, "限用诊断不改输入原件");
  const inspect = runC1Cli(["--input", missingIn], tmp);
  assert.equal(inspect.exitCode, 0, "未指定 --out 时诊断可查询");
  assert.notEqual(inspect.parsed.status, "ok");
  assert.deepEqual(readFileSync(out), okBytes, "查询不触碰已有成果");

  const fixedIn = join(tmp, "fixed.json");
  writeFileSync(fixedIn, JSON.stringify(make([east, ...prev, west])));
  const fixed = runC1Cli(["--input", fixedIn, "--out", out], tmp);
  assert.equal(fixed.exitCode, 0, fixed.stderr);
  assert.equal(fixed.parsed.written, true);
  assert.deepEqual(readFileSync(out), okBytes, "补齐后重写字节一致");
  assert.equal(readFileSync(keep, "utf8"), "C1-KEEP", "勿删其他文件");
  assert.equal(readdirSync(tmp).filter((f) => f.includes(".tmp-")).length, 0, "无临时文件残留");
});
