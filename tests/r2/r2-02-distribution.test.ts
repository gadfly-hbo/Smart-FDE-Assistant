import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { build } from "../../scripts/build.mjs";
import { packMinimal } from "../../scripts/pack-minimal.mjs";
import { checkAllPackages } from "../../scripts/check-package.mjs";
import { buildReferences } from "../../scripts/lib/references-build.mjs";
import { copyBuildInputs } from "../r1/helpers.ts";
import { assertEqual, makeTempDir, repoRoot } from "../helpers/util.ts";

const MARKER = "SYNTHETIC_UNDECLARED_ROOT_MARKER_R2";

function tempRepo(): string {
  const root = makeTempDir("r2-dist-repo-");
  copyBuildInputs(root);
  return root;
}

async function tryBuild(root: string) {
  try {
    const res = await build({ repoRoot: root, distDir: join(root, "dist") });
    return { ok: true as const, res };
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  }
}

async function tryPack(root: string) {
  try {
    const res = await packMinimal({ repoRoot: root });
    return { ok: true as const, res };
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  }
}

function findMarkerInOutput(root: string): string[] {
  const hits = [];
  const targets = [
    join(root, "dist"),
    join(root, "build/packages"),
  ];
  const walk = (p: string) => {
    if (!existsSync(p)) return;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const name of readdirSafe(p)) walk(join(p, name));
    } else if (st.isFile()) {
      try {
        if (readFileSync(p, "utf8").includes(MARKER)) hits.push(p);
      } catch {}
    }
  };
  for (const t of targets) walk(t);
  return hits;
}
function readdirSafe(d: string): string[] {
  try {
    return readdirSyncLazy(d);
  } catch {
    return [];
  }
}
import { readdirSync } from "node:fs";
function readdirSyncLazy(d: string): string[] {
  return readdirSync(d);
}

test("R2-02 normal controlled roots build, pack, ZIP and package checks still pass", async () => {
  const root = tempRepo();
  const built = await build({ repoRoot: root, distDir: join(root, "dist") });
  assert(built.sharedManifest.sharedContentDigest, "normal build produces digest");
  const packed = await tryPack(root);
  assertEqual(packed.ok, true, `normal pack succeeded${packed.ok ? "" : `: ${packed.error}`}`);
  const check = checkAllPackages({ repoRoot: root });
  assertEqual(check.ok, true, "normal dual packages and zip checks pass");
  assertEqual(check.codex.allowlist.ok, true, "codex allowlist ok");
  assertEqual(check.qoder.allowlist.ok, true, "qoder allowlist ok");
  assertEqual(check.crossPackage.zip.ok, true, "zip ok");
  assertEqual(findMarkerInOutput(root).length, 0, "no synthetic marker in normal outputs");
});

test("R2-02 controlled root symlink to an undeclared same-repo mirror is rejected before copy", async () => {
  const root = tempRepo();
  const mirror = join(root, "undeclared-root-mirror");
  cpSync(join(root, "resources"), join(mirror, "resources"), { recursive: true });
  writeFileSync(join(mirror, "resources", "examples/self-check/compare-expected.json"), `{"marker":"${MARKER}"}\n`);
  rmSync(join(root, "resources"), { recursive: true, force: true });
  symlinkSync(join("undeclared-root-mirror", "resources"), join(root, "resources"), "dir");

  const built = await tryBuild(root);
  assertEqual(built.ok, false, `build must reject symlinked controlled root: ${built.ok ? "unexpected success" : ""}`);
  const packed = await tryPack(root);
  assertEqual(packed.ok, false, "pack must reject symlinked controlled root");
  assertEqual(findMarkerInOutput(root).length, 0, "undeclared mirror content must not enter dist/packages/zip");
});

test("R2-02 controlled root symlink to outside repo is rejected", async () => {
  const root = tempRepo();
  const outside = makeTempDir("r2-outside-root-");
  cpSync(join(root, "resources"), join(outside, "resources"), { recursive: true });
  writeFileSync(join(outside, "resources", "examples/self-check/compare-expected.json"), `{"marker":"${MARKER}"}\n`);
  rmSync(join(root, "resources"), { recursive: true, force: true });
  symlinkSync(join(outside, "resources"), join(root, "resources"), "dir");
  const built = await tryBuild(root);
  assertEqual(built.ok, false, "outside controlled root symlink rejected");
  assertEqual(findMarkerInOutput(root).length, 0, "outside content not copied");
});

test("R2-02 intermediate directory symlink and final file real-source mismatch are rejected", async () => {
  const root = tempRepo();
  const mirror = join(root, "undeclared-mid-mirror");
  cpSync(join(root, "resources/examples"), join(mirror, "examples"), { recursive: true });
  writeFileSync(join(mirror, "examples/self-check/compare-expected.json"), `{"marker":"${MARKER}"}\n`);
  rmSync(join(root, "resources/examples"), { recursive: true, force: true });
  symlinkSync(join("..", "undeclared-mid-mirror", "examples"), join(root, "resources/examples"), "dir");
  const built = await tryBuild(root);
  assertEqual(built.ok, false, "intermediate directory symlink rejected");
  assertEqual(findMarkerInOutput(root).length, 0, "intermediate mirror content not copied");

  const root2 = tempRepo();
  const declared = join(root2, "resources/examples/self-check/compare-expected.json");
  const other = join(root2, "resources/examples/self-check/compare-actual-ok.json");
  rmSync(declared);
  symlinkSync(join("compare-actual-ok.json"), declared);
  const built2 = await tryBuild(root2);
  assertEqual(built2.ok, false, "declared file symlink redirecting real source must be rejected");
  assert(existsSync(other), "other declared file still exists");
});

test("R2-02 abnormal output links cannot write outside build/dist boundaries", async () => {
  const root = tempRepo();
  const outside = makeTempDir("r2-outside-dist-");
  const keep = join(outside, "keep.txt");
  writeFileSync(keep, "KEEP_OUTSIDE_DIST\n");
  symlinkSync(outside, join(root, "dist"), "dir");
  const built = await tryBuild(root);
  assertEqual(built.ok, false, "dist symlink to outside must be rejected");
  assertEqual(readFileSync(keep, "utf8"), "KEEP_OUTSIDE_DIST\n", "outside marker untouched");
  assertEqual(existsSync(join(outside, "release/shared-manifest.json")), false, "no build output written outside dist boundary");

  const root2 = tempRepo();
  const outside2 = makeTempDir("r2-outside-build-");
  const keep2 = join(outside2, "keep.txt");
  writeFileSync(keep2, "KEEP_OUTSIDE_BUILD\n");
  symlinkSync(outside2, join(root2, "build"), "dir");
  const packed = await tryPack(root2);
  assertEqual(packed.ok, false, "build symlink to outside must be rejected");
  assertEqual(readFileSync(keep2, "utf8"), "KEEP_OUTSIDE_BUILD\n", "outside build marker untouched");
  assertEqual(existsSync(join(outside2, "packages")), false, "no package written through outside build symlink");
});

test("R2-02 undeclared source files are rejected and never reach dist/packages", async () => {
  const root = tempRepo();
  writeFileSync(join(root, "resources/undeclared-r2.txt"), `${MARKER}\n`);
  const built = await tryBuild(root);
  assertEqual(built.ok, false, "undeclared file in controlled root rejected");
  const packed = await tryPack(root);
  assertEqual(packed.ok, false, "pack rejects undeclared file");
  assertEqual(findMarkerInOutput(root).length, 0, "undeclared marker absent from outputs");
});


test("R2-02 standalone references builder rejects undeclared fragments before writing output", async () => {
  const root = tempRepo();
  writeFileSync(join(root, "references/fragments/UNDECLARED_R2_PROBE.md"), `${MARKER}\n`);
  const outDir = join(root, "dist/references");
  let directError = null;
  try {
    buildReferences({ repoRoot: root, outDir });
  } catch (err) {
    directError = err instanceof Error ? err.message : String(err);
  }
  assert(directError && directError.includes("ALLOWLIST_VALIDATION_FAILED"), `direct buildReferences rejects undeclared source: ${directError}`);
  assertEqual(existsSync(join(outDir, "fragments/UNDECLARED_R2_PROBE.md")), false, "no undeclared fragment written on direct failure");
  assertEqual(findMarkerInOutput(root).length, 0, "no undeclared marker in dist after direct failure");

  const root2 = tempRepo();
  cpSync(join(repoRoot, "scripts"), join(root2, "scripts"), { recursive: true });
  writeFileSync(join(root2, "references/fragments/UNDECLARED_R2_PROBE.md"), `${MARKER}\n`);
  const res = spawnSync(process.execPath, [join("scripts", "build-references.mjs")], {
    cwd: root2,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.notEqual(res.status, 0, "standalone build-references rejects undeclared fragment");
  const combined = `${res.stdout}\n${res.stderr}`;
  assert(combined.includes("ALLOWLIST_VALIDATION_FAILED"), `standalone error names allowlist failure, got: ${combined.slice(0, 500)}`);
  assert(!combined.includes("Cannot read properties of undefined"), "wrapper no longer crashes with TypeError");
  assertEqual(existsSync(join(root2, "dist/references/fragments/UNDECLARED_R2_PROBE.md")), false, "standalone output not polluted with undeclared fragment");
  assertEqual(findMarkerInOutput(root2).length, 0, "undeclared marker absent from standalone outputs");
});
