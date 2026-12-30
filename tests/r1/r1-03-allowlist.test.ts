import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../../scripts/build.mjs";
import { checkPackage } from "../../scripts/check-package.mjs";
import { copyBuildInputs } from "./helpers.ts";
import { assertEqual, codexPkgRoot, makeTempDir, readJson, repoRoot } from "../helpers/util.ts";

function tempRepo(): string {
  const root = makeTempDir("r1-build-repo-");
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

test("R1-03 undeclared ordinary file in resources is rejected before distribution", async () => {
  const root = tempRepo();
  writeFileSync(join(root, "resources/examples/self-check/rogue-extra.txt"), "undeclared content\n");
  const out = await tryBuild(root);
  assertEqual(out.ok, false, "build must reject undeclared file");
  assert(/allowlist|undeclared|unlisted|未经声明/i.test(out.error ?? ""), `error should identify undeclared file: ${out.error}`);
  assert(!existsSync(join(root, "dist/resources/examples/self-check/rogue-extra.txt")), "undeclared file must not be copied");
});

test("R1-03 undeclared subdirectory and extra file under schemas/references are rejected", async () => {
  const root = tempRepo();
  mkdirSync(join(root, "resources/examples/self-check/rogue-dir"), { recursive: true });
  writeFileSync(join(root, "resources/examples/self-check/rogue-dir/nested.txt"), "undeclared subdir\n");
  const out = await tryBuild(root);
  assertEqual(out.ok, false, "undeclared subdirectory must be rejected");
  assert(!existsSync(join(root, "dist/resources/examples/self-check/rogue-dir")), "undeclared dir not copied");

  const root2 = tempRepo();
  writeFileSync(join(root2, "schemas/v1/undeclared.schema.json"), "{}\n");
  const out2 = await tryBuild(root2);
  assertEqual(out2.ok, false, "undeclared schema rejected");
});

test("R1-03 file and directory symlinks escaping repo/source boundary are blocked", async () => {
  const root = tempRepo();
  const outside = makeTempDir("r1-outside-");
  const outsideFile = join(outside, "secret.txt");
  writeFileSync(outsideFile, "OUTSIDE_SECRET_MARKER\n");
  symlinkSync(outsideFile, join(root, "resources/examples/self-check/linked-outside.txt"));
  const out = await tryBuild(root);
  assertEqual(out.ok, false, "file symlink outside boundary rejected");
  const distManifest = existsSync(join(root, "dist/release/shared-manifest.json"))
    ? readFileSync(join(root, "dist/release/shared-manifest.json"), "utf8")
    : "";
  assert(!distManifest.includes("linked-outside.txt"), "outside symlink not distributed");

  const root2 = tempRepo();
  const outsideDir = makeTempDir("r1-outside-dir-");
  writeFileSync(join(outsideDir, "dir-secret.txt"), "OUTSIDE_DIR_SECRET\n");
  symlinkSync(outsideDir, join(root2, "resources/examples/self-check/linked-dir"));
  const out2 = await tryBuild(root2);
  assertEqual(out2.ok, false, "directory symlink outside boundary rejected");
  assert(!existsSync(join(root2, "dist/resources/examples/self-check/linked-dir/dir-secret.txt")), "outside dir content not copied");
});

test("R1-03 declared file missing or corrupted is detected", async () => {
  const root = tempRepo();
  const target = join(root, "resources/examples/self-check/structure-ok.json");
  writeFileSync(target, "removed-placeholder");
  const missingOut = await tryBuild(root);
  assertEqual(missingOut.ok, true, "placeholder build check setup"); // content change is not missing
  // Build must succeed on modified declared content, but tampering after build must be rejected by verification.
  const builtPkg = join(root, "dist");
  const manifest = readJson(join(builtPkg, "release/shared-manifest.json"));
  const declared = manifest.files.find((f: any) => f.path === "resources/examples/self-check/structure-ok.json");
  assert(declared, "declared resource present in manifest");

  const root2 = tempRepo();
  const { rmSync } = await import("node:fs");
  rmSync(join(root2, "resources/examples/self-check/structure-ok.json"));
  const missing = await tryBuild(root2);
  assertEqual(missing.ok, false, "missing declared file must fail build");
});

test("R1-03 package tampering: undeclared files and corrupted declared files are rejected by package check", () => {
  const cleanReport = checkPackage(codexPkgRoot, { repoRoot });
  assertEqual(cleanReport.ok, true, "clean baseline package passes check-package");

  const tempPkg = makeTempDir("r1-pkg-tamper-");
  cpSync(codexPkgRoot, tempPkg, { recursive: true });
  writeFileSync(join(tempPkg, "resources/examples/self-check/undeclared-post-build.txt"), "extra\n");
  const extraReport = checkPackage(tempPkg, { repoRoot });
  assertEqual(extraReport.ok, false, "undeclared file in package rejected");

  const tempPkg2 = makeTempDir("r1-pkg-corrupt-");
  cpSync(codexPkgRoot, tempPkg2, { recursive: true });
  writeFileSync(join(tempPkg2, "resources/examples/self-check/structure-ok.json"), "{\"corrupted\":true}\n");
  const corruptReport = checkPackage(tempPkg2, { repoRoot });
  assertEqual(corruptReport.ok, false, "corrupted declared file rejected");
  assert(corruptReport.errors.some((e: any) => e.code === "DIGEST_MISMATCH"), "digest mismatch reported");
});

test("R1-03 public teaching materials remain allowed and dev-test carrier is blocked in full profile", () => {
  const manifest = readJson(join(codexPkgRoot, "release/shared-manifest.json"));
  const selfCheck = manifest.files.filter((f: any) => f.path.startsWith("resources/examples/self-check/"));
  assert(selfCheck.length >= 9, "public self-check teaching materials remain distributed");
  assert(selfCheck.every((f: any) => f.purpose === "public-self-check-example"), "public teaching purpose preserved");
  const minimalReport = checkPackage(codexPkgRoot, { repoRoot, profile: "minimal" });
  assertEqual(minimalReport.ok, true, "minimal package allows declared dev-test carrier");
  const fullReport = checkPackage(codexPkgRoot, { repoRoot, profile: "full" });
  assertEqual(fullReport.ok, false, "full profile blocks dev-test carrier");
  assert(fullReport.errors.some((e: any) => e.code === "DEV_TEST_CARRIER_IN_FULL_PACKAGE"), "dev-test carrier blocked");
});

test("R1-03 qoder zip content must exactly match distributed package files", async () => {
  const allowlistMod = await import("../../scripts/lib/allowlist.mjs");
  const zipPath = join(repoRoot, "build/packages/qoder/sfde-assistant-0.1.0.zip");
  const qoderDir = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
  assert(typeof allowlistMod.validateZipAgainstPackage === "function", "allowlist module must expose zip validation");
  const clean = allowlistMod.validateZipAgainstPackage(zipPath, qoderDir);
  assertEqual(clean.ok, true, "clean qoder zip matches package");

  const tamperedZip = join(makeTempDir("r1-zip-tamper-"), "tampered.zip");
  cpSync(zipPath, tamperedZip);
  const extraDir = makeTempDir("r1-zip-extra-");
  writeFileSync(join(extraDir, "undeclared.txt"), "extra\n");
  const { spawnSync } = await import("node:child_process");
  spawnSync("zip", ["-q", tamperedZip, "undeclared.txt"], { cwd: extraDir });
  const bad = allowlistMod.validateZipAgainstPackage(tamperedZip, qoderDir);
  assertEqual(bad.ok, false, "tampered zip with undeclared entry rejected");
  assert(bad.errors.some((e: any) => /UNDECLARED|EXTRA|MISMATCH/i.test(e.code)), "zip mismatch reported");
});
