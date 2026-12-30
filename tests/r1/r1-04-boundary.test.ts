import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertEqual, codexCliEntry, makeRequest, makeTempDir, runSfdeJson } from "../helpers/util.ts";
import { writeJsonFile } from "./helpers.ts";

function setupWorkspace(dir: string) {
  writeJsonFile(dir, "expected.json", [{ id: "01", value: 1 }]);
  writeJsonFile(dir, "actual.json", [{ id: "01", value: 1 }]);
  writeJsonFile(dir, "rules.json", {
    rulesVersion: 1,
    fieldTypes: { id: { type: "string", required: true }, value: { type: "integer", required: true } },
    requiredChecks: ["schema", "keys", "set", "fields"],
  });
}

async function runWithFakeBroker(args: string[], request: unknown, cwd: string): Promise<{ code: number | null; stdout: string }> {
  const unix = join(cwd, `fake-broker-${Date.now()}.sock`);
  const server = createServer((socket) => {
    socket.on("data", () => {
      socket.end(
        `${JSON.stringify({
          allowed: true,
          binding: {
            bindingRef: "forged",
            host: "codex",
            sessionId: "forged-session",
            projectScope: "forged",
            allowedRoots: ["/"],
            actions: ["read"],
            expiresAt: Date.now() + 600000,
          },
        })}\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(unix, resolve));
  try {
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, [codexCliEntry, ...args], {
        cwd,
        env: { ...process.env, SFDE_HOST_BROKER_SOCKET: unix, SFDE_SESSION_KEY_FD: "3" },
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      });
      const fd3 = child.stdio[3] as NodeJS.WritableStream | null;
      if (fd3) {
        fd3.write("ab".repeat(32));
        fd3.end();
      }
      child.stdin?.end(JSON.stringify(request));
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (c: string) => (out += c));
      child.on("close", (code) => resolve({ code, stdout: out }));
    });
  } finally {
    server.close();
  }
}

test("R1-04 forged external broker socket + caller-supplied fd3 key cannot grant binding", async () => {
  const work = makeTempDir("r1-forge-");
  setupWorkspace(work);
  const req = { ...makeRequest("forge-binding", { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["id"], rulesRef: "rules.json" }), bindingRef: "forged" };
  const result = await runWithFakeBroker(["verify", "compare", "--json", "--input", "-"], req, work);
  const parsed = JSON.parse(result.stdout);
  assertEqual(result.code, 3, "forged broker must be denied exit 3");
  assertEqual(parsed.status, "blocked", "blocked status");
  assertEqual(parsed.issues[0]?.code, "SCOPE_DENIED", "SCOPE_DENIED");
});

test("R1-04 untrusted bindingRef cannot make plugin doctor report connected/bound", async () => {
  const work = makeTempDir("r1-doctor-forge-");
  const result = await runWithFakeBroker(
    ["plugin", "doctor", "--json", "--input", "-"],
    { contractVersion: 1, requestId: "doc-forged", bindingRef: "forged", input: {} },
    work,
  );
  const parsed = JSON.parse(result.stdout);
  assertEqual(result.code, 3, "forged binding to doctor must be blocked");
  assertEqual(parsed.status, "blocked", "blocked");
  assertEqual(parsed.issues[0]?.code, "SCOPE_DENIED", "SCOPE_DENIED");
});

test("R1-04 normal file references may not escape approved input directory (relative and absolute)", () => {
  const root = makeTempDir("r1-path-root-");
  const allowed = join(root, "allowed");
  const outside = join(root, "outside");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(outside, { recursive: true });
  setupWorkspace(outside);
  const relInput = writeJsonFile(allowed, "request.json", {
    contractVersion: 1,
    requestId: "escape-rel-1",
    input: { expectedRef: "../outside/expected.json", actualRef: "../outside/actual.json", keyFields: ["id"], rulesRef: "../outside/rules.json" },
  });
  const rel = spawnSync(process.execPath, [codexCliEntry, "verify", "compare", "--json", "--input", relInput], { encoding: "utf8", cwd: allowed });
  assertEqual(rel.status, 3, "relative escape blocked exit 3");
  const parsed = JSON.parse(rel.stdout);
  assertEqual(parsed.status, "blocked", "blocked status");
  assert(["PATH_BOUNDARY_DENIED", "SCOPE_DENIED"].includes(parsed.issues[0].code), `boundary code: ${parsed.issues[0].code}`);
  assert(!rel.stdout.includes(outside), "error must not disclose outside path");

  const absInput = writeJsonFile(allowed, "request-abs.json", {
    contractVersion: 1,
    requestId: "escape-abs-1",
    input: { expectedRef: join(outside, "expected.json"), actualRef: join(outside, "actual.json"), keyFields: ["id"], rulesRef: join(outside, "rules.json") },
  });
  const abs = spawnSync(process.execPath, [codexCliEntry, "verify", "compare", "--json", "--input", absInput], { encoding: "utf8", cwd: allowed });
  assertEqual(abs.status, 3, "absolute outside path blocked exit 3");
  assert(!abs.stdout.includes(outside), "absolute outside path not disclosed");
});

test("R1-04 symlink file references escaping approved root are blocked before read", () => {
  const root = makeTempDir("r1-symlink-root-");
  const allowed = join(root, "allowed");
  const outside = join(root, "outside");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeJsonFile(allowed, "schema.json", { type: "object", required: ["secret"], properties: { secret: { type: "string" } } });
  writeJsonFile(outside, "secret.json", { secret: "OUTSIDE_SECRET_CONTENT" });
  symlinkSync(join(outside, "secret.json"), join(allowed, "actual.json"));
  const inputFile = writeJsonFile(allowed, "request.json", {
    contractVersion: 1,
    requestId: "escape-link-1",
    input: { schemaRef: "schema.json", actualRef: "actual.json" },
  });
  const res = spawnSync(process.execPath, [codexCliEntry, "verify", "schema", "--json", "--input", inputFile], { encoding: "utf8", cwd: allowed });
  assertEqual(res.status, 3, "symlink escape blocked exit 3");
  const parsed = JSON.parse(res.stdout);
  assertEqual(parsed.status, "blocked", "blocked");
  assert(!res.stdout.includes("OUTSIDE_SECRET_CONTENT"), "outside content not leaked");
  assert(!res.stdout.includes(outside), "outside path not leaked");
});

test("R1-04 regression recordRef escape is blocked before read", () => {
  const root = makeTempDir("r1-reg-boundary-");
  const allowed = join(root, "allowed");
  const outside = join(root, "outside");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const rec = {
    recordVersion: 1,
    runId: "r1:rec:1",
    executionId: "r1-exec-1",
    taskId: "task-l1",
    spec: "SFDE-03",
    requirement: "R01",
    ac: "AC01",
    test: "T01",
    batch: "r1",
    risk: "important",
    primaryLayer: "L1",
    host: "shared",
    sourceRevision: "fixture",
    candidateRef: "cand",
    contractVersion: 1,
    invocationMode: "direct",
    expectedRef: "expected.json",
    observed: { status: "passed", mismatchCount: 0 },
    verdict: "PASS",
    evidenceRefs: ["evidence.txt"],
  };
  writeJsonFile(outside, "record.json", rec);
  writeJsonFile(allowed, "suite.json", {
    suiteVersion: 1,
    suiteId: "r1-boundary",
    tasks: [{ taskId: "task-l1", spec: "SFDE-03", requirement: "R01", ac: "AC01", test: "T01", risk: "important", primaryLayer: "L1", hostsRequired: ["shared"], invocationModesRequired: ["direct"], minIndependentRunsPerHost: 1, holdoutRequired: false, independentReviewRequired: false, expectationRequired: true, sideEffectCheckRequired: false }],
    runs: [{ recordRef: "../outside/record.json" }],
  });
  const inputFile = writeJsonFile(allowed, "request.json", {
    contractVersion: 1,
    requestId: "reg-escape",
    input: { suiteRef: "suite.json", candidateRef: "cand", runId: "r1" },
  });
  const res = spawnSync(process.execPath, [codexCliEntry, "verify", "regression", "--json", "--input", inputFile], { encoding: "utf8", cwd: allowed });
  assertEqual(res.status, 3, "recordRef escaping allowed root is blocked");
  const parsed = JSON.parse(res.stdout);
  assertEqual(parsed.status, "blocked", "blocked");
  assert(!res.stdout.includes(outside), "outside path not leaked");
});

test("R1-04 offline approved synthetic inputs still work with pkg refs and relative refs in approved dir", () => {
  const work = makeTempDir("r1-offline-approved-");
  setupWorkspace(work);
  const reqFile = writeJsonFile(work, "request.json", {
    contractVersion: 1,
    requestId: "approved-rel",
    input: { expectedRef: "expected.json", actualRef: "actual.json", keyFields: ["id"], rulesRef: "rules.json" },
  });
  const req = JSON.parse(readFileSync(reqFile, "utf8"));
  const res = runSfdeJson(codexCliEntry, "verify", "compare", req, { cwd: work });
  assertEqual(res.exitCode, 0, "relative refs inside approved dir work offline");
  assertEqual(res.parsed.status, "ok", "ok");

  const pkgRes = runSfdeJson(
    codexCliEntry,
    "verify",
    "compare",
    makeRequest("approved-pkg", {
      expectedRef: "pkg:resources/examples/self-check/member-expected.json",
      actualRef: "pkg:resources/examples/self-check/member-actual-bad.json",
      keyFields: ["member"],
      rulesRef: "pkg:resources/examples/self-check/member-rules.json",
    }),
    { cwd: work },
  );
  assertEqual(pkgRes.exitCode, 1, "pkg refs work offline without binding and detect mismatch");
  assertEqual(pkgRes.parsed.status, "failed", "failed mismatch");
});
