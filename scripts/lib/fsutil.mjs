import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  lstatIfExists,
  safeCleanDir,
  safeCopyTree,
  safeEnsureDir,
  safeWriteFile,
  safeWriteJson,
} from "./safe-fs.mjs";

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256File(path) {
  return sha256Hex(readFileSync(path));
}

export function toPosix(p) {
  return p.split(sep).join("/");
}

export function readJson(path, opts = {}) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeJson(path, value, opts = {}) {
  const root = opts.root ? resolve(opts.root) : resolve(process.cwd());
  return safeWriteJson(root, resolve(path), value, opts);
}

export function copyDir(src, dest, skip = new Set([".DS_Store"]), opts = {}) {
  if (!existsSync(src)) return;
  const root = opts.root ? resolve(opts.root) : resolve(dirname(dest));
  const rel = relative(root, resolve(dest)) || ".";
  return safeCopyTree(src, resolve(src), root, rel, { skip, ...opts });
}

export function listFiles(root, skipDirs = new Set(["node_modules", ".git", ".DS_Store"])) {
  const out = [];
  const rootSt = lstatIfExists(root);
  if (!rootSt) return out;
  if (rootSt.isSymbolicLink()) throw new Error(`SYMLINK_NOT_ALLOWED: ${root}`);
  if (!rootSt.isDirectory()) throw new Error(`INVALID_FILE_TYPE: ${root}`);
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      if (skipDirs.has(entry)) continue;
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`SYMLINK_NOT_ALLOWED: ${full}`);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(toPosix(relative(root, full)));
      else throw new Error(`INVALID_FILE_TYPE: ${full}`);
    }
  };
  walk(root);
  return out.sort();
}

function removeNoFollow(abs) {
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(abs);
    return;
  }
  for (const name of readdirSync(abs)) removeNoFollow(join(abs, name));
  rmdirSync(abs);
}

export function rmrf(path, opts = {}) {
  const abs = resolve(path);
  const st = lstatIfExists(abs);
  if (!st) return;
  if (opts.root) {
    const root = resolve(opts.root);
    const rel = relative(root, abs);
    if (rel === "" || rel.startsWith("..")) throw new Error(`OUTPUT_BOUNDARY_DENIED: rmrf 越界 ${path}`);
    safeCleanDir(root, rel);
    return;
  }
  const parent = dirname(abs);
  const pst = lstatIfExists(parent);
  if (!pst || pst.isSymbolicLink()) throw new Error(`OUTPUT_SYMLINK_NOT_ALLOWED: rmrf 父目录不可信 ${parent}`);
  removeNoFollow(abs);
}

export function ensureCleanDir(path, opts = {}) {
  const abs = resolve(path);
  const root = opts.root ? resolve(opts.root) : dirname(abs);
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..")) {
    throw new Error(`OUTPUT_BOUNDARY_DENIED: ensureCleanDir 目标必须位于根目录的子目录 ${path}`);
  }
  safeCleanDir(root, rel);
  return safeEnsureDir(root, rel);
}
