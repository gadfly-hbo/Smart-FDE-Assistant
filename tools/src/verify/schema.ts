import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { validateSchema } from "../core/json-schema.ts";
import type { Difference, JsonSchema, OperationContext, OperationResult, UncheckedItem } from "../core/types.ts";
import {
  OperationError,
  isPlainRecord,
  loadSchemaFile,
  readJsonRef,
  refContextBaseDir,
} from "./io.ts";

export function runVerifySchema(ctx: OperationContext): OperationResult {
  const input = ctx.request.input as { schemaRef: string; actualRef: string };
  const refCtx = refContextBaseDir(ctx.packageRoot, ctx.hostContext);
  const { value: schemaValue } = readJsonRef(input.schemaRef, refCtx, "schemaRef");
  if (!isPlainRecord(schemaValue)) {
    throw new OperationError("blocked", ISSUE_CODES.INVALID_INPUT, "schemaRef", "schemaRef 必须指向 JSON Schema 对象");
  }
  const { value: actualValue } = readJsonRef(input.actualRef, refCtx, "actualRef");
  const schema = schemaValue as JsonSchema;
  const result = validateSchema(schema, actualValue);
  const differences: Difference[] = result.errors.map((err) => ({
    kind: `schema_${err.keyword}`,
    level: "schema" as const,
    field: err.path,
    expected: `${err.keyword}: ${err.message}`,
    actual: actualValue,
    detail: `${err.path} ${err.keyword}: ${err.message}`,
  }));
  const unchecked: UncheckedItem[] = result.unsupportedKeywords.map((u) => ({
    code: "SCHEMA_KEYWORD_UNSUPPORTED",
    scope: u,
    reason: "校验器不支持该 Schema 关键字，对应约束未核",
  }));
  const data = {
    mismatchCount: differences.length,
    totalDifferences: differences.length,
    differences,
    unchecked,
  };
  if (differences.length > 0) {
    return {
      status: "failed",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.MISMATCH,
          "schema",
          "after_check",
          `实际结果与结构 Schema 存在 ${differences.length} 处差异`,
        ),
      ],
    };
  }
  if (unchecked.length > 0) {
    return {
      status: "blocked",
      data,
      issues: [
        makeIssue(
          ISSUE_CODES.EVIDENCE_INCOMPLETE,
          "schema",
          "after_check",
          "存在未支持的 Schema 约束，无法确认全部结构要求",
        ),
      ],
    };
  }
  return { status: "ok", data };
}

export function loadBuiltinSchema(packageRoot: string, name: string): JsonSchema {
  return loadSchemaFile(packageRoot, `schemas/v1/${name}`);
}
