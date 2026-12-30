import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeSync,
  appendFileSync,
} from "node:fs";

export type FailureClass = "host_storage" | "agent_tool_correction" | "agent_invalid_input";

export interface StreamEvent {
  seq: number;
  type: string;
  ts: string;
  payload: unknown;
}

export interface WriteResult {
  ok: boolean;
  seq: number;
  bytesWritten: number;
  error?: {
    code: "WRITE_FAILED";
    failureClass: FailureClass;
    message: string;
  };
}

export interface StreamSummary {
  kind: "summary";
  firstSeq: number | null;
  lastSeq: number | null;
  eventCount: number;
  eventBytes: number;
  complete: boolean;
  writeFailures: number;
  toolCorrections: number;
  failureClass: FailureClass | null;
  finalizedAt: string;
}

export interface FinalizeMeasurement {
  filePath: string;
  summaryPath: string;
  eventCount: number;
  inputBytes: number;
  streamBytesWritten: number;
  summaryBytesWritten: number;
  totalBytesWritten: number;
  summaryWriteCalls: number;
  eventWriteCalls: number;
  writeFailures: number;
  toolCorrections: number;
  failureClass: FailureClass | null;
  complete: boolean;
  summary: StreamSummary;
}

export interface StreamWriterOptions {
  filePath: string;
  summaryPath?: string;
  failAfterStreamBytes?: number;
  now?: () => string;
}

export class StreamEventWriter {
  readonly filePath: string;
  readonly summaryPath: string;
  private fd: number | null = null;
  private seq = 0;
  private streamBytesWritten = 0;
  private inputBytes = 0;
  private eventWriteCalls = 0;
  private summaryWriteCalls = 0;
  private summaryBytesWritten = 0;
  private writeFailures = 0;
  private toolCorrections = 0;
  private failureClass: FailureClass | null = null;
  private failed = false;
  private finalized = false;
  private readonly failAfterStreamBytes: number | undefined;
  private readonly now: () => string;

  constructor(opts: StreamWriterOptions) {
    this.filePath = opts.filePath;
    this.summaryPath = opts.summaryPath ?? `${opts.filePath}.summary.json`;
    this.failAfterStreamBytes = opts.failAfterStreamBytes;
    this.now = opts.now ?? (() => new Date().toISOString());
    this.fd = openSync(this.filePath, "a");
  }

  private fail(err: unknown): WriteResult {
    this.writeFailures += 1;
    this.failed = true;
    this.failureClass = "host_storage";
    const message = err instanceof Error ? err.message.slice(0, 160) : "storage write failed";
    return {
      ok: false,
      seq: this.seq,
      bytesWritten: 0,
      error: { code: "WRITE_FAILED", failureClass: "host_storage", message },
    };
  }

  writeEvent(type: string, payload: unknown, opts: { toolCorrection?: boolean } = {}): WriteResult {
    if (this.failed) {
      return {
        ok: false,
        seq: this.seq,
        bytesWritten: 0,
        error: { code: "WRITE_FAILED", failureClass: "host_storage", message: "流写入已失败，拒绝继续追加" },
      };
    }
    if (this.finalized) {
      throw new Error("stream already finalized");
    }
    const nextSeq = this.seq + 1;
    const line = `${JSON.stringify({ seq: nextSeq, type, ts: this.now(), payload })}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (
      typeof this.failAfterStreamBytes === "number" &&
      this.streamBytesWritten + lineBytes > this.failAfterStreamBytes
    ) {
      return this.fail(new Error("ENOSPC: no space left on device (injected)"));
    }
    try {
      const written = writeSync(this.fd!, line, null, "utf8");
      this.seq = nextSeq;
      this.streamBytesWritten += written;
      this.inputBytes += lineBytes;
      this.eventWriteCalls += 1;
      if (opts.toolCorrection) this.toolCorrections += 1;
      return { ok: true, seq: nextSeq, bytesWritten: written };
    } catch (err) {
      return this.fail(err);
    }
  }

  recordToolCorrection(detail: unknown): WriteResult {
    return this.writeEvent(
      "agent.tool_correction",
      { failureClass: "agent_tool_correction", detail, note: "Agent 正常入参纠错，与 Host 存储故障分开记录" },
      { toolCorrection: true },
    );
  }

  finalize(opts: { truncatedTail?: boolean } = {}): FinalizeMeasurement {
    if (this.finalized) throw new Error("stream already finalized");
    this.finalized = true;
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
    const readback = readStreamLog(this.filePath);
    const complete = !this.failed && !opts.truncatedTail && !readback.tailCorrupt && readback.eventCount === this.seq;
    const summary: StreamSummary = {
      kind: "summary",
      firstSeq: readback.events.length > 0 ? readback.events[0].seq : null,
      lastSeq: readback.events.length > 0 ? readback.events[readback.events.length - 1].seq : null,
      eventCount: readback.events.length,
      eventBytes: readback.totalCompleteBytes,
      complete,
      writeFailures: this.writeFailures,
      toolCorrections: this.toolCorrections,
      failureClass: this.failureClass,
      finalizedAt: this.now(),
    };
    const summaryLine = `${JSON.stringify(summary)}\n`;
    const summaryBytes = Buffer.byteLength(summaryLine, "utf8");
    try {
      appendFileSync(this.summaryPath, summaryLine, "utf8");
      this.summaryBytesWritten += summaryBytes;
      this.summaryWriteCalls += 1;
    } catch {
      this.writeFailures += 1;
      this.failureClass = "host_storage";
      summary.complete = false;
      summary.writeFailures = this.writeFailures;
    }
    return {
      filePath: this.filePath,
      summaryPath: this.summaryPath,
      eventCount: readback.eventCount,
      inputBytes: this.inputBytes,
      streamBytesWritten: this.streamBytesWritten,
      summaryBytesWritten: this.summaryBytesWritten,
      totalBytesWritten: this.streamBytesWritten + this.summaryBytesWritten,
      summaryWriteCalls: this.summaryWriteCalls,
      eventWriteCalls: this.eventWriteCalls,
      writeFailures: this.writeFailures,
      toolCorrections: this.toolCorrections,
      failureClass: this.failureClass,
      complete,
      summary,
    };
  }
}

export interface StreamReadResult {
  events: StreamEvent[];
  eventCount: number;
  lastCompleteSeq: number | null;
  totalBytes: number;
  totalCompleteBytes: number;
  tailCorrupt: boolean;
  partialTailBytes: number;
  tailText: string | null;
  corruptLineNumber: number | null;
}

export function readStreamLog(filePath: string): StreamReadResult {
  if (!existsSync(filePath)) {
    return {
      events: [],
      eventCount: 0,
      lastCompleteSeq: null,
      totalBytes: 0,
      totalCompleteBytes: 0,
      tailCorrupt: false,
      partialTailBytes: 0,
      tailText: null,
      corruptLineNumber: null,
    };
  }
  const buf = readFileSync(filePath);
  const totalBytes = buf.length;
  const text = buf.toString("utf8");
  const rawLines = text.split("\n");
  const hasTrailingNewline = text.endsWith("\n");
  const completeLines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines.slice(0, -1);
  let partialTail = hasTrailingNewline ? "" : rawLines[rawLines.length - 1];
  const events: StreamEvent[] = [];
  let totalCompleteBytes = 0;
  let tailCorrupt = false;
  let corruptLineNumber: number | null = null;
  for (let i = 0; i < completeLines.length; i++) {
    const line = completeLines[i];
    if (line.length === 0) continue;
    try {
      const parsed = JSON.parse(line) as StreamEvent;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !Number.isInteger(parsed.seq) ||
        parsed.seq < 1 ||
        typeof parsed.type !== "string" ||
        typeof parsed.ts !== "string" ||
        !Object.prototype.hasOwnProperty.call(parsed, "payload")
      ) {
        throw new Error("invalid event shape");
      }
      if (events.length > 0 && parsed.seq !== events[events.length - 1].seq + 1) {
        throw new Error("sequence gap");
      }
      if (events.length === 0 && parsed.seq !== 1) {
        throw new Error("sequence must start at 1");
      }
      events.push(parsed);
      totalCompleteBytes += Buffer.byteLength(line, "utf8") + 1;
    } catch {
      tailCorrupt = true;
      corruptLineNumber = i + 1;
      break;
    }
  }
  let partialTailBytes = Buffer.byteLength(partialTail, "utf8");
  if (!tailCorrupt && partialTail.length > 0) {
    tailCorrupt = true;
  } else if (!tailCorrupt) {
    partialTail = "";
    partialTailBytes = 0;
  }
  return {
    events,
    eventCount: events.length,
    lastCompleteSeq: events.length > 0 ? events[events.length - 1].seq : null,
    totalBytes,
    totalCompleteBytes,
    tailCorrupt,
    partialTailBytes,
    tailText: tailCorrupt ? partialTail.slice(0, 200) : null,
    corruptLineNumber,
  };
}

export function readStreamSummary(summaryPath: string): StreamSummary | null {
  if (!existsSync(summaryPath)) return null;
  try {
    const text = readFileSync(summaryPath, "utf8").trim();
    if (!text) return null;
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return JSON.parse(lines[lines.length - 1]) as StreamSummary;
  } catch {
    return null;
  }
}

export function truncateTailForFault(filePath: string, dropBytes: number): void {
  const fd = openSync(filePath, "r+");
  try {
    const size = fstatSync(fd).size;
    ftruncateSync(fd, Math.max(0, size - dropBytes));
  } finally {
    closeSync(fd);
  }
}

export interface StreamScenarioOptions {
  dir: string;
  n: number;
  failAfterStreamBytes?: number;
  toolCorrections?: number;
  truncateTailBytes?: number;
  label?: string;
}

export interface StreamScenarioResult {
  label: string;
  n: number;
  measurement: FinalizeMeasurement;
  readback: StreamReadResult;
  summaryFromDisk: StreamSummary | null;
  eventsFullyMatched: boolean;
}

export function writeScenarioEvents(
  writer: StreamEventWriter,
  n: number,
  opts: { toolCorrections?: number } = {},
): { writeResults: WriteResult[]; toolCorrections: number } {
  const writeResults: WriteResult[] = [];
  const corrections = opts.toolCorrections ?? 0;
  for (let i = 1; i <= n; i++) {
    if (i % 2 === 1) {
      writeResults.push(
        writer.writeEvent("agent.tool_call", {
          index: i,
          tool: "sfde.verify.compare",
          inputDigest: `digest-${String(i).padStart(8, "0")}`,
          note: "synthetic long-session event for incremental append measurement",
        }),
      );
    } else if (i / 2 <= corrections) {
      writeResults.push(writer.recordToolCorrection({ index: i, repaired: "escaped ref path", failureClass: "agent_tool_correction" }));
    } else {
      writeResults.push(
        writer.writeEvent("agent.tool_result", {
          index: i,
          status: i % 16 === 0 ? "failed" : "ok",
          summary: { differences: i % 16 === 0 ? 1 : 0, expectedRef: "self-check/expected.json" },
        }),
      );
    }
  }
  return { writeResults, toolCorrections: corrections };
}

export function runStreamScenario(opts: StreamScenarioOptions): StreamScenarioResult {
  const filePath = `${opts.dir}/events-${opts.label ?? opts.n}.jsonl`;
  const summaryPath = `${filePath}.summary.json`;
  const writer = new StreamEventWriter({
    filePath,
    summaryPath,
    failAfterStreamBytes: opts.failAfterStreamBytes,
  });
  const { writeResults } = writeScenarioEvents(writer, opts.n, { toolCorrections: opts.toolCorrections });
  if (opts.truncateTailBytes && opts.truncateTailBytes > 0) {
    truncateTailForFault(filePath, opts.truncateTailBytes);
  }
  const measurement = writer.finalize({ truncatedTail: Boolean(opts.truncateTailBytes) });
  const readback = readStreamLog(filePath);
  const summaryFromDisk = readStreamSummary(summaryPath);
  const allSucceeded = writeResults.every((r) => r.ok);
  const eventsFullyMatched =
    allSucceeded &&
    !readback.tailCorrupt &&
    readback.eventCount === measurement.eventCount &&
    measurement.summary.complete;
  return {
    label: opts.label ?? `N${opts.n}`,
    n: opts.n,
    measurement,
    readback,
    summaryFromDisk,
    eventsFullyMatched,
  };
}
