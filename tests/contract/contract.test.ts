import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostBindingBroker } from "../../tools/src/core/binding.ts";
import { OperationRegistry } from "../../tools/src/core/registry.ts";
import { RegistryError } from "../../tools/src/core/registry.ts";
import { runCliRequest } from "../../tools/src/core/contract.ts";
import { validateSchema } from "../../tools/src/core/json-schema.ts";
import {
  assertEqual,
  codexCliEntry,
  makeRequest,
  makeTempDir,
  readJson,
  repoRoot,
  runSfdeJson,
  runSfdeRaw,
  writeTempJson,
} from "../helpers/util.ts";

const baseInput = { sumFields: [] };

test("C04 schemas are valid and response envelope validates", () => {
  const res = runSfdeJson(codexCliEntry, "plugin", "doctor", makeRequest("schema-1", { checks: ["connection"] }));
  assertEqual(res.exitCode, 0, "doctor connection check exits 0");
  assert.deepEqual(res.schemaErrors, [], "response matches response envelope schema");
  assertEqual(res.parsed.status, "ok", "status ok");
  assertEqual(res.parsed.operation, "plugin.doctor", "dot operation name");
  assert(Array.isArray(res.parsed.evidenceRefs), "evidenceRefs present");
});

test("C04 invalid JSON and missing fields return blocked INVALID_INPUT with exact exit code", () => {
  const invalid = runSfdeJson(codexCliEntry, "plugin", "doctor", "{not-json");
  assertEqual(invalid.exitCode, 3, "invalid JSON exit 3");
  assertEqual(invalid.parsed.status, "blocked", "invalid JSON blocked");
  assertEqual(invalid.parsed.requestId, null, "requestId null when unparseable");
  assertEqual(invalid.parsed.issues[0].code, "INVALID_INPUT", "INVALID_INPUT code");
  assertEqual(invalid.schemaErrors.length, 0, "error response conforms envelope schema");

  const missingId = runSfdeJson(codexCliEntry, "plugin", "doctor", { contractVersion: 1, input: {} });
  assertEqual(missingId.exitCode, 3, "missing requestId exit 3");
  assertEqual(missingId.parsed.issues[0].code, "INVALID_INPUT", "missing requestId INVALID_INPUT");
  assertEqual(missingId.parsed.requestId, null, "missing requestId response null");

  const missingVersion = runSfdeJson(codexCliEntry, "plugin", "doctor", { requestId: "r-x", input: {} });
  assertEqual(missingVersion.exitCode, 3, "missing contractVersion exit 3");
  assertEqual(missingVersion.parsed.requestId, "r-x", "valid requestId preserved");
  assertEqual(missingVersion.parsed.issues[0].code, "INVALID_INPUT", "missing contractVersion code");

  const missingInput = runSfdeJson(codexCliEntry, "plugin", "doctor", { contractVersion: 1, requestId: "r-y" });
  assertEqual(missingInput.exitCode, 3, "missing input exit 3");
  assertEqual(missingInput.parsed.issues[0].code, "INVALID_INPUT", "missing input code");
});

test("C04 unknown major version returns CONTRACT_INCOMPATIBLE", () => {
  const res = runSfdeJson(codexCliEntry, "verify", "schema", {
    contractVersion: 2,
    requestId: "future-1",
    input: { schemaRef: "a", actualRef: "b" },
  });
  assertEqual(res.exitCode, 3, "incompatible version blocked exit 3");
  assertEqual(res.parsed.status, "blocked", "blocked status");
  assertEqual(res.parsed.issues[0].code, "CONTRACT_INCOMPATIBLE", "CONTRACT_INCOMPATIBLE");
  assertEqual(res.parsed.contractVersion, 1, "response reports supported major version");
  assertEqual(res.parsed.data, null, "data null when unsafe to return");
});

test("C04 input cannot override bindingRef and unknown operations fail cleanly", () => {
  const override = runSfdeJson(codexCliEntry, "plugin", "doctor", makeRequest("r-1", { bindingRef: "forged" }));
  assertEqual(override.exitCode, 3, "input bindingRef override blocked");
  assertEqual(override.parsed.issues[0].code, "INVALID_INPUT", "INVALID_INPUT on input.bindingRef");
  assertEqual(override.parsed.data, null, "no data returned");

  const unknown = runSfdeJson(codexCliEntry, "nope", "nothing", makeRequest("r-2", {}));
  assertEqual(unknown.exitCode, 3, "unknown op exit 3");
  assertEqual(unknown.parsed.status, "blocked", "unknown op blocked");
  assertEqual(unknown.parsed.issues[0].code, "INVALID_INPUT", "unknown op INVALID_INPUT");

  // B03-1C-02-B1: all three reference.* operations are implemented behind the dedicated trusted approval
  // (no C04 operation remains declared-only). Without a trusted binding each fails closed SCOPE_DENIED —
  // never reported as a missing capability or as permission for an unimplemented operation.
  for (const [action, input] of [["check", { references: [{ ref: "synth-ref" }] }], ["verify", { references: [{ ref: "synth-ref", expectedVersion: "v1" }] }]] as const) {
    const noBinding = runSfdeJson(codexCliEntry, "reference", action, makeRequest(`r-3-${action}`, input));
    assertEqual(noBinding.exitCode, 3, `${action} without trusted binding exit 3`);
    assertEqual(noBinding.parsed.status, "blocked", `${action} blocked`);
    assertEqual(noBinding.parsed.issues[0].code, "SCOPE_DENIED", `${action} fails closed: no binding, no dedicated approval`);
    assertEqual(noBinding.parsed.data, null, `${action} no data on denial`);
    const badShape = runSfdeJson(codexCliEntry, "reference", action, makeRequest(`r-3-${action}-bad`, { references: [] }));
    assertEqual(badShape.parsed.issues[0].code, "INVALID_INPUT", `${action} empty references refused by the schema`);
    const authority = runSfdeJson(codexCliEntry, "reference", action, makeRequest(`r-3-${action}-auth`, { references: [{ ref: "synth-ref", enterpriseRef: "ent" }], operations: ["reference.check"] }));
    assertEqual(authority.parsed.issues[0].code, "INVALID_INPUT", `${action} authority fields in input rejected by the schema`);
  }
  const inspectNoBinding = runSfdeJson(codexCliEntry, "reference", "inspect", makeRequest("r-3b", { ref: "synth-ref", purpose: "verify-reuse" }));
  assertEqual(inspectNoBinding.exitCode, 3, "implemented reference.inspect without trusted binding exit 3");
  assertEqual(inspectNoBinding.parsed.issues[0].code, "SCOPE_DENIED", "reference.inspect fails closed: no binding, no dedicated approval, nothing looked up");
  assertEqual(inspectNoBinding.parsed.data, null, "no data on denial");
  const inspectBadInput = runSfdeJson(codexCliEntry, "reference", "inspect", makeRequest("r-3c", { ref: "synth-ref" }));
  assertEqual(inspectBadInput.parsed.issues[0].code, "INVALID_INPUT", "purpose is required (ref/purpose only)");
  const inspectAuthority = runSfdeJson(codexCliEntry, "reference", "inspect", makeRequest("r-3d", { ref: "synth-ref", purpose: "p", enterpriseRef: "ent", actions: ["reference.inspect"] }));
  assertEqual(inspectAuthority.parsed.issues[0].code, "INVALID_INPUT", "authority fields in input rejected by the schema");

  // SFDE-B02: workspace inspect is now implemented; without trusted host binding it fails closed SCOPE_DENIED.
  const noBinding = runSfdeJson(codexCliEntry, "workspace", "inspect", makeRequest("r-4", {}));
  assertEqual(noBinding.exitCode, 3, "implemented enterprise op without trusted binding exit 3");
  assertEqual(noBinding.parsed.status, "blocked", "no trusted binding blocked");
  assertEqual(noBinding.parsed.issues[0].code, "SCOPE_DENIED", "fails closed SCOPE_DENIED");
});

test("status and exit code mapping including partial, non-ok needs issues, safe retry guard", async () => {
  const registry = new OperationRegistry();
  registry.register({
    name: "test.partial",
    cli: ["test", "partial"],
    ownerSpec: "TEST",
    summary: "partial test",
    inputSchema: { type: "object" },
    status: "implemented",
    readOnly: false,
    requiresBinding: false,
    idempotent: false,
    handler: () => ({
      status: "partial",
      data: { done: 1 },
      issues: [{ code: "PENDING", scope: "one", retry: "safe", message: "not idempotent write" }],
    }),
  });
  registry.register({
    name: "test.noissues",
    cli: ["test", "noissues"],
    ownerSpec: "TEST",
    summary: "blocked without issues gets normalized issue",
    inputSchema: { type: "object" },
    status: "implemented",
    readOnly: true,
    requiresBinding: false,
    idempotent: true,
    handler: () => ({ status: "blocked", data: null }),
  });
  const res = await runCliRequest({
    registry,
    argv: ["test", "partial"],
    rawInput: JSON.stringify(makeRequest("p-1", {})),
    packageRoot: repoRoot,
  });
  assertEqual(res.exitCode, 2, "partial exit code is 2");
  assertEqual(res.response.status, "partial", "status partial");
  assertEqual(res.response.issues[0].retry, "after_check", "safe downgraded for non-idempotent operation");
  assertEqual(res.response.data !== null, true, "partial retains independent result");

  const res2 = await runCliRequest({
    registry,
    argv: ["test", "noissues"],
    rawInput: JSON.stringify(makeRequest("p-2", {})),
    packageRoot: repoRoot,
  });
  assertEqual(res2.exitCode, 3, "blocked exit code 3");
  assert(res2.response.issues.length > 0, "non-ok requires issues");
});

test("duplicate operation name or CLI path is rejected at registration", () => {
  const registry = new OperationRegistry();
  const base = {
    ownerSpec: "TEST",
    summary: "x",
    inputSchema: { type: "object" },
    status: "implemented" as const,
    readOnly: true,
    requiresBinding: false,
    idempotent: true,
    handler: () => ({ status: "ok" as const, data: {} }),
  };
  registry.register({ ...base, name: "a.one", cli: ["a", "one"] });
  assert.throws(
    () => registry.register({ ...base, name: "a.one", cli: ["a", "two"] }),
    (err: unknown) => err instanceof RegistryError && (err as RegistryError).code === "DUPLICATE_OPERATION",
    "duplicate operation name rejected",
  );
  assert.throws(
    () => registry.register({ ...base, name: "b.one", cli: ["a", "one"] }),
    (err: unknown) => err instanceof RegistryError && (err as RegistryError).code === "DUPLICATE_OPERATION_CLI",
    "duplicate CLI path rejected",
  );
});

function makeBoundRegistry(handled: { calls: string[] }): OperationRegistry {
  const registry = new OperationRegistry();
  registry.register({
    name: "query.empty",
    cli: ["query", "empty"],
    ownerSpec: "TEST",
    summary: "bound empty query test double",
    inputSchema: { type: "object" },
    status: "implemented",
    readOnly: true,
    requiresBinding: true,
    idempotent: true,
    handler: (ctx) => {
      handled.calls.push(`query.empty:${ctx.binding?.host ?? "none"}`);
      return { status: "ok", data: { items: [], host: ctx.binding?.host ?? null, projectScope: ctx.binding?.projectScope ?? null } };
    },
  });
  registry.register({
    name: "probe.write",
    cli: ["probe", "write"],
    ownerSpec: "TEST",
    summary: "bound write probe test double",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    status: "implemented",
    readOnly: false,
    requiresBinding: true,
    idempotent: false,
    handler: (ctx) => {
      handled.calls.push(`probe.write:${ctx.binding?.host ?? "none"}`);
      writeFileSync(String(ctx.request.input.path), "written");
      return { status: "ok", data: { written: true } };
    },
  });
  return registry;
}

test("trusted in-process binding resolver grants active binding, rejects expired, revoked, unknown, wrong host and action", async () => {
  const dir = makeTempDir("sfde-broker-");
  try {
    const broker = new HostBindingBroker({ hostKind: "codex" });
    const handled = { calls: [] as string[] };
    const registry = makeBoundRegistry(handled);
    const activeRef = broker.addBinding({
      host: "codex",
      sessionId: "sess-1",
      projectScope: "synthetic-project",
      allowedRoots: [dir],
      actions: ["read"],
      expiresAt: Date.now() + 60000,
    });
    const expiredRef = broker.addBinding({
      host: "codex",
      sessionId: "sess-2",
      projectScope: "synthetic-project",
      allowedRoots: [dir],
      actions: ["read"],
      expiresAt: Date.now() - 1000,
    });
    const revokedRef = broker.addBinding({
      host: "codex",
      sessionId: "sess-3",
      projectScope: "synthetic-project",
      allowedRoots: [dir],
      actions: ["read"],
      expiresAt: Date.now() + 60000,
    });
    broker.revoke(revokedRef);
    const wrongHostRef = broker.addBinding({
      host: "qoder",
      sessionId: "sess-4",
      projectScope: "synthetic-project",
      allowedRoots: [dir],
      actions: ["read"],
      expiresAt: Date.now() + 60000,
    });
    const resolver = broker.createResolver();
    const runBound = async (
      bindingRef: string | undefined,
      group: string,
      action: string,
      input: Record<string, unknown> = {},
      resolverOverride = resolver,
    ) => {
      const req: Record<string, unknown> = makeRequest("bound-1", input);
      if (bindingRef) req.bindingRef = bindingRef;
      const outcome = await runCliRequest({
        registry,
        argv: [group, action],
        rawInput: JSON.stringify(req),
        packageRoot: repoRoot,
        bindingResolver: resolverOverride,
        hostContext: { baseDir: dir, allowedRoots: [dir] },
      });
      return { code: outcome.exitCode, parsed: outcome.response as any };
    };

    const ok = await runBound(activeRef, "query", "empty");
    assertEqual(ok.code, 0, "active binding empty query exits 0");
    assertEqual(ok.parsed.status, "ok", "legal empty query ok");
    assert.deepEqual(ok.parsed.data.items, [], "empty set is [] not error");
    assertEqual(ok.parsed.data.host, "codex", "trusted binding identity reaches handler");

    const expired = await runBound(expiredRef, "query", "empty");
    assertEqual(expired.code, 3, "expired binding exit 3");
    assertEqual(expired.parsed.status, "blocked", "expired binding blocked");
    assertEqual(expired.parsed.issues[0].code, "SCOPE_DENIED", "expired binding SCOPE_DENIED");

    const revoked = await runBound(revokedRef, "query", "empty");
    assertEqual(revoked.code, 3, "revoked binding exit 3");
    assertEqual(revoked.parsed.issues[0].code, "SCOPE_DENIED", "revoked binding SCOPE_DENIED");

    const missing = await runBound(undefined, "query", "empty");
    assertEqual(missing.code, 3, "missing binding on enterprise op exit 3");
    assertEqual(missing.parsed.issues[0].code, "SCOPE_DENIED", "missing binding SCOPE_DENIED");

    const unknown = await runBound("b_unknown_123", "query", "empty");
    assertEqual(unknown.code, 3, "unknown binding exit 3");
    assertEqual(unknown.parsed.issues[0].code, "SCOPE_DENIED", "unknown binding SCOPE_DENIED");

    const wrongHost = await runBound(wrongHostRef, "query", "empty");
    assertEqual(wrongHost.code, 3, "wrong host binding exit 3");
    assertEqual(wrongHost.parsed.issues[0].code, "SCOPE_DENIED", "wrong host binding SCOPE_DENIED");

    const writeResolver = broker.createResolver({ requiredAction: "write" });
    const actionDenied = await runBound(activeRef, "query", "empty", {}, writeResolver);
    assertEqual(actionDenied.code, 3, "read-only binding cannot satisfy write action");
    assertEqual(actionDenied.parsed.issues[0].code, "SCOPE_DENIED", "action denied SCOPE_DENIED");

    // Expired binding must not trigger write handler side effect
    const sentinel = join(dir, "should-not-exist.txt");
    const deniedWrite = await runBound(expiredRef, "probe", "write", { path: sentinel });
    assertEqual(deniedWrite.code, 3, "expired binding blocks write");
    assertEqual(existsSync(sentinel), false, "denied request created no file side effect");
    assert(!handled.calls.some((c) => c.startsWith("probe.write")), "denied write handler never invoked");

    assert(broker.audit.some((a) => a.allowed === true), "broker audit records allowed call");
    assert(broker.audit.some((a) => a.allowed === false), "broker audit records denied call");
  } finally {
    // temp dir cleanup is intentionally left to OS temp cleanup for minimal diff; no files created in repo
  }
});

test("authority cannot come from env var, plain JSON bindingRef, file, or caller-supplied channel", async () => {
  const dir = makeTempDir("sfde-noauth-");
  const broker = new HostBindingBroker({ hostKind: "qoder" });
  const validRef = broker.addBinding({
    host: "qoder",
    sessionId: "sess-env",
    projectScope: "p",
    allowedRoots: [dir],
    actions: ["read"],
    expiresAt: Date.now() + 60000,
  });
  writeFileSync(join(dir, "binding.txt"), validRef);
  const handled = { calls: [] as string[] };
  const registry = makeBoundRegistry(handled);
  const prevEnv = {
    SFDE_BINDING_REF: process.env.SFDE_BINDING_REF,
    SFDE_BINDING_FILE: process.env.SFDE_BINDING_FILE,
    SFDE_HOST_BROKER_SOCKET: process.env.SFDE_HOST_BROKER_SOCKET,
    SFDE_SESSION_KEY_FD: process.env.SFDE_SESSION_KEY_FD,
  };
  process.env.SFDE_BINDING_REF = validRef;
  process.env.SFDE_BINDING_FILE = join(dir, "binding.txt");
  process.env.SFDE_HOST_BROKER_SOCKET = join(dir, "broker.sock");
  process.env.SFDE_SESSION_KEY_FD = "3";
  try {
    // Default CLI resolver ignores env/file and fails closed for any binding-dependent request.
    const envOnly = await runCliRequest({
      registry,
      argv: ["query", "empty"],
      rawInput: JSON.stringify(makeRequest("noauth-1", {})),
      packageRoot: repoRoot,
      hostContext: { baseDir: dir, allowedRoots: [dir] },
    });
    assertEqual(envOnly.exitCode, 3, "env/file bindingRef rejected exit 3");
    assertEqual(envOnly.response.issues[0].code, "SCOPE_DENIED", "SCOPE_DENIED when authority only in env/file");

    const plainRef = await runCliRequest({
      registry,
      argv: ["query", "empty"],
      rawInput: JSON.stringify(makeRequest("noauth-2", {}, { bindingRef: validRef })),
      packageRoot: repoRoot,
      hostContext: { baseDir: dir, allowedRoots: [dir] },
    });
    assertEqual(plainRef.exitCode, 3, "plain JSON bindingRef without trusted resolver exit 3");
    assertEqual(plainRef.response.issues[0].code, "SCOPE_DENIED", "forged plain bindingRef yields SCOPE_DENIED");
    assertEqual(handled.calls.length, 0, "default resolver never invokes handler");

    // Even env/socket settings cannot interfere once an in-process host resolver is injected.
    const trusted = broker.createResolver();
    const withTrusted = await runCliRequest({
      registry,
      argv: ["query", "empty"],
      rawInput: JSON.stringify(makeRequest("noauth-3", {}, { bindingRef: validRef })),
      packageRoot: repoRoot,
      bindingResolver: trusted,
      hostContext: { baseDir: dir, allowedRoots: [dir] },
    });
    assertEqual(withTrusted.exitCode, 0, "trusted resolver grants valid in-memory binding despite env");
    assertEqual(withTrusted.response.status, "ok", "trusted resolver ok");

    // Built CLI with forged bindingRef and env hints still denies and does not leak paths.
    const forced = runSfdeJson(codexCliEntry, "plugin", "doctor", makeRequest("noauth-4", {}, { bindingRef: validRef }), {
      cwd: dir,
      env: {
        SFDE_BINDING_REF: validRef,
        SFDE_BINDING_FILE: join(dir, "binding.txt"),
        SFDE_HOST_BROKER_SOCKET: join(dir, "broker.sock"),
        SFDE_SESSION_KEY_FD: "3",
      },
    });
    assertEqual(forced.exitCode, 3, "built CLI rejects bindingRef without trusted host context");
    assertEqual(forced.parsed.issues[0].code, "SCOPE_DENIED", "built CLI SCOPE_DENIED");
    assert(!forced.stdout.includes(dir), "denial does not disclose filesystem path");
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("C04 schema files validate against representative payloads", () => {
  const dir = makeTempDir("sfde-schema-");
  const schema = readJson(join(repoRoot, "schemas/v1/verify-compare-input.schema.json"));
  const good = validateSchema(schema, {
    expectedRef: "e.json",
    actualRef: "a.json",
    keyFields: ["id"],
    rulesRef: "r.json",
  });
  assert(good.valid, "valid verify compare input passes schema");
  const bad = validateSchema(schema, { expectedRef: "e.json", actualRef: "a.json", keyFields: [] });
  assert(!bad.valid, "empty keyFields rejected");
  void dir;
  void baseInput;
  void copyFileSync;
  void mkdtempSync;
  void readdirSync;
  void tmpdir;
  void writeTempJson;
  void readFileSync;
});
