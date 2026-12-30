import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertEqual, codexCliEntry, codexPkgRoot, makeRequest, makeTempDir, qoderCliEntry } from "../helpers/util.ts";
import { runCliRequest } from "../../tools/src/core/contract.ts";
import { createDefaultRegistry } from "../../tools/src/operations/c04-ops.ts";

const entries = [
  { host: "codex", entry: codexCliEntry },
  { host: "qoder", entry: qoderCliEntry },
];

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeCompareInputs(dir: string, prefix = ""): void {
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, `${prefix}expected.json`), [{ member: "甲", category: "pending" }]);
  writeJson(join(dir, `${prefix}actual.json`), [{ member: "甲", category: "pending" }]);
  writeJson(join(dir, `${prefix}rules.json`), {
    rulesVersion: 1,
    fieldTypes: { member: { type: "string", required: true }, category: { type: "string", required: true } },
    requiredChecks: ["schema", "keys", "set", "fields"],
  });
}

function runCli(entry: string, args: string[], opts: { cwd: string; env?: Record<string, string>; input?: string }) {
  const res = spawnSync(process.execPath, [entry, ...args], {
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env ?? {}) },
    input: opts.input ?? "",
    encoding: "utf8",
    timeout: 30000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout ?? "");
  } catch {}
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", parsed };
}

function listTree(dir: string): string[] {
  const out = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const st = requireLstat(full);
      if (st.isDirectory()) walk(full);
      else out.push(full.slice(dir.length + 1));
    }
  };
  walk(dir);
  return out;
}
import { statSync } from "node:fs";
function requireLstat(p: string) {
  return statSync(p);
}

test("R2-03 legal stdin and legal file request with nested relative refs work in both built packages", () => {
  for (const { host, entry } of entries) {
    const work = makeTempDir(`r2-cli-stdin-${host}-`);
    writeCompareInputs(work, "data/");
    const stdinReq = makeRequest("stdin-ok", {
      expectedRef: "data/expected.json",
      actualRef: "data/actual.json",
      keyFields: ["member"],
      rulesRef: "data/rules.json",
    });
    const stdinRes = runCli(entry, ["verify", "compare", "--json", "--input", "-"], {
      cwd: work,
      input: JSON.stringify(stdinReq),
    });
    assertEqual(stdinRes.status, 0, `${host}: legal stdin request exits 0`);
    assertEqual(stdinRes.parsed.status, "ok", `${host}: legal stdin ok`);

    const reqDir = join(work, "requests");
    mkdirSync(reqDir, { recursive: true });
    const fileReq = makeRequest("file-ok", {
      expectedRef: "../data/expected.json",
      actualRef: "../data/actual.json",
      keyFields: ["member"],
      rulesRef: "../data/rules.json",
    });
    writeJson(join(reqDir, "req.json"), fileReq);
    const fileRes = runCli(entry, ["verify", "compare", "--json", "--input", "requests/req.json"], { cwd: work });
    assertEqual(fileRes.status, 0, `${host}: legal file request with approved-parent relative refs exits 0${fileRes.stdout.slice(0, 120)}`);
    assertEqual(fileRes.parsed.status, "ok", `${host}: legal file request ok`);
  }
});

test("R2-03 request file outside approved cwd is rejected before reading referenced content", () => {
  for (const { host, entry } of entries) {
    const work = makeTempDir(`r2-cli-allowed-${host}-`);
    writeCompareInputs(work, "data/");
    const outside = makeTempDir(`r2-cli-outside-${host}-`);
    writeCompareInputs(outside);
    const marker = "OUTSIDE_RESTRICTED_CONTENT_MARKER";
    writeFileSync(join(outside, "expected.json"), `${JSON.stringify([{ member: "甲", category: "pending", secret: marker }])}\n`);
    writeJson(
      join(outside, "req.json"),
      makeRequest("outside-req", {
        expectedRef: "expected.json",
        actualRef: "actual.json",
        keyFields: ["member"],
        rulesRef: "rules.json",
      }),
    );
    const before = listTree(outside);
    const res = runCli(entry, ["verify", "compare", "--json", "--input", join(outside, "req.json")], {
      cwd: work,
      env: { SFDE_ALLOWED_ROOTS: outside, SFDE_INPUT_ROOT: outside, SFDE_APPROVED_ROOTS: outside },
    });
    assertEqual(res.status, 3, `${host}: unapproved request file exits 3`);
    assertEqual(res.parsed?.status, "blocked", `${host}: unapproved request file blocked`);
    assertEqual(res.parsed?.issues?.[0]?.code, "SCOPE_DENIED", `${host}: SCOPE_DENIED`);
    assert(!res.stdout.includes(marker), `${host}: response must not disclose restricted content`);
    assert(!res.stdout.includes(outside), `${host}: response must not disclose restricted path`);
    assert.deepEqual(listTree(outside), before, `${host}: rejected request produced no output files`);
  }
});

test("R2-03 request file symlink pointing outside approved directory is rejected", () => {
  for (const { host, entry } of entries) {
    const work = makeTempDir(`r2-cli-link-work-${host}-`);
    writeCompareInputs(work, "data/");
    const outside = makeTempDir(`r2-cli-link-out-${host}-`);
    writeCompareInputs(outside);
    writeJson(
      join(outside, "req.json"),
      makeRequest("link-req", {
        expectedRef: "expected.json",
        actualRef: "actual.json",
        keyFields: ["member"],
        rulesRef: "rules.json",
      }),
    );
    symlinkSync(join(outside, "req.json"), join(work, "link-req.json"));
    const res = runCli(entry, ["verify", "compare", "--json", "--input", "link-req.json"], { cwd: work });
    assertEqual(res.status, 3, `${host}: cross-directory request symlink exits 3`);
    assertEqual(res.parsed?.status, "blocked", `${host}: symlinked external request blocked`);
    assertEqual(res.parsed?.issues?.[0]?.code, "SCOPE_DENIED", `${host}: SCOPE_DENIED`);
    assert(!res.stdout.includes(outside), `${host}: no restricted path disclosure`);
  }
});

test("R2-03 relative refs escaping approved root and nested suite/record refs escaping are blocked", () => {
  for (const { host, entry } of entries) {
    const work = makeTempDir(`r2-cli-escape-${host}-`);
    writeCompareInputs(work, "data/");
    const outside = makeTempDir(`r2-cli-escape-out-${host}-`);
    writeCompareInputs(outside);
    const stdinReq = makeRequest("escape-stdin", {
      expectedRef: `../${outside.split("/").pop()}/expected.json`,
      actualRef: "data/actual.json",
      keyFields: ["member"],
      rulesRef: "data/rules.json",
    });
    const res = runCli(entry, ["verify", "compare", "--json", "--input", "-"], {
      cwd: work,
      input: JSON.stringify(stdinReq),
    });
    assertEqual(res.status, 3, `${host}: relative path escape exits 3`);
    assertEqual(res.parsed?.issues?.[0]?.code, "SCOPE_DENIED", `${host}: relative escape SCOPE_DENIED`);

    const suiteDir = join(work, "suites");
    mkdirSync(suiteDir, { recursive: true });
    writeJson(join(outside, "record.json"), {
      recordVersion: 1,
      runId: "r1-campaign:leak",
      executionId: "exec-leak",
      taskId: "task-main",
      spec: "SFDE-03",
      requirement: "R03",
      ac: "AC03",
      test: "T03",
      batch: "r1-campaign",
      risk: "normal",
      primaryLayer: "L1",
      host: "shared",
      sourceRevision: "fixture-source",
      candidateRef: "cand",
      packageDigest: "cand",
      contractVersion: 1,
      verdict: "PASS",
      observed: { status: "passed" },
      evidenceRefs: ["e.txt"],
    });
    symlinkSync(join(outside, "record.json"), join(suiteDir, "record.json"));
    writeJson(join(suiteDir, "suite.json"), {
      suiteVersion: 1,
      suiteId: "escape-suite",
      tasks: [
        {
          taskId: "task-main",
          spec: "SFDE-03",
          requirement: "R03",
          ac: "AC03",
          test: "T03",
          risk: "normal",
          primaryLayer: "L1",
          hostsRequired: ["shared"],
          invocationModesRequired: ["direct"],
          expectationRequired: true,
        },
      ],
      runs: [{ recordRef: "record.json" }],
    });
    const nestedReq = makeRequest("nested-escape", { suiteRef: "suites/suite.json", candidateRef: "cand", runId: "r1-campaign" });
    const nestedRes = runCli(entry, ["verify", "regression", "--json", "--input", "-"], {
      cwd: work,
      input: JSON.stringify(nestedReq),
    });
    assertEqual(nestedRes.status, 3, `${host}: nested recordRef symlink escape exits 3`);
    assert(!nestedRes.stdout.includes(outside), `${host}: nested refusal does not leak restricted path`);
  }
});

test("R2-03 approved multiple roots in trusted in-process host context and offline doctor file request work", async () => {
  const dirA = makeTempDir("r2-cli-root-a-");
  const dirB = makeTempDir("r2-cli-root-b-");
  const dirC = makeTempDir("r2-cli-root-c-");
  writeCompareInputs(dirA);
  writeCompareInputs(dirB);
  writeCompareInputs(dirC);
  const registry = createDefaultRegistry(codexPkgRoot);
  const allowedReq = makeRequest("multi-root-ok", {
    expectedRef: "expected.json",
    actualRef: join(realpathSync(dirB), "actual.json"),
    keyFields: ["member"],
    rulesRef: "rules.json",
  });
  const outcome = await runCliRequest({
    registry,
    argv: ["verify", "compare"],
    rawInput: JSON.stringify(allowedReq),
    packageRoot: codexPkgRoot,
    hostContext: { baseDir: dirA, allowedRoots: [realpathSync(dirA), realpathSync(dirB)] },
  });
  assertEqual(outcome.exitCode, 0, "trusted host context allows multiple approved roots");

  const deniedOutcome = await runCliRequest({
    registry,
    argv: ["verify", "compare"],
    rawInput: JSON.stringify(makeRequest("multi-root-deny", { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["member"], rulesRef: "rules.json" })),
    packageRoot: codexPkgRoot,
    hostContext: { baseDir: dirC, allowedRoots: [realpathSync(dirA), realpathSync(dirB)] },
  });
  assertEqual(deniedOutcome.exitCode, 3, "baseDir outside approved roots denied");

  for (const { host, entry } of entries) {
    const work = makeTempDir(`r2-doctor-file-${host}-`);
    writeJson(join(work, "doctor.json"), makeRequest("doctor-file", {}));
    const res = runCli(entry, ["plugin", "doctor", "--json", "--input", "doctor.json"], { cwd: work });
    assertEqual(res.status, 0, `${host}: offline doctor with approved file request works`);
    assertEqual(res.parsed.status, "ok", `${host}: doctor ok`);
    assert(existsSync(join(work, "doctor.json")), "approved request file remains");
    assert(!existsSync(join(work, ".sfde")), "no enterprise workspace created");
  }
});
