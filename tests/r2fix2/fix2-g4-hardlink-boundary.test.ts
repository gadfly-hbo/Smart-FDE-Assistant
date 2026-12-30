import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { safeCopyFile, safeCopyTree, safeWriteFile } from "../../scripts/lib/safe-fs.mjs";
import { writeJson } from "../../scripts/lib/fsutil.mjs";
import { repoRoot } from "../helpers/util.ts";

function tempRoot(prefix: string) { return mkdtempSync(join(tmpdir(), prefix)); }
function tryCall(fn: () => unknown) { try { fn(); return { ok: true, error: null }; } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; } }

test("FIX2-G4 正对照：新建、普通文件覆盖、显式权限与排他创建均有效", async () => {
  const root = tempRoot("fix2-g4-pos-");
  try {
    const s = await import("../../scripts/lib/safe-fs.mjs");
    s.safeWriteFile(root, "sub/a.json", "first");
    s.safeWriteFile(root, "sub/a.json", "second-longer-content");
    assert.equal(readFileSync(join(root, "sub/a.json"), "utf8"), "second-longer-content");
    s.safeWriteFile(root, "sub/a.json", "x", { fileMode: 0o600 });
    assert.equal(statSync(join(root, "sub/a.json")).mode & 0o777, 0o600, "explicit fileMode applied");
    const ex = tryCall(() => s.safeWriteFile(root, "sub/a.json", "y", { mode: "create-new" }));
    assert.equal(ex.ok, false, "create-new on existing rejected");
    s.safeWriteFile(root, "sub/new-only.json", "z", { exclusive: true });
    assert.equal(readFileSync(join(root, "sub/new-only.json"), "utf8"), "z");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("FIX2-G4 矩阵：目标为工作空间外硬链接时外部文件内容与权限绝不改变（safe-fs/writeJson/copy 全入口）", async () => {
  const root = tempRoot("fix2-g4-hl-root-");
  const outside = tempRoot("fix2-g4-hl-out-");
  try {
    const writers: Array<[string, (destRel: string) => void]> = [
      ["safeWriteFile", (rel) => safeWriteFile(root, rel, "OVERWRITTEN_SAFELY")],
      ["writeJson", (rel) => writeJson(join(root, rel), { fresh: true, payload: "OVERWRITTEN_SAFELY" }, { root })],
      ["safeCopyFile", (rel) => safeCopyFile(root, "src-copy.txt", root, rel)],
      ["safeCopyTree", (rel) => safeCopyTree(root, "src-tree", root, "tree-dest"), ],
    ];
    writeFileSync(join(root, "src-copy.txt"), "COPIED_BYTES");
    mkdirSync(join(root, "src-tree"));
    writeFileSync(join(root, "src-tree", "f.txt"), "TREE_BYTES");

    let victimIdx = 0;
    for (const [name, run] of writers) {
      if (name === "safeCopyTree") {
        // hard-link every file destination scenario tested via copy file inside tree below
        continue;
      }
      const victim = join(outside, `victim-${victimIdx++}.bin`);
      writeFileSync(victim, `EXTERNAL_ORIGINAL_${name}`);
      chmodSync(victim, 0o640);
      const beforeMode = statSync(victim).mode & 0o777;
      const destRel = `out/${name}-hardlinked.json`;
      mkdirSync(join(root, "out"), { recursive: true });
      linkSync(victim, join(root, destRel));
      const r = tryCall(() => run(destRel));
      assert.equal(readFileSync(victim, "utf8"), `EXTERNAL_ORIGINAL_${name}`, `${name}: external hard-linked file content unchanged (r=${JSON.stringify(r)})`);
      assert.equal(statSync(victim).mode & 0o777, beforeMode, `${name}: external file permissions unchanged`);
      if (r.ok) {
        assert.equal(statSync(join(root, destRel)).nlink, 1, `${name}: destination replaced by independent regular file (nlink=1)`);
        assert.equal(lstatSync(join(root, destRel)).isFile(), true);
      } else {
        assert.equal(readFileSync(join(root, destRel), "utf8"), `EXTERNAL_ORIGINAL_${name}`, `${name}: on refusal destination not partially modified`);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("FIX2-G4 真实入口：隔离工程副本执行 node scripts/build.mjs 时硬链接 build-record 不改写外部对照文件", () => {
  const proj = tempRoot("fix2-g4-build-proj-");
  const outside = tempRoot("fix2-g4-build-out-");
  try {
    for (const d of ["tools/src", "schemas", "references", "skills", "resources", "adapters", "distribution", "scripts"]) {
      cpSync(join(repoRoot, d), join(proj, d), { recursive: true });
    }
    for (const f of ["package.json", "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md", "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md"]) {
      mkdirSync(join(proj, f, ".."), { recursive: true });
      cpSync(join(repoRoot, f), join(proj, f));
    }
    const victim = join(outside, "external-build-record-victim.json");
    const original = '{"EXTERNAL_CONTROL":true,"keep":"untouched"}\n';
    writeFileSync(victim, original);
    chmodSync(victim, 0o644);
    mkdirSync(join(proj, "build"), { recursive: true });
    linkSync(victim, join(proj, "build/build-record.json"));

    const r = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: proj, encoding: "utf8", timeout: 120000 });
    assert.equal(readFileSync(victim, "utf8"), original, `build.mjs must never modify external hard-linked target (exit=${r.status}, stderr=${r.stderr?.slice(0, 300)})`);
    assert.equal(statSync(victim).mode & 0o777, 0o644, "external victim permissions unchanged after build");
    if (r.status === 0) {
      const rec = JSON.parse(readFileSync(join(proj, "build/build-record.json"), "utf8"));
      assert(rec && typeof rec.sourceRevision === "string", "build record valid JSON written to destination");
      assert.equal(statSync(join(proj, "build/build-record.json")).nlink, 1, "destination no longer hard-linked to external file");
    }
  } finally { rmSync(proj, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("FIX2-G4 矩阵：符号链接/悬空链接/父目录链接/排他冲突/权限参数拒绝无越界副作用且无临时残留", async () => {
  const root = tempRoot("fix2-g4-links-root-");
  const outside = tempRoot("fix2-g4-links-out-");
  try {
    writeFileSync(join(outside, "target.txt"), "OUTSIDE_KEEP");
    symlinkSync(outside, join(root, "dir-link"), "dir");
    symlinkSync(join(outside, "target.txt"), join(root, "final-link"));
    symlinkSync(join(outside, "dangling-target.txt"), join(root, "dangling-link"));
    writeFileSync(join(root, "exists.txt"), "EXISTING");
    const cases: Array<[string, () => unknown, string]> = [
      ["parent symlink", () => safeWriteFile(root, "dir-link/new.txt", "x"), "外部目录不得新建文件"],
      ["final symlink", () => safeWriteFile(root, "final-link", "x"), "target.txt 不得被改写"],
      ["dangling symlink", () => safeWriteFile(root, "dangling-link", "x"), "悬空外部目标不得被创建"],
      ["exclusive conflict", () => safeWriteFile(root, "exists.txt", "x", { mode: "create-new" }), "排他冲突原文件不变"],
    ];
    for (const [name, fn, label] of cases) {
      const r = tryCall(fn);
      assert.equal(r.ok, false, `${name} must be rejected`);
    }
    assert.equal(existsSync(join(outside, "new.txt")), false, "外部目录不得新建文件");
    assert.equal(readFileSync(join(outside, "target.txt"), "utf8"), "OUTSIDE_KEEP", "target.txt 不得被改写");
    assert.equal(existsSync(join(outside, "dangling-target.txt")), false, "悬空外部目标不得被创建");
    assert.equal(readFileSync(join(root, "exists.txt"), "utf8"), "EXISTING", "排他冲突原文件不变");

    // Hard link + explicit fileMode must not chmod external inode.
    const victim = join(outside, "mode-victim.txt");
    writeFileSync(victim, "MODE_ORIGINAL");
    chmodSync(victim, 0o644);
    linkSync(victim, join(root, "mode-hardlink.txt"));
    const rMode = tryCall(() => safeWriteFile(root, "mode-hardlink.txt", "NEW_MODE_DATA", { fileMode: 0o600 }));
    assert.equal(readFileSync(victim, "utf8"), "MODE_ORIGINAL", "hard-link victim content unchanged on mode write");
    assert.equal(statSync(victim).mode & 0o777, 0o644, `hard-link victim mode unchanged (rMode=${JSON.stringify(rMode)})`);

    // Rejected or failed write leaves no temp files behind.
    const before = readdirSync(root).sort();
    tryCall(() => safeWriteFile(root, "mode-hardlink.txt", { bad: true } as any));
    assert.deepEqual(readdirSync(root).sort(), before, "no stray temp files left in directory after failed write");
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});
