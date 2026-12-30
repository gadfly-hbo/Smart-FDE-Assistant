import { validateSchema } from "./json-schema.ts";
import type { JsonSchema, OperationDefinition, OperationHandler, OperationResult } from "./types.ts";
import { ISSUE_CODES, makeIssue } from "./errors.ts";

export class RegistryError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RegistryError";
    this.code = code;
  }
}

export class OperationRegistry {
  private byName = new Map<string, OperationDefinition>();
  private byCli = new Map<string, OperationDefinition>();

  register(def: OperationDefinition): void {
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(def.name)) {
      throw new RegistryError("INVALID_OPERATION_NAME", `操作名必须使用点分隔小写标识: ${def.name}`);
    }
    if (def.cli.length !== 2 || def.cli.some((s) => !/^[a-z][a-z0-9_-]*$/.test(s))) {
      throw new RegistryError("INVALID_OPERATION_CLI", `CLI 路径无效: ${def.name}`);
    }
    if (this.byName.has(def.name)) {
      throw new RegistryError("DUPLICATE_OPERATION", `重复的操作名: ${def.name}`);
    }
    const cliKey = def.cli.join(" ");
    if (this.byCli.has(cliKey)) {
      throw new RegistryError("DUPLICATE_OPERATION_CLI", `重复的 CLI 命令: ${cliKey}`);
    }
    if (def.status === "implemented" && typeof def.handler !== "function") {
      throw new RegistryError("MISSING_HANDLER", `已实现操作缺少处理入口: ${def.name}`);
    }
    if (validateSchema({ type: "object" }, def.inputSchema).valid === false) {
      throw new RegistryError("INVALID_SCHEMA", `操作输入 Schema 无效: ${def.name}`);
    }
    this.byName.set(def.name, def);
    this.byCli.set(cliKey, def);
  }

  getByName(name: string): OperationDefinition | undefined {
    return this.byName.get(name);
  }

  getByCli(group: string, action: string): OperationDefinition | undefined {
    return this.byCli.get(`${group} ${action}`);
  }

  list(): OperationDefinition[] {
    return [...this.byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  listCli(): OperationDefinition[] {
    return this.list().sort((a, b) => a.cli.join(" ").localeCompare(b.cli.join(" ")));
  }

  capabilities(): Record<string, unknown> {
    return {
      contractVersion: 1,
      operations: this.listCli().map((op) => ({
        operation: op.name,
        cli: op.cli,
        ownerSpec: op.ownerSpec,
        summary: op.summary,
        status: op.status,
        readOnly: op.readOnly,
        requiresBinding: op.requiresBinding,
        idempotent: op.idempotent,
      })),
    };
  }
}

export function notImplementedHandler(def: OperationDefinition): OperationHandler {
  return (): OperationResult => ({
    status: "blocked",
    data: null,
    issues: [
      makeIssue(
        ISSUE_CODES.CAPABILITY_NOT_AVAILABLE,
        def.name,
        "never",
        `本批次未实现操作 ${def.name}（主责 ${def.ownerSpec}）`,
      ),
    ],
  });
}

export function defineUnimplemented(
  partial: Omit<OperationDefinition, "status" | "handler" | "readOnly" | "requiresBinding" | "idempotent" | "inputSchema" | "outputDataSchema"> &
    Partial<Pick<OperationDefinition, "inputSchema" | "outputDataSchema" | "readOnly" | "requiresBinding" | "idempotent">>,
): OperationDefinition {
  const def: OperationDefinition = {
    ...partial,
    inputSchema: partial.inputSchema ?? { type: "object" },
    status: "not_implemented",
    readOnly: partial.readOnly ?? true,
    requiresBinding: partial.requiresBinding ?? false,
    idempotent: partial.idempotent ?? false,
  };
  def.handler = notImplementedHandler(def);
  return def;
}

export function validateInputSchema(schema: JsonSchema, input: unknown): { ok: boolean; messages: string[] } {
  const res = validateSchema(schema, input);
  return {
    ok: res.valid,
    messages: res.errors.map((e) => `${e.path} ${e.keyword}: ${e.message}`),
  };
}
