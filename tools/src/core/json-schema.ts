import type { JsonSchema } from "./types.ts";

export interface SchemaError {
  path: string;
  keyword: string;
  message: string;
}

export interface SchemaValidation {
  valid: boolean;
  errors: SchemaError[];
  unsupportedKeywords: string[];
}

const KNOWN_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "title",
  "description",
  "default",
  "examples",
  "type",
  "required",
  "properties",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
]);

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(expected: string, v: unknown): boolean {
  const actual = typeOf(v);
  if (expected === "number") return actual === "number" || actual === "integer";
  if (expected === "integer") return actual === "integer";
  return actual === expected;
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema | null {
  if (!ref.startsWith("#/")) return null;
  let cur: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return null;
    }
  }
  return cur && typeof cur === "object" ? (cur as JsonSchema) : null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function validateSchema(
  schema: JsonSchema,
  value: unknown,
  rootSchema: JsonSchema = schema,
): SchemaValidation {
  const errors: SchemaError[] = [];
  const unsupported = new Set<string>();

  const check = (node: JsonSchema, v: unknown, path: string, depth: number): void => {
    if (depth > 60) {
      errors.push({ path, keyword: "depth", message: "schema recursion limit exceeded" });
      return;
    }
    for (const key of Object.keys(node)) {
      if (!KNOWN_KEYWORDS.has(key)) unsupported.add(`${path}:${key}`);
    }
    if (typeof node.$ref === "string") {
      const target = resolveRef(rootSchema, node.$ref);
      if (!target) {
        errors.push({ path, keyword: "$ref", message: `unresolved ref ${node.$ref}` });
        return;
      }
      check(target, v, path, depth + 1);
      return;
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? (node.type as string[]) : [node.type as string];
      if (!types.some((t) => typeMatches(t, v))) {
        errors.push({
          path,
          keyword: "type",
          message: `expected ${types.join("|")}, got ${typeOf(v)}`,
        });
        return;
      }
    }
    if (node.const !== undefined && !deepEqual(node.const, v)) {
      errors.push({ path, keyword: "const", message: `expected constant ${JSON.stringify(node.const)}` });
    }
    if (Array.isArray(node.enum) && !node.enum.some((e) => deepEqual(e, v))) {
      errors.push({ path, keyword: "enum", message: `value not in enum` });
    }
    if (typeof v === "string") {
      if (typeof node.minLength === "number" && v.length < node.minLength) {
        errors.push({ path, keyword: "minLength", message: `length < ${node.minLength}` });
      }
      if (typeof node.maxLength === "number" && v.length > node.maxLength) {
        errors.push({ path, keyword: "maxLength", message: `length > ${node.maxLength}` });
      }
      if (typeof node.pattern === "string") {
        const re = new RegExp(node.pattern, "u");
        if (!re.test(v)) {
          errors.push({ path, keyword: "pattern", message: `does not match pattern` });
        }
      }
    }
    if (typeof v === "number") {
      if (typeof node.minimum === "number" && v < node.minimum) {
        errors.push({ path, keyword: "minimum", message: `value < ${node.minimum}` });
      }
      if (typeof node.maximum === "number" && v > node.maximum) {
        errors.push({ path, keyword: "maximum", message: `value > ${node.maximum}` });
      }
      if (typeof node.exclusiveMinimum === "number" && v <= node.exclusiveMinimum) {
        errors.push({ path, keyword: "exclusiveMinimum", message: `value <= ${node.exclusiveMinimum}` });
      }
      if (typeof node.exclusiveMaximum === "number" && v >= node.exclusiveMaximum) {
        errors.push({ path, keyword: "exclusiveMaximum", message: `value >= ${node.exclusiveMaximum}` });
      }
    }
    if (Array.isArray(v)) {
      if (typeof node.minItems === "number" && v.length < node.minItems) {
        errors.push({ path, keyword: "minItems", message: `items < ${node.minItems}` });
      }
      if (typeof node.maxItems === "number" && v.length > node.maxItems) {
        errors.push({ path, keyword: "maxItems", message: `items > ${node.maxItems}` });
      }
      if (node.uniqueItems === true) {
        const seen = new Set<string>();
        v.forEach((item, i) => {
          const k = JSON.stringify(item);
          if (seen.has(k)) {
            errors.push({ path: `${path}/${i}`, keyword: "uniqueItems", message: "duplicate array item" });
          }
          seen.add(k);
        });
      }
      if (node.items && typeof node.items === "object" && !Array.isArray(node.items)) {
        v.forEach((item, i) => check(node.items as JsonSchema, item, `${path}/${i}`, depth + 1));
      }
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>;
      if (Array.isArray(node.required)) {
        for (const req of node.required as string[]) {
          if (!Object.prototype.hasOwnProperty.call(obj, req)) {
            errors.push({ path, keyword: "required", message: `missing required field ${req}` });
          }
        }
      }
      const props = (node.properties ?? {}) as Record<string, JsonSchema>;
      for (const [k, val] of Object.entries(obj)) {
        if (k in props) {
          check(props[k], val, `${path}/${k}`, depth + 1);
        } else if (node.additionalProperties === false) {
          errors.push({ path: `${path}/${k}`, keyword: "additionalProperties", message: `unexpected field ${k}` });
        } else if (node.additionalProperties && typeof node.additionalProperties === "object") {
          check(node.additionalProperties as JsonSchema, val, `${path}/${k}`, depth + 1);
        }
      }
      if (typeof node.minProperties === "number" && Object.keys(obj).length < node.minProperties) {
        errors.push({ path, keyword: "minProperties", message: `properties < ${node.minProperties}` });
      }
      if (typeof node.maxProperties === "number" && Object.keys(obj).length > node.maxProperties) {
        errors.push({ path, keyword: "maxProperties", message: `properties > ${node.maxProperties}` });
      }
    }
    if (Array.isArray(node.allOf)) {
      (node.allOf as JsonSchema[]).forEach((sub) => check(sub, v, path, depth + 1));
    }
    if (Array.isArray(node.anyOf)) {
      const results = (node.anyOf as JsonSchema[]).map((sub) => validateSchema(sub, v, rootSchema));
      if (!results.some((r) => r.valid)) {
        errors.push({ path, keyword: "anyOf", message: "value does not match anyOf" });
      }
      results.forEach((r) => r.unsupportedKeywords.forEach((u) => unsupported.add(u)));
    }
    if (Array.isArray(node.oneOf)) {
      const results = (node.oneOf as JsonSchema[]).map((sub) => validateSchema(sub, v, rootSchema));
      const count = results.filter((r) => r.valid).length;
      if (count !== 1) {
        errors.push({ path, keyword: "oneOf", message: `value matched ${count} oneOf branches` });
      }
      results.forEach((r) => r.unsupportedKeywords.forEach((u) => unsupported.add(u)));
    }
    if (node.not && typeof node.not === "object") {
      const res = validateSchema(node.not as JsonSchema, v, rootSchema);
      if (res.valid) errors.push({ path, keyword: "not", message: "value matched forbidden schema" });
    }
  };

  check(schema, value, "$", 0);
  return {
    valid: errors.length === 0,
    errors,
    unsupportedKeywords: [...unsupported].sort(),
  };
}
