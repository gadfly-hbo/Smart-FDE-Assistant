import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

export function isInsideRoot(rootAbs, targetAbs) {
  const rel = relative(rootAbs, targetAbs);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !isAbsolute(rel) && !/^[A-Za-z]:/.test(rel));
}

export function lstatIfExists(p) {
  try {
    return lstatSync(p);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

function assertNoBadChars(p) {
  if (typeof p !== "string" || p.length === 0 || p.includes("\0") || p.includes("\\")) {
    throw new Error(`OUTPUT_BOUNDARY_DENIED: 非法路径参数 ${String(p)}`);
  }
}

function assertRootDir(root) {
  const rootAbs = resolve(root);
  let st = lstatIfExists(rootAbs);
  if (!st) {
    const parentAbs = dirname(rootAbs);
    if (parentAbs === rootAbs) throw new Error(`OUTPUT_ROOT_UNTRUSTED: ${rootAbs}`);
    assertRootDir(parentAbs);
    mkdirSync(rootAbs, { mode: 0o755 });
    st = lstatIfExists(rootAbs);
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`OUTPUT_ROOT_UNTRUSTED: 根目录必须为真实目录且非符号链接 ${rootAbs}`);
  }
  const rootReal = realpathSync(rootAbs);
  return { rootAbs, rootReal };
}

function normalizeRelToRoot(rootAbs, relOrAbs) {
  assertNoBadChars(relOrAbs);
  const targetAbs = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(rootAbs, relOrAbs);
  if (!isInsideRoot(rootAbs, targetAbs)) {
    throw new Error(`OUTPUT_BOUNDARY_DENIED: 目标路径越出获准根目录 ${relOrAbs}`);
  }
  const rel = relative(rootAbs, targetAbs);
  if (rel.split(sep).includes("..")) {
    throw new Error(`OUTPUT_BOUNDARY_DENIED: 目标路径含越界分量 ${relOrAbs}`);
  }
  return { targetAbs, parts: rel === "" ? [] : rel.split(sep) };
}

function walkParents(rootAbs, rootReal, parts, { createDirs = true, dirMode = 0o755, count = parts.length - 1 } = {}) {
  let cur = rootAbs;
  for (let i = 0; i < count; i++) {
    cur = join(cur, parts[i]);
    let st = lstatIfExists(cur);
    if (!st) {
      if (!createDirs) throw new Error(`OUTPUT_MISSING_PARENT: ${cur}`);
      mkdirSync(cur, { mode: dirMode });
      st = lstatIfExists(cur);
    }
    if (!st || st.isSymbolicLink()) {
      throw new Error(`OUTPUT_SYMLINK_NOT_ALLOWED: 中间目录不得为符号链接（含悬空链接） ${cur}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`OUTPUT_PATH_NOT_DIRECTORY: 中间路径分量不是目录 ${cur}`);
    }
    const real = realpathSync(cur);
    const expectedReal = join(rootReal, ...parts.slice(0, i + 1));
    if (real !== expectedReal || !isInsideRoot(rootReal, real)) {
      throw new Error(`OUTPUT_BOUNDARY_DENIED: 目录真实路径偏离获准边界 ${cur}`);
    }
  }
}

function assertFinalInRoot(rootAbs, rootReal, targetAbs, parts) {
  const expectedAbs = join(rootAbs, ...parts);
  if (targetAbs !== expectedAbs) {
    throw new Error(`OUTPUT_BOUNDARY_DENIED: 目标词法路径与规范化路径不一致 ${targetAbs}`);
  }
  const st = lstatIfExists(targetAbs);
  if (st) {
    if (st.isSymbolicLink()) throw new Error(`OUTPUT_SYMLINK_NOT_ALLOWED: 最终目标不得为符号链接（含悬空链接） ${targetAbs}`);
    const real = realpathSync(targetAbs);
    if (real !== join(rootReal, ...parts) || !isInsideRoot(rootReal, real)) {
      throw new Error(`OUTPUT_BOUNDARY_DENIED: 最终目标真实路径越界 ${targetAbs}`);
    }
  }
  return st;
}

export function safeEnsureDir(root, relOrAbs = ".", opts = {}) {
  const { rootAbs, rootReal } = assertRootDir(root);
  const { targetAbs, parts } = normalizeRelToRoot(rootAbs, relOrAbs);
  if (parts.length === 0) return rootReal;
  walkParents(rootAbs, rootReal, parts, { createDirs: true, dirMode: opts.dirMode, count: parts.length });
  return realpathSync(targetAbs);
}

export function safeWriteFile(root, relOrAbs, data, opts = {}) {
  const { rootAbs, rootReal } = assertRootDir(root);
  const { targetAbs, parts } = normalizeRelToRoot(rootAbs, relOrAbs);
  if (parts.length === 0) throw new Error(`OUTPUT_PATH_NOT_FILE: 不能将文件写入根目录本身`);
  walkParents(rootAbs, rootReal, parts, { createDirs: opts.createDirs !== false, dirMode: opts.dirMode });
  const st = assertFinalInRoot(rootAbs, rootReal, targetAbs, parts);
  const exclusive = opts.mode === "create-new" || opts.exclusive === true;
  if (st) {
    if (!st.isFile()) throw new Error(`OUTPUT_PATH_NOT_FILE: 目标已存在且不是普通文件 ${targetAbs}`);
    if (exclusive) throw new Error(`OUTPUT_FILE_EXISTS: 目标文件已存在（create-new） ${targetAbs}`);
    if (opts.createOnlyIfAbsent) return targetAbs;
  }
  const fileMode = typeof opts.fileMode === "number" ? opts.fileMode : st ? (st.mode & 0o777) : 0o644;

  // New or exclusive file: O_EXCL creates a brand-new inode (nlink=1); hard links cannot pre-exist on a new inode.
  if (!st || exclusive) {
    let fd;
    let createdIno = null;
    try {
      fd = openSync(targetAbs, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), fileMode);
      fchmodSync(fd, fileMode);
      const openSt = fstatSync(fd);
      if (!openSt.isFile() || openSt.nlink !== 1) throw new Error(`OUTPUT_PATH_NOT_FILE: 新建文件非独占普通文件 ${targetAbs}`);
      createdIno = openSt.ino;
      writeFileSync(fd, data);
      return targetAbs;
    } catch (err) {
      if (createdIno !== null) {
        try { const c = lstatSync(targetAbs); if (c.ino === createdIno) unlinkSync(targetAbs); } catch {}
      }
      if (err instanceof Error && /OUTPUT_/.test(err.message)) throw err;
      throw new Error(`OUTPUT_WRITE_FAILED: ${targetAbs} (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      if (typeof fd === "number") { try { closeSync(fd); } catch {} }
    }
  }

  // Overwrite existing file: write to a fresh temp inode in the verified parent dir, then atomically rename.
  // Never opens or truncates the old inode, so a hard link pointing to an outside file is never modified.
  const parentAbs = dirname(targetAbs);
  const tmpAbs = join(parentAbs, `.sfde-tmp-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  let renamed = false;
  try {
    fd = openSync(tmpAbs, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), fileMode);
    fchmodSync(fd, fileMode);
    const tmpSt = fstatSync(fd);
    if (!tmpSt.isFile() || tmpSt.nlink !== 1) throw new Error(`OUTPUT_PATH_NOT_FILE: 临时写入对象异常 ${tmpAbs}`);
    writeFileSync(fd, data);
    closeSync(fd);
    fd = undefined;
    walkParents(rootAbs, rootReal, parts, { createDirs: false });
    assertFinalInRoot(rootAbs, rootReal, targetAbs, parts);
    renameSync(tmpAbs, targetAbs);
    renamed = true;
    return targetAbs;
  } catch (err) {
    if (err instanceof Error && /OUTPUT_/.test(err.message)) throw err;
    throw new Error(`OUTPUT_WRITE_FAILED: ${targetAbs} (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    if (typeof fd === "number") { try { closeSync(fd); } catch {} }
    if (!renamed) { try { unlinkSync(tmpAbs); } catch {} }
  }
}

export function safeSetFileMode(root, relOrAbs, mode) {
  const bytes = safeReadFile(root, relOrAbs);
  safeWriteFile(root, relOrAbs, bytes, { fileMode: mode });
  return mode;
}

export function safeWriteJson(root, relOrAbs, value, opts = {}) {
  return safeWriteFile(root, relOrAbs, `${JSON.stringify(value, null, 2)}\n`, opts);
}

export function safeReadFile(root, relOrAbs) {
  const { rootAbs, rootReal } = assertRootDir(root);
  const { targetAbs, parts } = normalizeRelToRoot(rootAbs, relOrAbs);
  if (parts.length === 0) throw new Error(`OUTPUT_PATH_NOT_FILE: 不能按文件读取根目录`);
  walkParents(rootAbs, rootReal, parts, { createDirs: false });
  const st = assertFinalInRoot(rootAbs, rootReal, targetAbs, parts);
  if (!st || !st.isFile()) throw new Error(`OUTPUT_MISSING_FILE: 目标文件不存在或不是普通文件 ${targetAbs}`);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(targetAbs, flags);
    if (!fstatSync(fd).isFile()) throw new Error(`OUTPUT_PATH_NOT_FILE: ${targetAbs}`);
    return readFileSync(fd);
  } finally {
    if (typeof fd === "number") closeSync(fd);
  }
}

function removeTreeNoFollow(abs) {
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(abs);
    return;
  }
  for (const name of readdirSync(abs)) {
    removeTreeNoFollow(join(abs, name));
  }
  rmdirSync(abs);
}

export function safeCleanDir(root, relOrAbs) {
  const { rootAbs, rootReal } = assertRootDir(root);
  const { targetAbs, parts } = normalizeRelToRoot(rootAbs, relOrAbs);
  if (parts.length === 0) throw new Error(`OUTPUT_BOUNDARY_DENIED: 不允许清空根目录本身，请指定明确的子目录`);
  let cur = rootAbs;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    const pst = lstatIfExists(cur);
    if (!pst) return false;
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      throw new Error(`OUTPUT_SYMLINK_NOT_ALLOWED: 清理路径中间分量非真实目录 ${cur}`);
    }
    const real = realpathSync(cur);
    if (real !== join(rootReal, ...parts.slice(0, i + 1))) {
      throw new Error(`OUTPUT_BOUNDARY_DENIED: 清理路径中间目录真实路径偏离 ${cur}`);
    }
  }
  const st = lstatIfExists(targetAbs);
  if (!st) return false;
  if (st.isSymbolicLink()) throw new Error(`OUTPUT_SYMLINK_NOT_ALLOWED: 拒绝清理符号链接目录 ${targetAbs}`);
  if (!st.isDirectory()) throw new Error(`OUTPUT_PATH_NOT_DIRECTORY: 清理目标不是目录 ${targetAbs}`);
  const real = realpathSync(targetAbs);
  if (real !== join(rootReal, ...parts) || !isInsideRoot(rootReal, real)) {
    throw new Error(`OUTPUT_BOUNDARY_DENIED: 清理目标真实路径越界 ${targetAbs}`);
  }
  removeTreeNoFollow(targetAbs);
  return true;
}

export function safeCopyFile(srcRoot, srcRel, destRoot, destRel, opts = {}) {
  const bytes = safeReadFile(srcRoot, srcRel);
  return safeWriteFile(destRoot, destRel, bytes, opts);
}

export function safeCopyTree(srcRoot, srcRelOrAbs, destRoot, destRelOrAbs, opts = {}) {
  const srcAbs = isAbsolute(srcRelOrAbs) ? resolve(srcRelOrAbs) : resolve(srcRoot, srcRelOrAbs);
  const srcSt = lstatIfExists(srcAbs);
  if (!srcSt || srcSt.isSymbolicLink() || !srcSt.isDirectory()) {
    throw new Error(`SYMLINK_SOURCE_NOT_ALLOWED: 复制源目录必须为真实目录 ${srcAbs}`);
  }
  const destBase = safeEnsureDir(destRoot, destRelOrAbs, opts);
  const skip = opts.skip ?? new Set([".DS_Store"]);
  const walk = (srcDir, destDirAbs) => {
    for (const name of readdirSync(srcDir).sort()) {
      if (skip.has(name)) continue;
      const s = join(srcDir, name);
      const st = lstatSync(s);
      if (st.isSymbolicLink()) throw new Error(`SYMLINK_SOURCE_NOT_ALLOWED: ${s}`);
      const dRel = relative(destBase, join(destDirAbs, name));
      if (st.isDirectory()) {
        const dSub = safeEnsureDir(destBase, dRel, opts);
        walk(s, dSub);
      } else if (st.isFile()) {
        const bytes = safeReadFile(srcDir, name);
        safeWriteFile(destBase, dRel, bytes, { fileMode: st.mode & 0o777, ...opts });
      } else {
        throw new Error(`INVALID_SOURCE_TYPE: ${s}`);
      }
    }
  };
  walk(srcAbs, destBase);
  return destBase;
}

export function safeRemoveFile(root, relOrAbs) {
  const { rootAbs, rootReal } = assertRootDir(root);
  const { targetAbs, parts } = normalizeRelToRoot(rootAbs, relOrAbs);
  if (parts.length === 0) throw new Error("OUTPUT_PATH_NOT_FILE: 不能删除根目录本身");
  walkParents(rootAbs, rootReal, parts, { createDirs: false });
  const st = lstatIfExists(targetAbs);
  if (!st) return false;
  if (!st.isFile() && !st.isSymbolicLink()) throw new Error(`OUTPUT_PATH_NOT_FILE: 拒绝删除非普通文件/链接 ${targetAbs}`);
  unlinkSync(targetAbs);
  return true;
}
