import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReferences } from "./lib/references-build.mjs";
import { loadAllowlist, validateSourceAllowlist } from "./lib/allowlist.mjs";
import { writeJson } from "./lib/fsutil.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const allowlist = loadAllowlist(repoRoot);
const allowed = validateSourceAllowlist(repoRoot, allowlist, { profile: "minimal" });
if (!allowed.ok) {
  throw new Error(`ALLOWLIST_VALIDATION_FAILED: ${allowed.errors.map((e) => `${e.code}:${e.scope}:${e.message}`).join("; ")}`);
}
const outDir = resolve(repoRoot, "dist", "references");
const built = buildReferences({ repoRoot, outDir, allowlist });
const record = built.record;
writeJson(resolve(repoRoot, "build", "references-build-record.json"), record, { root: repoRoot });
process.stdout.write(
  `${JSON.stringify({
    ok: true,
    revision: record.revision,
    topics: record.topicsCount,
    fragments: record.fragmentsCount,
    sources: record.sources.map((s) => ({
      sourceId: s.sourceId,
      anchors: s.anchorCount,
      externalLinks: s.linkTransform.rewrittenExternalLinks,
      internalLinks: s.linkTransform.rewrittenInternalLinks,
      distributedSha256: s.distributedSha256,
    })),
  })}\n`,
);
