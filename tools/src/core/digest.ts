import { createHash } from "node:crypto";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256File(path: string): string {
  return sha256Hex(readFileSync(path));
}

export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] === undefined) continue;
      out[key] = canonicalize(obj[key]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function digestObject(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function toPosix(p: string): string {
  return p.split(sep).join("/");
}

export function listFilesRecursive(root: string, skipNames: Set<string> = new Set()): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      if (skipNames.has(entry)) continue;
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        files.push(toPosix(relative(root, full)));
      } else if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        files.push(toPosix(relative(root, full)));
      }
    }
  };
  walk(root);
  return files.sort();
}

export function digestFiles(root: string, files: string[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort()) {
    h.update(f);
    h.update("\0");
    h.update(sha256Hex(readFileSync(join(root, f))));
    h.update("\n");
  }
  return h.digest("hex");
}
