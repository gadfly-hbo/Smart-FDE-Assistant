// B03-2G-2-FINAL（09B-2）R04/R05/R07 终轮专项（本单自有测试，不随包分发）。
// 全部文件故障仅在自建临时合成副本注入；适配后注入点均断言故障确实发生，不把未注入当通过。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { normalizeForRender } from "../b03-2g-1/lab/report.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { commitOutputsAtomically, loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { runC1Pipeline } from "./pipeline.mjs";

const pkgRoot = ensureMinimalPackage();
const cliPath = join(repoRoot, "tests/b03-2g-2/cli.mjs");
const testRoot = join(repoRoot, "build/b03-2g-2-final-tests");
fs.mkdirSync(testRoot, { recursive: true });

const jan = "2026-01-31";
const feb = "2026-02-01";
const narrowReq = { scope: "C", stores: ["甲"], dates: [jan] };
const narrowAuth = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"], dates: [jan] };

const rawC1 = () => JSON.parse(fs.readFileSync(join(repoRoot, "tests/b03-2b/fixtures/c1/raw-c1.json"), "utf8"));
const tempDir = (prefix: string) => fs.mkdtempSync(join(testRoot, `${prefix}-`));
const dotSfdeEntries = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith(".sfde-")).sort();
const withoutSession = (res: any) => {
  const { session, ...rest } = res;
  return rest;
};
const visibleText = (html: string) => String(html).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

function visibleTableRows(html: string): string[][] {
  const text = visibleText(html);
  const tbody = text.slice(text.indexOf("<tbody>"), text.indexOf("</tbody>"));
  const trs = tbody.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  return trs.map((tr) => [...tr.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim()));
}

function spawnPipelineCli(args: string[], cwd: string) {
  const r = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.error, undefined);
  return r;
}

function writeJsonFile(dir: string, name: string, value: unknown) {
  const p = join(dir, name);
  fs.writeFileSync(p, JSON.stringify(value), "utf8");
  return p;
}

function assertNoSecrets(value: unknown, secrets: Array<string | number>, label: string) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const s of secrets) assert.equal(text.includes(String(s)), false, `${label} 不得泄露 ${s}`);
}

// ---------------------------------------------------------------------------
// R04
// ---------------------------------------------------------------------------

test("R04 FINAL 换点证明 probe 的 second-exists / partial / partial-replaced 同故障在 open/fd 写点确实发生且不删旁件", () => {
  const origOpen = fs.openSync;
  const origWrite = fs.writeFileSync;
  const origWriteSync = fs.writeSync;
  const origRename = fs.renameSync;

  for (const mode of ["second-exists", "partial", "partial-replaced"] as const) {
    const dir = tempDir(`r04-probe-${mode}`);
    const [a, b, p] = ["output.json", "result.html", "input"].map((x) => join(dir, x));
    origWrite(a, "J-previous");
    origWrite(b, "H-previous");
    origWrite(p, "original");
    const input = [
      { flag: "--out", target: a, content: "J-new" },
      { flag: "--render-out", target: b, content: "H-new" },
    ];
    let peer: { path: string; ino: number } | null = null;
    const faults: string[] = [];
    let tmpOpenCount = 0;
    let secondFd: number | null = null;
    let secondTmpPath = "";
    try {
      fs.openSync = function (this: unknown, path: any, flags: any, ...rest: any[]) {
        const exclusiveWx = flags === "wx" || (typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0);
        if (typeof path === "string" && path.endsWith("-tmp") && exclusiveWx) {
          tmpOpenCount += 1;
          if (mode === "second-exists" && tmpOpenCount === 2) {
            origWrite(path, "peer", { flag: "wx" });
            peer = { path, ino: fs.statSync(path).ino };
            faults.push("second exists");
          }
        }
        const fd = (origOpen as any).call(this, path, flags, ...rest);
        if (typeof path === "string" && path.endsWith("-tmp") && exclusiveWx && mode !== "second-exists" && tmpOpenCount === 2) {
          secondFd = fd;
          secondTmpPath = path;
        }
        return fd;
      } as typeof fs.openSync;
      fs.writeSync = function (this: unknown, fd: any, ...args: any[]) {
        if (secondFd !== null && fd === secondFd && faults.length === 0) {
          const buf = Buffer.isBuffer(args[0]) ? args[0] : Buffer.from(String(args[0]), "utf8");
          origWriteSync.call(fs, fd, buf, 0, 2, 0);
          faults.push("partial written");
          if (mode === "partial-replaced") {
            const repl = join(dir, "replacement");
            origWrite(repl, "peer", { flag: "wx" });
            origRename(repl, secondTmpPath);
            peer = { path: secondTmpPath, ino: fs.statSync(secondTmpPath).ino };
            faults.push("peer replaced staging before EIO returned");
          }
          throw Object.assign(new Error("simulated IO failure"), { code: "EIO" });
        }
        return (origWriteSync as any).call(this, fd, ...args);
      } as typeof fs.writeSync;
      syncBuiltinESMExports();
      commitOutputsAtomically(input, [p], null);
      assert.fail(`${mode} 注入故障后不应提交成功`);
    } catch (e: any) {
      assert.equal(e?.code, "OUTPUT_WRITE_FAILED", `${mode} 返回受控 OUTPUT_WRITE_FAILED`);
    } finally {
      fs.openSync = origOpen;
      fs.writeSync = origWriteSync;
      syncBuiltinESMExports();
    }
    assert.ok(faults.length > 0, `${mode} 故障注入确实发生（非空 faults）`);
    assert.equal(fs.readFileSync(a, "utf8"), "J-previous");
    assert.equal(fs.readFileSync(b, "utf8"), "H-previous");
    assert.equal(fs.readFileSync(p, "utf8"), "original");
    assert.equal(fs.readdirSync(dir).length, peer ? 4 : 3, `${mode} 目录项数量闭合（含旁件时仅多旁件）`);
    if (peer) {
      const pp = peer as { path: string; ino: number };
      assert.equal(fs.readFileSync(pp.path, "utf8"), "peer", "旁件内容未被覆盖或清空");
      assert.equal(fs.statSync(pp.path).ino, pp.ino, "旁件 inode 未被替换");
      fs.unlinkSync(pp.path);
    }
    commitOutputsAtomically(input, [p], null);
    assert.equal(fs.readFileSync(a, "utf8"), "J-new");
    assert.equal(fs.readFileSync(b, "utf8"), "H-new");
    assert.deepEqual(dotSfdeEntries(dir), []);
  }
});

test("R04 FINAL 第二目标安装与恢复持续失败：保留唯一旧备份、明确未恢复与可接续依据，排除故障后归位并可重试", () => {
  const dir = tempDir("r04-restore-persistent");
  const a = join(dir, "output.json");
  const b = join(dir, "result.html");
  const p = join(dir, "input");
  fs.writeFileSync(a, "J-previous");
  fs.writeFileSync(b, "H-previous");
  fs.writeFileSync(p, "original");
  const input = [
    { flag: "--out", target: a, content: "J-new" },
    { flag: "--render-out", target: b, content: "H-new" },
  ];
  const origRename = fs.renameSync;
  const trace: string[] = [];
  let caught: any = null;
  try {
    fs.renameSync = function (from: any, to: any) {
      if (to === b) {
        trace.push(String(from).endsWith("-tmp") ? "installation EIO" : "restore EIO");
        throw Object.assign(new Error("simulated persistent EIO"), { code: "EIO" });
      }
      return (origRename as any).call(this, from, to);
    } as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      commitOutputsAtomically(input, [p], null);
    } catch (e) {
      caught = e;
    }
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }
  assert.deepEqual(trace, ["installation EIO", "restore EIO"], "安装与恢复两次故障注入都真实发生");
  assert.ok(caught, "提交必须抛错");
  assert.equal(caught.code, "OUTPUT_WRITE_FAILED");
  assert.equal(caught.details?.recovered, false, "错误详情明确 recovered=false");
  assert.ok(caught.message.includes("未恢复"), "错误消息明确未恢复");
  assert.equal(caught.message.includes("已回滚并保持既有成果原字节"), false, "未恢复时不得声称已回滚原字节");
  assert.ok(Array.isArray(caught.details?.unrecovered) && caught.details.unrecovered.length === 1);
  const u = caught.details.unrecovered[0];
  assert.equal(u.target, b);
  assert.equal(typeof u.backupPath, "string");

  assert.equal(fs.readFileSync(a, "utf8"), "J-previous", "第一项已回滚为原字节");
  assert.equal(fs.existsSync(b), false);
  assert.ok(fs.existsSync(u.backupPath), "唯一旧备份未被误删");
  assert.equal(fs.readFileSync(u.backupPath, "utf8"), "H-previous");
  assert.equal(fs.statSync(u.backupPath).ino, u.backupIno);
  assert.equal(fs.statSync(u.backupPath).dev, u.backupDev);
  assert.equal(fs.readFileSync(p, "utf8"), "original");
  assert.deepEqual(dotSfdeEntries(dir), [u.backupPath.split("/").pop()!], "除保留的旧备份外无暂存残留");

  fs.renameSync(u.backupPath, u.target);
  assert.equal(fs.readFileSync(b, "utf8"), "H-previous", "按 backupPath 归位恢复原字节");
  assert.deepEqual(dotSfdeEntries(dir), []);
  const written = commitOutputsAtomically(input, [p], null);
  assert.deepEqual(written, [a, b]);
  assert.equal(fs.readFileSync(a, "utf8"), "J-new");
  assert.equal(fs.readFileSync(b, "utf8"), "H-new");
  assert.deepEqual(dotSfdeEntries(dir), []);
});

test("R04 FINAL 回滚时目标被他人占用：不覆盖/删除占用者、保留旧备份并报告 TARGET_OCCUPIED，清除占用后可恢复", () => {
  const dir = tempDir("r04-target-occupied");
  const a = join(dir, "a");
  const b = join(dir, "b");
  fs.writeFileSync(a, "ORIGINAL-a");
  fs.writeFileSync(b, "ORIGINAL-b");
  const moved = join(dir, "moved");
  const origRename = fs.renameSync;
  const trace: string[] = [];
  let caught: any = null;
  try {
    fs.renameSync = function (from: any, to: any) {
      if (String(from).endsWith("-tmp") && to === b) {
        trace.push("install-error");
        origRename.call(fs, a, moved);
        fs.writeFileSync(a, "FOREIGN", { flag: "wx" });
        throw Object.assign(new Error("controlled write failure"), { code: "EIO" });
      }
      return (origRename as any).call(this, from, to);
    } as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      commitOutputsAtomically(
        [
          { flag: "--out", target: a, content: "NEW-a" },
          { flag: "--render-out", target: b, content: "NEW-b" },
        ],
        [],
        null,
      );
    } catch (e) {
      caught = e;
    }
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }
  assert.deepEqual(trace, ["install-error"]);
  assert.equal(caught?.code, "OUTPUT_WRITE_FAILED");
  assert.equal(caught?.details?.recovered, false);
  assert.equal(caught.details.unrecovered.length, 1);
  const u = caught.details.unrecovered[0];
  assert.equal(u.target, a);
  assert.equal(u.reason, "TARGET_OCCUPIED");
  assert.equal(u.targetOccupied, true);
  assert.equal(u.backupPresent, true);
  assert.equal(fs.readFileSync(a, "utf8"), "FOREIGN", "占用者文件未被删除或覆盖");
  assert.equal(fs.readFileSync(moved, "utf8"), "NEW-a");
  assert.equal(fs.readFileSync(b, "utf8"), "ORIGINAL-b");
  assert.equal(fs.readFileSync(u.backupPath, "utf8"), "ORIGINAL-a", "旧备份未被误删");

  fs.unlinkSync(a);
  fs.renameSync(u.backupPath, u.target);
  assert.equal(fs.readFileSync(a, "utf8"), "ORIGINAL-a");
  assert.deepEqual(dotSfdeEntries(dir), []);
  commitOutputsAtomically(
    [
      { flag: "--out", target: a, content: "NEW-a" },
      { flag: "--render-out", target: b, content: "NEW-b" },
    ],
    [],
    null,
  );
  assert.equal(fs.readFileSync(a, "utf8"), "NEW-a");
  assert.equal(fs.readFileSync(b, "utf8"), "NEW-b");
  assert.deepEqual(dotSfdeEntries(dir), []);
});

test("R04 FINAL 普通成功与普通故障回滚保持不变（原消息与原字节、零残留）", () => {
  const dir = tempDir("r04-normal");
  const a = join(dir, "a");
  const b = join(dir, "b");
  fs.writeFileSync(a, "OLD-A");
  fs.writeFileSync(b, "OLD-B");
  const origRename = fs.renameSync;
  let failed = false;
  let msg = "";
  try {
    fs.renameSync = function (from: any, to: any) {
      if (!failed && String(from).endsWith("-tmp") && to === b) {
        failed = true;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (origRename as any).call(this, from, to);
    } as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      commitOutputsAtomically(
        [
          { flag: "--out", target: a, content: "NEW-A" },
          { flag: "--render-out", target: b, content: "NEW-B" },
        ],
        [],
        null,
      );
      assert.fail("应失败");
    } catch (e: any) {
      msg = e.message;
    }
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }
  assert.equal(failed, true);
  assert.equal(msg, "输出写入失败，已回滚并保持既有成果原字节", "普通故障回滚原提示不变");
  assert.equal(fs.readFileSync(a, "utf8"), "OLD-A");
  assert.equal(fs.readFileSync(b, "utf8"), "OLD-B");
  assert.deepEqual(dotSfdeEntries(dir), []);
});

// ---------------------------------------------------------------------------
// R05
// ---------------------------------------------------------------------------

test("R05 FINAL rows/newRows/baseRows/priorRows 未准高修订与同号冲突在合并前统一排除：API、stdout、报表、问答均不泄露不污染", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const clean = runC1Pipeline({ raw: rawC1(), rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(clean.entries.report.status, "ok");
  assert.equal(clean.entries.report.rows[0].netMinor, 10000);

  const baseJan = rawC1().rows.filter((r: any) => r.date === jan);
  const poisoned = {
    ...rawC1(),
    dateMapping: { 月底: jan, 次日: feb },
    supplementNature: "full-replacement",
    replacementScope: { dates: ["次日"] },
    rows: [
      ...baseJan.map((r: any) => ({ ...r, date: "月底" })),
      { id: "a", revision: "7", store: "甲", date: "次日", type: "sale", amountMinor: 868613, originalSaleDate: null, package: "补包" },
    ],
    newRows: [
      { id: "a", revision: "9", store: "甲", date: feb, type: "sale", amountMinor: 868614, originalSaleDate: null, package: "补包" },
      { id: "a", revision: "1", store: "甲", date: feb, type: "sale", amountMinor: 868615, originalSaleDate: null, package: "补包" },
    ],
    baseRows: [
      ...baseJan,
      { id: "b", revision: "8", store: "甲", date: feb, type: "sale", amountMinor: 868616, originalSaleDate: null, package: "月包" },
    ],
    priorRows: [{ id: "SECRET-PRIOR-ID", revision: "5", store: "甲", date: feb, type: "sale", amountMinor: 868617, originalSaleDate: null }],
  };
  const secrets = ["868613", "868614", "868615", "868616", "868617", "SECRET-PRIOR-ID"];
  const res = runC1Pipeline({ raw: poisoned, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(res.entries.report.status, "ok", `状态 ok：${JSON.stringify(res.facts?.issues)}`);
  assert.equal(res.entries.ask.status, "ok");
  assert.equal(res.entries.report.rows[0].netMinor, 10000);
  assert.deepEqual(res.facts.issues, []);
  assert.deepEqual(res.facts.reconciliation, clean.facts.reconciliation);
  assert.equal(res.verification.ok, true);
  assertNoSecrets(withoutSession(res), secrets, "API");
  assertNoSecrets(res.entries.ask.answer, secrets, "问答");
  assertNoSecrets(res.entries.report.html, secrets, "报告HTML");

  const dir = tempDir("r05-cli-clean");
  const out = join(dir, "out.json");
  const html = join(dir, "out.html");
  const cli = spawnPipelineCli(
    [
      "--raw", writeJsonFile(dir, "raw.json", poisoned),
      "--request", writeJsonFile(dir, "req.json", narrowReq),
      "--authorization", writeJsonFile(dir, "auth.json", narrowAuth),
      "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot,
      "--out", out, "--render-out", html,
    ],
    dir,
  );
  assert.equal(cli.status, 0, `CLI 应成功落盘：${cli.stdout}${cli.stderr}`);
  assertNoSecrets(cli.stdout + cli.stderr, secrets, "CLI stdout/stderr");
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).report.rows[0].netMinor, 10000);
  assertNoSecrets(fs.readFileSync(out, "utf8") + fs.readFileSync(html, "utf8"), secrets, "报表文件");
});

test("R05 FINAL 授权内合法替代（含映射日期）与已核空替代保留，未把范围外筛除当成已核空替代", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const baseJan = rawC1().rows.filter((r: any) => r.date === jan).map((r: any) => ({ ...r, date: "月底" }));
  const legalReplacement = {
    ...rawC1(),
    dateMapping: { 月底: jan, 次日: feb },
    supplementNature: "full-replacement",
    replacementScope: { dates: ["月底"] },
    rows: [...baseJan, { id: "SECRET-OUT-NEW", revision: "1", store: "甲", date: "次日", type: "sale", amountMinor: 555666, originalSaleDate: null, package: "补包" }],
    baseRows: [...baseJan],
    newRows: [
      { id: "LEGAL-NEW", revision: "1", store: "甲", date: "月底", type: "sale", amountMinor: 4321, originalSaleDate: null, package: "补包" },
      { id: "a", revision: "1", store: "甲", date: "次日", type: "sale", amountMinor: 555777, originalSaleDate: null, package: "补包" },
    ],
  };
  const legal = runC1Pipeline({ raw: legalReplacement, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(legal.entries.report.status, "ok", `合法替代成功：${JSON.stringify(legal.facts?.issues)}`);
  assert.equal(legal.entries.report.rows[0].netMinor, 4321, "授权内映射日期合法替代按新批精确计算");
  assert.deepEqual(legal.facts.issues, [], "未准 newRows 不制造同修订冲突");
  assertNoSecrets(withoutSession(legal), ["555666", "555777", "SECRET-OUT-NEW"], "合法替代");

  // 显式已核空替代（baseRows + newRows: []）：jan 旧批被已核空集替代（jan 净额变 missing null 而非旧值），范围外跨日退货 d 保留。
  const explicitEmpty = {
    ...rawC1(),
    supplementNature: "full-replacement",
    replacementScope: { dates: [jan] },
    rows: [],
    baseRows: rawC1().rows,
    newRows: [],
  };
  const wideAuthR2 = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"], dates: [jan, feb] };
  const emptyRes = runC1Pipeline({ raw: explicitEmpty, rules, request: narrowReq, authorization: wideAuthR2, ruleVersion: "r2", render });
  assert.equal(emptyRes.facts.issues.some((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED"), false, "显式空替代不被误判为未核");
  assert.equal(emptyRes.facts.reconciliation.complete, true);
  assert.equal(emptyRes.facts.reconciliation.sourceRows, 5, "限域后 priorAll 5 行（外店 e 已按范围排除）+ 新批 0 行");
  assert.equal(emptyRes.facts.reconciliation.supersededDropped, 4, "jan 范围内 4 行旧批被替代，feb 跨日退货 d 保留");
  assert.deepEqual(emptyRes.facts.events.map((e: any) => e.id), ["d"]);
  assert.equal(emptyRes.entries.report.status, "ok");
  assert.equal(emptyRes.entries.report.rows[0].netMinor, null, "jan 净额被已核空替代清空而非保留旧值");
  assert.equal(emptyRes.entries.report.rows[0].netState, "missing");
  assert.equal(emptyRes.entries.report.rows[0].returnDisplayMinor, 1000, "保留范围外未替代退货 d 的原销售日展示");

  const fakeEmpty = {
    ...rawC1(),
    supplementNature: "full-replacement",
    replacementScope: { dates: [jan] },
    rows: [],
    baseRows: rawC1().rows.filter((r: any) => r.date === jan),
    newRows: [{ id: "SECRET-FEB-NEW", revision: "1", store: "甲", date: feb, type: "sale", amountMinor: 654321, originalSaleDate: null, package: "补包" }],
  };
  const session = createComputeSession();
  const blocked = runC1Pipeline({ raw: fakeEmpty, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session });
  assert.equal(blocked.entries.report.status, "stopped");
  assert.equal(blocked.entries.report.code, "REPLACEMENT_SCOPE_UNVERIFIED");
  assert.equal(blocked.entries.ask.status, "stopped");
  assert.equal(blocked.entries.report.rows, null);
  assert.equal(session.metrics().computeCalls, 0, "受控停止不触发精算");
  assertNoSecrets(withoutSession(blocked), ["654321", "SECRET-FEB-NEW"], "伪空替代 API");

  const fakeEmptyViaRows: any = { ...fakeEmpty, rows: fakeEmpty.newRows };
  delete fakeEmptyViaRows.newRows;
  const blocked2 = runC1Pipeline({ raw: fakeEmptyViaRows, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(blocked2.entries.report.status, "stopped");
  assert.equal(blocked2.entries.report.code, "REPLACEMENT_SCOPE_UNVERIFIED");
  assertNoSecrets(withoutSession(blocked2), ["654321", "SECRET-FEB-NEW"], "伪空替代 rows 路径");

  const dir = tempDir("r05-fake-empty-cli");
  const out = join(dir, "keep.json");
  const html = join(dir, "keep.html");
  fs.writeFileSync(out, "KEEP-JSON");
  fs.writeFileSync(html, "KEEP-HTML");
  const cli = spawnPipelineCli(
    [
      "--raw", writeJsonFile(dir, "raw.json", fakeEmpty),
      "--request", writeJsonFile(dir, "req.json", narrowReq),
      "--authorization", writeJsonFile(dir, "auth.json", narrowAuth),
      "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot,
      "--out", out, "--render-out", html,
    ],
    dir,
  );
  assert.equal(cli.status, 2);
  assertNoSecrets(cli.stdout + cli.stderr, ["654321", "SECRET-FEB-NEW"], "伪空替代 CLI");
  assert.equal(fs.readFileSync(out, "utf8"), "KEEP-JSON");
  assert.equal(fs.readFileSync(html, "utf8"), "KEEP-HTML");

  const fixed = { ...fakeEmpty, newRows: [{ id: "OK-NEW", revision: "1", store: "甲", date: jan, type: "sale", amountMinor: 2222, originalSaleDate: null }] };
  const cliOk = spawnPipelineCli(
    [
      "--raw", writeJsonFile(dir, "raw-ok.json", fixed),
      "--request", writeJsonFile(dir, "req.json", narrowReq),
      "--authorization", writeJsonFile(dir, "auth.json", narrowAuth),
      "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot,
      "--out", out, "--render-out", html,
    ],
    dir,
  );
  assert.equal(cliOk.status, 0, `恢复后合法替代成功写出：${cliOk.stdout}`);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).report.rows[0].netMinor, 2222);
});

test("R05 FINAL 未到齐缺包与混包保留原生语义：显式缺包原生 limited 保留旧行、隐式补包全在未准日受控停止、补齐后恢复", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const explicitMissing = {
    ...rawC1(),
    supplementNature: "full-replacement",
    replacementScope: { dates: [jan], package: "补包" },
    rows: [
      ...rawC1().rows.filter((r: any) => r.package === "月包"),
      { id: "SECRET-PKG-ROW", revision: "1", store: "甲", date: feb, type: "sale", amountMinor: 912345, originalSaleDate: null, package: "补包" },
    ],
  };
  const res = runC1Pipeline({ raw: explicitMissing, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(res.facts.status, "limited");
  assert.equal(res.entries.report.status, "limited");
  assert.equal(res.facts.issues.some((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED" && i.reason === "REPLACEMENT_PACKAGE_NOT_RECEIVED"), true);
  assert.equal(res.entries.report.rows[0].netMinor, 12000, "已收到的月包旧行 a/b 保留（月包净额 12000），不以 0 行替代");
  assert.equal(res.facts.reconciliation.supersededDropped, 0, "未核替代不排除任何旧批行");
  assert.equal(res.facts.reconciliation.complete, false);
  assertNoSecrets(withoutSession(res), ["912345", "SECRET-PKG-ROW"], "显式缺包 API");

  const dir = tempDir("r05-missing-pkg-cli");
  const out = join(dir, "keep.json");
  fs.writeFileSync(out, "OLD-PACKAGE-FILE");
  const cliArgs = (rawPath: string) => [
    "--raw", rawPath,
    "--request", writeJsonFile(dir, "req.json", narrowReq),
    "--authorization", writeJsonFile(dir, "auth.json", narrowAuth),
    "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot, "--out", out,
  ];
  const cli1 = spawnPipelineCli(cliArgs(writeJsonFile(dir, "raw1.json", explicitMissing)), dir);
  assert.equal(cli1.status, 2, "缺包 limited 时 CLI 不写出且退出 2");
  assertNoSecrets(cli1.stdout + cli1.stderr, ["912345", "SECRET-PKG-ROW"], "显式缺包 CLI");
  assert.equal(fs.readFileSync(out, "utf8"), "OLD-PACKAGE-FILE");

  const completed = { ...explicitMissing, rows: [...explicitMissing.rows, { id: "PKG-IN", revision: "1", store: "甲", date: jan, type: "sale", amountMinor: 3456, originalSaleDate: null, package: "补包" }] };
  const cli2 = spawnPipelineCli(cliArgs(writeJsonFile(dir, "raw2.json", completed)), dir);
  assert.equal(cli2.status, 0, `补齐补包后合法替代写出成功：${cli2.stdout}`);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).report.rows[0].netMinor, 3456);

  const implicitMissing = {
    ...rawC1(),
    supplementNature: "full-replacement",
    replacementScope: { dates: [jan] },
    rows: [
      ...rawC1().rows.filter((r: any) => r.package === "月包"),
      { id: "SEC-IMPLICIT-ID", revision: "1", store: "甲", date: feb, type: "sale", amountMinor: 923456, originalSaleDate: null, package: "补包" },
    ],
  };
  const s2 = createComputeSession();
  const imp = runC1Pipeline({ raw: implicitMissing, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session: s2 });
  assert.equal(imp.entries.report.status, "stopped");
  assert.equal(imp.entries.report.code, "REPLACEMENT_PACKAGE_NOT_RECEIVED");
  assert.equal(s2.metrics().computeCalls, 0);
  assertNoSecrets(withoutSession(imp), ["923456", "SEC-IMPLICIT-ID"], "隐式缺包 API");
  const impBack = runC1Pipeline({ raw: rawC1(), rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session: s2 });
  assert.equal(impBack.entries.report.status, "ok");
  assert.equal(impBack.verification.ok, true);
});

test("R05 FINAL 引用不按 id 首行误配：full-replacement 同 id 未映射行的 value 不脱敏泄露，恢复后干净结果回基线", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const dateLeak = "SECRET-DATE-LABEL-9922";
  const raw = {
    ...rawC1(),
    supplementNature: "full-replacement",
    replacementScope: { dates: [jan] },
    rows: [
      { id: "SHARED-ID", revision: "1", store: "甲", date: jan, type: "sale", amountMinor: 6000, originalSaleDate: null, package: "PKG-A" },
      { id: "SHARED-ID", revision: "2", store: "甲", date: dateLeak, type: "sale", amountMinor: 765432, originalSaleDate: null, package: "PKG-B" },
    ],
  };
  const res = runC1Pipeline({ raw, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(res.entries.report.status, "limited", "范围内异常行给出脱敏受限诊断");
  assert.equal(res.entries.report.rows[0].netMinor, 6000, "有效同 id 行入账、异常行隔离");
  const dateIssues = res.facts.issues.filter((i: any) => i.code === "DATE_UNMAPPED");
  assert.equal(dateIssues.length, 1);
  assert.deepEqual(Object.keys(dateIssues[0]).sort(), ["code", "redacted"], "引用必须命中 PKG-B 未映射行并脱敏，不能命中首行 PKG-A 而带 value");
  assertNoSecrets(withoutSession(res), [dateLeak, "765432"], "API");
  assert.equal(res.verification.ok, true);

  const dir = tempDir("r05-ref-leak-cli");
  const out = join(dir, "out.json");
  fs.writeFileSync(out, "PREV-OUT");
  const cli = spawnPipelineCli(
    [
      "--raw", writeJsonFile(dir, "raw.json", raw),
      "--request", writeJsonFile(dir, "req.json", narrowReq),
      "--authorization", writeJsonFile(dir, "auth.json", narrowAuth),
      "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot, "--out", out,
    ],
    dir,
  );
  assert.equal(cli.status, 2);
  assertNoSecrets(cli.stdout + cli.stderr, [dateLeak, "765432"], "CLI stdout");
  assert.equal(fs.readFileSync(out, "utf8"), "PREV-OUT");

  const back = runC1Pipeline({ raw: rawC1(), rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session: res.session });
  assert.equal(back.entries.report.status, "ok");
  assert.equal(back.entries.report.rows[0].netMinor, 10000);
});

test("R05 FINAL newRows 中获准跨日退货参与归因、缩期限用不泄露、恢复宽许可回基线缓存", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const wideAuth = { ...narrowAuth, dates: [jan, feb] };
  const crossInNewRows = {
    ...rawC1(),
    supplementNature: "full-replacement",
    replacementScope: { dates: [jan, feb] },
    rows: [],
    baseRows: rawC1().rows.filter((r: any) => r.date === jan),
    newRows: [
      { id: "a", revision: "1", store: "甲", date: jan, type: "sale", amountMinor: 7000, originalSaleDate: null, package: "补包" },
      { id: "CROSS-NEW-RET", revision: "1", store: "甲", date: feb, type: "return", amountMinor: -888888, originalSaleDate: jan, package: "补包" },
    ],
  };
  const session = createComputeSession();
  const wide = runC1Pipeline({ raw: crossInNewRows, rules, request: narrowReq, authorization: wideAuth, ruleVersion: "r2", render, session });
  assert.equal(wide.facts.issues.some((i: any) => i.code === "SUPPLEMENT_NATURE_UNVERIFIED"), false);
  assert.equal(wide.entries.report.status, "ok");
  assert.equal(wide.entries.report.rows[0].netMinor, 7000);
  assert.equal(wide.entries.report.rows[0].returnDisplayMinor, 888888, "获准跨日退货从 newRows 归因至 jan");
  assert.equal(wide.verification.ok, true);

  const narrow = runC1Pipeline({ raw: crossInNewRows, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r2", render, session });
  assert.equal(narrow.entries.report.status, "limited");
  assert.equal(narrow.entries.report.rows[0].netMinor, 7000, "缩期净额保留");
  assert.equal(narrow.entries.report.rows[0].returnDisplayState, "incomplete");
  assert.equal(narrow.entries.report.rows[0].returnDisplayMinor, null);
  assertNoSecrets(withoutSession(narrow), ["888888", "CROSS-NEW-RET"], "缩期 API");

  const back = runC1Pipeline({ raw: crossInNewRows, rules, request: narrowReq, authorization: wideAuth, ruleVersion: "r2", render, session });
  assert.equal(back.entries.report.status, "ok");
  assert.equal(back.entries.report.computeDigest, wide.entries.report.computeDigest);
  assert.equal(session.metrics().computeCalls, 2, "恢复宽许可命中缓存不重复精算");
  assert.equal(back.verification.ok, true);
});

// ---------------------------------------------------------------------------
// R07：外部默认会话三态原因准确、冻结原值、已通过列/净额、同源与缓存/撤权恢复
// ---------------------------------------------------------------------------

function twoStoreFixture() {
  const raw = rawC1();
  raw.rows.push({ id: "B-add", revision: "1", store: "乙", date: feb, type: "return", amountMinor: -421, originalSaleDate: jan, package: "补包" });
  const request = { scope: "C", stores: ["乙", "甲"], dates: [jan, feb] };
  const authorization = { scope: "C", status: "granted", purpose: "daily-net", stores: ["乙", "甲"], dates: [jan, feb] };
  return { raw, request, authorization };
}

function assertExternalSameSource(res: any) {
  const { report, ask } = res.entries;
  assert.equal(res.verification?.ok, true, `管线同源核验通过：${JSON.stringify(res.verification?.issues)}`);
  assert.equal(verifySharedConsumption({ session: res.session, outputs: [report, ask] }).ok, true, "对实际消费会话的同源核验通过");
  const rec = lookupConsumptionRecord(report);
  const fr = rec?.result;
  assert.equal(rec.session, res.session, "消费凭据归属 result.session 本身（单会话，无桥接）");
  assert.ok(fr && Object.isFrozen(fr) && Object.isFrozen(fr.rows) && Object.isFrozen(fr.limitations), "冻结返回及其行/限制深冻结");
  assert.equal(lookupConsumptionRecord(ask).result, fr, "两端引用同一冻结返回");
  assert.deepEqual(report.rows, fr.rows);
  assert.deepEqual(ask.rows, fr.rows);
  assert.deepEqual(report.sharedRows, fr.rows);
  assert.deepEqual(report.normalized.rows, normalizeForRender(fr).rows);
  assert.deepEqual(ask.limitations, fr.limitations);
  assert.equal(report.computeDigest, fr.computeDigest);
  if (report.normalized.status === "limited" || report.status === "limited") {
    // 外部/覆盖层报告 scope 追加裁决原因，但 rows 与 computeBasis 与冻结返回完全一致
    assert.equal(report.normalized.status, report.status);
  }
  assert.ok(report.normalized.rows !== undefined);
  // 若未走非覆盖层外部报告覆写，normalized.status 等于冻结返回 status；覆写时也只改 status 为 limited 且 report.status 同为 limited。
  for (const s of normalizeForRender(fr).limitations) {
    assert.ok(report.normalized.limitations.includes(s), "报告 normalized.limitations 保留冻结返回全部限制说明");
  }
  return fr;
}

test("R07 FINAL 外部默认 createComputeSession 三态原因准确：已知越窗 / 真实缺失 / 两者并存（同店与跨店）", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const { raw, request, authorization } = twoStoreFixture();

  const cleanSession = createComputeSession();
  const base = runC1Pipeline({ raw, rules, request, authorization, ruleVersion: "r2", render, session: cleanSession });
  assert.equal(base.entries.report.status, "ok");
  const baseRows = base.entries.report.rows;
  assert.deepEqual(baseRows.map((r: any) => r.netMinor), [null, -421, 10000, -1000]);
  assert.equal(baseRows[0].returnDisplayMinor, 421, "基线乙 jan 退货展示 421");
  assert.equal(baseRows[2].returnDisplayMinor, 3000, "基线甲 jan 退货展示 3000");

  const cases: Array<{ name: string; build: () => any; wantOutWin: boolean; wantLinkMissing: boolean; linkIds?: string[]; affectedStores: string[] }> = [
    {
      name: "已知越窗（纯）",
      build: () => {
        const r = structuredClone(raw);
        r.rows.find((x: any) => x.id === "B-add").originalSaleDate = "2026-01-04";
        return r;
      },
      wantOutWin: true,
      wantLinkMissing: false,
      affectedStores: ["乙"],
    },
    {
      name: "真实缺失（纯）",
      build: () => {
        const r = structuredClone(raw);
        r.rows.find((x: any) => x.id === "d").originalSaleDate = null;
        return r;
      },
      wantOutWin: false,
      wantLinkMissing: true,
      linkIds: ["d"],
      affectedStores: ["甲"],
    },
    {
      name: "两者并存（同店甲 c 越窗 + d 缺失）",
      build: () => {
        const r = structuredClone(raw);
        r.rows.find((x: any) => x.id === "c").originalSaleDate = "2026-01-29";
        r.rows.find((x: any) => x.id === "d").originalSaleDate = null;
        return r;
      },
      wantOutWin: true,
      wantLinkMissing: true,
      linkIds: ["d"],
      affectedStores: ["甲"],
    },
    {
      name: "两者并存（跨店乙 B-add 越窗 + 甲 d 缺失）",
      build: () => {
        const r = structuredClone(raw);
        r.rows.find((x: any) => x.id === "B-add").originalSaleDate = "2026-01-04";
        r.rows.find((x: any) => x.id === "d").originalSaleDate = null;
        return r;
      },
      wantOutWin: true,
      wantLinkMissing: true,
      linkIds: ["d"],
      affectedStores: ["乙", "甲"],
    },
  ];

  for (const c of cases) {
    const callerSession = createComputeSession();
    const res = runC1Pipeline({ raw: c.build(), rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
    const { report, ask } = res.entries;
    assert.equal(res.session, callerSession, `${c.name} 返回会话即调用方原会话`);
    assert.equal(verifySharedConsumption({ session: callerSession, outputs: [report, ask] }).ok, true, `${c.name} 原句柄同源核验通过`);
    assert.equal(report.status, "limited", `${c.name} report limited`);
    assert.equal(ask.status, "limited", `${c.name} ask limited`);
    assert.equal(report.normalized.status, "limited", `${c.name} normalized limited`);
    const fr = assertExternalSameSource(res);

    const text = visibleText(report.html).replace(/<[^>]+>/g, " ");
    for (const s of [text, ask.answer]) {
      assert.equal(s.includes("ORIGINAL_SALE_DATE_OUT_OF_WINDOW"), c.wantOutWin, `${c.name} 越窗码披露=${c.wantOutWin}`);
      assert.equal(s.includes("RETURN_ORIGINAL_LINK_MISSING"), c.wantLinkMissing, `${c.name} 缺原单码披露=${c.wantLinkMissing}`);
      assert.equal(s.includes("退货缺原单关联"), c.wantLinkMissing, `${c.name} “退货缺原单关联”文案披露=${c.wantLinkMissing}`);
    }
    if (c.linkIds) {
      const linkLims = fr.limitations.filter((l: any) => l.code === "RETURN_ORIGINAL_LINK_MISSING");
      const allIds = linkLims.flatMap((l: any) => l.eventIds ?? []);
      assert.deepEqual([...allIds].sort(), [...c.linkIds!].sort(), `${c.name} RETURN_ORIGINAL_LINK_MISSING 只归因真实缺失事件，不混入越窗事件`);
    }

    // 净额列按净额规则保留；受影响门店展示 incomplete/留空，未受影响门店已通过展示列保持基线。
    assert.deepEqual(report.rows.map((r: any) => r.netMinor), [null, -421, 10000, -1000], `${c.name} 净额保留`);
    for (let i = 0; i < report.rows.length; i += 1) {
      const row = report.rows[i];
      const baseRow = baseRows[i];
      if (c.affectedStores.includes(row.store)) {
        assert.equal(row.returnDisplayState, "incomplete", `${c.name} ${row.store}/${row.date} 受影响列 incomplete`);
        assert.equal(row.returnDisplayMinor, null);
      } else {
        assert.equal(row.returnDisplayMinor, baseRow.returnDisplayMinor, `${c.name} 未受影响门店已通过展示列数值不变`);
        assert.equal(row.returnDisplayState, baseRow.returnDisplayState, `${c.name} 未受影响门店已通过展示列状态不变`);
      }
    }

    const cells = visibleTableRows(report.html);
    for (let i = 0; i < report.rows.length; i += 1) {
      const expectedNet = report.rows[i].netMinor === null ? "缺失" : String(report.rows[i].netMinor);
      const expectedDisp = report.rows[i].returnDisplayState === "incomplete" ? "限制：展示留空（完整性待核）" : report.rows[i].returnDisplayState === "empty" ? "留空（无退货）" : String(report.rows[i].returnDisplayMinor);
      assert.equal(cells[i][3], expectedNet, `${c.name} 可见净额列等于冻结返回`);
      assert.equal(cells[i][4], expectedDisp, `${c.name} 可见展示列等于冻结返回`);
    }
  }
});

test("R07 FINAL 外部会话缓存/恢复与撤权：单会话同键重放命中、不同停算不串缓存、恢复命中原基线、撤权失效与重授重算", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const { raw, request, authorization } = twoStoreFixture();
  const withB = (id: string, osd: string | null) => {
    const r = structuredClone(raw);
    r.rows.find((x: any) => x.id === "B-add").id = id;
    r.rows.find((x: any) => x.id === id).originalSaleDate = osd;
    return r;
  };

  const callerSession = createComputeSession();
  const otherSession = createComputeSession();
  // 首次干净基线在外部原会话
  const clean0 = runC1Pipeline({ raw, rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
  assert.equal(clean0.entries.report.status, "ok");
  assert.equal(clean0.session, callerSession);
  assert.equal(callerSession.metrics().computeCalls, 1, "干净基线在外部原会话精算 1 次");
  const cleanCallId = clean0.entries.report.callId;
  const frozen0 = lookupConsumptionRecord(clean0.entries.report).result;
  assert.ok(frozen0);

  // 无关会话独立运行同一输入，用于核对撤权隔离。
  const unrelated = runC1Pipeline({ raw, rules, request, authorization, ruleVersion: "r2", render, session: otherSession });
  assert.equal(otherSession.metrics().computeCalls, 1);
  assert.equal(unrelated.verification.ok, true);

  const d1 = runC1Pipeline({ raw: withB("STOP-B1", "2026-01-04"), rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
  assert.equal(d1.verification.ok, true);
  assert.equal(d1.session, callerSession, "越窗列停算仍在调用方原会话，不切换桥接会话");
  assert.equal(callerSession.metrics().computeCalls, 2, "越窗输入在调用方原会话实际精算第 2 次");
  assert.equal(lookupConsumptionRecord(d1.entries.report).session, callerSession, "越窗消费凭据直接归属调用方原会话");
  assert.equal(verifySharedConsumption({ session: callerSession, outputs: [d1.entries.report, d1.entries.ask] }).ok, true);
  const frozen1 = lookupConsumptionRecord(d1.entries.report).result;
  assert.notEqual(frozen1, frozen0);
  assert.equal(d1.entries.report.rows[0].returnDisplayState, "incomplete");

  // 同一原会话重放同一输入：命中会话内缓存，不重复精算，冻结对象与首次越窗完全相同。
  const d1Replay = runC1Pipeline({ raw: withB("STOP-B1", "2026-01-04"), rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
  assert.equal(d1Replay.session, callerSession);
  assert.equal(d1Replay.entries.report.callId, d1.entries.report.callId);
  assert.equal(lookupConsumptionRecord(d1Replay.entries.report).result, frozen1, "同键重放复用同一冻结返回对象");
  assert.equal(callerSession.metrics().computeCalls, 2, "同键重放命中原会话缓存，computeCalls 不增");
  assert.equal(d1Replay.verification.ok, true);

  // 换不同停算 ID（精算投影相同但停算事件不同）：不串旧缓存，不残留 B1；再回放 B1 仍命中 B1 原缓存。
  const d2 = runC1Pipeline({ raw: withB("STOP-B2", "2026-01-04"), rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
  assert.equal(d2.session, callerSession);
  assert.equal(callerSession.metrics().computeCalls, 3, "不同停算计划在原会话各算一次");
  assert.ok(JSON.stringify(d2.entries.report.limitations).includes("STOP-B2"));
  assert.equal(JSON.stringify(d2.entries.report.limitations).includes("STOP-B1"), false);
  assert.ok(!d2.entries.ask.answer.includes("STOP-B1"), "问答不残留 B1");
  assert.equal(d2.verification.ok, true);

  const d1Again = runC1Pipeline({ raw: withB("STOP-B1", "2026-01-04"), rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
  assert.equal(d1Again.entries.report.callId, d1.entries.report.callId, "回放 B1 命中原会话 B1 缓存");
  assert.equal(lookupConsumptionRecord(d1Again.entries.report).result, frozen1);
  assert.equal(callerSession.metrics().computeCalls, 3, "回放 B1 不触发新精算");

  // 恢复干净基线：直接命中原会话首次干净基线缓存（callId 与冻结对象均同 clean0），重放再命中。
  const cleanAgain = runC1Pipeline({ raw, rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
  assert.equal(cleanAgain.session, callerSession);
  assert.equal(cleanAgain.entries.report.status, "ok");
  assert.equal(cleanAgain.entries.report.normalized.status, "ok");
  assert.equal(cleanAgain.entries.report.computeDigest, clean0.entries.report.computeDigest, "恢复干净摘要等于原基线摘要");
  assert.equal(cleanAgain.entries.report.callId, cleanCallId, "恢复直接命中首次干净基线 callId");
  assert.equal(lookupConsumptionRecord(cleanAgain.entries.report).result, frozen0, "恢复命中首次干净基线同一冻结对象");
  assert.equal(JSON.stringify(cleanAgain.entries.report.limitations).includes("OUT_OF_WINDOW"), false);
  assert.equal(visibleText(cleanAgain.entries.report.html).includes("OUT_OF_WINDOW"), false);
  assert.equal(cleanAgain.verification.ok, true);
  const cleanReplay = runC1Pipeline({ raw, rules, request, authorization, ruleVersion: "r2", render, session: cleanAgain.session });
  assert.equal(cleanReplay.entries.report.callId, cleanAgain.entries.report.callId);
  assert.equal(callerSession.metrics().computeCalls, 3, "恢复及恢复后重放均命中缓存不重复精算");

  // 撤权：原会话同 scope 全部旧凭据（基线、B1、B2）与缓存一并失效；无关会话不受影响。
  const d1Rec = lookupConsumptionRecord(d1.entries.report);
  const d2Rec = lookupConsumptionRecord(d2.entries.report);
  const cleanCallerRec = lookupConsumptionRecord(clean0.entries.report);
  const unrelatedRec = lookupConsumptionRecord(unrelated.entries.report);
  assert.equal(d1Rec.revoked, false);
  const revoked = runC1Pipeline({ raw, rules, request, authorization: { ...authorization, status: "revoked" }, ruleVersion: "r2", render, session: callerSession });
  assert.equal(revoked.session, callerSession);
  assert.equal(revoked.entries.report.status, "denied");
  assert.equal(revoked.entries.report.code, "SCOPE_REVOKED");
  assert.equal(revoked.entries.ask.status, "denied");
  assert.equal(d1Rec.revoked, true, "撤权使原会话越窗旧消费凭据失效");
  assert.equal(d2Rec.revoked, true, "撤权使原会话其他停算旧凭据同样失效");
  assert.equal(cleanCallerRec.revoked, true, "撤权使原会话基线旧消费凭据失效");
  assert.equal(verifySharedConsumption({ session: callerSession, outputs: [d1.entries.report, d1.entries.ask] }).ok, false, "撤权后旧凭据同源核验失败");
  assert.equal(verifySharedConsumption({ session: callerSession, outputs: [clean0.entries.report, clean0.entries.ask] }).ok, false, "撤权后基线旧凭据同源核验也失败");
  assert.equal(callerSession.metrics().computeCalls, 3, "撤权拒绝不触发新精算");
  assert.equal(unrelatedRec.revoked, false, "无关会话凭据不受本 scope 撤权影响");
  assert.equal(verifySharedConsumption({ session: otherSession, outputs: [unrelated.entries.report, unrelated.entries.ask] }).ok, true);

  // 重授：缓存已失效，必须重算出新冻结对象与新 callId，结果值与基线一致，旧凭据仍保持失效。
  const afterGrant = runC1Pipeline({ raw, rules, request, authorization, ruleVersion: "r2", render, session: callerSession });
  assert.equal(afterGrant.session, callerSession);
  assert.equal(afterGrant.entries.report.status, "ok");
  assert.equal(afterGrant.entries.report.computeDigest, clean0.entries.report.computeDigest, "撤权恢复后重算结果与基线一致");
  assert.equal(afterGrant.verification.ok, true);
  assert.notEqual(lookupConsumptionRecord(afterGrant.entries.report).result, frozen0, "重授重算产生新冻结对象，不复用撤权前冻结对象");
  assert.notEqual(afterGrant.entries.report.callId, cleanCallId, "重授产生新 callId，不沿用撤权前缓存 callId");
  assert.equal(callerSession.metrics().computeCalls, 4, "重授重算一次（问答复用同一次结果）");
  assert.equal(cleanCallerRec.revoked, true, "重授不复活撤权前旧凭据");
});
