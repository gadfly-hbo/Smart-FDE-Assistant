import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// PATCH-01：异常退出恢复子进程不再直接加载 tools/src TypeScript 源码；
// 必须由父进程传入已通过候选一致性校验的发行包共享模块路径与摘要，并在加载前本地复核摘要。
const modulePath = process.env.SFDE_STREAM_MODULE_PATH;
const expectedModuleSha = process.env.SFDE_STREAM_MODULE_SHA256;
if (!modulePath || !expectedModuleSha) {
  throw new Error("STREAM_CHILD_MODULE_BINDING_MISSING: 子进程缺少已验证发行模块路径或摘要绑定");
}
const actualModuleSha = createHash("sha256").update(readFileSync(modulePath)).digest("hex");
if (actualModuleSha !== expectedModuleSha) {
  throw new Error(`STREAM_CHILD_MODULE_SHA_MISMATCH: actual=${actualModuleSha} expected=${expectedModuleSha}`);
}
const { StreamEventWriter, writeScenarioEvents } = await import(pathToFileURL(modulePath).href);

const [filePath, summaryPath, mode, countRaw, killAfterRaw] = process.argv.slice(2);
const count = Number(countRaw);
const killAfter = Number(killAfterRaw ?? "0");
const writer = new StreamEventWriter({ filePath, summaryPath });
if (mode === "killAfter") {
  for (let i = 1; i <= Math.min(killAfter, count); i++) {
    if (i % 2 === 1) writer.writeEvent("agent.tool_call", { index: i, note: "crash test" });
    else writer.writeEvent("agent.tool_result", { index: i, ok: true });
  }
  process.kill(process.pid, "SIGKILL");
} else {
  writeScenarioEvents(writer, count);
  const measurement = writer.finalize();
  process.stdout.write(`${JSON.stringify(measurement)}\n`);
}
