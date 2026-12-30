import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { inflateRawSync } from "node:zlib";
import { lstatIfExists, safeWriteFile } from "./safe-fs.mjs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "./fsutil.mjs";

const CONTROLLED_ROOTS = ["tools/src", "schemas", "references", "skills", "resources", "adapters"];
const IGNORED_NAMES = new Set([".DS_Store"]);

function posix(p) {
  return p.split(sep).join("/");
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
}

function normalizeRelativeSource(source) {
  if (typeof source !== "string" || source.length === 0 || source.includes("\0") || source.includes("\\")) return null;
  if (source.startsWith("/") || /^[A-Za-z]:/.test(source)) return null;
  const norm = posix(source);
  if (norm === "." || norm.startsWith("../") || norm.includes("/../") || norm.endsWith("/..")) return null;
  return norm;
}

function repoRealOf(root) {
  const abs = resolve(root);
  return existsSync(abs) ? realpathSync(abs) : abs;
}

/**
 * Validates that every existing directory component and the final file are regular,
 * contain no symlink redirect, and canonicalize exactly to the declared path.
 */
export function validateDeclaredSourcePath(root, sourceRel, opts = {}) {
  const norm = normalizeRelativeSource(sourceRel);
  if (!norm) return { ok: false, error: `PATH_BOUNDARY_DENIED: 非法来源路径 ${String(sourceRel)}` };
  const repoReal = repoRealOf(root);
  const parts = norm.split("/");
  let current = repoReal;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return { ok: false, missing: true, error: `ALLOWLIST_MISSING_SOURCE: ${norm}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: `SYMLINK_SOURCE_NOT_ALLOWED: ${norm}` };
    }
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return { ok: false, error: `ALLOWLIST_INVALID_SOURCE_TYPE: ${norm}` };
    } else if (opts.expectDirectory) {
      if (!st.isDirectory()) return { ok: false, error: `ALLOWLIST_INVALID_SOURCE_TYPE: ${norm}` };
    } else if (opts.expectDirectory === false) {
      if (!st.isFile()) return { ok: false, error: `ALLOWLIST_INVALID_SOURCE_TYPE: ${norm}` };
    }
  }
  let real;
  try {
    real = realpathSync(current);
  } catch {
    return { ok: false, error: `SYMLINK_TARGET_MISSING: ${norm}` };
  }
  const expectedReal = join(repoReal, ...parts);
  if (real !== expectedReal) {
    return { ok: false, error: `SOURCE_REAL_PATH_MISMATCH: ${norm}` };
  }
  return { ok: true, norm, abs: current, real };
}

export function readAllowedSource(root, sourceRel, opts = {}) {
  const checked = validateDeclaredSourcePath(root, sourceRel, { expectDirectory: false });
  if (!checked.ok) throw new Error(checked.error);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(checked.abs, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`ALLOWLIST_INVALID_SOURCE_TYPE: ${sourceRel}`);
    return readFileSync(fd);
  } catch (err) {
    if (err instanceof Error && /ALLOWLIST_|PATH_BOUNDARY_|SYMLINK_/.test(err.message)) throw err;
    throw new Error(`SOURCE_READ_FAILED: ${sourceRel}`);
  } finally {
    if (typeof fd === "number") closeSync(fd);
  }
}

export function assertSafeOutputDir(root, targetDir) {
  const rootAbs = resolve(root);
  const rootReal = repoRealOf(root);
  const targetAbs = resolve(targetDir);
  if (targetAbs === rootAbs || targetAbs === rootReal) {
    return { ok: false, error: "OUTPUT_BOUNDARY_DENIED: 输出目录不得等于仓库根目录" };
  }
  const rel = relative(rootAbs, targetAbs);
  if (rel.startsWith("..") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    return { ok: false, error: "OUTPUT_BOUNDARY_DENIED: 输出目录越出仓库边界" };
  }
  const parts = rel.split(/[\\/]/).filter(Boolean);
  let curr = rootAbs;
  for (let i = 0; i < parts.length; i++) {
    curr = join(curr, parts[i]);
    const st = lstatIfExists(curr);
    if (!st) continue;
    if (st.isSymbolicLink()) return { ok: false, error: `OUTPUT_SYMLINK_NOT_ALLOWED: ${rel}` };
    if (!st.isDirectory()) return { ok: false, error: `OUTPUT_PATH_NOT_DIRECTORY: ${rel}` };
    let real;
    try {
      real = realpathSync(curr);
    } catch {
      return { ok: false, error: `OUTPUT_PATH_UNRESOLVABLE: ${rel}` };
    }
    const expectedReal = join(rootReal, ...parts.slice(0, i + 1));
    if (real !== expectedReal) return { ok: false, error: `OUTPUT_REAL_PATH_MISMATCH: ${rel}` };
  }
  return { ok: true, rootAbs, rootReal, targetAbs };
}

function walkNoFollow(root) {
  const files = [];
  const dirs = [];
  const symlinks = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (IGNORED_NAMES.has(name)) continue;
      const full = join(dir, name);
      const rel = posix(relative(root, full));
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        symlinks.push({ path: rel, abs: full });
      } else if (st.isDirectory()) {
        dirs.push(rel);
        walk(full);
      } else if (st.isFile()) {
        files.push(rel);
      } else {
        symlinks.push({ path: rel, abs: full, special: true });
      }
    }
  };
  if (existsSync(root)) walk(root);
  return { files, dirs, symlinks };
}

export function loadAllowlist(root) {
  const repoReal = repoRealOf(root);
  const p = join(root, "distribution", "allowlist.json");
  if (!lstatIfExists(p)) {
    throw new Error(`ALLOWLIST_MISSING: 缺少分发允许清单 ${p}`);
  }
  const checked = validateDeclaredSourcePath(root, "distribution/allowlist.json", { expectDirectory: false });
  if (!checked.ok) throw new Error(`ALLOWLIST_INVALID: ${checked.error}`);
  if (checked.real !== join(repoReal, "distribution", "allowlist.json")) {
    throw new Error("ALLOWLIST_INVALID: 允许清单真实来源不符合声明");
  }
  const allowlist = JSON.parse(readAllowedSource(root, "distribution/allowlist.json").toString("utf8"));
  if (allowlist.schemaVersion !== 1 || !Array.isArray(allowlist.files) || !Array.isArray(allowlist.generated) || !allowlist.hostSpecific) {
    throw new Error("ALLOWLIST_INVALID: 允许清单结构无效");
  }
  return allowlist;
}

export function allowlistFileMap(allowlist) {
  const map = new Map();
  for (const f of allowlist.files) map.set(f.source, f);
  return map;
}

export function targetEntriesForProfile(allowlist, profile = "minimal") {
  if (!["minimal", "full"].includes(profile)) throw new Error(`ALLOWLIST_INVALID_PROFILE: ${profile}`);
  const out = [];
  for (const f of allowlist.files) {
    const profiles = f.profiles ?? ["minimal", "full"];
    if (profiles.includes(profile)) out.push({ ...f, outputKind: "file" });
  }
  for (const g of allowlist.generated) {
    const profiles = g.profiles ?? ["minimal", "full"];
    if (profiles.includes(profile)) out.push({ ...g, outputKind: "generated" });
  }
  return out;
}

export function allowedTargetsForProfile(allowlist, profile = "minimal") {
  return [...new Set(targetEntriesForProfile(allowlist, profile).map((e) => e.target))].sort();
}

export function expectedPackageFiles(allowlist, host, profile = "minimal") {
  const shared = allowedTargetsForProfile(allowlist, profile);
  const hostOnly = allowlist.hostSpecific[host] ?? [];
  const both = allowlist.hostSpecific.both ?? [];
  return [...new Set([...shared, ...hostOnly, ...both])].sort();
}

export function validateSourceAllowlist(root, allowlist, opts = {}) {
  const profile = opts.profile ?? "minimal";
  const errors = [];
  const repoReal = repoRealOf(root);
  const fileMap = allowlistFileMap(allowlist);
  const allowedSources = new Set(fileMap.keys());
  for (const g of allowlist.generated) {
    if (typeof g.source === "string") allowedSources.add(g.source);
  }

  // Validate declared sources first, including canonical lexical/real path, no symlink chain, regular file.
  for (const entry of [...allowlist.files, ...allowlist.generated]) {
    const source = entry.source;
    if (!source) continue;
    const checked = validateDeclaredSourcePath(root, source, { expectDirectory: false });
    if (!checked.ok) {
      const code = checked.missing
        ? "ALLOWLIST_MISSING_SOURCE"
        : /SYMLINK/.test(checked.error)
          ? "SYMLINK_SOURCE_NOT_ALLOWED"
          : /REAL_PATH|BOUNDARY/.test(checked.error)
            ? "SOURCE_REAL_PATH_MISMATCH"
            : "ALLOWLIST_INVALID_SOURCE_TYPE";
      errors.push({ code, scope: source, message: `允许清单声明的源文件校验失败：${source}` });
    }
  }

  // Controlled roots themselves and their ancestor/intermediate directories must be real directories (never symlinks).
  for (const controlled of CONTROLLED_ROOTS) {
    const rootAbs = join(repoReal, ...controlled.split("/"));
    if (!lstatIfExists(rootAbs)) {
      const declaredInside = [...allowedSources].some((s) => s === controlled || s.startsWith(`${controlled}/`));
      if (declaredInside) errors.push({ code: "ALLOWLIST_MISSING_SOURCE", scope: controlled, message: `受控分发根目录缺失：${controlled}` });
      continue;
    }
    const checkedRoot = validateDeclaredSourcePath(root, controlled, { expectDirectory: true });
    if (!checkedRoot.ok) {
      const code = /SYMLINK/.test(checkedRoot.error) ? "CONTROLLED_ROOT_SYMLINK_NOT_ALLOWED" : /REAL_PATH|BOUNDARY/.test(checkedRoot.error) ? "SOURCE_REAL_PATH_MISMATCH" : "ALLOWLIST_INVALID_SOURCE_TYPE";
      errors.push({ code, scope: controlled, message: `受控分发根目录必须为仓库内真实目录，不得经符号链接重定向：${controlled}` });
      continue;
    }
    const rootLexical = checkedRoot.abs;
    const walked = walkNoFollow(rootLexical);
    const expectedFilesInRoot = [...allowedSources].filter((s) => s === controlled || s.startsWith(`${controlled}/`));
    const expectedDirs = new Set();
    for (const f of expectedFilesInRoot) {
      if (!f.startsWith(`${controlled}/`)) continue;
      const sub = f.slice(controlled.length + 1).split("/");
      let acc = controlled;
      for (let i = 0; i < sub.length - 1; i++) {
        acc = `${acc}/${sub[i]}`;
        expectedDirs.add(acc);
      }
    }
    for (const f of walked.files) {
      const fullRel = `${controlled}/${f}`;
      if (!allowedSources.has(fullRel)) {
        errors.push({ code: "UNDECLARED_SOURCE_FILE", scope: fullRel, message: `未在分发允许清单声明的文件：${fullRel}` });
      }
    }
    for (const d of walked.dirs) {
      const fullRel = `${controlled}/${d}`;
      if (!expectedDirs.has(fullRel)) {
        errors.push({ code: "UNDECLARED_SOURCE_DIR", scope: fullRel, message: `未在分发允许清单声明的目录：${fullRel}` });
      }
    }
    for (const link of walked.symlinks) {
      const fullRel = `${controlled}/${link.path}`;
      errors.push({ code: "SYMLINK_SOURCE_NOT_ALLOWED", scope: fullRel, message: "受控分发来源不得包含符号链接或特殊文件，避免真实来源偏离声明" });
    }
  }

  // Validate every declared file's real target equals its declared canonical path (even for files outside controlled roots).
  for (const entry of [...allowlist.files, ...allowlist.generated]) {
    if (!entry.source) continue;
    const checked = validateDeclaredSourcePath(root, entry.source, { expectDirectory: false });
    if (checked.ok && checked.real !== join(repoReal, ...checked.norm.split("/"))) {
      errors.push({ code: "SOURCE_REAL_PATH_MISMATCH", scope: entry.source, message: "声明文件真实目标与声明路径不一致" });
    }
  }

  const expectedTargets = allowedTargetsForProfile(allowlist, profile);
  return {
    ok: errors.length === 0,
    errors,
    expectedTargets,
    targetEntries: targetEntriesForProfile(allowlist, profile),
    sourceHashes: Object.fromEntries(
      allowlist.files.map((f) => [f.source, existsSync(join(repoReal, f.source)) ? sha256Hex(readAllowedSource(root, f.source)) : null]),
    ),
  };
}

export function copyAllowedFile(root, sourceRel, destRoot, targetRel) {
  if (typeof sourceRel !== "string" || typeof targetRel !== "string" || sourceRel.includes("\0") || targetRel.includes("\0")) {
    throw new Error("ALLOWLIST_INVALID_COPY_PATH");
  }
  const sourceNorm = normalizeRelativeSource(sourceRel);
  if (!sourceNorm) throw new Error(`PATH_BOUNDARY_DENIED: 源路径非法 ${targetRel}`);
  const destRootAbs = resolve(destRoot);
  const destRootSt = lstatIfExists(destRootAbs);
  if (!destRootSt || destRootSt.isSymbolicLink() || !destRootSt.isDirectory()) {
    throw new Error(`OUTPUT_SYMLINK_NOT_ALLOWED: 目标根目录必须是已存在的真实目录 ${targetRel}`);
  }
  const bytes = readAllowedSource(root, sourceNorm);
  safeWriteFile(destRootAbs, targetRel, bytes);
}

export function validateDistOutputs(distDir, allowlist, profile = "minimal", opts = {}) {
  const expected = allowedTargetsForProfile(allowlist, profile);
  const expectedSet = new Set(expected);
  const walked = walkNoFollow(distDir);
  const errors = [];
  for (const f of walked.files) {
    if (!expectedSet.has(f)) errors.push({ code: "UNEXPECTED_DIST_FILE", scope: f, message: `构建输出包含未声明文件：${f}` });
  }
  for (const d of walked.dirs) {
    const prefix = `${d}/`;
    const implied = expected.some((t) => t.startsWith(prefix));
    if (!implied) errors.push({ code: "UNEXPECTED_DIST_DIR", scope: d, message: `构建输出包含未声明目录：${d}` });
  }
  for (const link of walked.symlinks) {
    errors.push({ code: "SYMLINK_NOT_ALLOWED", scope: link.path, message: "构建输出不得包含符号链接" });
  }
  const allowMissing = new Set(opts.allowMissing ?? []);
  for (const t of expected) {
    if (!allowMissing.has(t) && !walked.files.includes(t)) errors.push({ code: "MISSING_EXPECTED_OUTPUT", scope: t, message: `缺少允许清单要求的构建输出：${t}` });
  }
  return { ok: errors.length === 0, errors };
}

export function validatePackageAllowlist(packageDir, allowlist, opts = {}) {
  const profile = opts.profile ?? "minimal";
  let host = opts.hostTarget ?? null;
  if (!host) {
    if (existsSync(join(packageDir, ".codex-plugin/plugin.json"))) host = "codex";
    else if (existsSync(join(packageDir, ".qoder-plugin/plugin.json"))) host = "qoder";
  }
  if (!host) return { ok: false, errors: [{ code: "PACKAGE_INVALID", scope: "manifest", message: "无法识别包宿主类型" }] };
  const expected = expectedPackageFiles(allowlist, host, profile);
  const expectedSet = new Set(expected);
  const walked = walkNoFollow(packageDir);
  const errors = [];
  for (const f of walked.files) {
    if (!expectedSet.has(f)) {
      errors.push({ code: "UNDECLARED_PACKAGE_FILE", scope: f, message: `包内包含未在允许清单/宿主适配中声明的文件：${f}` });
    }
  }
  for (const d of walked.dirs) {
    const prefix = `${d}/`;
    if (!expected.some((t) => t.startsWith(prefix))) {
      errors.push({ code: "UNDECLARED_PACKAGE_DIR", scope: d, message: `包内包含未声明目录：${d}` });
    }
  }
  for (const link of walked.symlinks) {
    let real = null;
    try {
      real = realpathSync(link.abs);
    } catch {}
    errors.push({ code: "SYMLINK_NOT_ALLOWED", scope: link.path, message: "发行包内不得包含符号链接或特殊文件" });
    void real;
  }
  for (const t of expected) {
    if (!walked.files.includes(t)) {
      const code = profile === "full" && t.startsWith("skills/sfde-dev-test/") ? "DEV_TEST_CARRIER_IN_FULL_PACKAGE" : "MISSING_PACKAGE_FILE";
      if (code === "MISSING_PACKAGE_FILE") errors.push({ code, scope: t, message: `发行包缺少允许清单要求的文件：${t}` });
    }
  }
  return { ok: errors.length === 0, errors, host, expectedCount: expected.length };
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Of(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function parseZipCentralDirectory(zipPath) {
  const buf = readFileSync(zipPath);
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) throw new Error("ZIP_EOCD_NOT_FOUND");
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error("ZIP64_UNSUPPORTED");
  if (cdOffset + cdSize > eocd || total * 46 > cdSize) throw new Error("ZIP_CENTRAL_DIR_BOUNDS");

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < total; i++) {
    if (pos + 46 > eocd || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error("ZIP_CENTRAL_SIG_MISMATCH");
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const extAttrs = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    const end = pos + 46 + nameLen + extraLen + commentLen;
    if (end > eocd || nameLen === 0) throw new Error("ZIP_ENTRY_TRUNCATED");
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const unixMode = (extAttrs >>> 16) & 0xffff;
    const typeBits = unixMode & 0o170000;
    const isDirEntry = name.endsWith("/");
    entries.push({
      name,
      flags,
      method,
      crc,
      compSize,
      uncompSize,
      localOffset,
      hostOs: versionMadeBy >> 8,
      typeBits,
      unixMode,
      isDirEntry,
      isSymlink: typeBits === 0o120000,
      isSpecial: typeBits !== 0 && typeBits !== 0o100000 && typeBits !== 0o040000,
      isDirType: typeBits === 0o040000,
    });
    pos = end;
  }
  if (pos !== eocd) throw new Error("ZIP_CENTRAL_TRAILING_DATA");
  return { buf, entries };
}

function verifyLocalHeader(buf, entry) {
  const p = entry.localOffset;
  if (p < 0 || p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw new Error("ZIP_LOCAL_SIG_MISMATCH");
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const nameEnd = p + 30 + nameLen;
  if (nameEnd + extraLen > buf.length) throw new Error("ZIP_LOCAL_HEADER_TRUNCATED");
  const name = buf.subarray(p + 30, nameEnd).toString("utf8");
  if (name !== entry.name) throw new Error("ZIP_LOCAL_NAME_MISMATCH");
  return nameEnd + extraLen;
}

function readLocalEntryBytes(buf, entry) {
  const start = verifyLocalHeader(buf, entry);
  const end = start + entry.compSize;
  if (end > buf.length || entry.compSize > 256 * 1024 * 1024) throw new Error("ZIP_LOCAL_DATA_TRUNCATED_OR_OVERSIZED");
  const comp = buf.subarray(start, end);
  const maxOut = Math.max(1, entry.uncompSize);
  const raw = entry.method === 0
    ? comp
    : entry.method === 8
      ? inflateRawSync(comp, { maxOutputLength: maxOut })
      : null;
  if (!raw) throw new Error(`ZIP_UNSUPPORTED_METHOD: ${entry.method}`);
  if (raw.length !== entry.uncompSize || crc32Of(raw) !== entry.crc) throw new Error("ZIP_ENTRY_INTEGRITY_MISMATCH");
  return raw;
}

function safeZipEntryName(name) {
  if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  if (!trimmed) return false;
  const parts = trimmed.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function validateZipAgainstPackage(zipPath, packageDir, allowlist = null) {
  const errors = [];
  void allowlist;
  const zipSt = lstatIfExists(zipPath);
  if (!zipSt || zipSt.isSymbolicLink() || !zipSt.isFile()) {
    return { ok: false, errors: [{ code: "ZIP_MISSING", scope: "zip", message: "ZIP 文件不存在或不是普通文件" }] };
  }
  if (!existsSync(packageDir)) {
    return { ok: false, errors: [{ code: "PACKAGE_INVALID", scope: "package", message: "对照包目录不存在" }] };
  }
  const walked = walkNoFollow(packageDir);
  for (const link of walked.symlinks) {
    errors.push({ code: "SYMLINK_NOT_ALLOWED", scope: link.path, message: "对照包目录内不得包含符号链接或特殊文件" });
  }
  const actual = walked.files.slice().sort();
  const actualSet = new Set(actual);

  let central;
  try {
    central = parseZipCentralDirectory(zipPath);
  } catch (err) {
    return { ok: false, errors: [{ code: "ZIP_UNREADABLE", scope: "zip", message: `ZIP 中央目录不可安全解析：${err.message}` }], entryCount: 0 };
  }

  const impliedDirs = new Set();
  for (const f of actual) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) impliedDirs.add(`${parts.slice(0, i).join("/")}/`);
  }

  const fileEntries = new Map();
  const seenRaw = new Set();
  for (const e of central.entries) {
    if (seenRaw.has(e.name)) {
      errors.push({ code: "ZIP_DUPLICATE_ENTRY", scope: e.name, message: `ZIP 含重复条目：${e.name}` });
    }
    seenRaw.add(e.name);
    if (!safeZipEntryName(e.name)) {
      errors.push({ code: "ZIP_UNSAFE_ENTRY", scope: e.name, message: "ZIP 含越界、绝对路径或非法路径条目" });
      continue;
    }
    if ((e.flags & 1) !== 0) {
      errors.push({ code: "ZIP_ENCRYPTED_ENTRY", scope: e.name, message: "ZIP 加密条目不允许" });
    }
    if (e.isSymlink) {
      errors.push({ code: "ZIP_SYMLINK_NOT_ALLOWED", scope: e.name, message: `ZIP 包含符号链接条目：${e.name}` });
      continue;
    }
    if (e.isSpecial) {
      errors.push({ code: "ZIP_SPECIAL_ENTRY_NOT_ALLOWED", scope: e.name, message: `ZIP 包含特殊文件类型条目：${e.name}` });
      continue;
    }
    if (e.isDirEntry) {
      if (e.typeBits !== 0 && e.typeBits !== 0o040000) {
        errors.push({ code: "ZIP_ENTRY_TYPE_MISMATCH", scope: e.name, message: `目录条目类型位不匹配：${e.name}` });
      }
      if (!impliedDirs.has(e.name)) {
        errors.push({ code: "ZIP_EXTRA_DIR_ENTRY", scope: e.name, message: `ZIP 包含未声明的目录条目：${e.name}` });
      }
      continue;
    }
    if (e.typeBits !== 0 && e.typeBits !== 0o100000) {
      errors.push({ code: "ZIP_ENTRY_TYPE_MISMATCH", scope: e.name, message: `文件条目类型位非普通文件：${e.name}` });
      continue;
    }
    const norm = e.name.replace(/\/+$/, "");
    if (fileEntries.has(norm)) {
      errors.push({ code: "ZIP_DUPLICATE_ENTRY", scope: norm, message: `ZIP 归一化后存在重复或冲突条目：${norm}` });
    }
    fileEntries.set(norm, e);
  }

  const entries = [...fileEntries.keys()].sort();
  const entrySet = new Set(entries);
  for (const e of entries) if (!actualSet.has(e)) errors.push({ code: "ZIP_EXTRA_ENTRY", scope: e, message: `ZIP 包含包目录中不存在/未声明的条目：${e}` });
  for (const f of actual) if (!entrySet.has(f)) errors.push({ code: "ZIP_MISSING_ENTRY", scope: f, message: `ZIP 缺少包目录中的文件：${f}` });

  // Verify local headers for every entry (including directory entries) and bound in-memory decompression output.
  for (const e of central.entries) {
    try {
      verifyLocalHeader(central.buf, e);
      const p = e.localOffset;
      const localComp = central.buf.readUInt32LE(p + 18);
      if ((e.flags & 8) === 0 && localComp !== e.compSize) throw new Error("ZIP_LOCAL_COMPSIZE_MISMATCH");
    } catch (err) {
      errors.push({ code: "ZIP_LOCAL_HEADER_INVALID", scope: e.name, message: `ZIP 条目本地头不一致：${e.name} (${err.message})` });
    }
  }
  if (errors.length === 0) {
    for (const rel of actual) {
      try {
        const bytes = readLocalEntryBytes(central.buf, fileEntries.get(rel));
        const a = sha256Hex(bytes);
        const b = sha256Hex(readFileSync(join(packageDir, rel)));
        if (a !== b) errors.push({ code: "ZIP_CONTENT_MISMATCH", scope: rel, message: `ZIP 条目内容与包目录不一致：${rel}` });
      } catch (err) {
        errors.push({ code: "ZIP_CONTENT_MISMATCH", scope: rel, message: `ZIP 条目安全读取失败：${rel} (${err.message})` });
      }
    }
  }
  return { ok: errors.length === 0, errors, entryCount: entries.length, totalZipEntries: central.entries.length };
}

export function allowlistDigest(allowlist) {
  return createHash("sha256").update(`${JSON.stringify(allowlist)}\n`).digest("hex");
}
