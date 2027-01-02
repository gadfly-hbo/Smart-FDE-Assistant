import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { copyDir, ensureCleanDir, listFiles, readJson, sha256Hex, toPosix, writeJson } from "./fsutil.mjs";
import { assertSafeOutputDir, loadAllowlist, readAllowedSource, validateDeclaredSourcePath, validateSourceAllowlist } from "./allowlist.mjs";
import { safeEnsureDir, safeWriteFile } from "./safe-fs.mjs";

export const DOCS = {
  methodology: {
    sourceId: "fde-methodology-v2",
    kind: "authoritative-document",
    title: "FDE 方法论 V2.0 定稿：需求驱动的领域资产建设与智能应用交付",
    revision: "V2.0定稿",
    repoRel: "docs/FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md",
    distName: "fde-methodology-v2.md",
  },
  handbook: {
    sourceId: "sfde-handbook-v2",
    kind: "authoritative-document",
    title: "SFDE 专属工作手册 V2.0 定稿：从用户需求到智能应用交付",
    revision: "V2.0定稿",
    repoRel: "docs/SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md",
    distName: "sfde-handbook-v2.md",
  },
};

// B03-1A: independently revised practice synthesis. It is not part of either
// authoritative document and must never be published under their revisions.
// kind travels into the distributed source manifest so package checks can tell
// practice synthesis apart from the two authoritative documents.
export const PRACTICE_SOURCES = [
  {
    // B03-2A (08A): R03 practice synthesis, independently revised; S04-A planning and formalization.
    sourceId: "sfde-b03-r03-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R03：范围、粒度与正式化决策",
    revision: "B03-R03-2027.01",
    repoRel: "references/practice/r03-scope-and-formalization.md",
    refsRel: "practice/r03-scope-and-formalization.md",
    distName: "sfde-b03-r03-v1.md",
  },
  {
    sourceId: "sfde-b03-r01-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R01：从用户动作反推工程需求",
    revision: "B03-R01-2027.01",
    repoRel: "references/practice/r01-action-to-requirement.md",
    refsRel: "practice/r01-action-to-requirement.md",
    distName: "sfde-b03-r01-v1.md",
  },
  {
    sourceId: "sfde-b03-r08-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R08：交付、接续与责任",
    revision: "B03-R08-2027.01",
    repoRel: "references/practice/r08-delivery-handoff.md",
    refsRel: "practice/r08-delivery-handoff.md",
    distName: "sfde-b03-r08-v1.md",
  },
  {
    sourceId: "sfde-b03-practice-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R04：粒度、重发与接续替代",
    // B03-2B (08B): in-place independent revision; B03-R04-2027.01 kept in the page's revision history.
    revision: "B03-R04-2027.02",
    repoRel: "references/practice/r04-continuation.md",
    refsRel: "practice/r04-continuation.md",
    distName: "sfde-b03-practice-v1.md",
  },
  {
    // B03-1C-01 (07A) / B03-1C-02-B2(+FIX): R02 practice synthesis, independently revised; linked to R04 via topics only.
    sourceId: "sfde-b03-r02-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R02：从旧成果找到真正可用的能力",
    revision: "B03-R02-2027.03",
    repoRel: "references/practice/r02-reference-discovery.md",
    refsRel: "practice/r02-reference-discovery.md",
    distName: "sfde-b03-r02-v1.md",
  },
  {
    // B03-2F (09A) / B03-2G-1 (09B-1): R07 practice synthesis for compute equivalence, same-return
    // consumption, E03 isolated teaching and purpose-based placement of new computation.
    // Independently revised in place; never published under the two authoritative document revisions.
    sourceId: "sfde-b03-r07-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R07：计算等价、归属与真实复用",
    revision: "B03-R07-2027.02",
    repoRel: "references/practice/r07-compute-reuse.md",
    refsRel: "practice/r07-compute-reuse.md",
    distName: "sfde-b03-r07-v1.md",
  },
  {
    // B03-2C (08C): R05 practice synthesis for hidden-rule extraction, boundary-object adjudication and
    // independently consumable knowledge units (S04-C). Independently revised; never published under
    // the two authoritative document revisions.
    sourceId: "sfde-b03-r05-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R05：知识工程、隐性规则与可复用判断",
    revision: "B03-R05-2027.01",
    repoRel: "references/practice/r05-knowledge-units.md",
    refsRel: "practice/r05-knowledge-units.md",
    distName: "sfde-b03-r05-v1.md",
  },
  {
    // B03-2D (08D): R06 practice synthesis for ontology necessity, object identity across multiple
    // starting points, role/relations, fact+knowledge dual anchors and minimal executable checks (S04-D).
    // Independently revised; never published under the two authoritative document revisions.
    sourceId: "sfde-b03-r06-v1",
    kind: "practice-synthesis",
    title: "SFDE B03 实践归纳 R06：本体工程、身份、双锚点与可执行检查",
    revision: "B03-R06-2027.01",
    repoRel: "references/practice/r06-ontology-identity.md",
    refsRel: "practice/r06-ontology-identity.md",
    distName: "sfde-b03-r06-v1.md",
  },
];

export function extractAnchors(markdown) {
  const ids = [];
  const re = /<a\s+id="([^"]+)"\s*><\/a>/g;
  let m;
  while ((m = re.exec(markdown)) !== null) ids.push(m[1]);
  return ids;
}

function neutralExternalPath(rawTarget, repoRoot) {
  let p = rawTarget;
  if (p.startsWith("file:///")) p = p.slice("file://".length);
  p = p.replace(/^<|>$/g, "");
  if (p.startsWith("/Users/")) {
    const parts = p.split("/").filter(Boolean);
    // drop Users/<username>
    const rest = parts.slice(2);
    if (rest[0] === "Dev") rest.shift();
    p = rest.join("/");
  } else if (p.startsWith("/home/")) {
    const parts = p.split("/").filter(Boolean);
    p = parts.slice(2).join("/");
  } else {
    p = p.replace(/^\.\.\//g, "").replace(/^\.\//g, "");
  }
  if (p.includes("/Users/") || p.startsWith("/")) {
    p = p.split("/").filter(Boolean).slice(-4).join("/");
  }
  return p || "external-original";
}

export function transformDocLinks(markdown, currentSource, docsState) {
  const currentDir = posix.dirname(currentSource.repoRel);
  const externalReferences = new Set();
  let rewrittenExternalLinks = 0;
  let rewrittenInternalLinks = 0;
  const distributedNames = new Map(Object.values(DOCS).map((d) => [d.repoRel, d]));

  const replaceLink = (full, text, angleTarget, plainTarget) => {
    const target = (angleTarget ?? plainTarget ?? "").trim();
    if (target.length === 0) return full;
    if (target.startsWith("#") || /^(https?:\/\/|mailto:)/.test(target)) return full;
    if (/^(\/Users\/|\/home\/|[A-Za-z]:\\|file:\/\/)/.test(target)) {
      const neutral = neutralExternalPath(target, docsState.repoRoot);
      externalReferences.add(neutral);
      rewrittenExternalLinks += 1;
      return `${text}（外部原件未随包，未核：${neutral}）`;
    }
    const [pathPart, anchorPart] = target.split("#");
    const resolvedRel = posix.normalize(posix.join(currentDir, pathPart));
    const targetDoc = distributedNames.get(resolvedRel);
    if (targetDoc) {
      rewrittenInternalLinks += 1;
      const anchorExists = docsState.anchorsByRepoRel.get(resolvedRel)?.has(anchorPart ?? "") === true;
      if (currentSource.kind === "practice-synthesis" && anchorPart && !anchorExists) {
        // Practice synthesis is authored in-repo: an explicit anchor that does not
        // exist is an authoring error, not a migration case. Never downgrade it to
        // a whole-document link (that path stays reserved for the two documents).
        throw new Error(
          `PRACTICE_LINK_ANCHOR_MISSING: ${currentSource.repoRel} 链接 ${target} 的锚点在 ${targetDoc.repoRel} 中不存在，请改为存在的稳定锚点`,
        );
      }
      if (anchorPart && anchorExists) {
        return `[${text}](${targetDoc.distName}#${anchorPart})`;
      }
      // Included cross-doc without valid anchor (or line anchor) stays an internal package link.
      return `[${text}](${targetDoc.distName})`;
    }
    const neutral = neutralExternalPath(resolvedRel, docsState.repoRoot);
    externalReferences.add(neutral);
    rewrittenExternalLinks += 1;
    return `${text}（外部引用未随包，未核：${neutral}）`;
  };

  let out = markdown.replace(/\[([^\]]*)\]\((?:<([^>]+)>|([^)\n]+))\)/g, (full, text, angle, plain) =>
    replaceLink(full, text, angle, plain),
  );
  // Remove any remaining absolute author-machine path tokens outside markdown links.
  out = out.replace(/\/Users\/[A-Za-z0-9._-]+\/(?:Dev\/)?([^\s"'`)\]}>|]*)/g, (full, tail) => {
    const neutral = neutralExternalPath(full, docsState.repoRoot);
    externalReferences.add(neutral);
    rewrittenExternalLinks += 1;
    return `外部路径未随包（${neutral}）`;
  });
  return {
    text: out,
    rewrittenExternalLinks,
    rewrittenInternalLinks,
    externalReferences: [...externalReferences].sort(),
  };
}

export function buildReferences(options) {
  const repoRoot = options.repoRoot;
  const explicitAllowlist = options.allowlist ?? null;
  const allowlist = explicitAllowlist ?? loadAllowlist(repoRoot);
  if (!explicitAllowlist) {
    const validation = validateSourceAllowlist(repoRoot, allowlist, { profile: options.profile ?? "minimal" });
    if (!validation.ok) {
      throw new Error(`ALLOWLIST_VALIDATION_FAILED: ${validation.errors.map((e) => `${e.code}:${e.scope}:${e.message}`).join("; ")}`);
    }
  }
  const docsPaths = options.docs ?? {
    methodology: join(repoRoot, DOCS.methodology.repoRel),
    handbook: join(repoRoot, DOCS.handbook.repoRel),
  };
  const refsSrc = options.refsSrc ?? join(repoRoot, "references");
  const outDir = options.outDir;
  const revision = options.revision ?? DOCS.methodology.revision;

  const sourcesDocs = [
    { meta: DOCS.methodology, file: docsPaths.methodology, custom: Boolean(options.docs) },
    { meta: DOCS.handbook, file: docsPaths.handbook, custom: Boolean(options.docs) },
  ];
  const originalTexts = new Map();
  const anchorsByRepoRel = new Map();
  for (const item of sourcesDocs) {
    if (!existsSync(item.file)) {
      throw new Error(`authoritative doc missing: ${item.meta.sourceId}`);
    }
    let text;
    if (!item.custom) {
      text = readAllowedSource(repoRoot, item.meta.repoRel).toString("utf8");
    } else {
      const st = lstatSync(item.file);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error(`SYMLINK_SOURCE_NOT_ALLOWED: ${item.meta.sourceId}`);
      text = readFileSync(item.file, "utf8");
    }
    originalTexts.set(item.meta.sourceId, text);
    anchorsByRepoRel.set(item.meta.repoRel, new Set(extractAnchors(text)));
  }

  // Validate and load all reference source files before cleaning/writing output.
  const refsSt = lstatSync(refsSrc);
  if (refsSt.isSymbolicLink() || !refsSt.isDirectory()) throw new Error("SYMLINK_SOURCE_NOT_ALLOWED: references source root");
  const refsReal = realpathSync(refsSrc);
  const defaultRefs = join(repoRoot, "references");
  const usingDefaultRefs = resolve(refsSrc) === resolve(defaultRefs);
  if (!usingDefaultRefs) {
    const checkedRefs = { ok: true };
    void checkedRefs;
  } else {
    const checkedRefs = validateDeclaredSourcePath(repoRoot, "references", { expectDirectory: true });
    if (!checkedRefs.ok) throw new Error(checkedRefs.error);
  }
  const refLists = { fragments: [], skills: [] };
  for (const prefix of Object.keys(refLists)) {
    const targetPrefix = `references/${prefix}/`;
    const declared = allowlist.files
      .filter((f) => f.source.startsWith(targetPrefix))
      .map((f) => ({ source: f.source, target: f.target, rel: f.source.slice("references/".length) }));
    if (usingDefaultRefs) {
      for (const d of declared) {
        readAllowedSource(repoRoot, d.source);
        refLists[prefix].push({ rel: d.rel, sourceAbs: null });
      }
    } else {
      for (const d of declared) {
        const abs = join(refsReal, ...d.rel.split("/"));
        if (!existsSync(abs)) throw new Error(`ALLOWLIST_MISSING_SOURCE: ${d.source}`);
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) throw new Error(`SYMLINK_SOURCE_NOT_ALLOWED: ${d.source}`);
        readFileSync(abs);
        refLists[prefix].push({ rel: d.rel, sourceAbs: abs });
      }
      const allowedRel = new Set(declared.map((d) => d.rel));
      const walk = (dir, relBase) => {
        for (const name of readdirSync(dir).sort()) {
          if (name === ".DS_Store") continue;
          const full = join(dir, name);
          const rel = relBase ? `${relBase}/${name}` : name;
          const st = lstatSync(full);
          if (st.isSymbolicLink()) throw new Error(`SYMLINK_SOURCE_NOT_ALLOWED: references/${prefix}/${rel}`);
          if (st.isDirectory()) walk(full, rel);
          else if (st.isFile()) {
            if (!allowedRel.has(rel)) throw new Error(`UNDECLARED_SOURCE_FILE: references/${prefix}/${rel}`);
          }
        }
      };
      const srcPrefixDir = join(refsReal, prefix);
      if (existsSync(srcPrefixDir)) walk(srcPrefixDir, "");
    }
  }

  // Practice sources are allowlisted generated entries. Read them only after the
  // references root has been validated, using the same custom-source rules.
  const practiceItems = [];
  for (const meta of PRACTICE_SOURCES) {
    if (
      meta.sourceId === DOCS.methodology.sourceId ||
      meta.sourceId === DOCS.handbook.sourceId ||
      meta.revision === DOCS.methodology.revision ||
      meta.revision === DOCS.handbook.revision
    ) {
      throw new Error(`PRACTICE_REVISION_COLLISION: ${meta.sourceId}`);
    }
    const override = options.practiceDocs?.[meta.sourceId];
    let file;
    let custom = false;
    if (override) {
      file = override;
      custom = true;
    } else if (usingDefaultRefs) {
      file = join(repoRoot, meta.repoRel);
    } else {
      file = join(refsReal, ...meta.refsRel.split("/"));
    }
    if (!existsSync(file)) throw new Error(`practice source missing: ${meta.sourceId}`);
    let text;
    if (!custom && usingDefaultRefs) {
      text = readAllowedSource(repoRoot, meta.repoRel).toString("utf8");
    } else {
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error(`SYMLINK_SOURCE_NOT_ALLOWED: ${meta.sourceId}`);
      text = readFileSync(file, "utf8");
    }
    originalTexts.set(meta.sourceId, text);
    anchorsByRepoRel.set(meta.repoRel, new Set(extractAnchors(text)));
    practiceItems.push({ meta, file, custom });
  }

  const outAbs = resolve(outDir);
  const repoAbs = resolve(repoRoot);
  const outInRepo = outAbs === repoAbs || (!relative(repoAbs, outAbs).startsWith("..") && !relative(repoAbs, outAbs).startsWith("/"));
  if (outInRepo) {
    const outCheck = assertSafeOutputDir(repoRoot, outDir);
    if (!outCheck.ok) throw new Error(outCheck.error);
  } else if (existsSync(outDir)) {
    const ost = lstatSync(outDir);
    if (ost.isSymbolicLink() || !ost.isDirectory()) throw new Error("OUTPUT_SYMLINK_NOT_ALLOWED: references outDir");
  }
  ensureCleanDir(outDir);
  safeEnsureDir(outDir, ".");
  const docsState = { repoRoot, anchorsByRepoRel };
  const sourceEntries = [];
  const distributedTexts = new Map();
  for (const item of [...sourcesDocs, ...practiceItems]) {
    const originalText = originalTexts.get(item.meta.sourceId);
    const originalSha256 = sha256Hex(originalText);
    const transformed = transformDocLinks(originalText, item.meta, docsState);
    const distRel = `sources/${item.meta.distName}`;
    safeWriteFile(outDir, distRel, transformed.text);
    distributedTexts.set(item.meta.sourceId, transformed.text);
    const anchorIds = extractAnchors(transformed.text);
    sourceEntries.push({
      sourceId: item.meta.sourceId,
      kind: item.meta.kind,
      title: item.meta.title,
      revision: item.meta.revision,
      originalPath: item.meta.repoRel,
      originalSha256,
      distributedPath: `sources/${item.meta.distName}`,
      distributedSha256: sha256Hex(transformed.text),
      anchorIds,
      linkTransform: {
        rule: "仅迁移链接定位与去除作者机器路径；正文与结论保持原文；外部原件转中性出处并标未核",
        rewrittenExternalLinks: transformed.rewrittenExternalLinks,
        rewrittenInternalLinks: transformed.rewrittenInternalLinks,
        externalReferences: transformed.externalReferences,
      },
    });
  }
  const sourceManifest = { schemaVersion: 1, sources: sourceEntries };
  writeJson(join(outDir, "sources", "manifest.json"), sourceManifest, { root: outDir });
  const sourceById = new Map(sourceEntries.map((s) => [s.sourceId, s]));

  // Copy fragment files strictly from allowlisted sources (never whole directory).
  const fragEntries = refLists.fragments.filter((e) => e.rel !== "fragments/manifest.json");
  for (const e of fragEntries) {
    const relFromRefs = e.rel;
    const destRel = relFromRefs;
    const bytes = e.sourceAbs ? readFileSync(e.sourceAbs) : readAllowedSource(repoRoot, `references/${relFromRefs}`);
    safeWriteFile(outDir, destRel, bytes);
  }
  const fmEntry = refLists.fragments.find((e) => e.rel === "fragments/manifest.json");
  if (!fmEntry) throw new Error("ALLOWLIST_MISSING_SOURCE: references/fragments/manifest.json");
  const srcFragManifest = JSON.parse((fmEntry.sourceAbs ? readFileSync(fmEntry.sourceAbs) : readAllowedSource(repoRoot, "references/fragments/manifest.json")).toString("utf8"));
  const distFragManifest = {
    schemaVersion: srcFragManifest.schemaVersion,
    revision: srcFragManifest.revision,
    fragments: srcFragManifest.fragments.map((f) => {
      const fragPath = join(outDir, "fragments", f.file);
      if (!existsSync(fragPath)) throw new Error(`fragment file missing: ${f.file}`);
      const content = readFileSync(fragPath, "utf8");
      const src = sourceById.get(f.sourceId);
      if (!src) throw new Error(`fragment ${f.fragmentId} references unknown source ${f.sourceId}`);
      if (f.revision !== src.revision) throw new Error(`fragment ${f.fragmentId} revision mismatch`);
      return {
        ...f,
        contentSha256: sha256Hex(content),
        sourceSha256: src.distributedSha256,
      };
    }),
  };
  writeJson(join(outDir, "fragments", "manifest.json"), distFragManifest, { root: outDir });

  // navigation
  const srcTopics = readJson(join(refsSrc, "navigation", "topics.json"));
  const builtFrom = {};
  for (const s of sourceEntries) {
    builtFrom[s.sourceId] = {
      revision: s.revision,
      originalSha256: s.originalSha256,
      distributedSha256: s.distributedSha256,
    };
  }
  const topicsOut = {
    ...srcTopics,
    schemaVersion: srcTopics.schemaVersion ?? 1,
    revision,
    builtFrom,
  };
  writeJson(join(outDir, "navigation", "topics.json"), topicsOut, { root: outDir });

  // skills authoring spec & examples: only allowlisted files copied individually.
  for (const e of refLists.skills) {
    const bytes = e.sourceAbs ? readFileSync(e.sourceAbs) : readAllowedSource(repoRoot, `references/${e.rel}`);
    safeWriteFile(outDir, e.rel, bytes);
  }

  const files = listFiles(outDir);
  const record = {
    builtAt: new Date().toISOString(),
    revision,
    sources: sourceEntries.map((s) => ({
      sourceId: s.sourceId,
      revision: s.revision,
      originalPath: s.originalPath,
      originalSha256: s.originalSha256,
      distributedPath: s.distributedPath,
      distributedSha256: s.distributedSha256,
      anchorCount: s.anchorIds.length,
      linkTransform: {
        rewrittenExternalLinks: s.linkTransform.rewrittenExternalLinks,
        rewrittenInternalLinks: s.linkTransform.rewrittenInternalLinks,
        externalReferenceCount: s.linkTransform.externalReferences.length,
      },
    })),
    topicsCount: topicsOut.topics.length,
    fragmentsCount: distFragManifest.fragments.length,
    fileCount: files.length,
  };
  return { record, sourceManifest, topics: topicsOut, fragments: distFragManifest };
}
