import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { buildGitCandidateManifest } from "./lib/git-evidence.mjs";
import { readCandidateIdentity, CANDIDATE_IDENTITY_REL, repoRoot } from "./lib/candidate.mjs";
import { scanForSensitiveData } from "./lib/sanitize.mjs";
import { safeWriteFile } from "./lib/safe-fs.mjs";

function walkFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  const st = lstatSync(dir);
  if (!st.isDirectory()) {
    acc.push(relative(repoRoot, dir).split("\\").join("/"));
    return acc;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.name === ".DS_Store" || entry.name === ".git") continue;
    if (entry.isDirectory()) walkFiles(full, acc);
    else if (entry.isFile()) acc.push(relative(repoRoot, full).split("\\").join("/"));
  }
  return acc;
}

function gitUntrackedAndModified() {
  const res = spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
  const files = [];
  if (res.status !== 0) return files;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const pathPart = line.slice(3).trim();
    if (!pathPart) continue;
    const abs = join(repoRoot, pathPart);
    if (!existsSync(abs)) continue;
    const rels = walkFiles(abs);
    if (rels.length > 0) files.push(...rels);
    else files.push(pathPart.split("\\").join("/"));
  }
  return [...new Set(files)].sort();
}

const R2A_SUMMARY_FILES = [
  "candidate-identity.json", "evidence-summary.json", "evidence-summary.md",
  "regression-l1.json", "regression-l1-result.json", "regression-behavior.json", "regression-behavior-result.json",
  "l1-critical-evidence.json", "tests/tests.tap", "tests/test-run.json",
  "red/red-before-fix.sanitized.tap", "交付回执.md",
];

function collectEvidenceCandidates() {
  const explicit = [
    "evals/runs/r1/交付回执.md",
    "evals/runs/r1/review/sdd-tdd-review-round1-fail.md",
    "evals/runs/r1/review/sdd-tdd-recheck.md",
    "evals/runs/r1/candidate-identity.json",
    "evals/runs/r1/evidence-summary.json",
    ...R2A_SUMMARY_FILES.map((f) => `evals/runs/r2-a/${f}`),
  ];
  for (const f of walkFiles(join(repoRoot, "evals/runs/r2-a/review"))) explicit.push(f);
  for (const f of walkFiles(join(repoRoot, "evals/runs/r2-a-fix/review"))) explicit.push(f);
  for (const rel of [
    "candidate-identity.json", "evidence-summary.json", "evidence-summary.md",
    "regression-l1.json", "regression-l1-result.json", "regression-behavior.json", "regression-behavior-result.json",
    "l1-critical-evidence.json", "tests/tests.tap", "tests/test-run.json",
    "red/red-before-fix.sanitized.tap", "baseline/baseline-snapshot.json", "baseline/previous-candidate-identity.json",
    "baseline/rule-mapping.md", "交付回执.md",
  ]) {
    explicit.push(`evals/runs/r2-a-fix/${rel}`);
  }
  for (const baseRel of ["evals/runs/r2-a", "evals/runs/r2-a-fix"]) {
    for (const sub of ["package-checks", "lifecycle", "batch", "behavior", "stream"]) {
      for (const f of walkFiles(join(repoRoot, baseRel, sub))) {
        if (
          sub === "package-checks" ||
          f.endsWith("measurements.json") ||
          f.endsWith("lifecycle-evidence.json") ||
          f.endsWith("batch1-summary.json") ||
          f.endsWith("sfde02-t02-evidence.json") ||
          /\/(codex|qoder)-(normal|counterexample)\.json$/.test(f)
        ) {
          explicit.push(f);
        }
      }
    }
  }
  return [...new Set(explicit)].filter((p) => existsSync(join(repoRoot, p))).sort();
}

const identity = readCandidateIdentity(repoRoot);
const allChanged = gitUntrackedAndModified();
const rawExcludedPrefixes = [
  "evals/runs/b01",
  "evals/runs/r1/lifecycle", "evals/runs/r1/batch", "evals/runs/r1/behavior", "evals/runs/r1/stream", "evals/runs/r1/tests", "evals/runs/r1/evidence-records", "evals/runs/r1/history",
  "evals/runs/r2-a/lifecycle", "evals/runs/r2-a/batch", "evals/runs/r2-a/behavior", "evals/runs/r2-a/stream", "evals/runs/r2-a/tests/history", "evals/runs/r2-a/red/red-before-fix.tap", "evals/runs/r2-a/history",
  "evals/runs/r2-a-fix/lifecycle", "evals/runs/r2-a-fix/batch", "evals/runs/r2-a-fix/behavior", "evals/runs/r2-a-fix/stream",
  "evals/runs/r2-a-fix/tests/history", "evals/runs/r2-a-fix/evidence-records", "evals/runs/r2-a-fix/history",
  "evals/runs/r2-a-fix/red/red-before-fix.tap",
  "build", "dist",
];
const isRawExcluded = (p) =>
  p.startsWith("build/") || p.startsWith("dist/") ||
  rawExcludedPrefixes.some((pref) => p === pref || p.startsWith(`${pref}/`));
const sourceCandidates = allChanged.filter((p) => !p.startsWith("evals/runs/") && !isRawExcluded(p));
const sourcePersonalPathFindings = [];
const syntheticTestFixturePaths = [];
for (const p of sourceCandidates) {
  if (!/\.(ts|tsx|js|mjs|json|md|txt|yml|yaml|toml)$/i.test(p)) continue;
  try {
    const text = readFileSync(join(repoRoot, p), "utf8");
    for (const f of scanForSensitiveData(`{"personal_path_scan":"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').slice(0, 50000)}"}`)) {
      if (f.kind !== "personal_absolute_path") continue;
      if (p.startsWith("tests/")) syntheticTestFixturePaths.push(p);
      else sourcePersonalPathFindings.push({ path: p, kind: f.kind });
    }
  } catch {}
}
const evidenceCandidates = collectEvidenceCandidates();
const restrictedPrefixes = [
  "evals/runs/b01",
  "evals/runs/r1/lifecycle", "evals/runs/r1/batch", "evals/runs/r1/behavior", "evals/runs/r1/stream", "evals/runs/r1/tests", "evals/runs/r1/evidence-records", "evals/runs/r1/history",
  "evals/runs/r2-a/tests/history", "evals/runs/r2-a/red/red-before-fix.tap", "evals/runs/r2-a/history",
  "evals/runs/r2-a-fix/tests/history", "evals/runs/r2-a-fix/evidence-records", "evals/runs/r2-a-fix/history", "evals/runs/r2-a-fix/red/red-before-fix.tap",
  "evals/runs/r2-a-fix/review", "evals/runs/r2-a-fix/history",
];
const manifest = buildGitCandidateManifest({
  repoRoot,
  candidatePaths: evidenceCandidates,
  restrictedPathPrefixes: restrictedPrefixes,
  outputDir: "evals/runs/r2-a-fix/git-candidate",
  home: process.env.HOME,
});
const extended = {
  ...manifest,
  task: "SFDE-B01-R2-A-FIX",
  candidate: {
    sourceRevision: identity.sourceRevision,
    packageDigest: identity.packageDigest,
    identityDigest: identity.identityDigest,
    evaluationLogicDigest: identity.evaluationLogicDigest ?? null,
    candidateIdentityPath: CANDIDATE_IDENTITY_REL,
  },
  sourceCandidateFiles: sourceCandidates,
  excludedByPolicy: [
    { pattern: "evals/runs/b01/**", reason: "historical B01 raw evidence preserved at authorized local location; not committed or relabeled" },
    { pattern: "evals/runs/r1/{lifecycle,batch,behavior,stream,tests,evidence-records,history}/**", reason: "previous round raw evidence preserved locally; only selected sanitized review/receipt/summary copies listed" },
    { pattern: "evals/runs/r2-a/** (raw lifecycle/batch/behavior/stream/history/evidence-records)", reason: "reviewed R2-A candidate evidence preserved untouched at authorized local location; selected summaries/reviews/receipt listed" },
    { pattern: "evals/runs/r2-a-fix/{lifecycle,batch,behavior,stream,tests/history,evidence-records}/** and red/red-before-fix.tap", reason: "raw local run records/transcripts/RED TAP preserved locally; sanitized summaries and sanitized RED copy are Git candidates" },
    { pattern: "build/**, dist/**, node_modules/**", reason: "generated build outputs and dependencies are not committed" },
    { pattern: "evals/runs/r2-a-fix/{review,history}/**", reason: "independent review reports/briefs (contain synthetic counterexample strings) and reviewed-candidate archives are local review evidence preserved untouched; not Git-committed" },
  ],
  sourcePersonalPathFindings,
  syntheticTestFixturePaths: [...new Set(syntheticTestFixturePaths)].sort(),
  rawExcludedInventory: rawExcludedPrefixes.map((prefix) => ({
    prefix,
    existing: existsSync(join(repoRoot, prefix)),
    fileCount: existsSync(join(repoRoot, prefix)) ? walkFiles(join(repoRoot, prefix)).length : 0,
  })),
  notes: [
    "Tracks only a candidate plan; no git add/commit/push/PR/merge is performed.",
    "Test source files contain explicitly synthetic secret/path fixtures for sanitization tests; they are not real credentials.",
  ],
};
safeWriteFile(repoRoot, "evals/runs/r2-a-fix/git-candidate/manifest.json", `${JSON.stringify(extended, null, 2)}\n`);
process.stdout.write(
  `${JSON.stringify(
    {
      manifest: "evals/runs/r2-a-fix/git-candidate/manifest.json",
      sourceCandidateCount: extended.sourceCandidateFiles.length,
      evidenceIncluded: extended.included.length,
      sanitizedCopies: extended.included.filter((i) => i.sanitized).length,
      excluded: extended.excluded.length,
      checks: extended.checks,
      sourcePersonalPathFindings,
    },
    null,
    2,
  )}\n`,
);
