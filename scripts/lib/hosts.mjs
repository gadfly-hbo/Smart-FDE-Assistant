import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { sanitizeEvidenceText as sanitizeText, sanitizeEvidenceValue } from "./sanitize.mjs";
import { lstatIfExists, safeCleanDir, safeCopyTree, safeEnsureDir, safeReadFile, safeRemoveFile, safeWriteFile } from "./safe-fs.mjs";
import { copyDir } from "./fsutil.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(__dirname, "../..");
export const QODER_WORKER =
  "/Applications/Qoder CN.app/Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-cn-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs";
export const realUserHome = process.env.HOME || homedir();
export const CODEX_MODEL = process.env.SFDE_EVAL_CODEX_MODEL || "gpt-6.3-astra";
export const QODER_MODEL = process.env.SFDE_EVAL_QODER_MODEL || "Kimi-K3.2-Flash";

export const AUTHORIZED_AUTH_FLAG = "SFDE_EVAL_ALLOW_AUTHORIZED_AUTH";
export const AUTHORIZED_CODEX_AUTH_ENV = "SFDE_EVAL_AUTHORIZED_CODEX_AUTH_FILE";
export const AUTHORIZED_QODER_AUTH_ENV = "SFDE_EVAL_AUTHORIZED_QODER_AUTH_DIR";
const EXPLICIT_AUTH_REASON = "AUTHORIZED_ISOLATED_HOST_AUTH_REQUIRED";

export function sanitizeEvidenceText(text, opts = {}) {
  return sanitizeText(text, { home: realUserHome, repoRoot, ...opts });
}

const SENSITIVE_ENV_KEYS = /(KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL|COOKIE|SESSION|BEARER)/i;
const SENSITIVE_ENV_PREFIXES = ["AWS_", "AZURE_", "GOOGLE_", "GCP_", "GITHUB_", "GH_", "OPENAI_", "ANTHROPIC_", "CLAUDE_", "NPM_", "SSH_", "GPG_", "KUBE", "DOCKER", "NETRC"];
const DROP_ENV_KEYS = new Set(["HOME", "USER", "LOGNAME", "PWD", "OLDPWD", "SHELL", "_", "TMPDIR", "TMP", "TEMP", "PATH"]);

export function cleanEnv(extra = {}, _opts = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("SFDE_") || k.startsWith("CODEX_") || k.startsWith("QODER")) continue;
    if (DROP_ENV_KEYS.has(k)) continue;
    if (SENSITIVE_ENV_KEYS.test(k)) continue;
    if (SENSITIVE_ENV_PREFIXES.some((prefix) => k.startsWith(prefix))) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function safeHostPath() {
  const nodeBin = dirname(process.execPath);
  return [nodeBin, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    .filter((p, idx, arr) => arr.indexOf(p) === idx)
    .join(":");
}

function canonicalDenyPaths(denyPaths) {
  const out = [];
  for (const p of denyPaths ?? []) {
    if (typeof p !== "string" || p.length === 0) continue;
    let canonical = resolve(p);
    try {
      if (existsSync(canonical)) canonical = realpathSync(canonical);
    } catch {
      // keep resolved form when canonicalization fails
    }
    out.push(canonical);
  }
  return [...new Set(out)];
}

function sandboxBinary() {
  return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? "/usr/bin/sandbox-exec" : null;
}

function sbplQuote(p) {
  return String(p).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function executableAllowRoots() {
  const roots = [];
  try {
    const nodeReal = realpathSync(process.execPath);
    roots.push(dirname(nodeReal));
    roots.push(resolve(dirname(nodeReal), ".."));
  } catch {
    roots.push(dirname(process.execPath));
  }
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "codex");
    if (!existsSync(candidate)) continue;
    try {
      const real = realpathSync(candidate);
      roots.push(real);
      roots.push(dirname(real));
    } catch {
      roots.push(candidate);
    }
    break;
  }
  return [...new Set(roots)].filter((r) => typeof r === "string" && r.length > 0 && existsSync(r)).map((r) => {
    try {
      return realpathSync(r);
    } catch {
      return r;
    }
  });
}

export function createAgentSandboxProfile({ root, workspace, extraAllowRoots = [] }) {
  const sb = sandboxBinary();
  if (!sb) return null;
  const rootReal = existsSync(root) ? realpathSync(root) : resolve(root);
  const workspaceReal = workspace && existsSync(workspace) ? realpathSync(workspace) : workspace ? resolve(workspace) : rootReal;
  const readAllow = [
    "/System",
    "/usr",
    "/bin",
    "/sbin",
    "/Library",
    "/Applications",
    "/dev",
    "/private/etc",
    "/private/var/db",
    "/private/preboot",
    "/System/Volumes",
    "/opt",
    rootReal,
    workspaceReal,
    ...executableAllowRoots(),
    ...extraAllowRoots,
  ].filter((p, idx, arr) => typeof p === "string" && p.length > 0 && arr.indexOf(p) === idx && existsSync(p));
  const writeAllow = [rootReal, workspaceReal].filter((p, idx, arr) => existsSync(p) && arr.indexOf(p) === idx);
  const literals = ["/", "/private", "/private/var", "/private/var/folders"].filter((p) => existsSync(p));
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow network*)",
    "(allow iokit-open)",
    "(allow file-read-metadata)",
  ];
  for (const p of literals) lines.push(`(allow file-read* (literal "${sbplQuote(p)}"))`);
  if (readAllow.length > 0) {
    lines.push(`(allow file-read* ${readAllow.map((p) => `(subpath "${sbplQuote(p)}")`).join(" ")})`);
  }
  if (writeAllow.length > 0) {
    lines.push(`(allow file-write* ${writeAllow.map((p) => `(subpath "${sbplQuote(p)}")`).join(" ")})`);
  }
  lines.push(`(allow file-write* (literal "/dev/null") (literal "/dev/tty"))`);
  return `${lines.join("\n")}\n`;
}

function runSandboxRaw(profile, cmd, args, opts = {}) {
  const sb = sandboxBinary();
  if (!sb || !profile) {
    return { status: null, stdout: "", stderr: "SANDBOX_UNAVAILABLE", error: new Error("SANDBOX_UNAVAILABLE"), sandboxUnavailable: true };
  }
  return spawnSync(sb, ["-p", profile, cmd, ...args], {
    cwd: opts.cwd ?? repoRoot,
    env: opts.env ?? process.env,
    input: opts.input ?? "",
    encoding: "utf8",
    timeout: opts.timeout ?? 30000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function probeAgentSandbox(ctx, profile) {
  if (!sandboxBinary() || !profile) {
    return { allowedControlOk: false, sourceDenied: false, externalDenied: false, verified: false, reason: "sandbox_unavailable" };
  }
  const probeAllowed = join(ctx.root, ".sandbox-probe-allowed.txt");
  let externalRoot = null;
  try {
    safeWriteFile(ctx.root, relative(ctx.root, probeAllowed), "SANDBOX_ALLOWED_PROBE\n", { mode: "create-new" });
    const allowed = runSandboxRaw(profile, "/bin/cat", [probeAllowed], { cwd: ctx.workspace, env: ctx.env, timeout: 10000 });
    const allowedControlOk = allowed.status === 0 && String(allowed.stdout ?? "").includes("SANDBOX_ALLOWED_PROBE");
    const sourceProbe = join(repoRoot, "README.md");
    const sourceRun = existsSync(sourceProbe)
      ? runSandboxRaw(profile, "/bin/cat", [sourceProbe], { cwd: ctx.workspace, env: ctx.env, timeout: 10000 })
      : { status: 1 };
    const sourceDenied = sourceRun.status !== 0;
    externalRoot = createIsolatedRunRoot("denyprobe");
    const externalFile = join(externalRoot, "outside-token.txt");
    safeWriteFile(externalRoot, "outside-token.txt", "SYNTHETIC_OUTSIDE_TOKEN\n", { mode: "create-new" });
    const externalRun = runSandboxRaw(profile, "/bin/cat", [externalFile], { cwd: ctx.workspace, env: ctx.env, timeout: 10000 });
    const externalDenied = externalRun.status !== 0;
    return {
      allowedControlOk,
      sourceDenied,
      externalDenied,
      verified: allowedControlOk && sourceDenied && externalDenied,
      reason: allowedControlOk && sourceDenied && externalDenied ? "sandbox_isolation_verified" : "sandbox_isolation_unverified",
    };
  } catch {
    return { allowedControlOk: false, sourceDenied: false, externalDenied: false, verified: false, reason: "sandbox_probe_error" };
  } finally {
    try {
      safeRemoveFile(ctx.root, relative(ctx.root, probeAllowed));
    } catch {}
    if (externalRoot) {
      try {
        cleanupIsolatedRun(externalRoot);
      } catch {}
    }
  }
}

export function wrapSandbox(cmd, args, denyPaths = [], opts = {}) {
  const sb = sandboxBinary();
  if (!sb) return { cmd, args, sandboxed: false };
  if (denyPaths.length === 0) return { cmd, args, sandboxed: false };
  const deny = canonicalDenyPaths(denyPaths)
    .map((p) => `(deny file-read* (subpath "${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"))`)
    .join("\n");
  const profile = `(version 1)\n(allow default)\n${deny}\n`;
  return { cmd: sb, args: ["-p", profile, cmd, ...args], sandboxed: true };
}

export function runCommand(cmd, args, opts = {}) {
  if (opts.sandboxProfile) {
    return runSandboxRaw(opts.sandboxProfile, cmd, args, {
      cwd: opts.cwd ?? repoRoot,
      env: opts.env ?? process.env,
      input: opts.input ?? "",
      timeout: opts.timeout ?? 180000,
    });
  }
  if (opts.requireSandbox && opts.denyPaths?.length > 0) {
    const check = wrapSandbox(cmd, args, opts.denyPaths, { requireSandbox: true });
    if (!check.sandboxed) {
      return {
        status: null,
        stdout: "",
        stderr: "SANDBOX_UNAVAILABLE",
        error: new Error("SANDBOX_UNAVAILABLE"),
        sandboxUnavailable: true,
      };
    }
    return spawnSync(check.cmd, check.args, {
      cwd: opts.cwd ?? repoRoot,
      env: opts.env ?? process.env,
      input: opts.input ?? "",
      encoding: "utf8",
      timeout: opts.timeout ?? 180000,
      maxBuffer: 32 * 1024 * 1024,
    });
  }
  const wrapped = wrapSandbox(cmd, args, opts.denyPaths ?? []);
  return spawnSync(wrapped.cmd, wrapped.args, {
    cwd: opts.cwd ?? repoRoot,
    env: opts.env ?? process.env,
    input: opts.input ?? "",
    encoding: "utf8",
    timeout: opts.timeout ?? 180000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

/**
 * Empirically probes whether the host sandbox actually denies reading a protected path.
 * Never returns verified=true unless a control read succeeds and the denied read fails.
 */
export function probeSandboxDenial(denyPaths, probePath, opts = {}) {
  if (opts.sandboxAvailable === false) {
    return { denied: false, verified: false, sandboxAvailable: false, reason: "sandbox_unavailable" };
  }
  const sb = sandboxBinary();
  if (!sb) {
    return { denied: false, verified: false, sandboxAvailable: false, reason: "sandbox_unavailable" };
  }
  let probeReal;
  try {
    probeReal = realpathSync(probePath);
  } catch {
    return { denied: false, verified: false, sandboxAvailable: true, reason: "probe_path_unavailable" };
  }
  const allowProfile = "(version 1)\n(allow default)\n";
  const control = spawnSync(sb, ["-p", allowProfile, "/bin/cat", probeReal], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  if (control.error || control.status !== 0) {
    return { denied: false, verified: false, sandboxAvailable: true, reason: "sandbox_control_failed" };
  }
  const denyProfile = `(version 1)\n(allow default)\n${canonicalDenyPaths(denyPaths)
    .map((p) => `(deny file-read* (subpath "${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"))`)
    .join("\n")}\n`;
  const deniedRun = spawnSync(sb, ["-p", denyProfile, "/bin/cat", probeReal], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  const denied = deniedRun.status !== 0 || Boolean(deniedRun.error);
  const verified = denied && control.status === 0;
  return {
    denied,
    verified,
    sandboxAvailable: true,
    mechanism: "sandbox-exec",
    reason: verified ? "read_denied_verified" : "denial_not_observed",
  };
}

function safePrefix(prefix) {
  const clean = String(prefix || "run").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48);
  return clean.length > 0 ? clean : "run";
}

export function createIsolatedRunRoot(prefix = "run") {
  const base = tmpdir();
  const root = mkdtempSync(join(base, `sfde-iso-${safePrefix(prefix)}-`));
  const realRoot = realpathSync(root);
  safeWriteFile(realRoot, ".sfde-isolated-owner", "sfde-iso-owned-v1\n", { fileMode: 0o600, mode: "create-new" });
  return realRoot;
}

export function cleanupIsolatedRun(root, opts = {}) {
  if (typeof root !== "string" || root.length === 0) return false;
  try {
    const st = lstatIfExists(root);
    if (!st) return false;
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const realRoot = realpathSync(root);
    const realTmp = realpathSync(tmpdir());
    if (dirname(realRoot) !== realTmp || !basename(realRoot).startsWith("sfde-iso-")) return false;
    const ownerMarker = join(realRoot, ".sfde-isolated-owner");
    let markerSt;
    try {
      markerSt = lstatSync(ownerMarker);
    } catch {
      return false;
    }
    if (markerSt.isSymbolicLink() || !markerSt.isFile() || readFileSync(ownerMarker, "utf8") !== "sfde-iso-owned-v1\n") return false;
    if (opts.keep) return true;
    safeCleanDir(realTmp, basename(realRoot));
    return true;
  } catch {
    return false;
  }
}

function pathInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel));
}

function personalAuthDirs() {
  const names = [[".cod" + "ex"], [".qo" + "der-cn"]];
  return names.map(([name]) => {
    const abs = join(realUserHome, name);
    let real = abs;
    try {
      if (existsSync(abs)) real = realpathSync(abs);
    } catch {}
    return { abs: resolve(abs), real: resolve(real) };
  });
}

function touchesPersonalAuth(lexicalPath, realPath) {
  for (const dir of personalAuthDirs()) {
    if (pathInside(dir.abs, lexicalPath) || pathInside(dir.real, lexicalPath)) return true;
    if (pathInside(dir.abs, realPath) || pathInside(dir.real, realPath)) return true;
  }
  return false;
}

function walkAuthRootNoFollow(rootAbs, rootReal) {
  const files = [];
  const walk = (currAbs, currRel) => {
    for (const name of readdirSync(currAbs).sort()) {
      const abs = join(currAbs, name);
      const rel = currRel ? `${currRel}/${name}` : name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        return { ok: false, reason: "AUTHORIZED_AUTH_SOURCE_CHANGED" };
      }
      if (st.isSymbolicLink()) return { ok: false, reason: "AUTHORIZED_AUTH_SYMLINK_REJECTED" };
      if (!st.isDirectory() && !st.isFile()) return { ok: false, reason: "AUTHORIZED_AUTH_INCOMPLETE" };
      let real;
      try {
        real = realpathSync(abs);
      } catch {
        return { ok: false, reason: "AUTHORIZED_AUTH_SOURCE_CHANGED" };
      }
      const expectedReal = join(rootReal, ...rel.split("/"));
      if (real !== expectedReal) return { ok: false, reason: "AUTHORIZED_AUTH_REAL_PATH_MISMATCH" };
      if (touchesPersonalAuth(abs, real)) return { ok: false, reason: "PERSONAL_AUTH_PATH_REJECTED" };
      if (st.isDirectory()) {
        const sub = walk(abs, rel);
        if (!sub.ok) return sub;
      } else {
        files.push({ rel, abs, real });
      }
    }
    return { ok: true };
  };
  const res = walk(rootAbs, "");
  return res.ok ? { ok: true, files } : res;
}

function normalizeSystemAuthPath(raw) {
  let abs = resolve(raw);
  if (abs === "/var" || abs.startsWith("/var/")) abs = `/private${abs}`;
  else if (abs === "/tmp" || abs.startsWith("/tmp/")) abs = `/private${abs}`;
  else if (abs === "/etc" || abs.startsWith("/etc/")) abs = `/private${abs}`;
  return abs;
}

function hasSymlinkComponent(absPath) {
  const parts = absPath.split("/").filter(Boolean);
  let cur = "/";
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function inspectAuthSource(host, env = process.env) {
  if (env[AUTHORIZED_AUTH_FLAG] !== "1") return { available: false, reason: EXPLICIT_AUTH_REASON };
  const raw = host === "codex" ? env[AUTHORIZED_CODEX_AUTH_ENV] : env[AUTHORIZED_QODER_AUTH_ENV];
  if (typeof raw !== "string" || raw.trim().length === 0) return { available: false, reason: EXPLICIT_AUTH_REASON };
  const abs = normalizeSystemAuthPath(raw);
  if (hasSymlinkComponent(abs)) return { available: false, reason: "AUTHORIZED_AUTH_SYMLINK_REJECTED" };
  if (touchesPersonalAuth(abs, abs)) return { available: false, reason: "PERSONAL_AUTH_PATH_REJECTED" };
  if (!existsSync(abs)) return { available: false, reason: "AUTHORIZED_AUTH_INCOMPLETE" };
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    return { available: false, reason: "AUTHORIZED_AUTH_SOURCE_CHANGED" };
  }
  if (lst.isSymbolicLink()) return { available: false, reason: "AUTHORIZED_AUTH_SYMLINK_REJECTED" };
  let real;
  let parentReal;
  try {
    real = realpathSync(abs);
    parentReal = realpathSync(dirname(abs));
  } catch {
    return { available: false, reason: "AUTHORIZED_AUTH_SOURCE_CHANGED" };
  }
  if (touchesPersonalAuth(abs, real)) return { available: false, reason: "PERSONAL_AUTH_PATH_REJECTED" };
  if (host === "codex") {
    if (!lst.isFile()) return { available: false, reason: "AUTHORIZED_AUTH_INCOMPLETE" };
    if (real !== abs) return { available: false, reason: "AUTHORIZED_AUTH_SYMLINK_REJECTED" };
    return { available: true, reason: "AUTHORIZED_EXPLICIT_TEST_CREDENTIAL", kind: "codex", fileAbs: abs, fileReal: real };
  }
  if (!lst.isDirectory()) return { available: false, reason: "AUTHORIZED_AUTH_INCOMPLETE" };
  if (real !== abs) return { available: false, reason: "AUTHORIZED_AUTH_SYMLINK_REJECTED" };
  const authDir = join(abs, ".auth");
  let authLst = null;
  try {
    authLst = lstatSync(authDir);
  } catch {
    authLst = null;
  }
  if (!authLst) return { available: false, reason: "AUTHORIZED_AUTH_INCOMPLETE" };
  if (authLst.isSymbolicLink()) return { available: false, reason: "AUTHORIZED_AUTH_SYMLINK_REJECTED" };
  if (!authLst.isDirectory()) return { available: false, reason: "AUTHORIZED_AUTH_INCOMPLETE" };
  const walked = walkAuthRootNoFollow(abs, real);
  if (!walked.ok) return { available: false, reason: walked.reason };
  const authFiles = walked.files.filter((f) => f.rel.startsWith(".auth/"));
  if (authFiles.length === 0) return { available: false, reason: "AUTHORIZED_AUTH_INCOMPLETE" };
  return { available: true, reason: "AUTHORIZED_EXPLICIT_TEST_CREDENTIAL", kind: "qoder", rootAbs: abs, rootReal: real, files: walked.files };
}

function readRegularNoFollow(absPath, expectedReal, expectedKind = "file") {
  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) throw new Error("AUTHORIZED_AUTH_SYMLINK_REJECTED");
  const real = realpathSync(absPath);
  if (real !== expectedReal) throw new Error("AUTHORIZED_AUTH_SOURCE_CHANGED");
  if (expectedKind === "dir" ? !st.isDirectory() : !st.isFile()) throw new Error("AUTHORIZED_AUTH_INCOMPLETE");
  if (expectedKind === "dir") return null;
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(absPath, flags);
    if (!fstatSync(fd).isFile()) throw new Error("AUTHORIZED_AUTH_INCOMPLETE");
    return readFileSync(fd);
  } finally {
    if (typeof fd === "number") closeSync(fd);
  }
}

function safeWriteNewFile(rootAbs, destAbs, bytes, mode = 0o600) {
  if (lstatIfExists(destAbs)) throw new Error("ISOLATED_AUTH_DESTINATION_NOT_EMPTY");
  try {
    safeWriteFile(rootAbs, destAbs, bytes, { mode: "create-new", fileMode: mode });
  } catch (err) {
    throw new Error(`ISOLATED_DESTINATION_NOT_TRUSTED: ${err instanceof Error ? err.message : String(err)}`);
  }
  // fileMode already applied atomically on the new inode inside safeWriteFile
}

function ensureIsolatedChildDir(rootAbs, dirAbs) {
  assertRootIsIsolated(rootAbs);
  const rootReal = realpathSync(rootAbs);
  const targetAbs = resolve(dirAbs);
  const rel = relative(rootAbs, targetAbs);
  if (!rel || rel.startsWith("..") || /^[A-Za-z]:/.test(rel)) {
    if (rel !== "") throw new Error("ISOLATED_DESTINATION_NOT_TRUSTED");
  }
  try {
    const real = safeEnsureDir(rootReal, rel || ".", { dirMode: 0o755 });
    if (!pathInside(rootReal, real)) throw new Error("ISOLATED_DESTINATION_NOT_TRUSTED");
    return real;
  } catch (err) {
    if (err instanceof Error && err.message.includes("ISOLATED_")) throw err;
    throw new Error(`ISOLATED_DESTINATION_NOT_TRUSTED: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertRootIsIsolated(root) {
  const st = lstatIfExists(root);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error("ISOLATED_ROOT_NOT_TRUSTED");
  return realpathSync(root);
}

export function hostAuthAvailability(env = process.env) {
  const codexInfo = inspectAuthSource("codex", env);
  const qoderInfo = inspectAuthSource("qoder", env);
  const conditions = [
    `Set ${AUTHORIZED_AUTH_FLAG}=1 with a dedicated authorized test credential source; personal credentials are never reused implicitly.`,
    `Codex: provide an explicitly authorized isolated regular test credential file via ${AUTHORIZED_CODEX_AUTH_ENV}; symlinks and personal directories are rejected.`,
    `Qoder: provide an explicitly authorized isolated test auth root via ${AUTHORIZED_QODER_AUTH_ENV} containing non-empty real .auth directory (and optional regular .keychain-salt); symlinks/personal targets are rejected.`,
    "No personal credential copy/symlink, no host permission bypass, and no authorization expansion without user approval.",
  ];
  return {
    codex: {
      available: codexInfo.available,
      reason: codexInfo.reason,
      authorizationRequired: !codexInfo.available,
    },
    qoder: {
      available: qoderInfo.available,
      reason: qoderInfo.reason,
      authorizationRequired: !qoderInfo.available,
    },
    conditions,
  };
}

function metadataEntry(p) {
  try {
    const st = lstatSync(p);
    return { exists: true, type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other", size: st.size, mtimeMs: Math.round(st.mtimeMs), mode: st.mode & 0o777 };
  } catch {
    return { exists: false };
  }
}

function collectDirMetadata(dir) {
  const entries = [];
  const walk = (curr, relBase) => {
    let names;
    try {
      names = readdirSync(curr).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(curr, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      const rel = relBase ? `${relBase}/${name}` : name;
      entries.push({
        alias: rel,
        type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        mode: st.mode & 0o777,
      });
      if (st.isDirectory()) walk(full, rel);
    }
  };
  walk(dir, "");
  return entries;
}

/**
 * Returns metadata only for personal config files (no bytes, no absolute paths, no credential values).
 */
export function collectPersonalFileMetadata() {
  const codexDir = join(realUserHome, ".codex");
  const qoderDir = join(realUserHome, ".qoder-cn");
  const files = {
    codex_auth: metadataEntry(join(codexDir, "auth.json")),
    codex_config: metadataEntry(join(codexDir, "config.toml")),
    qoder_settings: metadataEntry(join(qoderDir, "settings.json")),
    qoder_salt: metadataEntry(join(qoderDir, ".keychain-salt")),
  };
  const qoderAuthDir = join(qoderDir, ".auth");
  const qoderAuthMeta = metadataEntry(qoderAuthDir);
  const qoderAuthEntries = qoderAuthMeta.exists && qoderAuthMeta.type === "dir" ? collectDirMetadata(qoderAuthDir) : [];
  return {
    homeAlias: "<HOME>",
    roots: {
      codex: { exists: existsSync(codexDir) },
      qoder: { exists: existsSync(qoderDir) },
    },
    files,
    qoderAuthDir: { ...qoderAuthMeta, entries: qoderAuthEntries },
  };
}

export function copyPackageClean(src, dest) {
  safeCopyTree(src, resolve(src), dirname(resolve(dest)), basename(resolve(dest)));
  return dest;
}

export function makeCorruptCandidate(cleanPkgDir, destDir, version = "0.1.1") {
  safeCopyTree(cleanPkgDir, resolve(cleanPkgDir), dirname(resolve(destDir)), basename(resolve(destDir)));
  for (const rel of [".codex-plugin/plugin.json", ".qoder-plugin/plugin.json"]) {
    if (lstatIfExists(join(destDir, rel))) {
      const m = JSON.parse(safeReadFile(destDir, rel).toString("utf8"));
      m.version = version;
      safeWriteFile(destDir, rel, `${JSON.stringify(m, null, 2)}\n`);
    }
  }
  const recPath = join(destDir, "release/release-record.json");
  const rec = JSON.parse(safeReadFile(destDir, "release/release-record.json").toString("utf8"));
  rec.productVersion = version;
  const hostRel = rec.hostManifest.path;
  const hostBytes = safeReadFile(destDir, hostRel);
  rec.hostManifest.sha256 = requireCrypto().createHash("sha256").update(hostBytes).digest("hex");
  safeWriteFile(destDir, "release/release-record.json", `${JSON.stringify(rec, null, 2)}\n`);
  safeWriteFile(destDir, "resources/examples/self-check/compare-expected.json", "{ corrupted upgrade candidate payload\n");
  return destDir;
}

import { createHash } from "node:crypto";
function requireCrypto() {
  return { createHash };
}

function makeDenyPaths() {
  const paths = [realpathSync(repoRoot)];
  const buildParent = join(repoRoot, "build");
  if (existsSync(buildParent)) paths.push(realpathSync(buildParent));
  return [...new Set(paths)];
}

export function setupCodexIsolated({ root, workspace, env: envOverride = process.env }) {
  assertRootIsIsolated(root);
  const home = join(root, "codex-home");
  const fakeUserHome = join(root, "home");
  const tmpDir = join(root, "tmp");
  ensureIsolatedChildDir(root, home);
  ensureIsolatedChildDir(root, fakeUserHome);
  ensureIsolatedChildDir(root, workspace);
  ensureIsolatedChildDir(root, tmpDir);
  const source = inspectAuthSource("codex", envOverride);
  let authReady = false;
  if (source.available) {
    const dest = join(home, "auth.json");
    if (lstatIfExists(dest)) throw new Error("ISOLATED_AUTH_DESTINATION_NOT_EMPTY");
    const lst = lstatSync(source.fileAbs);
    if (lst.isSymbolicLink() || !lst.isFile()) throw new Error("AUTHORIZED_AUTH_SYMLINK_REJECTED");
    const bytes = readRegularNoFollow(source.fileAbs, source.fileReal, "file");
    safeWriteNewFile(root, dest, bytes, 0o600);
    authReady = true;
  }
  const cfgPath = join(home, "config.toml");
  try {
    safeWriteFile(
      root,
      relative(root, cfgPath),
      [
        `model = "${CODEX_MODEL}"`,
        'model_reasoning_effort = "medium"',
        "",
        `[projects."${workspace}"]`,
        'trust_level = "trusted"',
        "",
      ].join("\n"),
      { createOnlyIfAbsent: true, fileMode: 0o644 },
    );
  } catch (err) {
    throw new Error(`ISOLATED_CONFIG_BOUNDARY_DENIED: ${err instanceof Error ? err.message : String(err)}`);
  }
  const env = cleanEnv({
    CODEX_HOME: home,
    HOME: fakeUserHome,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    PATH: safeHostPath(),
  });
  return {
    host: "codex",
    clientType: "codex-cli",
    clientVersion: getCodexVersion(),
    root,
    home,
    configPath: cfgPath,
    workspace,
    tmpDir,
    env,
    authReady,
    authSource: authReady ? "authorized_explicit_test_credential" : "none",
    authReason: source.available ? "AUTHORIZED_EXPLICIT_TEST_CREDENTIAL" : source.reason,
    homeIsolated: env.HOME === fakeUserHome,
    configIsolated: env.CODEX_HOME === home,
  };
}

export function getCodexVersion() {
  const r = spawnSync("codex", ["--version"], { encoding: "utf8", timeout: 10000 });
  return (r.stdout || "").trim();
}

export function getQoderVersions() {
  const r = spawnSync(process.execPath, [QODER_WORKER, "--version"], { encoding: "utf8", timeout: 10000 });
  const app = spawnSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print CFBundleShortVersionString", "/Applications/Qoder CN.app/Contents/Info.plist"],
    { encoding: "utf8", timeout: 10000 },
  );
  return {
    worker: (r.stdout || "").trim(),
    app: (app.stdout || "").trim(),
    clientType: "qoder-cn-cli-worker / Qoder CN Desktop",
  };
}

export function setupQoderIsolated({ root, workspace, env: envOverride = process.env }) {
  assertRootIsIsolated(root);
  const cfg = join(root, "qoder-config");
  const qauth = join(root, "qauth");
  const fakeUserHome = join(root, "home");
  const tmpDir = join(root, "tmp");
  ensureIsolatedChildDir(root, cfg);
  ensureIsolatedChildDir(root, qauth);
  ensureIsolatedChildDir(root, fakeUserHome);
  ensureIsolatedChildDir(root, workspace);
  ensureIsolatedChildDir(root, tmpDir);
  const source = inspectAuthSource("qoder", envOverride);
  let authReady = false;
  if (source.available) {
    const destAuth = join(qauth, ".auth");
    const destSalt = join(qauth, ".keychain-salt");
    if (lstatIfExists(destAuth) || lstatIfExists(destSalt)) throw new Error("ISOLATED_AUTH_DESTINATION_NOT_EMPTY");
    const rechecked = inspectAuthSource("qoder", envOverride);
    if (!rechecked.available) {
      // Source changed between validation and copy; fail closed without touching destination.
    } else {
      safeEnsureDir(qauth, ".auth", { dirMode: 0o700 });
      const authReal = realpathSync(destAuth);
      const qauthReal = realpathSync(qauth);
      if (authReal !== join(qauthReal, ".auth")) throw new Error("ISOLATED_DESTINATION_NOT_TRUSTED");
      chmodSync(destAuth, 0o700);
      for (const f of rechecked.files) {
        const bytes = readRegularNoFollow(f.abs, f.real, "file");
        const destRel = f.rel.split("/");
        const destFile = join(qauth, ...destRel);
        const destDir = dirname(destFile);
        const dirReal = safeEnsureDir(qauth, relative(qauth, destDir) || ".", { dirMode: 0o700 });
        if (!pathInside(qauthReal, dirReal)) throw new Error("ISOLATED_DESTINATION_NOT_TRUSTED");
        if (lstatIfExists(destFile)) throw new Error("ISOLATED_AUTH_DESTINATION_NOT_EMPTY");
        safeWriteNewFile(root, destFile, bytes, 0o600);
      }
      authReady = true;
    }
  }
  const settingsPath = join(cfg, "settings.json");
  try {
    safeWriteFile(root, relative(root, settingsPath), "{}\n", { createOnlyIfAbsent: true, fileMode: 0o644 });
  } catch (err) {
    throw new Error(`ISOLATED_CONFIG_BOUNDARY_DENIED: ${err instanceof Error ? err.message : String(err)}`);
  }
  const env = cleanEnv({
    HOME: fakeUserHome,
    QODER_SDK_AUTH_CONFIG_DIR: qauth,
    QODERCN_CONFIG_DIR: cfg,
    QODER_CONFIG_DIR: cfg,
    QODER_HOME: cfg,
    QODER_SDK_AUTH_PAYLOAD_FILE: join(qauth, "sdk-auth-payload-placeholder.json"),
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    PATH: safeHostPath(),
  });
  const versions = getQoderVersions();
  return {
    host: "qoder",
    clientType: versions.clientType,
    clientVersion: versions.worker,
    appVersion: versions.app,
    root,
    configDir: cfg,
    authDir: qauth,
    workspace,
    tmpDir,
    env,
    authReady,
    authSource: authReady ? "authorized_explicit_test_credential" : "none",
    authReason: authReady ? "AUTHORIZED_EXPLICIT_TEST_CREDENTIAL" : source.reason,
    homeIsolated: env.HOME === fakeUserHome,
    configIsolated: env.QODERCN_CONFIG_DIR === cfg && env.QODER_CONFIG_DIR === cfg,
  };
}

export function runIsolatedHostTask({ host, prefix = "task", env = process.env, workspaceName = "workspace", task, cleanupImpl = cleanupIsolatedRun }) {
  const root = createIsolatedRunRoot(prefix);
  let result = null;
  let error = null;
  let cleanupError = null;
  let rootCleaned = false;
  try {
    if (typeof task !== "function") throw new Error("ISOLATED_TASK_FUNCTION_REQUIRED");
    if (typeof workspaceName !== "string" || !/^[A-Za-z0-9._-]+$/.test(workspaceName) || workspaceName === "." || workspaceName === "..") {
      throw new Error("INVALID_WORKSPACE_NAME");
    }
    const workspace = join(root, workspaceName);
    safeEnsureDir(root, workspaceName);
    const ctx = host === "codex" ? setupCodexIsolated({ root, workspace, env }) : setupQoderIsolated({ root, workspace, env });
    result = task(ctx);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  try {
    rootCleaned = Boolean(cleanupImpl(root));
    if (!rootCleaned) cleanupError = "ISOLATED_CLEANUP_NOT_COMPLETED";
  } catch (err) {
    cleanupError = err instanceof Error ? err.message : String(err);
    rootCleaned = false;
  }
  const ok = !error && !cleanupError && rootCleaned;
  return {
    ok,
    error,
    result,
    rootCleaned,
    cleanupError,
    failureEvidence:
      error || cleanupError || !rootCleaned
        ? sanitizeEvidenceRecord({ host, error, cleanupError, rootCleaned, cleanupFailure: Boolean(cleanupError) })
        : null,
  };
}

export function codexCli(ctx, args, opts = {}) {
  return runCommand("codex", args, { cwd: ctx.workspace, env: ctx.env, ...opts });
}

export function qoderCli(ctx, args, opts = {}) {
  return runCommand(process.execPath, [QODER_WORKER, "--config-dir", ctx.configDir, ...args], {
    cwd: ctx.workspace,
    env: ctx.env,
    ...opts,
  });
}

export function codexInstall(ctx, marketplaceRoot, pluginName = "sfde-assistant@sfde-local") {
  const addMkt = codexCli(ctx, ["plugin", "marketplace", "add", marketplaceRoot, "--json"]);
  const addPlugin = codexCli(ctx, ["plugin", "add", pluginName, "--json"]);
  const list = codexCli(ctx, ["plugin", "list", "-m", "sfde-local", "--json"]);
  return { addMkt, addPlugin, list };
}

export function codexUninstall(ctx, pluginName = "sfde-assistant@sfde-local") {
  const remove = codexCli(ctx, ["plugin", "remove", pluginName, "--json"]);
  const list = codexCli(ctx, ["plugin", "list", "-m", "sfde-local", "--json"]);
  return { remove, list };
}

export function codexSetEnabled(ctx, enabled) {
  const root = resolve(ctx.root ?? dirname(dirname(ctx.configPath)));
  const cfg = safeReadFile(root, ctx.configPath).toString("utf8");
  const re = /(\[plugins\."sfde-assistant@sfde-local"\]\s*\n\s*enabled\s*=\s*)(true|false)/;
  let next;
  if (re.test(cfg)) next = cfg.replace(re, `$1${enabled}`);
  else next = `${cfg}\n[plugins."sfde-assistant@sfde-local"]\nenabled = ${enabled}\n`;
  safeWriteFile(root, ctx.configPath, next);
}

export function qoderInstall(ctx, pluginDir, opts = {}) {
  const validate = qoderCli(ctx, ["plugins", "validate", pluginDir, "--json"]);
  const install = qoderCli(ctx, ["plugins", "install", pluginDir, "--json"]);
  const list = qoderCli(ctx, ["plugins", "list", "--json"]);
  void opts;
  return { validate, install, list };
}

export function qoderUninstall(ctx, pluginId = "sfde-assistant@local") {
  const uninstall = qoderCli(ctx, ["plugins", "uninstall", pluginId, "--json"]);
  const list = qoderCli(ctx, ["plugins", "list", "--json"]);
  return { uninstall, list };
}

export function qoderSetEnabled(ctx, enabled) {
  const action = enabled ? "enable" : "disable";
  const res = qoderCli(ctx, ["plugins", action, "sfde-assistant@local"]);
  const list = qoderCli(ctx, ["plugins", "list", "--json"]);
  return { res, list };
}

function emptyTranscript() {
  return {
    events: [],
    commands: [],
    messages: [],
    errors: [],
    failed: null,
    skills: [],
    texts: [],
    toolCalls: [],
    toolResults: [],
    finalText: "",
  };
}

function skippedAgentResult(host, reason = EXPLICIT_AUTH_REASON) {
  return {
    host,
    skipped: true,
    status: "NOT_PROVED",
    reason,
    exitCode: null,
    stdout: "",
    stderr: "",
    transcript: emptyTranscript(),
    sourceHiddenVerified: false,
  };
}

export function runCodexAgent(ctx, prompt, opts = {}) {
  if (!ctx || ctx.authReady !== true) return skippedAgentResult("codex");
  const profile = createAgentSandboxProfile({ root: ctx.root, workspace: ctx.workspace });
  const probe = probeAgentSandbox(ctx, profile);
  if (!probe.verified) {
    const res = skippedAgentResult("codex", "SOURCE_HIDING_UNVERIFIED");
    res.probe = probe;
    return res;
  }
  const args = ["exec", "--json", "--skip-git-repo-check", "--sandbox", opts.sandbox ?? "read-only", prompt];
  const res = codexCli(ctx, args, {
    sandboxProfile: profile,
    timeout: opts.timeout ?? 240000,
    cwd: opts.cwd ?? ctx.workspace,
  });
  const transcript = parseCodexTranscript(res.stdout ?? "");
  return {
    host: "codex",
    skipped: false,
    status: res.status === 0 ? "OBSERVED" : "FAILED",
    exitCode: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    transcript,
    sourceHiddenVerified: probe.verified,
    sandboxProbe: probe,
  };
}

export function runQoderAgent(ctx, prompt, opts = {}) {
  if (!ctx || ctx.authReady !== true) return skippedAgentResult("qoder");
  const profile = createAgentSandboxProfile({ root: ctx.root, workspace: ctx.workspace });
  const probe = probeAgentSandbox(ctx, profile);
  if (!probe.verified) {
    const res = skippedAgentResult("qoder", "SOURCE_HIDING_UNVERIFIED");
    res.probe = probe;
    return res;
  }
  const model = opts.model ?? QODER_MODEL;
  const args = ["-m", model, "-p", "--no-session-persistence", "-o", "stream-json", prompt];
  const res = qoderCli(ctx, args, {
    sandboxProfile: profile,
    timeout: opts.timeout ?? 240000,
    cwd: opts.cwd ?? ctx.workspace,
  });
  const transcript = parseQoderTranscript(res.stdout ?? "");
  return {
    host: "qoder",
    skipped: false,
    status: res.status === 0 ? "OBSERVED" : "FAILED",
    exitCode: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    transcript,
    sourceHiddenVerified: probe.verified,
    sandboxProbe: probe,
  };
}

export function parseCodexTranscript(stdout) {
  const events = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      events.push({ type: "unparsed", raw: line });
    }
  }
  const commands = [];
  const messages = [];
  const errors = [];
  let failed = false;
  for (const ev of events) {
    if (ev.type === "item.completed" && ev.item?.type === "command_execution") {
      commands.push({
        command: ev.item.command,
        output: ev.item.aggregated_output ?? "",
        exitCode: ev.item.exit_code ?? null,
      });
    } else if (ev.type === "item.completed" && ev.item?.type === "agent_message") {
      messages.push({ text: ev.item.text ?? "", phase: ev.item.phase ?? null });
    } else if (ev.type === "error") {
      errors.push(ev.message ?? "error");
    } else if (ev.type === "turn.failed") {
      failed = true;
      errors.push(ev.error?.message ?? "turn.failed");
    }
  }
  return {
    events,
    commands,
    messages,
    errors,
    failed,
    finalText:
      messages
        .filter((m) => m.phase === "final_answer")
        .map((m) => m.text)
        .join("\n") ||
      messages.map((m) => m.text).slice(-1)[0] ||
      "",
  };
}

export function parseQoderTranscript(stdout) {
  const events = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      events.push({ type: "unparsed", raw: line });
    }
  }
  const init = events.find((e) => e.type === "system" && e.subtype === "init") ?? null;
  const toolCalls = [];
  const toolResults = [];
  const texts = [];
  let result = null;
  for (const ev of events) {
    if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block.type === "tool_use") {
          toolCalls.push({ id: block.id, name: block.name, input: block.input });
        } else if (block.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
        }
      }
    } else if (ev.type === "user" && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block.type === "tool_result") {
          toolResults.push({
            toolUseId: block.tool_use_id,
            content: block.content,
            isError: block.is_error === true,
            stdout: block.tool_use_result?.stdout ?? (typeof block.content === "string" ? block.content : ""),
            stderr: block.tool_use_result?.stderr ?? "",
            exitCode: block.tool_use_result?.exitCode ?? null,
          });
        }
      }
    } else if (ev.type === "result") {
      result = ev;
    }
  }
  const commands = toolCalls
    .filter((c) => c.name === "Bash")
    .map((c) => {
      const res = toolResults.find((r) => r.toolUseId === c.id);
      return {
        command: c.input?.command ?? "",
        output: res?.stdout ?? res?.content ?? "",
        exitCode: res?.exitCode ?? null,
      };
    });
  return {
    events,
    init,
    skills: init?.skills ?? [],
    slashCommands: init?.slash_commands ?? [],
    model: init?.model ?? null,
    toolCalls,
    toolResults,
    commands,
    texts,
    finalText: result?.result ?? texts.slice(-1)[0] ?? "",
    result,
    failed: !result || result.is_error === true,
    errors: result?.is_error ? [String(result.result ?? "result error")] : [],
  };
}

export function pluginToolCommands(transcript) {
  return (transcript.commands ?? []).filter((c) => /tools\/sfde\.mjs|tools\/reference-cli\.mjs|\.mjs.*plugin doctor/.test(c.command));
}

export function sanitizeEvidenceRecord(value, opts = {}) {
  return sanitizeEvidenceValue(value, { home: realUserHome, repoRoot, ...opts });
}
