import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateSchema } from "../../tools/src/core/json-schema.ts";
import { readJson, sha256Hex } from "../../scripts/lib/fsutil.mjs";
export { readJson };

const __dirname = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(__dirname, "../..");
export const distRoot = join(repoRoot, "dist");
export const codexPkgRoot = join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant");
export const qoderPkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
export const codexCliEntry = join(codexPkgRoot, "tools/sfde.mjs");
export const qoderCliEntry = join(qoderPkgRoot, "tools/sfde.mjs");
export const referenceCliEntry = join(codexPkgRoot, "tools/reference-cli.mjs");
export const skillsCheckEntry = join(codexPkgRoot, "tools/skills-check.mjs");
export const responseSchema = readJson(join(repoRoot, "schemas/v1/response-envelope.schema.json"));

export function makeTempDir(prefix = "sfde-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function writeTempJson(dir: string, name: string, value: unknown): string {
  const p = join(dir, name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return p;
}

export function writeTempText(dir: string, name: string, text: string): string {
  const p = join(dir, name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, "utf8");
  return p;
}

export interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  parsed: any;
  schemaErrors: string[];
}

export function runSfdeRaw(
  entry: string,
  args: string[],
  opts: { input?: string; cwd?: string; env?: Record<string, string>; timeout?: number } = {},
): CliResult {
  const res = spawnSync(process.execPath, [entry, ...args], {
    input: opts.input ?? "",
    encoding: "utf8",
    cwd: opts.cwd ?? repoRoot,
    env: { ...process.env, ...(opts.env ?? {}) },
    timeout: opts.timeout ?? 30000,
  });
  const stdout = res.stdout ?? "";
  let parsed: any = null;
  const schemaErrors: string[] = [];
  try {
    parsed = JSON.parse(stdout);
    const check = validateSchema(responseSchema, parsed);
    if (!check.valid) schemaErrors.push(...check.errors.map((e) => `${e.path} ${e.keyword}: ${e.message}`));
  } catch (err) {
    schemaErrors.push(`stdout not single JSON: ${String((err as Error).message).slice(0, 120)}`);
  }
  return { exitCode: res.status, stdout, stderr: res.stderr ?? "", parsed, schemaErrors };
}

export function runSfdeJson(
  entry: string,
  group: string,
  action: string,
  request: unknown,
  opts: { cwd?: string; env?: Record<string, string>; timeout?: number } = {},
): CliResult {
  return runSfdeRaw(entry, [group, action, "--json", "--input", "-"], {
    ...opts,
    input: typeof request === "string" ? request : JSON.stringify(request),
  });
}

export function makeRequest(requestId: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { contractVersion: 1, requestId, input, ...extra };
}

export function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

export function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`ASSERTION FAILED: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

export function fileDigest(path: string): string {
  return sha256Hex(readFileSync(path));
}

export function ensurePackages(): void {
  if (!readFileSync(join(codexCliEntry), "utf8").includes("sfde")) {
    throw new Error("packages not built");
  }
}

export function loadFixtureJson(...parts: string[]): any {
  return readJson(join(repoRoot, "evals/b01/fixtures", ...parts));
}

export function recordEvidence(relativePath: string, record: unknown): string {
  const abs = join(repoRoot, "evals/runs/b01", relativePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return abs;
}
