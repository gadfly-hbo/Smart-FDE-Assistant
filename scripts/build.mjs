import { spawnSync } from "node:child_process";
import { safeEnsureDir, safeWriteFile } from "./lib/safe-fs.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import {
  copyDir,
  ensureCleanDir,
  listFiles,
  readJson,
  sha256File,
  sha256Hex,
  toPosix,
  writeJson,
} from "./lib/fsutil.mjs";
import { buildReferences } from "./lib/references-build.mjs";
import {
  allowedTargetsForProfile,
  allowlistDigest,
  assertSafeOutputDir,
  copyAllowedFile,
  loadAllowlist,
  readAllowedSource,
  validateDistOutputs,
  validateSourceAllowlist,
} from "./lib/allowlist.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
export const PRODUCT_VERSION = "0.1.0";

const SOURCE_INPUT_DIRS = [
  "tools/src",
  "schemas",
  "references",
  "skills",
  "resources",
  "adapters",
];
const SOURCE_INPUT_FILES = [
  "package.json",
  "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md",
  "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md",
  // build/packaging/check chain changes affect release identity; eval/summarize scripts do not ship.
  "scripts/build.mjs",
  "scripts/build-references.mjs",
  "scripts/pack-minimal.mjs",
  "scripts/check-package.mjs",
  "scripts/lib/references-build.mjs",
  "scripts/lib/fsutil.mjs",
  "scripts/lib/safe-fs.mjs",
  "scripts/lib/allowlist.mjs",
  "distribution/allowlist.json",
];

export function computeCandidateDigest(root = repoRoot) {
  const files = [];
  for (const dir of SOURCE_INPUT_DIRS) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const f of listFiles(abs)) files.push(`${dir}/${f}`);
  }
  for (const f of SOURCE_INPUT_FILES) {
    if (existsSync(join(root, f))) files.push(f);
  }
  const unique = [...new Set(files)].sort();
  const hash = sha256Hex(
    unique.map((rel) => `${rel}\0${sha256Hex(readFileSync(join(root, rel)))}\n`).join(""),
  );
  return { digest: hash, fileCount: unique.length };
}

export function gitHeadSha(root = repoRoot) {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (res.status === 0 && res.stdout.trim().length > 0) return res.stdout.trim();
  return "no-git-head";
}

export function computeSourceRevision(root = repoRoot) {
  const base = gitHeadSha(root);
  const { digest, fileCount } = computeCandidateDigest(root);
  return {
    baselineSha: base,
    candidateDigest: digest,
    sourceRevision: `${base}+candidate.${digest.slice(0, 16)}`,
    fileCount,
  };
}

const ENTRY_OUTPUTS = {
  "sfde.ts": "sfde.mjs",
  "references/cli.ts": "reference-cli.mjs",
  "references/skills-cli.ts": "skills-check.mjs",
  "mcp-control.ts": "mcp-control.mjs",
};

function outputRelForSource(srcRel) {
  if (ENTRY_OUTPUTS[srcRel]) return ENTRY_OUTPUTS[srcRel];
  return `lib/${srcRel.replace(/\.ts$/, ".mjs")}`;
}

export function compileTools(srcRoot, outRoot, explicitFiles = null, readSource = null) {
  const srcFiles = (explicitFiles ?? listFiles(srcRoot).filter((f) => f.endsWith(".ts"))).slice().sort();
  const compiled = new Map();
  for (const srcRel of srcFiles) {
    const bytes = readSource ? readSource(srcRel) : readFileSync(join(srcRoot, srcRel));
    let code = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes);
    const outRel = outputRelForSource(srcRel);
    code = code.replace(
      /(\bfrom\s*["']|\bimport\s*\(\s*["']|\bimport\s+["'])(\.{1,2}\/[^"']+)\.ts(["'])/g,
      (full, prefix, spec, quote) => {
        const targetSrcRel = toPosix(relative(srcRoot, resolve(srcRoot, dirname(srcRel), spec)));
        const targetOutRel = outputRelForSource(`${targetSrcRel}.ts`);
        let rel = toPosix(relative(dirname(outRel), targetOutRel));
        if (!rel.startsWith(".")) rel = `./${rel}`;
        return `${prefix}${rel}${quote}`;
      },
    );
    let js;
    try {
      js = stripTypeScriptTypes(code, { mode: "strip", sourceUrl: outRel });
    } catch (err) {
      throw new Error(`TypeScript strip failed for ${srcRel}: ${err.message}`);
    }
    compiled.set(outRel, js);
  }
  safeEnsureDir(outRoot, ".");
  for (const [outRel, js] of compiled) {
    safeWriteFile(outRoot, outRel, js.endsWith("\n") ? js : `${js}\n`);
  }
  return [...compiled.keys()].sort();
}

function purposeForFile(path) {
  if (path.startsWith("skills/sfde-dev-test/")) return { purpose: "dev-test-carrier", spec: "SFDE-01" };
  if (path.startsWith("skills/")) return { purpose: "skill", spec: "SFDE-01" };
  if (path.startsWith("references/sources/")) return { purpose: "authoritative-reference", spec: "SFDE-02" };
  if (path.startsWith("references/fragments/")) return { purpose: "derived-reference-fragment", spec: "SFDE-02" };
  if (path.startsWith("references/navigation/")) return { purpose: "topic-index", spec: "SFDE-02" };
  if (path.startsWith("references/skills/")) return { purpose: "skill-authoring-spec", spec: "SFDE-02" };
  if (path.startsWith("references/")) return { purpose: "professional-reference", spec: "SFDE-02" };
  if (path.startsWith("schemas/")) return { purpose: "machine-schema", spec: "SFDE-01" };
  if (path.startsWith("resources/")) return { purpose: "public-self-check-example", spec: "SFDE-03" };
  if (path.startsWith("adapters/")) return { purpose: "host-adapter-notes", spec: "SFDE-01" };
  if (path.startsWith("tools/verify/")) return { purpose: "verify-tool", spec: "SFDE-03" };
  if (path.startsWith("tools/references/")) return { purpose: "reference-tool", spec: "SFDE-02" };
  if (path.startsWith("tools/")) return { purpose: "cli-tool", spec: "SFDE-01" };
  if (path === "release/capabilities.json") return { purpose: "capability-declaration", spec: "SFDE-01" };
  return { purpose: "shared-content", spec: "SFDE-01" };
}

export async function build(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const distDir = options.distDir ?? join(root, "dist");
  const profile = options.profile ?? "minimal";
  const allowlist = loadAllowlist(root);
  const sourceValidation = validateSourceAllowlist(root, allowlist, { profile });
  if (!sourceValidation.ok) {
    throw new Error(
      `ALLOWLIST_VALIDATION_FAILED: ${sourceValidation.errors.map((e) => `${e.code}:${e.scope}:${e.message}`).join("; ")}`,
    );
  }
  const outCheck = assertSafeOutputDir(root, distDir);
  if (!outCheck.ok) throw new Error(outCheck.error);
  ensureCleanDir(distDir, { root });
  const toolsOut = join(distDir, "tools");
  safeEnsureDir(distDir, "tools");
  safeWriteFile(
    distDir,
    "package.json",
    `${JSON.stringify(
      {
        name: "smart-fde-assistant",
        version: PRODUCT_VERSION,
        private: true,
        type: "module",
        engines: { node: ">=24.21.0" },
      },
      null,
      2,
    )}\n`,
  );
  const compiledSources = sourceValidation.targetEntries
    .filter((e) => e.kind === "compiled-typescript" && typeof e.source === "string" && e.source.startsWith("tools/src/"))
    .map((e) => e.source.slice("tools/src/".length));
  const compiled = compileTools(
    join(root, "tools", "src"),
    toolsOut,
    compiledSources,
    (srcRel) => readAllowedSource(root, `tools/src/${srcRel}`),
  );

  // References are generated only from allowlist-validated inputs.
  const outRefs = join(distDir, "references");
  const refsBuild = buildReferences({ repoRoot: root, outDir: outRefs, allowlist });
  // Copy allowlisted static/compiled payload entries explicitly; never whole directories.
  for (const entry of sourceValidation.targetEntries) {
    if (entry.outputKind === "generated") continue;
    if (entry.target.startsWith("references/")) continue; // produced by buildReferences from allowlisted inputs
    if (entry.kind === "compiled-typescript") continue; // produced by compileTools
    copyAllowedFile(root, entry.source, distDir, entry.target);
  }

  const revision = computeSourceRevision(root);
  // capabilities from compiled registry
  const opsMod = await import(pathToFileURL(join(toolsOut, "lib", "operations", "c04-ops.mjs")).href);
  const registry = opsMod.createDefaultRegistry(distDir);
  writeJson(join(distDir, "release", "capabilities.json"), registry.capabilities(), { root: distDir });

  // Independent allowlist check BEFORE manifest creation: every output must be declared and present.
  const preValidation = validateDistOutputs(distDir, allowlist, profile, { allowMissing: ["release/shared-manifest.json"] });
  if (!preValidation.ok) {
    throw new Error(
      `ALLOWLIST_OUTPUT_MISMATCH: ${preValidation.errors.map((e) => `${e.code}:${e.scope}:${e.message}`).join("; ")}`,
    );
  }
  const sharedTargets = allowedTargetsForProfile(allowlist, profile).filter((t) => t !== "release/shared-manifest.json");
  const metaByTarget = new Map(sourceValidation.targetEntries.map((e) => [e.target, e]));
  const manifestFiles = sharedTargets.map((rel) => {
    const entry = metaByTarget.get(rel);
    const { purpose, spec } = entry ? { purpose: entry.purpose ?? "shared-content", spec: entry.spec ?? "SFDE-01" } : purposeForFile(rel);
    return {
      path: rel,
      purpose,
      spec,
      version: PRODUCT_VERSION,
      sha256: sha256File(join(distDir, rel)),
      size: readFileSync(join(distDir, rel)).length,
    };
  });
  const sharedContentDigest = sha256Hex(
    manifestFiles
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => `${f.path}\0${f.sha256}\n`)
      .join(""),
  );
  const sharedManifest = {
    schemaVersion: 1,
    productVersion: PRODUCT_VERSION,
    sourceRevision: revision.sourceRevision,
    contractVersion: 1,
    sharedContentDigest,
    files: manifestFiles,
  };
  writeJson(join(distDir, "release", "shared-manifest.json"), sharedManifest, { root: distDir });
  const postValidation = validateDistOutputs(distDir, allowlist, profile);
  if (!postValidation.ok) {
    throw new Error(
      `ALLOWLIST_OUTPUT_MISMATCH: ${postValidation.errors.map((e) => `${e.code}:${e.scope}:${e.message}`).join("; ")}`,
    );
  }

  const buildRecord = {
    builtAt: new Date().toISOString(),
    productVersion: PRODUCT_VERSION,
    baselineSha: revision.baselineSha,
    candidateDigest: revision.candidateDigest,
    sourceRevision: revision.sourceRevision,
    compiledToolFiles: compiled.length,
    profile,
    allowlistDigest: allowlistDigest(allowlist),
    allowlistVersion: allowlist.schemaVersion,
    references: refsBuild.record,
    sharedContentDigest,
    sharedFileCount: manifestFiles.length,
  };
  writeJson(join(root, "build", "build-record.json"), buildRecord, { root });
  if (options.referencesRecordPath) writeJson(options.referencesRecordPath, refsBuild.record, { root });
  return { buildRecord, sharedManifest, refsBuild, distDir };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  build()
    .then((res) => {
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          sourceRevision: res.buildRecord.sourceRevision,
          productVersion: res.buildRecord.productVersion,
          sharedContentDigest: res.buildRecord.sharedContentDigest,
          sharedFiles: res.buildRecord.sharedFileCount,
          topics: res.buildRecord.references.topicsCount,
          fragments: res.buildRecord.references.fragmentsCount,
        })}\n`,
      );
    })
    .catch((err) => {
      process.stderr.write(`build failed: ${err.stack || err.message}\n`);
      process.exit(1);
    });
}
