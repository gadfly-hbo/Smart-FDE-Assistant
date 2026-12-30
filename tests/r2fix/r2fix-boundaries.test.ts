import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "../../scripts/build.mjs";
import { validateZipAgainstPackage } from "../../scripts/lib/allowlist.mjs";
import { writeJson } from "../../scripts/lib/fsutil.mjs";
import { loadAllowlist } from "../../scripts/lib/allowlist.mjs";
import { copyBuildInputs } from "../r1/helpers.ts";
import { assertEqual, codexCliEntry, codexPkgRoot, makeRequest, makeTempDir, qoderCliEntry, repoRoot } from "../helpers/util.ts";

const MARKER = "SYNTHETIC_R2FIX_BOUNDARY_MARKER";

function tempRepo() {
  const root = makeTempDir("r2fix-boundary-repo-");
  copyBuildInputs(root);
  return root;
}
async function tryBuild(root: string, extra: Record<string, unknown> = {}) {
  try {
    await build({ repoRoot: root, distDir: join(root, "dist"), ...extra });
    return { ok: true as const };
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  }
}

test("R2-02-FIX build auxiliary record rejects final-file symlink and dangling symlink to outside", async () => {
  for (const dangling of [false, true]) {
    const root = tempRepo();
    mkdirSync(join(root, "build"), { recursive: true });
    const outside = makeTempDir("r2fix-ext-record-");
    const victim = join(outside, dangling ? "not-yet-created.json" : "existing-victim.json");
    if (!dangling) writeFileSync(victim, "EXTERNAL_VICTIM_ORIGINAL\n");
    symlinkSync(victim, join(root, "build", "build-record.json"));
    const res = await tryBuild(root);
    assertEqual(res.ok, false, `build/build-record.json ${dangling ? "dangling" : "existing"} symlink must block build`);
    if (dangling) assertEqual(existsSync(victim), false, "dangling link target must NOT be created outside repo");
    else assertEqual(readFileSync(victim, "utf8"), "EXTERNAL_VICTIM_ORIGINAL\n", "existing external file must remain unchanged");
  }

  const root = tempRepo();
  const outsideFile = join(makeTempDir("r2fix-ext-refrec-"), "references-record.json");
  writeFileSync(outsideFile, "EXTERNAL_RECORD_ORIGINAL\n");
  const res = await tryBuild(root, { referencesRecordPath: outsideFile });
  assertEqual(res.ok, false, "build referencesRecordPath outside repo root must be rejected");
  assertEqual(readFileSync(outsideFile, "utf8"), "EXTERNAL_RECORD_ORIGINAL\n", "outside references record untouched");
});

test("R2-02-FIX standalone references record and fsutil writeJson cannot follow links or write outside root", () => {
  const root = tempRepo();
  cpSync(join(repoRoot, "scripts"), join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "build"), { recursive: true });
  const outside = makeTempDir("r2fix-ext-refbuild-");
  const target = join(outside, "dangling-record.json");
  symlinkSync(target, join(root, "build", "references-build-record.json"));
  const res = spawnSync(process.execPath, ["scripts/build-references.mjs"], { cwd: root, encoding: "utf8", timeout: 60000 });
  assert.notEqual(res.status, 0, "standalone references record dangling symlink must fail");
  assertEqual(existsSync(target), false, "standalone references record must not create external target");

  const allowed = tempRepo();
  const externalFile = join(outside, "fsutil-direct.json");
  let threw = false;
  try {
    writeJson(externalFile, { x: 1 }, { root: allowed });
  } catch {
    threw = true;
  }
  assertEqual(threw, true, "fsutil writeJson with explicit boundary root must reject outside path");
  assertEqual(existsSync(externalFile), false, "fsutil writeJson did not create external file");

  const dangling = join(allowed, "link.json");
  const external2 = join(outside, "fsutil-dangling.json");
  symlinkSync(external2, dangling);
  threw = false;
  try {
    writeJson(dangling, { x: 2 }, { root: allowed });
  } catch {
    threw = true;
  }
  assertEqual(threw, true, "fsutil writeJson rejects dangling symlink");
  assertEqual(existsSync(external2), false, "fsutil dangling link target not created");
});

test("R2-02-FIX ZIP validation rejects undeclared/symlink entries under __MACOSX, .DS_Store and declared symlink entries", () => {
  const pkgDir = codexPkgRoot;
  const allowlist = loadAllowlist(repoRoot);

  function buildZip(mutate: (src: string, ext: string) => void) {
    const dir = makeTempDir("r2fix-zip-src-");
    const src = join(dir, "src");
    cpSync(pkgDir, src, { recursive: true });
    const ext = join(dir, "external");
    mkdirSync(ext, { recursive: true });
    mutate(src, ext);
    const zipPath = join(dir, "test.zip");
    const z = spawnSync("zip", ["-qr", "-y", zipPath, "."], { cwd: src, encoding: "utf8", timeout: 60000 });
    assertEqual(z.status, 0, "zip command succeeded");
    return { zipPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  const cases: Array<[string, (src: string, ext: string) => void]> = [
    ["__MACOSX symlink entry", (src, ext) => {
      mkdirSync(join(src, "__MACOSX"), { recursive: true });
      const target = join(ext, "secret.bin");
      writeFileSync(target, "SECRET_TARGET\n");
      symlinkSync(target, join(src, "__MACOSX/._evil"));
    }],
    ["__MACOSX undeclared regular file", (src) => {
      mkdirSync(join(src, "__MACOSX"), { recursive: true });
      writeFileSync(join(src, "__MACOSX/undeclared.txt"), MARKER);
    }],
    [".DS_Store extra entry", (src) => {
      writeFileSync(join(src, ".DS_Store"), MARKER);
    }],
    ["declared entry replaced by symlink to external same-content file", (src, ext) => {
      const rel = "release/capabilities.json";
      const bytes = readFileSync(join(src, rel));
      const extFile = join(ext, "caps.json");
      writeFileSync(extFile, bytes);
      rmSync(join(src, rel));
      symlinkSync(extFile, join(src, rel));
    }],
  ];
  for (const [label, fn] of cases) {
    const made = buildZip(fn);
    try {
      const report = validateZipAgainstPackage(made.zipPath, pkgDir, allowlist);
      assertEqual(report.ok, false, `${label}: ZIP check must fail`);
      assert(report.errors.length > 0, `${label}: error reason reported`);
    } finally {
      made.cleanup();
    }
  }
});

test("R2-04-FIX codex config.toml and qoder settings.json dangling/existing external symlinks never create or modify external files", async () => {
  for (const kind of ["codex-config", "qoder-settings", "codex-dangling", "qoder-dangling"] as const) {
    const home = makeTempDir("r2fix-fake-home-");
    writeFileSync(join(home, "personal-marker.txt"), "PERSONAL_MARKER");
    const root = (await import("../../scripts/lib/hosts.mjs")).createIsolatedRunRoot(`r2fix-${kind}`);
    const outside = makeTempDir("r2fix-host-outside-");
    const extFile = join(outside, `${kind}-target.toml`);
    const existing = !kind.endsWith("dangling");
    if (existing) writeFileSync(extFile, "EXTERNAL_ORIGINAL_CONTENT\n");
    if (kind.startsWith("codex")) {
      mkdirSync(join(root, "codex-home"), { recursive: true });
      symlinkSync(extFile, join(root, "codex-home", "config.toml"));
    } else {
      mkdirSync(join(root, "qoder-config"), { recursive: true });
      symlinkSync(extFile, join(root, "qoder-config", "settings.json"));
    }
    const script = `
      import { setupCodexIsolated, setupQoderIsolated, cleanupIsolatedRun } from ${JSON.stringify(pathToFileURL(join(repoRoot, "scripts/lib/hosts.mjs")).href)};
      import { existsSync } from "node:fs";
      let err = null;
      try {
        if (${JSON.stringify(kind)}.startsWith("codex")) setupCodexIsolated({ root: ${JSON.stringify(root)}, workspace: ${JSON.stringify(join(root, "ws"))} });
        else setupQoderIsolated({ root: ${JSON.stringify(root)}, workspace: ${JSON.stringify(join(root, "ws"))} });
      } catch (e) { err = String(e?.message ?? e); }
      const cleaned = cleanupIsolatedRun(${JSON.stringify(root)});
      console.log(JSON.stringify({ err, cleaned, externalExists: existsSync(${JSON.stringify(extFile)}) }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 30000,
    });
    assertEqual(res.status, 0, `${kind} probe script ran: ${res.stderr}`);
    const out = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
    assert(out.err, `${kind}: setup reported boundary error instead of silently cleaning`);
    assert(out.cleaned, `${kind}: owned isolated root cleaned`);
    if (existing) assertEqual(readFileSync(extFile, "utf8"), "EXTERNAL_ORIGINAL_CONTENT\n", `${kind}: external existing file unchanged`);
    else assertEqual(existsSync(extFile), false, `${kind}: external dangling target not created`);
    assertEqual(out.externalExists, existing, `${kind}: external path state matches initial state`);
  }
});

test("R2-02-FIX file boundary matrix across safe-fs operations (9 boundary classes)", async () => {
  let safeFs: any = null;
  try {
    safeFs = await import("../../scripts/lib/safe-fs.mjs");
  } catch {}
  assert(safeFs && typeof safeFs.safeWriteFile === "function", "shared safe-fs module is available");

  const root = makeTempDir("r2fix-matrix-root-");
  const outside = makeTempDir("r2fix-matrix-outside-");
  const results: Array<[string, boolean, boolean]> = [];
  const record = (name: string, expectedAllow: boolean, fn: () => unknown) => {
    let allowed = true;
    try {
      fn();
    } catch {
      allowed = false;
    }
    results.push([name, expectedAllow, allowed]);
  };

  record("legal position", true, () => safeFs.safeWriteFile(root, "ok/a.json", "hello\n"));
  record("unapproved position", false, () => safeFs.safeWriteFile(root, "../escape.json", "bad\n"));

  const linkDirTarget = join(outside, "linked-dir");
  mkdirSync(linkDirTarget, { recursive: true });
  symlinkSync(linkDirTarget, join(root, "mid-link"), "dir");
  record("intermediate directory symlink", false, () => safeFs.safeWriteFile(root, "mid-link/a.txt", "x\n"));

  const victim = join(outside, "victim.txt");
  writeFileSync(victim, "KEEP\n");
  symlinkSync(victim, join(root, "final-link.txt"));
  record("final file symlink", false, () => safeFs.safeWriteFile(root, "final-link.txt", "overwrite\n"));

  const danglingVictim = join(outside, "dangling-victim.txt");
  symlinkSync(danglingVictim, join(root, "dangling-link.txt"));
  record("dangling symlink", false, () => safeFs.safeWriteFile(root, "dangling-link.txt", "create\n"));

  writeFileSync(join(root, "existing-conflict.txt"), "ORIGINAL\n");
  record("existing file conflict", false, () => safeFs.safeWriteFile(root, "existing-conflict.txt", "replace\n", { mode: "create-new" }));

  const realDir = join(root, "boundary-dir");
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(realDir, "keep.txt"), "KEEP-DIR\n");
  const replacedDir = join(root, "boundary-dir-moved");
  cpSync(realDir, replacedDir, { recursive: true });
  rmSync(realDir, { recursive: true, force: true });
  symlinkSync(linkDirTarget, realDir, "dir");
  record("directory boundary replacement", false, () => safeFs.safeEnsureDir(root, "boundary-dir/new/sub"));

  record("state after refusal untouched", true, () => {
    assertEqual(readFileSync(victim, "utf8"), "KEEP\n", "victim untouched");
    assertEqual(existsSync(danglingVictim), false, "dangling victim still absent");
    assertEqual(readFileSync(join(root, "existing-conflict.txt"), "utf8"), "ORIGINAL\n", "conflict file unchanged");
    assertEqual(statSync(join(root, "existing-conflict.txt")).isFile(), true, "regular file preserved");
  });

  record("cleanup owned scope only", true, () => {
    const owned = safeFs.safeEnsureDir(root, "owned-clean");
    safeFs.safeWriteFile(owned, "inside.txt", "owned\n");
    const externalSub = join(outside, "outside-keep");
    mkdirSync(externalSub, { recursive: true });
    writeFileSync(join(externalSub, "keep.txt"), "EXTERNAL-KEEP\n");
    symlinkSync(externalSub, join(owned, "link-to-external"), "dir");
    safeFs.safeCleanDir(root, "owned-clean");
    assert(!existsSync(owned), "owned dir cleaned");
    assertEqual(readFileSync(join(externalSub, "keep.txt"), "utf8"), "EXTERNAL-KEEP\n", "external target not deleted through child symlink");
  });

  for (const [name, expected, actual] of results) assertEqual(actual, expected, `matrix case ${name}: expected allow=${expected}`);
});

test("R2-03-PASS CLI authorization boundary has no regression in both built packages", () => {
  for (const entry of [codexCliEntry, qoderCliEntry]) {
    const cwd = makeTempDir("r2fix-r203-cwd-");
    writeFileSync(join(cwd, "a.json"), JSON.stringify([{ id: "1", v: "x" }]));
    writeFileSync(join(cwd, "rules.json"), JSON.stringify({ rulesVersion: 1, fieldTypes: { id: { type: "string", required: true }, v: { type: "string", required: true } } }));
    const ok = spawnSync(process.execPath, [entry, "verify", "dataset", "--json", "--input", "-"], {
      cwd,
      input: JSON.stringify(makeRequest("r203-ok", { actualRef: "a.json", keyFields: ["id"], rulesRef: "rules.json" })),
      encoding: "utf8",
      timeout: 30000,
    });
    assertEqual(ok.status, 0, `approved CLI dataset works: ${ok.stdout}`);
    const outsideDir = makeTempDir("r2fix-r203-out-");
    writeFileSync(join(outsideDir, "req.json"), JSON.stringify(makeRequest("r203-bad", { actualRef: "a.json" })));
    const bad = spawnSync(process.execPath, [entry, "plugin", "doctor", "--json", "--input", join(outsideDir, "req.json")], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
    });
    assertEqual(bad.status, 3, "outside request file remains blocked");
    assertEqual(JSON.parse(bad.stdout).issues[0].code, "SCOPE_DENIED", "outside request SCOPE_DENIED");
  }
});

test("R2-02-FIX safe-fs overwrite truncates longer existing file so no trailing residue survives", async () => {
  const safeFs = await import("../../scripts/lib/safe-fs.mjs");
  const root = makeTempDir("r2fix-trunc-root-");
  safeFs.safeWriteFile(root, "data.json", JSON.stringify({ value: "x".repeat(500), extra: [1, 2, 3] }));
  const shortText = `${JSON.stringify({ value: "ok" })}\n`;
  safeFs.safeWriteFile(root, "data.json", shortText);
  assertEqual(readFileSync(join(root, "data.json"), "utf8"), shortText, "short overwrite leaves exact bytes with no trailing residue");
});
