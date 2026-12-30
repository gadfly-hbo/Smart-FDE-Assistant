// B02 test-only subprocess runner: constructs an in-process trusted HostBindingBroker from a test policy file
// (explicit test substitute; never shipped and never a product authority channel).
import { readFileSync } from "node:fs";
import { createDefaultRegistry } from "../../tools/src/operations/c04-ops.ts";
import { runCliRequest } from "../../tools/src/core/contract.ts";
import { HostBindingBroker, requiredActionForOperation } from "../../tools/src/core/binding.ts";
import { repoRoot } from "./b02-harness.ts";

const specPath = process.argv[2];
if (!specPath) { process.stderr.write("usage: b02-bound-spawn.ts <spec.json>\n"); process.exit(64); }
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const broker = new HostBindingBroker({ hostKind: "qoder" });
const bindingRef = broker.addBinding({
  host: spec.policy?.host ?? "qoder",
  sessionId: spec.policy?.sessionId ?? "spawn-session",
  projectScope: spec.policy?.projectScope ?? "*",
  allowedRoots: spec.policy?.allowedRoots ?? [],
  actions: spec.policy?.actions ?? ["*"],
  expiresAt: spec.policy?.expiresAt ?? Date.now() + 3600_000,
  enterpriseRef: spec.policy?.enterpriseRef,
});
const registry = createDefaultRegistry(repoRoot);
const resolver = broker.createOperationResolver(requiredActionForOperation);
const envelope = { contractVersion: 1, requestId: spec.requestId ?? `spawn-${Math.random().toString(36).slice(2, 8)}`, ...spec.envelope, bindingRef };
const outcome = await runCliRequest({
  registry, argv: spec.argv, rawInput: JSON.stringify(envelope), packageRoot: repoRoot,
  bindingResolver: resolver, hostContext: spec.hostContext,
});
process.stdout.write(`${JSON.stringify({ status: outcome.response.status, exitCode: outcome.exitCode, response: outcome.response, bindingRef })}\n`);
process.exitCode = outcome.exitCode;
