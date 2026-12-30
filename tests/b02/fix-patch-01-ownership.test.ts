import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { makeBroker, addPolicy, runNamed, repoRoot } from "../helpers/b02-harness.ts";
import * as buildOps from "../../tools/src/build/ops.ts";

const BOUND_SPAWN = join(repoRoot, "tests/helpers/b02-bound-spawn.ts");
const hc = (root: string) => ({ baseDir: root, allowedRoots: [root] });
const tempRoot = (p: string) => mkdtempSync(join(tmpdir(), `sfde-p01own-${p}-`));
const CSV = "storeCode,period,count\n01,2026-10,25\n02,2026-10,15\n";

async function setup(prefix: string) {
  const root = tempRoot(prefix);
  const broker = makeBroker();
  const b = addPolicy(broker, { enterpriseRef: "ent-a", projectScope: "p1", allowedRoots: [root], actions: ["*"] });
  writeFileSync(join(root, "input.csv"), CSV);
  return { root, broker, b, input: { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "out" } };
}

function setHook(fn: ((stage: string, info: { operationKey?: string; fileName?: string }) => void | Promise<void>) | null) {
  const setter = (buildOps as any).setBuildInitTestHookForTests;
  assert.equal(typeof setter, "function");
  setter(fn);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

test("P02 无外部介入时自身构建失败（建目录后/部分文件后/回执前）安全清理自身未修改残留且不误报", async () => {
  // Case 1: failure immediately after target dir creation
  for (const mode of ["after_dir_created", "after_file_written_partial", "after_files_written"]) {
    const env = await setup(`p02-${mode}`);
    try {
      writeFileSync(join(env.root, "keep-root.txt"), "root-user-file");
      let hookFired = false;
      setHook((stage, info) => {
        if (info.operationKey !== `op-${mode}`) return;
        if (mode === "after_dir_created" && stage === "after_dir_created") { hookFired = true; throw new Error("fail after dir"); }
        if (mode === "after_file_written_partial" && stage === "after_file_written" && info.fileName === "data.json") { hookFired = true; throw new Error("fail after partial files"); }
        if (mode === "after_files_written" && stage === "after_files_written") { hookFired = true; throw new Error("fail before receipt"); }
      });
      const r = await runNamed("build.init", env.input, env.broker, { bindingRef: env.b, operationKey: `op-${mode}`, hostContext: hc(env.root) });
      setHook(null);
      assert.equal(hookFired, true, `${mode}: hook stage must actually fire`);
      assert.notEqual(r.status, "ok", `${mode}: failed build must not report ok`);
      assert.equal(r.data?.created === true, false);
      assert.equal(existsSync(join(env.root, "out")), false, `${mode}: untouched self-owned partial dir removed`);
      assert.equal(readFileSync(join(env.root, "keep-root.txt"), "utf8"), "root-user-file");
      const msg = JSON.stringify(r.issues ?? []);
      assert.equal(msg.includes("未留下部分产物"), false, "must not use unconditional clean-scene wording");
      assert.equal(r.data?.cleanup?.targetDirectoryRemoved, true, `${mode}: cleanup report states dir removed: ${JSON.stringify(r.data)}`);
      assert.equal(r.data?.cleanup?.residual, false);
    } finally { setHook(null); rmSync(env.root, { recursive: true, force: true }); }
  }
});

test("P03-1 构建中途其他操作新增独立文件与子目录完整保留、原内容不变且不虚假成功", async () => {
  const env = await setup("p03-added");
  try {
    setHook((stage, info) => {
      if (stage !== "after_files_written" || info.operationKey !== "op-add") return;
      const out = join(env.root, "out");
      writeFileSync(join(out, "review-note.txt"), "independent-review-note-123", { mode: 0o644 });
      mkdirSync(join(out, "other-sub"), { recursive: true });
      writeFileSync(join(out, "other-sub/inner.txt"), "subdir-content-456");
      throw new Error("build fails after external files added");
    });
    const r = await runNamed("build.init", env.input, env.broker, { bindingRef: env.b, operationKey: "op-add", hostContext: hc(env.root) });
    assert.notEqual(r.status, "ok");
    assert.equal(r.data?.created === true, false);
    const out = join(env.root, "out");
    assert.equal(existsSync(out), true, "target directory retained because it holds external files");
    assert.equal(readFileSync(join(out, "review-note.txt"), "utf8"), "independent-review-note-123");
    assert.equal(readFileSync(join(out, "other-sub/inner.txt"), "utf8"), "subdir-content-456");
    assert.equal(existsSync(join(out, ".sfde-build-receipt.json")), false, "no false success receipt");
    assert.equal(existsSync(join(out, "template.json")), false, "own untouched files safely cleaned");
    assert.equal(existsSync(join(out, "report.html")), false);
    assert.equal(r.data?.cleanup?.targetDirectoryRemoved, false);
    assert.equal(r.data?.cleanup?.residual, true);
    const msg = JSON.stringify(r.issues ?? []) + JSON.stringify(r.data?.cleanup ?? {});
    assert.equal(msg.includes("未留下部分产物"), false, "must not claim no partial artifacts remain");
    assert.ok(/保留|残留|未清理/.test(msg), `message explains retained residue: ${msg}`);
  } finally { setHook(null); rmSync(env.root, { recursive: true, force: true }); }
});

test("P03-2 不依赖测试钩子的两个独立进程真实文件冲突：B 的 independent-note.txt 与 report.html 完整保留", async () => {
  for (let round = 0; round < 2; round++) {
    const env = await setup(`p03-nohook-${round}`);
    try {
      // Larger input makes A spend tens of ms building data.json/report.html strings after mkdir before writing report.html,
      // so external process B deterministically lands its files first without any test hook.
      const bigCsv = ["storeCode,period,count", ...Array.from({ length: 15000 }, (_, i) => `S${String(i).padStart(5, "0")},2026-10,${i % 97}`)].join("\n");
      writeFileSync(join(env.root, "input.csv"), bigCsv);
      const bScript = join(env.root, "b-child.mjs");
      writeFileSync(bScript, [
        'import { existsSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const root = process.argv[2];',
        'const target = join(root, "out");',
        'writeFileSync(join(root, "b-ready"), "1");',
        'for (;;) {',
        '  if (existsSync(target)) {',
        '    writeFileSync(join(target, "independent-note.txt"), "note-from-B-process", { flag: "wx" });',
        '    let reportWon = true;',
        '    try { writeFileSync(join(target, "report.html"), "B-PROCESS-REPORT", { flag: "wx" }); } catch { reportWon = false; }',
        '    writeFileSync(join(root, "b-done.json"), JSON.stringify({ reportWon, note: "note-from-B-process" }));',
        '    break;',
        '  }',
        '}',
      ].join("\n"));
      const specPath = join(env.root, "a-spec.json");
      writeFileSync(specPath, JSON.stringify({
        policy: { allowedRoots: [env.root], enterpriseRef: "ent-a", projectScope: "p1" },
        argv: ["build", "init"],
        envelope: { operationKey: `procA-${round}`, input: env.input },
        hostContext: hc(env.root),
      }));
      const runB = new Promise<void>((res, rej) => {
        const c = spawn(process.execPath, [bScript, env.root]);
        c.on("exit", (code) => (code === 0 ? res() : rej(new Error(`B exited ${code}`))));
      });
      await new Promise<void>((r) => { const t = setInterval(() => { if (existsSync(join(env.root, "b-ready"))) { clearInterval(t); r(); } }, 1); });
      const aResult = await new Promise<any>((res, rej) => {
        const a = spawn(process.execPath, [BOUND_SPAWN, specPath], { cwd: repoRoot });
        let out = "", err = "";
        a.stdout.on("data", (d) => { out += d; });
        a.stderr.on("data", (d) => { err += d; });
        a.on("close", () => { try { res(JSON.parse(out.trim())); } catch (e) { rej(new Error(`${out} / ${err} / ${e}`)); } });
      });
      await runB;
      const bDone = JSON.parse(readFileSync(join(env.root, "b-done.json"), "utf8"));
      assert.equal(bDone.reportWon, true, "process B really created report.html first");
      assert.equal(aResult.status, "failed", `process A loses conflict with failed status: ${JSON.stringify(aResult.response?.issues)}`);
      assert.equal(aResult.response?.issues?.[0]?.code, "WRITE_FAILED");
      const out = join(env.root, "out");
      assert.equal(existsSync(out), true, "target dir not deleted by losing process A");
      assert.equal(readFileSync(join(out, "independent-note.txt"), "utf8"), "note-from-B-process");
      assert.equal(readFileSync(join(out, "report.html"), "utf8"), "B-PROCESS-REPORT");
      assert.equal(existsSync(join(out, ".sfde-build-receipt.json")), false, "no success receipt from failed A");
      const msg = JSON.stringify(aResult.response?.issues ?? []) + JSON.stringify(aResult.response?.data?.cleanup ?? {});
      assert.equal(msg.includes("未留下部分产物"), false);
      assert.ok(/保留|残留|未清理/.test(msg));
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }
});

test("P04 构建期间用户修改/替换本次文件及展示副本后失败：修改与替换内容完整保留、不恢复旧版不删除", async () => {
  const env = await setup("p04-user-mod");
  try {
    const originalReportBytes = { current: "" };
    setHook((stage, info) => {
      if (stage !== "after_files_written" || info.operationKey !== "op-user") return;
      const out = join(env.root, "out");
      writeFileSync(join(out, "template.json"), "USER-MODIFIED-TEMPLATE");
      writeFileSync(join(out, ".tmp-replace"), "USER-REPLACED-DATA");
      renameSync(join(out, ".tmp-replace"), join(out, "data.json"));
      const rp = join(out, "report.html");
      originalReportBytes.current = readFileSync(rp, "utf8") + "\n<!-- user-display-edit -->";
      writeFileSync(rp, originalReportBytes.current);
      throw new Error("fail before receipt after user edits");
    });
    const r = await runNamed("build.init", env.input, env.broker, { bindingRef: env.b, operationKey: "op-user", hostContext: hc(env.root) });
    assert.notEqual(r.status, "ok");
    const out = join(env.root, "out");
    assert.equal(existsSync(out), true);
    assert.equal(readFileSync(join(out, "template.json"), "utf8"), "USER-MODIFIED-TEMPLATE");
    assert.equal(readFileSync(join(out, "data.json"), "utf8"), "USER-REPLACED-DATA");
    assert.equal(readFileSync(join(out, "report.html"), "utf8"), originalReportBytes.current);
    assert.equal(existsSync(join(out, ".tmp-replace")), false);
    assert.equal(existsSync(join(out, ".sfde-build-receipt.json")), false);
    assert.equal(r.data?.cleanup?.residual, true);
    assert.equal(r.data?.cleanup?.targetDirectoryRemoved, false);
    assert.ok(/保留|残留|未清理/.test(JSON.stringify(r.issues ?? []) + JSON.stringify(r.data?.cleanup ?? {})));
  } finally { setHook(null); rmSync(env.root, { recursive: true, force: true }); }
});

test("P05 原目标目录移走并在同路径替换新目录：新目录与文件保留、不追踪删异地原目录、如实表达清理限制", async () => {
  const env = await setup("p05-dir-replaced");
  const movedPath = join(env.root, "moved-original-out");
  try {
    setHook((stage, info) => {
      if (stage !== "after_files_written" || info.operationKey !== "op-mv") return;
      renameSync(join(env.root, "out"), movedPath);
      mkdirSync(join(env.root, "out"));
      writeFileSync(join(env.root, "out/new-dir-note.txt"), "replacement-dir-independent-note");
      throw new Error("fail after directory replacement");
    });
    const r = await runNamed("build.init", env.input, env.broker, { bindingRef: env.b, operationKey: "op-mv", hostContext: hc(env.root) });
    assert.notEqual(r.status, "ok");
    const newOut = join(env.root, "out");
    assert.equal(existsSync(newOut), true, "replacement directory must survive");
    assert.deepEqual(readdirSync(newOut).sort(), ["new-dir-note.txt"], "replacement dir contents untouched, no leaked writes");
    assert.equal(readFileSync(join(newOut, "new-dir-note.txt"), "utf8"), "replacement-dir-independent-note");
    assert.equal(existsSync(movedPath), true, "moved original directory must NOT be tracked and deleted");
    assert.equal(existsSync(join(movedPath, "data.json")), true, "original files inside moved dir untouched");
    assert.equal(r.data?.cleanup?.targetDirectoryRemoved, false);
    assert.equal(r.data?.cleanup?.residual, true);
    const msg = JSON.stringify(r.issues ?? []) + JSON.stringify(r.data?.cleanup ?? {});
    assert.equal(msg.includes("未留下部分产物"), false);
    assert.ok(/保留|变更|替换|移动/.test(msg), `cleanup limit stated: ${msg}`);
  } finally { setHook(null); rmSync(env.root, { recursive: true, force: true }); }
});

test("P01 并发保护与幂等快速交叉核对（完整 4 项由 fix-patch.test.ts T01～T04 覆盖）", async () => {
  const env = await setup("p01-crosscheck");
  try {
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) =>
      runNamed("build.init", env.input, env.broker, { bindingRef: env.b, operationKey: `p01-key-${i}`, hostContext: hc(env.root) })));
    assert.equal(results.filter((r) => r.status === "ok").length, 1);
    assert.equal(results.filter((r) => r.status === "blocked" && r.issues[0].code === "TARGET_EXISTS").length, 3);
    const chk = await runNamed("build.check", env.input, env.broker, { bindingRef: env.b, hostContext: hc(env.root) });
    assert.equal(chk.status, "ok");
    assert.equal(chk.data.validation.valid, true);
  } finally { rmSync(env.root, { recursive: true, force: true }); }
});
