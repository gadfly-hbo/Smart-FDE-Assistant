import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  StreamEventWriter,
  readStreamLog,
  readStreamSummary,
  runStreamScenario,
  writeScenarioEvents,
} from "../../tools/src/verify/stream.ts";
import { assertEqual, makeTempDir, repoRoot } from "../helpers/util.ts";

test("SFDE-03-T05 N, 2N, 4N and representative long session append incrementally without history rewrite", () => {
  const dir = makeTempDir("sfde-stream-scale-");
  const results = [1000, 2000, 4000].map((n) => runStreamScenario({ dir, n, label: `scale-${n}` }));
  for (const r of results) {
    assertEqual(r.eventsFullyMatched, true, `N=${r.n} fully read back`);
    assertEqual(r.measurement.eventCount, r.n, `N=${r.n} event count`);
    assertEqual(r.measurement.summaryWriteCalls, 1, `N=${r.n} summary written once at finalize`);
    assertEqual(r.measurement.eventWriteCalls, r.n, `N=${r.n} one write call per event`);
    assertEqual(r.measurement.streamBytesWritten, r.measurement.inputBytes, `N=${r.n} stream bytes equal serialized event bytes`);
    assertEqual(r.measurement.totalBytesWritten, r.measurement.streamBytesWritten + r.measurement.summaryBytesWritten, `N=${r.n} total bytes = stream + one summary`);
    assertEqual(r.readback.totalBytes, r.measurement.streamBytesWritten, `N=${r.n} readback file size equals stream write bytes`);
    assertEqual(r.readback.eventCount, r.n, `N=${r.n} readback count`);
    assertEqual(r.readback.events[0].seq, 1, `N=${r.n} first seq`);
    assertEqual(r.readback.events[r.n - 1].seq, r.n, `N=${r.n} last seq`);
    assertEqual(r.summaryFromDisk?.complete, true, `N=${r.n} summary complete`);
    assertEqual(r.summaryFromDisk?.eventCount, r.n, `N=${r.n} summary count`);
    // No complete-history rewrite: total bytes ~= linear in N (each event serialized once)
    assertEqual(r.measurement.streamBytesWritten, statSync(r.measurement.filePath).size, `N=${r.n} file size equals appended bytes`);
  }
  const ratios = [
    results[1].measurement.totalBytesWritten / results[0].measurement.totalBytesWritten,
    results[2].measurement.totalBytesWritten / results[1].measurement.totalBytesWritten,
  ];
  for (const ratio of ratios) {
    assert(ratio > 1.7 && ratio <= 2.5, `write growth ratio ${ratio.toFixed(3)} should be near 2.0 and <= 2.5`);
  }
  // long representative session
  const long = runStreamScenario({ dir, n: 20000, label: "long-20000", toolCorrections: 25 });
  assertEqual(long.eventsFullyMatched, true, "long session read back complete");
  assertEqual(long.measurement.eventCount, 20000, "long session events");
  assertEqual(long.measurement.writeFailures, 0, "long session no write failures");
  assertEqual(long.measurement.toolCorrections, 25, "tool corrections counted separately");
  assertEqual(long.summaryFromDisk?.complete, true, "long session summary complete");
  assertEqual(long.summaryFromDisk?.toolCorrections, 25, "summary distinguishes agent corrections");
  assertEqual(long.summaryFromDisk?.writeFailures, 0, "summary distinguishes host storage failures");
  const longPerEvent = long.measurement.totalBytesWritten / 20000;
  const shortPerEvent = results[0].measurement.totalBytesWritten / 1000;
  assert(Math.abs(longPerEvent - shortPerEvent) / shortPerEvent < 0.2, "per-event write cost stable on long session");
  const detail = JSON.stringify(long.summaryFromDisk);
  assert(!detail.includes("agent.tool_call"), "summary does not embed full history");
});

test("SFDE-03-T05 write-full failure is visible, stops appends, and cannot produce complete summary", () => {
  const dir = makeTempDir("sfde-stream-full-");
  const filePath = join(dir, "events.jsonl");
  const summaryPath = `${filePath}.summary.json`;
  const writer = new StreamEventWriter({ filePath, summaryPath, failAfterStreamBytes: 1000 });
  const results = writeScenarioEvents(writer, 100, { toolCorrections: 2 });
  const failed = results.writeResults.filter((r) => !r.ok);
  assert(failed.length > 0, "write failure surfaced in results");
  assertEqual(failed[0].error?.code, "WRITE_FAILED", "WRITE_FAILED code");
  assertEqual(failed[0].error?.failureClass, "host_storage", "classified as host storage fault");
  const measurement = writer.finalize();
  assertEqual(measurement.complete, false, "incomplete run cannot be complete");
  assertEqual(measurement.failureClass, "host_storage", "failure class host_storage");
  assert(measurement.writeFailures >= 1, "write failures counted");
  assert(measurement.eventCount < 100, "only events appended before failure are present");
  const readback = readStreamLog(filePath);
  assertEqual(readback.eventCount, measurement.eventCount, "completed events recoverable");
  assertEqual(readback.tailCorrupt, false, "no partial line when write refused before write");
  const summary = readStreamSummary(summaryPath);
  assertEqual(summary?.complete, false, "summary from disk is not complete");
  assertEqual(summary?.writeFailures, measurement.writeFailures, "summary records write failure count");
  // subsequent write refused after failure
  const after = writer.writeEvent("agent.tool_call", { after: true });
  assertEqual(after.ok, false, "writer refuses writes after storage failure");
});

test("SFDE-03-T05 abnormal exit recovery keeps completed events and last complete position without success summary", () => {
  const dir = makeTempDir("sfde-stream-crash-");
  const filePath = join(dir, "crash.jsonl");
  const summaryPath = `${filePath}.summary.json`;
  const child = join(repoRoot, "tests/helpers/stream-child.ts");
  // PATCH-01：子进程只允许加载经候选一致性校验的发行包共享模块并复核摘要
  const verifiedStreamModule = join(repoRoot, "build/packages/codex/marketplace/plugins/sfde-assistant/tools/lib/verify/stream.mjs");
  const verifiedStreamSha = createHash("sha256").update(readFileSync(verifiedStreamModule)).digest("hex");
  const res = spawnSync(process.execPath, [child, filePath, summaryPath, "killAfter", "100", "30"], {
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, SFDE_STREAM_MODULE_PATH: verifiedStreamModule, SFDE_STREAM_MODULE_SHA256: verifiedStreamSha },
  });
  assertEqual(res.signal, "SIGKILL", "child killed abnormally");
  assertEqual(existsSync(summaryPath), false, "no success summary written on abnormal exit");
  const readback = readStreamLog(filePath);
  assertEqual(readback.eventCount, 30, "all completed events recoverable");
  assertEqual(readback.lastCompleteSeq, 30, "last complete seq located");
  assertEqual(readback.tailCorrupt, false, "complete lines intact (no partial line)");
  assertEqual(readback.events[29].seq, 30, "sequence monotonic");

  // Simulate torn partial trailing write
  appendFileSync(filePath, '{"seq":31,"type":"agent.tool_call","ts":"2026-12-28T00:00:00Z","payload":{');
  const torn = readStreamLog(filePath);
  assertEqual(torn.eventCount, 30, "completed prefix still recoverable");
  assertEqual(torn.lastCompleteSeq, 30, "last complete seq preserved");
  assertEqual(torn.tailCorrupt, true, "tail corruption flagged");
  assert(torn.partialTailBytes > 0, "partial tail byte count recorded");
  assert(torn.tailText?.includes('"seq":31'), "tail anomaly text kept for diagnosis");

  // Truncated finalize path marks incomplete
  const dir2 = makeTempDir("sfde-stream-trunc-");
  const trunc = runStreamScenario({ dir: dir2, n: 40, label: "trunc", truncateTailBytes: 20 });
  assertEqual(trunc.measurement.complete, false, "truncated run cannot be complete");
  assertEqual(trunc.readback.tailCorrupt, true, "truncated tail detected");
  assertEqual(trunc.summaryFromDisk?.complete, false, "summary from disk not complete");
});

test("SFDE-03-T05 host storage fault vs agent normal tool correction are recorded separately", () => {
  const dir = makeTempDir("sfde-stream-correction-");
  const filePath = join(dir, "correction.jsonl");
  const summaryPath = `${filePath}.summary.json`;
  const writer = new StreamEventWriter({ filePath, summaryPath });
  const res = writeScenarioEvents(writer, 12, { toolCorrections: 2 });
  assert(res.writeResults.every((r) => r.ok), "all writes ok");
  const m = writer.finalize();
  assertEqual(m.complete, true, "normal corrections do not break completeness");
  assertEqual(m.writeFailures, 0, "no host storage failures");
  assertEqual(m.toolCorrections, 2, "agent corrections counted");
  const readback = readStreamLog(filePath);
  assertEqual(readback.eventCount, 12, "event count exact");
  const corrections = readback.events.filter((e) => e.type === "agent.tool_correction");
  assertEqual(corrections.length, 2, "correction events appended incrementally");
  assertEqual((corrections[0].payload as { failureClass: string }).failureClass, "agent_tool_correction", "failure class distinguishes agent correction");
  assert(summaryPath && readFileSync(summaryPath, "utf8").includes('"failureClass":null'));
});
