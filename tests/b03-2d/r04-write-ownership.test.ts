// B03-2D R04 写出归属专项：短写、写中途替换、重命名失败/换名替换、自建目录混入他方文件与恢复重试。
// 全部读取/写出均在各测试自建临时合成副本（build/ 下）内进行；故障注入 preload 位于 tests/b03-2d/fixtures/。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../helpers/util.ts";

const preload = pathToFileURL(join(repoRoot, "tests/b03-2d/fixtures/write-fault-preload.mjs")).href;
const repoCli = join(repoRoot, "tests/b03-2d/c/semantic-check.mjs");

function setupCase(prefix: string, subOut = false) {
  const root = join(repoRoot, "build/b03-2d-ownership-tests");
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, `${prefix}-`));
  const dir = join(work, "case");
  mkdirSync(dir);
  cpSync(join(repoRoot, "tests/b03-2b/fixtures/c1/raw-c1.json"), join(dir, "input.json"));
  cpSync(join(repoRoot, "tests/b03-2d/c/constraints/semantic-c1.json"), join(dir, "cons.json"));
  cpSync(join(repoRoot, "tests/b03-2c/c/rules"), join(dir, "rules"), { recursive: true });
  writeFileSync(join(dir, "old-out.json"), "OLD-TARGET-BYTES\n");
  const outRel = subOut ? "new/deep/sub/report.json" : "old-out.json";
  const args = ["--input", "input.json", "--constraints", "cons.json", "--rules", "rules", "--rule-version", "r2", "--out", outRel];
  return { work, dir, args, outRel, outAbs: join(dir, outRel), statePath: join(work, "fault-state.json") };
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string) => {
    for (const name of readdirSync(cur).sort()) {
      const p = join(cur, name);
      const st = lstatSync(p);
      const rel = relative(dir, p);
      if (st.isDirectory()) { out[rel] = "dir"; walk(p); }
      else if (st.isSymbolicLink()) out[rel] = "link";
      else out[rel] = `file:${statSync(p).size}:${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
    }
  };
  walk(dir);
  return out;
}

function assertOnlyAdded(before: Record<string, string>, after: Record<string, string>, allowed: string[]) {
  for (const k of Object.keys(before)) assert.equal(after[k], before[k], `既有项被改动或删除: ${k}`);
  assert.deepEqual(Object.keys(after).filter((k) => !(k in before)).sort(), [...allowed].sort(), "新增集合只含预期项（无暂存残留）");
}

function runFault(c: ReturnType<typeof setupCase>, mode: string) {
  const before = snapshot(c.dir);
  const res = spawnSync(process.execPath, ["--import", preload, repoCli, ...c.args], {
    cwd: c.dir,
    encoding: "utf8",
    env: { ...process.env, FAULT_MODE: mode, FAULT_OUT: c.outAbs, FAULT_STATE: c.statePath },
    timeout: 20_000,
  });
  assert.equal(res.status, 2, `${mode} 应以退出码 2 失败: ${res.stdout}${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.code, "OUTPUT_WRITE_FAILED");
  assert.equal(parsed.status, "error");
  const state = JSON.parse(readFileSync(c.statePath, "utf8"));
  assert.equal(state.event, mode);
  assert.ok(typeof state.tmpPath === "string" && state.tmpPath.includes(".tmp-"));
  return { before, after: snapshot(c.dir), state };
}

function retryWithoutFault(c: ReturnType<typeof setupCase>) {
  const res = spawnSync(process.execPath, [repoCli, ...c.args], { cwd: c.dir, encoding: "utf8", timeout: 20_000 });
  assert.equal(res.status, 0, `恢复重试应成功: ${res.stdout}${res.stderr}`);
  assert.equal(JSON.parse(res.stdout).status, "pass");
  assert.equal(JSON.parse(readFileSync(c.outAbs, "utf8")).status, "pass");
}

test("R04 真实 writeSync 短写：记 inode 后仅清自有部分暂存与自建空目录，新路径零残留，重试成功", () => {
  const c = setupCase("short-write", true);
  const { before, after, state } = runFault(c, "short-write");
  assert.deepEqual(after, before, "部分暂存与新建三级空目录全部回收，目录树逐字节复原");
  assert.equal(existsSync(state.tmpPath), false);
  assert.equal(existsSync(join(c.dir, "new")), false);
  retryWithoutFault(c);
  assertOnlyAdded(before, snapshot(c.dir), ["new", "new/deep", "new/deep/sub", "new/deep/sub/report.json"]);
});

test("R04 写中途自有暂存被搬走并换入他方文件：替换文件与搬走的原暂存保留、旧目标不变，重试不碰他方件", () => {
  const c = setupCase("write-swap", false);
  const { before, after, state } = runFault(c, "write-swap");
  const tmpRel = relative(c.dir, state.tmpPath);
  assert.equal(readFileSync(state.tmpPath, "utf8"), "OTHER-OWNER-DURING-WRITE", "同路径他方替换文件不得按名字误删");
  assert.equal(existsSync(join(c.dir, "moved-during-write.tmp")), true);
  assertOnlyAdded(before, after, [tmpRel, "moved-during-write.tmp"]);
  retryWithoutFault(c);
  assert.equal(readFileSync(state.tmpPath, "utf8"), "OTHER-OWNER-DURING-WRITE", "重试只用自己的新暂存名，不清他方遗留");
  assert.equal(existsSync(join(c.dir, "moved-during-write.tmp")), true);
});

test("R04 重命名失败：自有完整暂存清理、旧目标字节保留、无新建目录残留，恢复可重试", () => {
  const c1 = setupCase("rename-fail-old", false);
  const r1 = runFault(c1, "rename-fail");
  assert.equal(existsSync(r1.state.tmpPath), false);
  assert.deepEqual(r1.after, r1.before, "旧目标保留且暂存完全清理");
  retryWithoutFault(c1);
  const c2 = setupCase("rename-fail-newdir", true);
  const r2 = runFault(c2, "rename-fail");
  assert.equal(existsSync(r2.state.tmpPath), false);
  assert.deepEqual(r2.after, r2.before, "重命名失败时自建三级空目录全部清理");
  retryWithoutFault(c2);
  assertOnlyAdded(r2.before, snapshot(c2.dir), ["new", "new/deep", "new/deep/sub", "new/deep/sub/report.json"]);
});

test("R04 重命名前换名并占位：他方占位文件与已搬走原暂存均保留，旧目标不变，重试成功且不越权清理", () => {
  const c = setupCase("rename-swap", false);
  const { before, after, state } = runFault(c, "rename-swap");
  const tmpRel = relative(c.dir, state.tmpPath);
  assert.equal(readFileSync(state.tmpPath, "utf8"), "OTHER-OWNER-AT-RENAME");
  const moved = join(c.dir, "moved-during-rename.tmp");
  assert.ok(statSync(moved).size > 1000, "搬走的是我们完整暂存原 inode，未被删除");
  assertOnlyAdded(before, after, [tmpRel, "moved-during-rename.tmp"]);
  retryWithoutFault(c);
  assert.equal(readFileSync(state.tmpPath, "utf8"), "OTHER-OWNER-AT-RENAME");
  assert.equal(existsSync(moved), true);
});

test("R04 自建目录混入他方文件后写失败：只删自有暂存，非空目录与他方文件保留，补写同路径可恢复", () => {
  const c = setupCase("dir-intruder", true);
  const { before, state } = runFault(c, "dir-intruder");
  assert.equal(existsSync(state.tmpPath), false, "自有部分暂存仍按 inode 清理");
  assert.equal(readFileSync(join(c.dir, "new/deep/sub/intruder-keep.txt"), "utf8"), "KEEP-INTRUDER\n");
  assert.ok(existsSync(join(c.dir, "new/deep/sub")) && existsSync(join(c.dir, "new/deep")) && existsSync(join(c.dir, "new")));
  assertOnlyAdded(before, snapshot(c.dir), ["new", "new/deep", "new/deep/sub", "new/deep/sub/intruder-keep.txt"]);
  retryWithoutFault(c);
  assertOnlyAdded(before, snapshot(c.dir), ["new", "new/deep", "new/deep/sub", "new/deep/sub/intruder-keep.txt", "new/deep/sub/report.json"]);
});

// 以下为 SFDE-B03-2D-FINAL 追加的 R04「提交前暂存真实身份」专项：只增不改上述既有测试与断言。
// 对应两类反例（首写 137B 后替换暂存且原 fd 写全、close 后提交前替换暂存）及缺失/符号链接别名/硬链接别名；
// 注入钩子本身不抛错，必须靠 CLI 提交前核实 tmp 身份拒绝；每次同时核实磁盘实际报告/旧目标与恢复重试。

function runPreCommitFault(c: ReturnType<typeof setupCase>, mode: string) {
  const before = snapshot(c.dir);
  const targetBefore = existsSync(c.outAbs) ? readFileSync(c.outAbs) : null;
  const inputBefore = readFileSync(join(c.dir, "input.json"));
  const res = spawnSync(process.execPath, ["--import", preload, repoCli, ...c.args], {
    cwd: c.dir,
    encoding: "utf8",
    env: { ...process.env, FAULT_MODE: mode, FAULT_OUT: c.outAbs, FAULT_STATE: c.statePath, FAULT_INPUT: join(c.dir, "input.json") },
    timeout: 20_000,
  });
  assert.equal(res.status, 2, `${mode} 提交前暂存身份异常必须以退出码 2 拒绝，不得 exit 0 假成功: ${res.stdout}${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.code, "OUTPUT_WRITE_FAILED");
  assert.equal(parsed.status, "error");
  assert.equal(parsed.ok, false);
  // 核实磁盘上的实际 --out，而不只信 stdout 状态：旧目标必须原字节保留，新目标必须仍不存在。
  if (targetBefore !== null) {
    assert.ok(existsSync(c.outAbs), `${mode} 后旧目标必须仍在`);
    assert.deepEqual(readFileSync(c.outAbs), targetBefore, `${mode} 后磁盘实际 --out 仍是旧目标字节，未被覆盖`);
  } else {
    assert.equal(existsSync(c.outAbs), false, `${mode} 后新目标路径不得被误写`);
  }
  assert.deepEqual(readFileSync(join(c.dir, "input.json")), inputBefore, "--input 原件字节零变化");
  const state = JSON.parse(readFileSync(c.statePath, "utf8"));
  assert.equal(state.event, mode, "确认故障注入确实发生（未注入不算通过）");
  assert.ok(typeof state.tmpPath === "string" && state.tmpPath.includes(".tmp-"));
  return { before, after: snapshot(c.dir), state };
}

test("R04 提交前暂存身份：首写 137B 后暂存被换且原 fd 写全，拒绝覆盖旧目标，保留占位与搬走完整件，重试成功", () => {
  const c = setupCase("precommit-first-write-swap", false);
  const { before, after, state } = runPreCommitFault(c, "first-write-swap");
  const tmpRel = relative(c.dir, state.tmpPath);
  assert.equal(readFileSync(state.tmpPath, "utf8"), "SECOND_WRITER", "同路径他方占位保留，不按名字误删");
  const moved = join(c.dir, "moved-first-write.tmp");
  assert.ok(existsSync(moved), "已搬走的本次原暂存保留");
  assertOnlyAdded(before, after, [tmpRel, "moved-first-write.tmp"]);

  retryWithoutFault(c);
  const retryBytes = readFileSync(c.outAbs);
  assert.ok(retryBytes.length > 1000);
  assert.deepEqual(readFileSync(moved), retryBytes, "原 fd 最终把完整报告写入了已搬走 inode，字节与正常报告一致");
  assert.equal(readFileSync(state.tmpPath, "utf8"), "SECOND_WRITER", "重试使用新暂存名，不碰他方占位遗留");
  assert.deepEqual(readFileSync(moved), retryBytes, "重试也不动已搬走的他方现场文件");
});

test("R04 提交前暂存身份：close 后提交前暂存被换（对应 stage2 close 钩子），拒绝覆盖旧目标并保留全部现场，重试成功", () => {
  const c = setupCase("precommit-close-swap", false);
  const { before, after, state } = runPreCommitFault(c, "close-swap");
  const tmpRel = relative(c.dir, state.tmpPath);
  assert.equal(readFileSync(state.tmpPath, "utf8"), "OTHER-OWNER-AFTER-CLOSE", "close 后换入的他方文件保留");
  const moved = join(c.dir, "moved-at-close.tmp");
  assert.ok(existsSync(moved), "close 后被搬走的自有完整暂存保留");
  assertOnlyAdded(before, after, [tmpRel, "moved-at-close.tmp"]);

  retryWithoutFault(c);
  assert.deepEqual(readFileSync(c.outAbs), readFileSync(moved), "恢复后新报告字节与被搬走完整报告一致");
  assert.equal(readFileSync(state.tmpPath, "utf8"), "OTHER-OWNER-AFTER-CLOSE");
  assert.ok(existsSync(moved));
});

test("R04 提交前暂存身份：close 后暂存缺失（搬走未占位）不得假成功，搬走件保留、自建空目录回收，重试成功", () => {
  const c = setupCase("precommit-close-remove", true);
  const { before, after, state } = runPreCommitFault(c, "close-remove");
  assert.equal(existsSync(state.tmpPath), false, "暂存路径保持缺失，不被重建或误指向");
  const moved = join(c.dir, "moved-away-no-replacement.tmp");
  assert.ok(existsSync(moved) && statSync(moved).size > 1000, "已搬走的完整原暂存保留不删");
  assertOnlyAdded(before, after, ["moved-away-no-replacement.tmp"]);
  assert.equal(existsSync(join(c.dir, "new")), false, "自建的 new/deep/sub 空目录因无自有残留而全部回收");

  retryWithoutFault(c);
  assert.deepEqual(readFileSync(c.outAbs), readFileSync(moved));
  assert.ok(existsSync(moved), "重试不动搬走的原暂存");
});

test("R04 提交前暂存身份：close 后暂存换为指向原 inode 的符号链接别名，lstat 拒绝且不把链接 rename 到目标", () => {
  const c = setupCase("precommit-close-symlink-self", false);
  const { before, after, state } = runPreCommitFault(c, "close-symlink-self");
  const tmpRel = relative(c.dir, state.tmpPath);
  assert.equal(lstatSync(state.tmpPath).isSymbolicLink(), true, "他方放入的符号链接保留，不按自有普通文件清理");
  const moved = join(c.dir, "moved-own-inode.tmp");
  assert.equal(statSync(state.tmpPath).ino, statSync(moved).ino, "确认确为指向本次原暂存 inode 的别名（stat 会误判身份一致）");
  assert.equal(lstatSync(c.outAbs).isSymbolicLink(), false, "旧目标仍是原普通文件，未被替换成符号链接");
  assertOnlyAdded(before, after, [tmpRel, "moved-own-inode.tmp"]);

  retryWithoutFault(c);
  assert.equal(lstatSync(c.outAbs).isSymbolicLink(), false);
  assert.equal(lstatSync(state.tmpPath).isSymbolicLink(), true, "重试不清理该符号链接别名");
  assert.ok(existsSync(moved));
});

test("R04 提交前暂存身份：close 后暂存换为 --input 硬链接（普通文件但 inode 不同），拒绝且不误清他方链接与原件", () => {
  const c = setupCase("precommit-close-hardlink-input", false);
  const inputPath = join(c.dir, "input.json");
  const inputIno = statSync(inputPath).ino;
  const { before, after, state } = runPreCommitFault(c, "close-hardlink-input");
  const tmpRel = relative(c.dir, state.tmpPath);
  assert.equal(statSync(state.tmpPath).isFile(), true);
  assert.equal(statSync(state.tmpPath).ino, inputIno, "同路径硬链接仍指向 --input inode，未被误删或改名搬走");
  assert.equal(statSync(inputPath).nlink, 2, "他方创建的硬链接保留，不由本进程清理");
  const moved = join(c.dir, "moved-own-before-link.tmp");
  assert.ok(existsSync(moved) && statSync(moved).size > 1000);
  assertOnlyAdded(before, after, [tmpRel, "moved-own-before-link.tmp"]);

  retryWithoutFault(c);
  assert.equal(statSync(state.tmpPath).ino, inputIno);
  assert.ok(existsSync(moved));
});

test("R04 提交前暂存身份：正常新路径与覆盖旧目标均无故障通过，磁盘报告与 stdout 逐字节一致且无暂存残留", () => {
  for (const subOut of [true, false]) {
    const c = setupCase(subOut ? "normal-bytes-sub" : "normal-bytes-old", subOut);
    // 报告内含输入/约束/规则解析路径，基准须在同一用例目录与同一参数（仅去掉 --out）下运行。
    const ref = spawnSync(process.execPath, [repoCli, "--input", "input.json", "--constraints", "cons.json", "--rules", "rules", "--rule-version", "r2"], {
      cwd: c.dir,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(ref.status, 0, ref.stderr);
    const refBytes = Buffer.from(ref.stdout, "utf8");
    const res = spawnSync(process.execPath, [repoCli, ...c.args], { cwd: c.dir, encoding: "utf8", timeout: 20_000 });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(Buffer.compare(readFileSync(c.outAbs), Buffer.from(res.stdout, "utf8")), 0, "磁盘实际报告与 stdout 逐字节一致");
    assert.deepEqual(readFileSync(c.outAbs), refBytes, "磁盘实际报告与无 --out 基准报告逐字节一致");
    assert.equal(JSON.parse(readFileSync(c.outAbs, "utf8")).status, "pass");
    const leftovers = readdirSync(c.dir, { recursive: true }).map(String).filter((n) => n.includes(".tmp-"));
    assert.deepEqual(leftovers, [], "正常提交后无任何 .tmp- 暂存残留");
  }
});
