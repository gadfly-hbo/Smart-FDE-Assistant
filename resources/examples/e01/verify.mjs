// E01 隔离教学：T05 verify.compare 调用封装。只比较，不修改被测输出。
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function runT05({ packageRoot, workDir, actual, expected, rules, keyFields = ["memberId"], requestId = "e01-t05" }) {
  const dir = join(workDir, `t05-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "actual.json"), JSON.stringify(actual, null, 2) + "\n");
  writeFileSync(join(dir, "expected.json"), JSON.stringify(expected, null, 2) + "\n");
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rules, null, 2) + "\n");
  writeFileSync(
    join(dir, "request.json"),
    JSON.stringify(
      {
        contractVersion: 1,
        requestId,
        input: {
          expectedRef: "expected.json",
          actualRef: "actual.json",
          keyFields,
          rulesRef: "rules.json",
        },
      },
      null,
      2,
    ) + "\n",
  );
  const cli = join(packageRoot, "tools/sfde.mjs");
  const res = spawnSync(process.execPath, [cli, "verify", "compare", "--input", "request.json", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  return {
    exitCode: res.status,
    status: parsed?.status ?? null,
    data: parsed?.data ?? null,
    issues: parsed?.issues ?? null,
    stdout: String(res.stdout ?? "").slice(0, 1000),
    stderr: String(res.stderr ?? "").slice(0, 1000),
  };
}
