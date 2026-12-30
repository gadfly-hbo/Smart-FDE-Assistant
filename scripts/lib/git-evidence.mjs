import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sanitizeEvidenceText, sanitizeEvidenceValue, scanForSensitiveData } from "./sanitize.mjs";
import { lstatIfExists, safeEnsureDir, safeReadFile, safeRemoveFile, safeWriteFile } from "./safe-fs.mjs";

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel));
}

function safeRelative(p) {
  if (typeof p !== "string" || p.length === 0 || p.includes("\0") || p.includes("\\")) return null;
  if (isAbsolute(p) || p.split("/").includes("..")) return null;
  const norm = p.replace(/^\.\//, "");
  return norm.length > 0 && !norm.startsWith("/") ? norm : null;
}

function ensureSafeChild(dirAbs, rel) {
  const parts = rel.split("/").filter(Boolean);
  const parentRel = parts.slice(0, -1).join("/") || ".";
  safeEnsureDir(dirAbs, parentRel);
}

function sanitizeByFormat(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      return `${JSON.stringify(sanitizeEvidenceValue(parsed), null, 2)}\n`;
    } catch {}
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length > 1 && lines.every((l) => l.trim().startsWith("{") || l.trim().startsWith("["))) {
    try {
      const parsed = lines.map((l) => JSON.parse(l));
      return `${parsed.map((v) => JSON.stringify(sanitizeEvidenceValue(v))).join("\n")}\n`;
    } catch {}
  }
  return sanitizeEvidenceText(text);
}

/**
 * Builds a Git-candidate manifest: raw/restricted files are excluded and left untouched;
 * non-restricted candidate files with sensitive content are represented by sanitized copies;
 * clean files are listed directly. Never commits or modifies raw evidence.
 */
export function buildGitCandidateManifest(opts) {
  const repoRoot = resolve(opts.repoRoot);
  const rootReal = existsSync(repoRoot) ? realpathSync(repoRoot) : repoRoot;
  const outputDirRel = safeRelative(opts.outputDir ?? "evals/runs/r2-a-fix/git-candidate");
  if (!outputDirRel) throw new Error("OUTPUT_BOUNDARY_DENIED: invalid outputDir");
  const outputAbs = join(repoRoot, ...outputDirRel.split("/"));
  if (!inside(repoRoot, outputAbs)) throw new Error("OUTPUT_BOUNDARY_DENIED: outputDir outside repo");
  safeEnsureDir(repoRoot, outputDirRel);
  const outputReal = realpathSync(outputAbs);
  if (!inside(rootReal, outputReal)) throw new Error("OUTPUT_BOUNDARY_DENIED: git candidate output realpath outside repo");

  const restrictedPrefixes = (opts.restrictedPathPrefixes ?? []).map((p) => String(p).replace(/\/+$/, ""));
  const candidatePaths = (opts.candidatePaths ?? []).map((p) => safeRelative(p)).filter(Boolean);
  const included = [];
  const excluded = [];
  const checks = {
    clean: true,
    rawRestrictedUnmodified: true,
    sanitizationIssues: [],
    counts: { total: candidatePaths.length, included: 0, sanitized: 0, excluded: 0 },
  };
  const rawHashes = new Map();

  for (const path of candidatePaths) {
    const abs = join(repoRoot, ...path.split("/"));
    if (!inside(repoRoot, abs)) {
      excluded.push({ path, reason: "path_outside_repo" });
      checks.clean = false;
      continue;
    }
    if (!lstatIfExists(abs)) {
      excluded.push({ path, reason: "file_missing" });
      checks.clean = false;
      continue;
    }
    let raw;
    try {
      raw = safeReadFile(repoRoot, path);
    } catch {
      excluded.push({ path, reason: "not_regular_file_or_symlink" });
      checks.clean = false;
      continue;
    }
    const rawHash = sha256(raw);
    rawHashes.set(path, rawHash);
    const restricted = restrictedPrefixes.some((prefix) => prefix.length > 0 && (path === prefix || path.startsWith(`${prefix}/`)));
    if (restricted) {
      excluded.push({ path, reason: "raw_or_restricted_evidence", inGit: false, preservedAtSource: true });
      continue;
    }
    const text = raw.toString("utf8");
    const rawFindings = scanForSensitiveData(text, opts);
    const sanitizedText = sanitizeByFormat(text);
    if (rawFindings.length === 0 && sanitizedText === text) {
      included.push({ path, gitPath: path, sanitized: false, sha256: rawHash, sourceSha256: rawHash });
      continue;
    }
    const sanitizedFindings = scanForSensitiveData(sanitizedText, opts);
    if (sanitizedFindings.length > 0) {
      checks.clean = false;
      checks.sanitizationIssues.push({ path, findings: sanitizedFindings.map((f) => f.kind) });
      excluded.push({ path, reason: "sanitization_incomplete", inGit: false, preservedAtSource: true });
      continue;
    }
    const safeRel = join("sanitized", ...path.split("/"));
    ensureSafeChild(outputAbs, safeRel);
    safeWriteFile(outputAbs, safeRel, sanitizedText);
    const gitPath = `${outputDirRel}/${safeRel.split(/[\\/]/).join("/")}`;
    included.push({
      path,
      gitPath,
      sanitized: true,
      sourceSha256: rawHash,
      sanitizedSha256: sha256(sanitizedText),
    });
  }
  for (const [path, hash] of rawHashes.entries()) {
    const abs = join(repoRoot, ...path.split("/"));
    if (!lstatIfExists(abs) || sha256(safeReadFile(repoRoot, path)) !== hash) checks.rawRestrictedUnmodified = false;
  }
  checks.counts.included = included.length;
  checks.counts.sanitized = included.filter((i) => i.sanitized).length;
  checks.counts.excluded = excluded.length;
  if (!checks.rawRestrictedUnmodified) checks.clean = false;
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    policy: "raw/restricted evidence excluded and preserved; sanitized copies only enter Git candidate; no actual commit performed",
    excluded,
    included,
    checks,
  };
  // Prune stale files only inside generator-owned sanitized/ subtree that are not listed in the new manifest.
  const sanitizedRootAbs = join(outputAbs, "sanitized");
  const listedRelInsideSan = new Set(
    included.filter((i) => i.sanitized && typeof i.gitPath === "string" && i.gitPath.startsWith(`${outputDirRel}/sanitized/`))
      .map((i) => i.gitPath.slice(outputDirRel.length + 1)),
  );
  if (lstatIfExists(sanitizedRootAbs)) {
    const pruneWalk = (dirAbs) => {
      for (const name of readdirSync(dirAbs).sort()) {
        const p = join(dirAbs, name);
        const st = lstatSync(p);
        if (st.isSymbolicLink() || st.isFile()) {
          const relInOut = relative(outputAbs, p).split("\\").join("/");
          if (!listedRelInsideSan.has(relInOut)) safeRemoveFile(outputAbs, relative(outputAbs, p));
        } else if (st.isDirectory()) {
          pruneWalk(p);
        }
      }
      if (dirAbs !== sanitizedRootAbs && readdirSync(dirAbs).length === 0) rmdirSync(dirAbs);
    };
    pruneWalk(sanitizedRootAbs);
  }
  const manifestPath = join(outputAbs, "manifest.json");
  ensureSafeChild(outputAbs, "manifest.json");
  safeWriteFile(outputAbs, "manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...manifest, outputDir: outputDirRel, manifestPath: `${outputDirRel}/manifest.json` };
}
