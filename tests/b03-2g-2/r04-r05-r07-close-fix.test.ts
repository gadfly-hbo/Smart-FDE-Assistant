// B03-2G-2 集中收尾返修专项（09B-2）：R04 暂存/回滚所有权，R05 合并前限域与脱敏诊断，R07 外部会话展示列与缓存当次裁决。
// 所有文件故障只在本测试自建的临时合成副本上注入，不触碰仓库原件、08B/08C/08D 文件或验收探针；不改历史断言。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { makeTempDir, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { normalizeForRender } from "../b03-2g-1/lab/report.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { commitOutputsAtomically, loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { runC1Pipeline } from "./pipeline.mjs";

const pkgRoot = ensureMinimalPackage();
const cliPath = join(repoRoot, "tests/b03-2g-2/cli.mjs");
const rawC1 = () => JSON.parse(fs.readFileSync(join(repoRoot, "tests/b03-2b/fixtures/c1/raw-c1.json"), "utf8"));
const jan = "2026-01-31";
const feb = "2026-02-01";
const narrowReq = { scope: "C", stores: ["甲"], dates: [jan] };
const narrowAuth = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"], dates: [jan] };
const visibleText = (html: string) => String(html).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
const withoutSession = (res: any) => {
  const { session, ...rest } = res;
  return rest;
};

function visibleTableRows(html: string): string[][] {
  const text = visibleText(html);
  const tbody = text.slice(text.indexOf("<tbody>"), text.indexOf("</tbody>"));
  const trs = tbody.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  return trs.map((tr) => [...tr.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim()));
}

function stagingEntries(dir: string): string[] {
  return fs.readdirSync(dir).filter((n) => n.startsWith(".sfde-")).sort();
}

function r04Fixture() {
  const dir = makeTempDir("sfde-2g2-close-r04-");
  const orig = join(dir, "original.json");
  const outA = join(dir, "a.json");
  const outB = join(dir, "b.html");
  fs.writeFileSync(orig, "PROTECTED-ORIGINAL-BYTES", "utf8");
  fs.writeFileSync(outA, "OLD-A", "utf8");
  fs.writeFileSync(outB, "OLD-B", "utf8");
  const items = [
    { flag: "--out", target: outA, content: "NEW-A" },
    { flag: "--render-out", target: outB, content: "NEW-B" },
  ];
  return { dir, orig, outA, outB, items };
}

test("R04 暂存 wx 被他方先建同名（首项与第二项）：只清理本次已独占创建的暂存，旁件与旧输出/原件保全，恢复可写", () => {
  const origWrite = fs.writeFileSync;
  const origOpen = fs.openSync;
  for (const collideOn of [1, 2]) {
    const { dir, orig, outA, outB, items } = r04Fixture();
    let seen = 0;
    let peerPath: string | null = null;
    let peerIno = 0;
    try {
      fs.openSync = function (this: unknown, p: any, flags: any, ...rest: any[]) {
        const exclusiveWx = flags === "wx" || (typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0);
        if (typeof p === "string" && p.endsWith("-tmp") && exclusiveWx) {
          seen += 1;
          if (seen === collideOn) {
            origWrite.call(fs, p, "PEER-SYNTHETIC-FILE", { encoding: "utf8", flag: "wx" });
            peerPath = p;
            peerIno = fs.statSync(p).ino;
          }
        }
        return (origOpen as any).call(this, p, flags, ...rest);
      } as typeof fs.openSync;
      syncBuiltinESMExports();
      assert.throws(
        () => commitOutputsAtomically(items, [orig], null),
        (err: any) => err && err.code === "OUTPUT_WRITE_FAILED",
      );
    } finally {
      fs.openSync = origOpen;
      syncBuiltinESMExports();
    }
    assert.equal(seen, collideOn, "wx 故障注入点确实触发");
    assert.ok(peerPath && fs.existsSync(peerPath), `第 ${collideOn} 项冲突旁件仍存在`);
    assert.equal(fs.readFileSync(peerPath!, "utf8"), "PEER-SYNTHETIC-FILE", "旁件内容未被覆盖或清空");
    assert.equal(fs.statSync(peerPath!).ino, peerIno, "旁件 inode 未被删除替换");
    assert.equal(fs.readFileSync(outA, "utf8"), "OLD-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "OLD-B");
    assert.equal(fs.readFileSync(orig, "utf8"), "PROTECTED-ORIGINAL-BYTES");
    assert.deepEqual(stagingEntries(dir), [peerPath!.split("/").pop()!], "除他方旁件外无本次暂存/备份残留");

    fs.unlinkSync(peerPath!);
    const written = commitOutputsAtomically(items, [orig], null);
    assert.deepEqual(written, [outA, outB]);
    assert.equal(fs.readFileSync(outA, "utf8"), "NEW-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "NEW-B");
    assert.deepEqual(stagingEntries(dir), []);
  }
});

test("R04 部分写入失败清理本次部分文件；暂存提交前被替换为他方 inode 时不提交也不误删替换者", () => {
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  const origOpen = fs.openSync;
  const origWriteSync = fs.writeSync;
  {
    const { dir, orig, outA, outB, items } = r04Fixture();
    let seen = 0;
    const tmpFds = new Set<number>();
    try {
      fs.openSync = function (this: unknown, p: any, flags: any, ...rest: any[]) {
        const fd = (origOpen as any).call(this, p, flags, ...rest);
        const exclusiveWx = flags === "wx" || (typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0);
        if (typeof p === "string" && p.endsWith("-tmp") && exclusiveWx) tmpFds.add(fd);
        return fd;
      } as typeof fs.openSync;
      fs.writeSync = function (this: unknown, fd: any, ...args: any[]) {
        if (tmpFds.has(fd)) {
          seen += 1;
          if (seen === 2) {
            const chunk = args[0];
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            (origWriteSync as any).call(this, fd, buf, 0, Math.min(2, buf.length), 0);
            throw Object.assign(new Error("synthetic ENOSPC"), { code: "ENOSPC" });
          }
        }
        return (origWriteSync as any).call(this, fd, ...args);
      } as typeof fs.writeSync;
      syncBuiltinESMExports();
      assert.throws(() => commitOutputsAtomically(items, [orig], null), (err: any) => err && err.code === "OUTPUT_WRITE_FAILED");
    } finally {
      fs.openSync = origOpen;
      fs.writeSync = origWriteSync;
      syncBuiltinESMExports();
    }
    assert.equal(seen, 2);
    assert.deepEqual(stagingEntries(dir), [], "部分写入暂存已清理");
    assert.equal(fs.readFileSync(outA, "utf8"), "OLD-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "OLD-B");
    assert.equal(fs.readFileSync(orig, "utf8"), "PROTECTED-ORIGINAL-BYTES");
    commitOutputsAtomically(items, [orig], null);
    assert.equal(fs.readFileSync(outA, "utf8"), "NEW-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "NEW-B");
  }

  {
    const { dir, orig, outA, outB, items } = r04Fixture();
    let firstTmp: string | null = null;
    let seenSecond = false;
    const origClose = fs.closeSync;
    let secondTmpFd: number | null = null;
    const tmpOpens: number[] = [];
    try {
      fs.openSync = function (this: unknown, p: any, flags: any, ...rest: any[]) {
        const fd = (origOpen as any).call(this, p, flags, ...rest);
        const exclusiveWx = flags === "wx" || (typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0);
        if (typeof p === "string" && p.endsWith("-tmp") && exclusiveWx) {
          tmpOpens.push(fd);
          if (tmpOpens.length === 1) firstTmp = p;
          if (tmpOpens.length === 2) secondTmpFd = fd;
        }
        return fd;
      } as typeof fs.openSync;
      fs.closeSync = function (this: unknown, fd: any) {
        const result = (origClose as any).call(this, fd);
        if (secondTmpFd !== null && fd === secondTmpFd && firstTmp && !seenSecond) {
          seenSecond = true;
          const foreignSrc = join(dir, "foreign-source.txt");
          origWrite.call(fs, foreignSrc, "FOREIGN-REPLACED-TMP", "utf8");
          origRename.call(fs, foreignSrc, firstTmp);
        }
        return result;
      } as typeof fs.closeSync;
      syncBuiltinESMExports();
      assert.throws(() => commitOutputsAtomically(items, [orig], null), (err: any) => err && err.code === "OUTPUT_WRITE_FAILED");
    } finally {
      fs.openSync = origOpen;
      fs.closeSync = origClose;
      syncBuiltinESMExports();
    }
    assert.equal(seenSecond, true);
    assert.ok(firstTmp && fs.existsSync(firstTmp), "被替换路径仍保留他方文件");
    assert.equal(fs.readFileSync(firstTmp!, "utf8"), "FOREIGN-REPLACED-TMP");
    assert.equal(fs.readFileSync(outA, "utf8"), "OLD-A", "未提交第一项输出");
    assert.equal(fs.readFileSync(outB, "utf8"), "OLD-B");
    assert.equal(fs.readFileSync(orig, "utf8"), "PROTECTED-ORIGINAL-BYTES");
    assert.deepEqual(stagingEntries(dir), [firstTmp!.split("/").pop()!], "本次第二项暂存已清理，仅他方替换文件保留");
    fs.unlinkSync(firstTmp!);
    commitOutputsAtomically(items, [orig], null);
    assert.equal(fs.readFileSync(outA, "utf8"), "NEW-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "NEW-B");
  }
});

test("R04 第二目标改名失败回滚与恢复；首项目标已被他方替换时不删他方文件、第二目标仍恢复原字节", () => {
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  {
    const { dir, orig, outA, outB, items } = r04Fixture();
    let failed = false;
    try {
      fs.renameSync = function (source: any, to: any) {
        if (!failed && String(source).endsWith("-tmp") && resolve(String(to)) === resolve(outB)) {
          failed = true;
          throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
        }
        return (origRename as any).call(fs, source, to);
      } as typeof fs.renameSync;
      syncBuiltinESMExports();
      assert.throws(() => commitOutputsAtomically(items, [orig], null), (err: any) => err && err.code === "OUTPUT_WRITE_FAILED");
    } finally {
      fs.renameSync = origRename;
      syncBuiltinESMExports();
    }
    assert.equal(failed, true);
    assert.equal(fs.readFileSync(outA, "utf8"), "OLD-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "OLD-B");
    assert.deepEqual(stagingEntries(dir), []);
    commitOutputsAtomically(items, [orig], null);
    assert.equal(fs.readFileSync(outA, "utf8"), "NEW-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "NEW-B");
  }

  {
    const { dir, orig, outA, outB, items } = r04Fixture();
    const outAStatBefore = fs.statSync(outA);
    const outBStatBefore = fs.statSync(outB);
    const origInoBefore = fs.statSync(orig).ino;
    let failed = false;
    let peerIno = 0;
    let caught: any = null;
    try {
      fs.renameSync = function (source: any, to: any) {
        if (!failed && String(source).endsWith("-tmp") && resolve(String(to)) === resolve(outB)) {
          failed = true;
          const peerFile = join(dir, "peer-outA.txt");
          origWrite.call(fs, peerFile, "PEER-OWNS-OUTA-NOW", "utf8");
          origRename.call(fs, peerFile, outA);
          peerIno = fs.statSync(outA).ino;
          throw Object.assign(new Error("synthetic EIO after peer replace"), { code: "EIO" });
        }
        return (origRename as any).call(fs, source, to);
      } as typeof fs.renameSync;
      syncBuiltinESMExports();
      try {
        commitOutputsAtomically(items, [orig], null);
        assert.fail("第二目标改名失败且首项目标被他方占用时必须抛错");
      } catch (err: any) {
        caught = err;
      }
    } finally {
      fs.renameSync = origRename;
      syncBuiltinESMExports();
    }
    assert.equal(failed, true, "第二目标改名故障确实注入");
    assert.equal(caught?.code, "OUTPUT_WRITE_FAILED", "错误码为 OUTPUT_WRITE_FAILED");
    assert.equal(caught?.details?.recovered, false, "未完全恢复时 details.recovered 为 false");
    assert.ok(caught.message.includes("未恢复") && !caught.message.includes("已回滚并保持既有成果原字节"), "错误消息如实披露未恢复");

    const unrecovered = caught.details.unrecovered;
    assert.ok(Array.isArray(unrecovered) && unrecovered.length === 1, "未恢复清单只有唯一一项");
    const u = unrecovered[0];
    assert.equal(u.target, outA, "未恢复清单指向被占用的旧目标 outA");
    assert.equal(u.reason, "TARGET_OCCUPIED");
    assert.equal(u.targetOccupied, true);
    assert.equal(u.backupPresent, true);
    assert.equal(typeof u.backupPath, "string");
    assert.equal(u.backupPath.startsWith(`${dir}/`) && u.backupPath.endsWith("-bak"), true, "备份路径在本临时目录内且为 -bak");

    // 唯一旧字节备份：设备号与 inode 等于提交前 outA 原文件，内容 OLD-A；他方占用者 inode 不同且未被改动。
    assert.equal(u.backupDev, outAStatBefore.dev, "清单备份 dev 等于原 outA 设备号");
    assert.equal(u.backupIno, outAStatBefore.ino, "清单备份 ino 等于原 outA inode");
    assert.notEqual(u.backupIno, peerIno, "旧备份 inode 与他方占用者不同");
    const backupStat = fs.statSync(u.backupPath);
    assert.equal(backupStat.dev, u.backupDev);
    assert.equal(backupStat.ino, u.backupIno);
    assert.equal(fs.readFileSync(u.backupPath, "utf8"), "OLD-A", "唯一旧备份保留 outA 原字节");

    assert.equal(fs.readFileSync(outA, "utf8"), "PEER-OWNS-OUTA-NOW", "他方占用者未被回滚删除或覆盖");
    assert.equal(fs.statSync(outA).ino, peerIno, "他方占用者 inode 保持不变");
    assert.equal(fs.readFileSync(outB, "utf8"), "OLD-B", "第二目标既有输出已恢复原字节");
    assert.equal(fs.statSync(outB).ino, outBStatBefore.ino, "第二目标由同一原备份 inode 归位");
    assert.equal(fs.readFileSync(orig, "utf8"), "PROTECTED-ORIGINAL-BYTES", "受保护旁件原件字节不变");
    assert.equal(fs.statSync(orig).ino, origInoBefore);
    assert.deepEqual(stagingEntries(dir), [u.backupPath.split("/").pop()!], "除唯一保留旧备份外无额外暂存/备份残留");
    assert.deepEqual(
      fs.readdirSync(dir).sort(),
      ["original.json", "a.json", "b.html", u.backupPath.split("/").pop()!].sort(),
      "目录内仅有原件、占用目标、已恢复第二目标与唯一旧备份",
    );

    // 在临时副本移开并保留模拟占位，再按清单把旧备份归位到 target 后重试。
    const heldPeer = join(dir, "peer-placeholder-retained");
    fs.renameSync(outA, heldPeer);
    assert.equal(fs.existsSync(outA), false, "移开占位后目标路径空闲");
    fs.renameSync(u.backupPath, u.target);
    assert.equal(fs.existsSync(u.backupPath), false, "按清单归位后原备份路径不再存在");
    assert.equal(fs.readFileSync(u.target, "utf8"), "OLD-A", "按清单归位恢复旧字节");
    assert.equal(fs.statSync(u.target).ino, outAStatBefore.ino, "归位文件仍是原旧备份 inode");
    assert.equal(fs.readFileSync(heldPeer, "utf8"), "PEER-OWNS-OUTA-NOW");
    assert.equal(fs.statSync(heldPeer).ino, peerIno);

    const written = commitOutputsAtomically(items, [orig], null);
    assert.deepEqual(written, [outA, outB], "排除占用并按清单归位后重试成功");
    assert.equal(fs.readFileSync(outA, "utf8"), "NEW-A");
    assert.equal(fs.readFileSync(outB, "utf8"), "NEW-B");
    assert.equal(fs.readFileSync(orig, "utf8"), "PROTECTED-ORIGINAL-BYTES", "重试后旁件受保护原件不变");
    assert.equal(fs.statSync(orig).ino, origInoBefore);
    assert.equal(fs.readFileSync(heldPeer, "utf8"), "PEER-OWNS-OUTA-NOW", "重试后移开保留的模拟占位内容不变");
    assert.equal(fs.statSync(heldPeer).ino, peerIno, "重试后模拟占位 inode 不变");
    assert.deepEqual(stagingEntries(dir), [], "成功重试后无暂存/备份残留");
  }
});

function writeJson(dir: string, name: string, value: unknown) {
  const p = join(dir, name);
  fs.writeFileSync(p, JSON.stringify(value), "utf8");
  return p;
}

function spawnPipelineCli(args: string[], cwd: string) {
  const r = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.error, undefined);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: JSON.parse(r.stdout) };
}

test("R05 仅准甲 1/31：2/1 同号冲突/高修订/映射冲突在合并前排除，已准净额与缓存不被污染，CLI 可成功落盘干净结果", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const cleanRaw = rawC1();
  const poisoned = rawC1();
  poisoned.rows.push(
    { id: "a", revision: "1", store: "甲", date: feb, type: "sale", amountMinor: 741001, originalSaleDate: null, package: "补包" },
    { id: "b", revision: "9", store: "甲", date: feb, type: "sale", amountMinor: 742002, originalSaleDate: null, package: "补包" },
    { id: "OFFDAY-SECRET-ID", revision: "1", store: "甲", date: "02/01", type: "sale", amountMinor: 743003, originalSaleDate: null, package: "补包" },
    { id: "OFFDAY-SECRET-ID", revision: "1", store: "甲", date: "02/01", type: "sale", amountMinor: 744004, originalSaleDate: null, package: "补包" },
  );
  poisoned.dateMapping = { "02/01": feb };
  const secrets = ["741001", "742002", "743003", "744004", "OFFDAY-SECRET-ID"];
  const assertClean = (value: unknown) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const s of secrets) assert.equal(text.includes(s), false, `不得泄露未准明细 ${s}`);
  };

  const session = createComputeSession();
  const clean = runC1Pipeline({ raw: cleanRaw, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session });
  assert.equal(clean.entries.report.status, "ok");
  assert.equal(clean.session.metrics().computeCalls, 1);
  const dirty = runC1Pipeline({ raw: poisoned, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session });
  assert.equal(dirty.entries.report.status, "ok");
  assert.equal(dirty.entries.report.rows[0].netMinor, 10000, "净额保持 10000，不被跨日同号或高修订改成 4000");
  assert.equal(dirty.entries.report.rows[0].returnDisplayMinor, 2000);
  assert.deepEqual(dirty.facts.events.map((e: any) => e.id), ["a", "b", "c"]);
  assert.deepEqual(dirty.facts.issues, []);
  assert.deepEqual(dirty.facts.reconciliation, clean.facts.reconciliation, "合并前限域使对账只反映获准输入");
  assert.equal(dirty.entries.report.computeDigest, clean.entries.report.computeDigest);
  assert.equal(dirty.session.metrics().computeCalls, 1, "未准期间变动不改获准投影与缓存键，不触发重算");
  assert.equal(dirty.verification.ok, true);
  assertClean(withoutSession(dirty));

  const dir = makeTempDir("sfde-2g2-close-r05-cli-");
  const out = join(dir, "out.json");
  const html = join(dir, "out.html");
  const cli = spawnPipelineCli([
    "--raw", writeJson(dir, "raw.json", poisoned),
    "--request", writeJson(dir, "req.json", narrowReq),
    "--authorization", writeJson(dir, "auth.json", narrowAuth),
    "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot,
    "--out", out, "--render-out", html,
  ], dir);
  assert.equal(cli.status, 0, `干净已准结果可成功落盘：${cli.stdout}`);
  assertClean(cli.stdout + cli.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).report.rows[0].netMinor, 10000);
  assertClean(fs.readFileSync(out, "utf8") + fs.readFileSync(html, "utf8"));

  const inScopeConflict = rawC1();
  inScopeConflict.rows.push({ id: "b", revision: "1", store: "甲", date: jan, type: "sale", amountMinor: 8888, originalSaleDate: null, package: "补包" });
  const conflicted = runC1Pipeline({ raw: inScopeConflict, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(conflicted.entries.report.status, "limited");
  assert.equal(conflicted.entries.report.rows[0].netMinor, 4000, "范围内 b 冲突整体隔离后 a(6000)+c(-2000)=4000");
  assert.ok(conflicted.facts.issues.some((i: any) => i.code === "SAME_REVISION_CONFLICT" && !i.redacted), "获准范围内冲突诊断保留定位信息");
  assert.equal(conflicted.verification.ok, true);
});

test("R05 合法映射与获准跨日保留；缩期/归属不明只给脱敏诊断并受限、不外泄，恢复回基线摘要", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const mappedIn = rawC1();
  mappedIn.dateMapping = { "01/31": jan };
  mappedIn.rows.push({ id: "MAPPED-IN-ROW", revision: "1", store: "甲", date: "01/31", type: "sale", amountMinor: 1500, originalSaleDate: null, package: "补包" });
  const mappedRes = runC1Pipeline({ raw: mappedIn, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render });
  assert.equal(mappedRes.entries.report.status, "ok");
  assert.equal(mappedRes.entries.report.rows[0].netMinor, 11500, "合法映射到获准日的销售保留入账");
  assert.ok(mappedRes.facts.events.some((e: any) => e.id === "MAPPED-IN-ROW" && e.date === jan));

  const crossRaw = rawC1();
  crossRaw.rows.push({ id: "CROSS-RET-SECRET", revision: "1", store: "甲", date: feb, type: "return", amountMinor: -52731, originalSaleDate: jan, package: "补包" });
  const wideAuth = { ...narrowAuth, dates: [jan, feb] };
  const session = createComputeSession();
  const wide1 = runC1Pipeline({ raw: crossRaw, rules, request: narrowReq, authorization: wideAuth, ruleVersion: "r2", render, session });
  assert.equal(wide1.entries.report.status, "ok");
  assert.equal(wide1.entries.report.rows[0].returnDisplayMinor, 2000 + 1000 + 52731);
  const callsAfterWide = session.metrics().computeCalls;
  const narrow = runC1Pipeline({ raw: crossRaw, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r2", render, session });
  assert.equal(narrow.entries.report.status, "limited");
  assert.equal(narrow.entries.report.rows[0].netMinor, 10000);
  assert.equal(narrow.entries.report.rows[0].returnDisplayState, "incomplete");
  assert.equal(narrow.entries.report.rows[0].returnDisplayMinor, null);
  assert.equal(JSON.stringify(withoutSession(narrow)).includes("CROSS-RET-SECRET"), false);
  assert.equal(JSON.stringify(withoutSession(narrow)).includes("52731"), false);
  const wide2 = runC1Pipeline({ raw: crossRaw, rules, request: narrowReq, authorization: wideAuth, ruleVersion: "r2", render, session });
  assert.equal(wide2.entries.report.status, "ok");
  assert.equal(wide2.entries.report.computeDigest, wide1.entries.report.computeDigest);
  assert.equal(session.metrics().computeCalls, callsAfterWide + 1, "窄许可中间只新增一次计算，恢复宽许可命中缓存");

  const lateRet = rawC1();
  lateRet.rows.push({ id: "LATE-RET-OUT-OF-PERMIT", revision: "1", store: "甲", date: "2026-02-03", type: "return", amountMinor: -6412347, originalSaleDate: jan, package: "补包" });
  for (const s of [undefined, createComputeSession()]) {
    const lateSession = s ?? createComputeSession();
    const beforeCalls = lateSession.metrics().computeCalls;
    const stoppedLate = runC1Pipeline({ raw: lateRet, rules, request: narrowReq, authorization: wideAuth, ruleVersion: "r2", render, session: lateSession });
    assert.equal(stoppedLate.entries.report.status, "stopped", "原生无法覆盖的许可外跨日归属需扩围，受控停止");
    assert.equal(stoppedLate.entries.report.code, "RETURN_ATTRIBUTION_SCOPE_LIMITED");
    assert.equal(stoppedLate.entries.ask.status, "stopped");
    assert.equal(stoppedLate.entries.report.rows, null, "停止路径不返回任何局部行值");
    assert.equal(stoppedLate.session.metrics().computeCalls, beforeCalls, "受控停止不触发精算");
    const blob = JSON.stringify(withoutSession(stoppedLate));
    assert.equal(blob.includes("LATE-RET-OUT-OF-PERMIT"), false);
    assert.equal(blob.includes("6412347"), false);
    const recoveredLate = runC1Pipeline({ raw: rawC1(), rules, request: narrowReq, authorization: wideAuth, ruleVersion: "r2", render, session: lateSession });
    assert.equal(recoveredLate.entries.report.status, "ok", "受控停止后干净输入可正常恢复");
    assert.equal(recoveredLate.entries.report.rows[0].returnDisplayMinor, 3000);
    assert.equal(recoveredLate.verification.ok, true);
  }

  const variants: Array<{ label: string; patch: Record<string, unknown>; mapping?: Record<string, string>; secret: string; amount: number }> = [
    { label: "null-date", patch: { date: null }, secret: "SECRET-MISS-7781", amount: 778101 },
    { label: "empty-date", patch: { date: "" }, secret: "SECRET-EMPTY-7782", amount: 778202 },
    { label: "unmapped-date", patch: { date: "12/31" }, secret: "SECRET-UNMAP-7783", amount: 778303 },
    { label: "bad-mapped-date", patch: { date: "12/31" }, mapping: { "12/31": "NOT-A-DATE" }, secret: "SECRET-BADMAP-7784", amount: 778404 },
    { label: "null-store", patch: { store: null }, secret: "SECRET-NSTORE-7785", amount: 778505 },
    { label: "padded-store", patch: { store: " 甲 " }, secret: "SECRET-PSTORE-7786", amount: 778606 },
  ];
  for (const v of variants) {
    const r = rawC1();
    r.dateMapping = v.mapping;
    r.rows.push({ id: v.secret, revision: "1", store: "甲", date: jan, type: "sale", amountMinor: v.amount, originalSaleDate: null, package: "补包", ...v.patch });
    const s = createComputeSession();
    const base = runC1Pipeline({ raw: rawC1(), rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session: s });
    const res = runC1Pipeline({ raw: r, rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session: s });
    assert.equal(res.entries.report.status, "limited", `${v.label} 归属不明不得报 ok`);
    assert.equal(res.entries.report.rows[0].netMinor, 10000, `${v.label} 异常行不计入净额`);
    assert.equal(res.verification.ok, true);
    assert.ok(res.facts.issues.length > 0, `${v.label} 有受限说明`);
    for (const iss of res.facts.issues) {
      assert.deepEqual(Object.keys(iss).sort(), ["code", "redacted"], `${v.label} issue 仅含 code/redacted`);
      assert.equal(iss.redacted, true);
    }
    const blob = JSON.stringify(withoutSession(res));
    assert.equal(blob.includes(v.secret), false, `${v.label} ID 不外泄`);
    assert.equal(blob.includes(String(v.amount)), false, `${v.label} 金额不外泄`);

    const dir = makeTempDir(`sfde-2g2-close-r05-${v.label}-`);
    const out = join(dir, "keep.json");
    const html = join(dir, "keep.html");
    fs.writeFileSync(out, "KEEP-JSON");
    fs.writeFileSync(html, "KEEP-HTML");
    const cli = spawnPipelineCli([
      "--raw", writeJson(dir, "raw.json", r),
      "--request", writeJson(dir, "req.json", narrowReq),
      "--authorization", writeJson(dir, "auth.json", narrowAuth),
      "--rule-version", "r1", "--consumer", "both", "--package-root", pkgRoot,
      "--out", out, "--render-out", html,
    ], dir);
    assert.equal(cli.status, 2);
    assert.equal(cli.stdout.includes(v.secret) || cli.stdout.includes(String(v.amount)), false, `${v.label} CLI stdout 不泄露`);
    assert.equal(fs.readFileSync(out, "utf8"), "KEEP-JSON");
    assert.equal(fs.readFileSync(html, "utf8"), "KEEP-HTML");

    const back = runC1Pipeline({ raw: rawC1(), rules, request: narrowReq, authorization: narrowAuth, ruleVersion: "r1", render, session: s });
    assert.equal(back.entries.report.status, "ok", `${v.label} 恢复后干净输入可成功`);
    assert.equal(back.entries.report.computeDigest, base.entries.report.computeDigest, `${v.label} 恢复摘要等于基线`);
    assert.deepEqual(back.facts.issues, []);
  }
});

test("R07 外部 createComputeSession：c 改 1/29 与 d 改 1/30 时受影响列 incomplete、净额保留、冻结返回与两端及可见表一致、恢复命中原基线", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const req = { scope: "C", stores: ["甲"], dates: [jan, feb] };
  const auth = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"], dates: [jan, feb] };
  for (const [id, osd] of [["c", "2026-01-29"], ["d", "2026-01-30"]] as const) {
    const code = "ORIGINAL_SALE_DATE_OUT_OF_WINDOW";
    const session = createComputeSession();
    const baseline = runC1Pipeline({ raw: rawC1(), rules, request: req, authorization: auth, ruleVersion: "r2", render, session });
    assert.equal(baseline.entries.report.status, "ok");
    const baseDigest = baseline.entries.report.computeDigest;
    const baseCallId = baseline.entries.report.callId;

    const dirtyRaw = rawC1();
    dirtyRaw.rows.find((r: any) => r.id === id).originalSaleDate = osd;
    const x = runC1Pipeline({ raw: dirtyRaw, rules, request: req, authorization: auth, ruleVersion: "r2", render, session });
    const { report, ask } = x.entries;
    assert.equal(x.verification.ok, true, `${id} 同源核验通过：${JSON.stringify(x.verification.issues)}`);
    assert.equal(verifySharedConsumption({ session, outputs: [report, ask] }).ok, true);
    assert.equal(report.status, "limited");
    assert.equal(ask.status, "limited");
    assert.equal(report.normalized.status, "limited");
    const vis = visibleText(report.html);
    assert.ok(vis.includes(code) && vis.includes("受限（limited）") && !vis.includes("状态：ok"), `${id} 可见 HTML 披露受限与代码`);
    assert.ok(ask.answer.includes(code), `${id} 问答包含限制码`);
    assert.deepEqual(report.rows.map((r: any) => r.netMinor), [10000, -1000], `${id} 净额列保留`);
    for (const row of report.rows) {
      assert.equal(row.returnDisplayState, "incomplete", `${id} 受影响列标 incomplete`);
      assert.equal(row.returnDisplayMinor, null, `${id} 受限列不返回局部展示值`);
    }
    const cells = visibleTableRows(report.html);
    for (let i = 0; i < cells.length; i += 1) {
      assert.equal(cells[i][3], String(report.rows[i].netMinor));
      assert.equal(cells[i][4], "限制：展示留空（完整性待核）", "可见表格展示列不是已核局部值");
      assert.equal(cells[i][6].includes("退货展示已核"), false);
    }
    const frozen = lookupConsumptionRecord(report).result;
    assert.ok(frozen && Object.isFrozen(frozen) && Object.isFrozen(frozen.rows), "冻结返回确实来自会话冻结");
    assert.deepEqual(report.rows, frozen.rows, "外层 rows 未事后篡改冻结返回");
    assert.deepEqual(report.sharedRows, frozen.rows);
    assert.deepEqual(report.normalized.rows, normalizeForRender(frozen).rows, "normalized.rows 与冻结返回规范化一致");
    assert.equal(report.computeDigest, frozen.computeDigest);
    assert.equal(report.normalized.computeBasis.computeDigest, frozen.computeDigest);

    const back = runC1Pipeline({ raw: rawC1(), rules, request: req, authorization: auth, ruleVersion: "r2", render, session });
    assert.equal(back.entries.report.status, "ok");
    assert.equal(back.entries.report.normalized.status, "ok");
    assert.equal(back.entries.report.rows[0].returnDisplayMinor, 3000);
    assert.equal(back.entries.report.computeDigest, baseDigest);
    assert.equal(back.entries.report.callId, baseCallId, "恢复命中会话内原干净缓存键");
    assert.equal(session.metrics().computeCalls, 2, "脏输入重算一次，恢复命中缓存不重复精算");
    assert.equal(visibleText(back.entries.report.html).includes(code), false);
    assert.equal(back.entries.ask.answer.includes(code), false);
    assert.equal(back.verification.ok, true);
  }
});

test("R07 自建会话同权限同精算投影增删越窗行：正反顺序均取当次裁决、恢复清状态；不同停算 ID 同投影不串缓存且保留重放命中", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const req = { scope: "C", stores: ["甲"], dates: [jan, feb] };
  const auth = { scope: "C", status: "granted", purpose: "daily-net", stores: ["甲"], dates: ["2026-01-30", jan, feb] };
  const stopRow = (id: string) => ({ ...rawC1().rows[4], id, date: "2026-01-30", package: "批次Z", amountMinor: -900, originalSaleDate: jan });
  const withRow = (row: any) => ({ ...rawC1(), rows: [...rawC1().rows, row] });
  const freshClean = runC1Pipeline({ raw: rawC1(), rules, request: req, authorization: auth, ruleVersion: "r2", render });
  assert.equal(freshClean.entries.report.status, "ok");

  const assertView = (res: any, dirty: boolean, marker?: string) => {
    assert.equal(res.verification?.ok, true, `核验通过：${JSON.stringify(res.verification?.issues)}`);
    assert.equal(res.entries.report.status, dirty ? "limited" : "ok");
    assert.equal(res.entries.ask.status, dirty ? "limited" : "ok");
    assert.equal(res.entries.report.normalized.status, dirty ? "limited" : "ok");
    assert.equal(visibleText(res.entries.report.html).includes("OUT_OF_WINDOW"), dirty);
    assert.equal(res.entries.ask.answer.includes("OUT_OF_WINDOW"), dirty);
    if (dirty && marker) {
      assert.ok(JSON.stringify(res.entries.report.limitations).includes(marker), `报告限制对象记录当次停算事件 ${marker}`);
      assert.ok(res.entries.report.html.includes(marker), `报告输出记录当次停算事件 ${marker}`);
      assert.ok(res.entries.ask.answer.includes(marker), `问答显示当次停算事件 ${marker}`);
    }
  };

  for (const dirtyFirst of [false, true]) {
    const d = withRow(stopRow("STOP-INTRO-A"));
    const pairs = dirtyFirst ? [d, rawC1(), d] : [rawC1(), d, rawC1()];
    const first = runC1Pipeline({ raw: pairs[0], rules, request: req, authorization: auth, ruleVersion: "r2", render });
    const shared = first.session;
    const steps = [
      first,
      runC1Pipeline({ raw: pairs[1], rules, request: req, authorization: auth, ruleVersion: "r2", render, session: shared }),
      runC1Pipeline({ raw: pairs[2], rules, request: req, authorization: auth, ruleVersion: "r2", render, session: shared }),
    ];
    const expectedDirty = [dirtyFirst, !dirtyFirst, dirtyFirst];
    for (let i = 0; i < 3; i += 1) assertView(steps[i], expectedDirty[i], expectedDirty[i] ? "STOP-INTRO-A" : undefined);
    assert.equal(shared.metrics().computeCalls, 2, "同输入重放命中各自缓存，只计算干净/受限两种键各一次");
    for (const step of steps) {
      if (step.entries.report.status === "ok") assert.equal(step.entries.report.computeDigest, freshClean.entries.report.computeDigest);
    }
  }

  const s1 = runC1Pipeline({ raw: withRow(stopRow("STOP-DIFF-A")), rules, request: req, authorization: auth, ruleVersion: "r2", render });
  const internalSession = s1.session;
  const s2 = runC1Pipeline({ raw: withRow(stopRow("STOP-DIFF-B")), rules, request: req, authorization: auth, ruleVersion: "r2", render, session: internalSession });
  const s3 = runC1Pipeline({ raw: withRow(stopRow("STOP-DIFF-A")), rules, request: req, authorization: auth, ruleVersion: "r2", render, session: internalSession });
  assert.deepEqual(s1.computeFacts.events, s2.computeFacts.events, "两者精算事件投影确实相同（同精算投影前提）");
  assert.equal(internalSession.metrics().computeCalls, 2, "A/B 不同裁决各算一次，A 重放命中缓存");
  assertView(s1, true, "STOP-DIFF-A");
  assertView(s2, true, "STOP-DIFF-B");
  assertView(s3, true, "STOP-DIFF-A");
  assert.equal(s2.entries.report.html.includes("STOP-DIFF-A"), false, "B 的报告 HTML 不残留 A 的事件");
  assert.equal(JSON.stringify(s2.entries.report.limitations).includes("STOP-DIFF-A"), false, "B 的限制不残留 A 的事件");
  assert.equal(JSON.stringify(s2.entries.ask.answer).includes("STOP-DIFF-A"), false, "B 的问答不残留 A 的事件");
  assert.equal(s3.entries.report.callId, s1.entries.report.callId, "A 重放命中第一次 A 的缓存");
});
