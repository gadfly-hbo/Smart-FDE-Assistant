import { readFileSync, writeFileSync , realpathSync} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OperationRegistry } from "../../tools/src/core/registry.ts";
import { runCliRequest } from "../../tools/src/core/contract.ts";

const registry = new OperationRegistry();

registry.register({
  name: "query.empty",
  cli: ["query", "empty"],
  ownerSpec: "SFDE-01-TEST-STUB",
  summary: "合法空查询测试替身（不随发行包分发）",
  inputSchema: { type: "object", additionalProperties: false },
  status: "implemented",
  readOnly: true,
  requiresBinding: true,
  idempotent: true,
  handler: () => ({ status: "ok", data: { items: [] } }),
});

registry.register({
  name: "probe.write",
  cli: ["probe", "write"],
  ownerSpec: "SFDE-01-TEST-STUB",
  summary: "拒绝后副作用探针写操作（仅测试替身）",
  inputSchema: {
    type: "object",
    required: ["path"],
    properties: { path: { type: "string", minLength: 1 } },
    additionalProperties: false,
  },
  status: "implemented",
  readOnly: false,
  requiresBinding: true,
  idempotent: true,
  handler: (ctx) => {
    writeFileSync((ctx.request.input as { path: string }).path, "SIDE_EFFECT_CREATED\n", "utf8");
    return { status: "ok", data: { written: true } };
  },
});

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const group = argv[0] ?? "";
  const action = argv[1] ?? "";
  let raw = "";
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--input" && argv[i + 1] !== undefined) {
      raw = argv[i + 1] === "-" ? readFileSync(0, "utf8") : readFileSync(argv[i + 1], "utf8");
    }
  }
  const packageRoot = resolve(fileURLToPath(import.meta.url), "../../..");
  const outcome = await runCliRequest({
    registry,
    argv: [group, action],
    rawInput: raw,
    packageRoot,
  });
  process.stdout.write(`${outcome.stdout}\n`);
  return outcome.exitCode;
}

function isMainEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
