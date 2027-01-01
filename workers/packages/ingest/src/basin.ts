// --- Basin write (v2, refs #163) ---
//
// Every accepted request is parsed here and its rows sent to the Basin stream
// `log_events_v1`, the only store since the queue was retired (refs #171). The
// write is off the response path: it runs in `waitUntil`, so it can neither
// slow nor fail an ingest request. A failure is reported, never retried into
// the client. A send is retried briefly; rows the stream still won't take are
// spilled to R2 (`BASIN_SPILL`) and replayed by the cron (refs #166, see
// `basin-spill.ts`).

import { parseCLEF } from "./parse/clef";
import { parseOTLPLogs, parseOTLPTraces } from "./parse/otlp";
import { parseWebhook } from "./parse/webhook";
import type { LogRow, ParseResult } from "./parse/row";

/** Structural view of a Pipelines stream binding (`[[pipelines]]`). */
export interface LogStream {
  send(records: LogRow[]): Promise<void>;
}

export type BasinFormat = "clef" | "webhook" | "otlp-logs" | "otlp-traces";

export interface BasinCopy {
  format: BasinFormat;
  /**
   * The payload as the request carried it: one body, or the ≤90 KB chunks a
   * large body was split into. Each chunk is a complete payload of its format,
   * and the copy parses and sends chunk by chunk, so a 32 MB body never holds
   * more than one chunk's rows plus one pending send in memory.
   */
  bodies: Uint8Array[];
  contentType: string;
  source: string;
  keyId: string;
  receivedAt: Date;
  enrich?: Record<string, string>;
  preset?: string;
}

/**
 * Stream ingest requests are capped at 5 MB. Batches are measured in UTF-16
 * code units of the serialised rows (cheap) and cut at 1.5M, which stays
 * under 5 MB even if every unit encodes to 3 UTF-8 bytes. One huge request
 * becomes several sends instead of one rejected one.
 */
export const MAX_SEND_CHARS = 1_500_000;

/** `BASIN_WRITE` must be exactly "true" and the binding present. Anything
 * else — unset, "false", a typo, a missing binding — is off. */
export function basinWriteEnabled(
  flag: string | undefined,
  stream: LogStream | undefined,
): stream is LogStream {
  return flag?.trim() === "true" && stream !== undefined;
}

export function parseBody(copy: BasinCopy, body: Uint8Array): ParseResult {
  const ctx = {
    source: copy.source,
    keyId: copy.keyId,
    receivedAt: copy.receivedAt,
    enrich: copy.enrich,
  };
  switch (copy.format) {
    case "clef":
      return parseCLEF(new TextDecoder().decode(body), ctx);
    case "webhook":
      return parseWebhook(new TextDecoder().decode(body), ctx, copy.preset);
    case "otlp-logs":
      return parseOTLPLogs(body, copy.contentType, ctx);
    case "otlp-traces":
      return parseOTLPTraces(body, copy.contentType, ctx);
  }
}

/** Accumulates rows into sends whose serialised size stays under `maxChars`.
 * A row that alone exceeds it still goes out on its own; the stream rejecting
 * it is a reported failure, not a reason to hold back its siblings. */
export class RowBatcher {
  private batch: LogRow[] = [];
  private size = 2; // the surrounding []
  readonly ready: LogRow[][] = [];

  constructor(private readonly maxChars = MAX_SEND_CHARS) {}

  add(row: LogRow): void {
    const rowChars = JSON.stringify(row).length + 1;
    if (this.batch.length > 0 && this.size + rowChars > this.maxChars) this.cut();
    this.batch.push(row);
    this.size += rowChars;
  }

  /** Close the open batch, if any. */
  cut(): void {
    if (this.batch.length === 0) return;
    this.ready.push(this.batch);
    this.batch = [];
    this.size = 2;
  }
}

export function batchRows(rows: LogRow[], maxChars = MAX_SEND_CHARS): LogRow[][] {
  const b = new RowBatcher(maxChars);
  for (const row of rows) b.add(row);
  b.cut();
  return b.ready;
}

export interface BasinOutcome {
  rows: number;
  skipped: number;
  sends: number;
  /** Send attempts retried, across the whole copy. */
  retries: number;
  /** Rows written to the spill bucket for the replay to send later. */
  spilled: number;
  /** Rows neither sent nor spilled: no bucket, or its put failed too. */
  lost: number;
  /** Spill puts started, when more than one was (`hedgedPut`); absent otherwise. */
  spillAttempts?: number;
}

/** A copy that didn't send every row. `stage` says whether a body or some of
 * its records failed to parse (the rest were still sent) or a send failed (the rows after it
 * were spilled, or lost if the spill failed too). */
export class BasinCopyError extends Error {
  override name = "BasinCopyError";
  constructor(
    readonly stage: "parse" | "send",
    message: string,
    readonly outcome: BasinOutcome,
    /** Why the unsent rows weren't spilled, when they weren't. */
    readonly spillError?: string,
  ) {
    super(message);
  }
}

/**
 * Backoff before each retry of a send the stream refused. The retries are a
 * budget for the whole copy, not per batch: a stream that is down fails every
 * batch, and the copy has to finish (spill included) inside `waitUntil`'s
 * ~30 s after the response. Worst case is four attempts and 7.5 s of waiting.
 * A send that timed out is not retried (see `SEND_TIMEOUT_MS`).
 */
export const SEND_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 5_000];

/**
 * Latest a retry may start, in milliseconds after the copy began. Leaves well
 * over half of `waitUntil`'s budget for the rest of the parse, the gzip and the
 * spill put, which is the step that actually saves the rows.
 */
export const SEND_RETRY_BUDGET_MS = 12_000;

/**
 * Longest one send attempt may take before the copy gives up on the stream
 * and spills. A Pipelines send can stall rather than fail, and without a
 * bound the copy waits until the runtime cancels `waitUntil`, with nothing
 * spilled or reported (refs #175).
 *
 * A send that times out is slow, not failed: it can't be cancelled, and it
 * almost always lands. On 2026-12-31 06:00 and 2027-01-01 15:30 UTC every
 * spilled row was also in Basin from the abandoned sends, first landing 5 to
 * 35 s after the request (refs #166). So a timeout isn't retried: a second
 * send of the same batch beside the first only lands a second copy of every
 * row. The copy spills at once, the replay delivers, and the abandoned send
 * landing too is the at-least-once caveat.
 *
 * 10 s is the time the old 5 s limit spent on an attempt and its retry
 * (5 + 0.5 + 5), so the spill still gets the ~15.5 s the hedged puts were
 * sized for, and a send that takes 5 to 10 s now counts as sent.
 */
export const SEND_TIMEOUT_MS = 10_000;

/**
 * Latest a send attempt may start, in milliseconds after the copy began, and
 * the cap on how long it may run. Rows not sent by then are spilled. The rest
 * of `waitUntil`'s ~30 s covers the spill put and the failure report.
 */
export const COPY_DEADLINE_MS = 20_000;

/**
 * Shortest total a copy's spill (gzip finish and R2 puts) gets. Without a
 * bound, an R2 put that stalls holds the copy until the runtime cancels
 * `waitUntil`, and its rows go with nothing reported (seen 2026-10-26 01:59,
 * refs #175). The spill is the only step that saves the rows, and 7 s is
 * what it gets after a copy that ran its sends to the 20 s deadline. On 2026-10-28 one row was lost
 * to the earlier 3 s limit during a Pipelines slowdown (refs #166, #169).
 *
 * A request copy gets more when its sends ended early: everything left before
 * `COPY_WATCHDOG_MS` less `SPILL_RESERVE_MS`, about 16 s after a send that hit
 * `SEND_TIMEOUT_MS`. Inside that total the puts are hedged (see
 * `SPILL_HEDGE_MS`).
 */
export const SPILL_TIMEOUT_MS = 7_000;

/**
 * Time a request copy's spill leaves before `COPY_WATCHDOG_MS`, so the copy
 * still ends, and its failure report still lands, inside `waitUntil`.
 */
export const SPILL_RESERVE_MS = 2_000;

/**
 * A spill put that hasn't settled after this long gets company: another put
 * of the same rows under a new key, with the earlier ones left running. The
 * first to land saves the rows.
 *
 * R2 puts stall for seconds during Pipelines stalls, and a stalled put rarely
 * recovers, while a fresh one usually works: from 2026-11-18 to 12-16 a second
 * put (then started only after the first had used its whole 7 s) saved 139 of
 * the 156 copies that needed one, and the other 17 lost 68 rows with most of
 * their time spent waiting on two puts (refs #190). Hedging spends the same
 * total on up to `SPILL_MAX_ATTEMPTS` puts instead of two.
 *
 * Every put has its own key, so a put that lands after another already won
 * leaves a second object, and the replay sends its rows again: duplicate ids,
 * the at-least-once caveat of a retried send, never a loss.
 */
export const SPILL_HEDGE_MS = 2_500;

/** A put isn't started with less than this left: it couldn't finish. */
export const SPILL_RETRY_MIN_MS = 1_000;

/**
 * Wait before the next put when every put so far was refused outright (R2
 * answering with an error, not stalling), doubling each time up to
 * `SPILL_ERROR_BACKOFF_MAX_MS`. Without it
 * the attempts would all be spent in the first few milliseconds of an R2
 * error burst.
 */
export const SPILL_ERROR_BACKOFF_MS = 250;

/** The most that backoff grows to, so the six puts are spread over about
 * 4 s of an R2 error burst and none waits out the spill's limit. A burst
 * that outlasts all six still loses the rows. */
export const SPILL_ERROR_BACKOFF_MAX_MS = 1_000;

/** Most puts one spill starts. Bounds the R2 writes a stall can cost. Only
 * reached through refusals: puts that stall stop at `SPILL_MAX_IN_FLIGHT`. */
export const SPILL_MAX_ATTEMPTS = 6;

/**
 * Most spill puts left unsettled at once. A stalled put can't be cancelled
 * and holds one of the invocation's six connections for as long as it waits
 * (R2 calls count toward that limit, and a seventh connection queues behind
 * the six). Three leaves room for the timed-out sends still open behind them
 * and for the loss report's own put, which would otherwise queue until
 * `waitUntil` ended and take the report with it.
 */
export const SPILL_MAX_IN_FLIGHT = 3;

/**
 * Longest a whole request copy may run before `copyToBasin` reports it lost:
 * the sends' 20 s deadline and the spill's shortest total (27 s) plus the
 * parse. The copy starts at once, so 28 s leaves ~2 s of `waitUntil`'s ~30 s
 * for the report. The spill is held to `SPILL_RESERVE_MS` short of this, timed from
 * when `writeCopy` began, which is no later than the watchdog's start.
 * Anything that still hangs is at least reported rather than cancelled
 * silently.
 */
export const COPY_WATCHDOG_MS = 28_000;

/**
 * The spill limit for the Worker's own telemetry (`sendTelemetry`). Shorter
 * than a request copy's because a loss report starts only once the request
 * copy it describes has failed, so it runs in what is left of `waitUntil`.
 */
export const TELEMETRY_SPILL_TIMEOUT_MS = 3_000;

/**
 * Longest the spill replay waits on one send. Twice a request copy's
 * limit, because the replay has the time and cutting a send that would have
 * landed costs more here: the object stays, the tick ends, and the next tick
 * sends the same rows again. With sends taking 6 to 8 s, a 5 s limit would
 * store a duplicate every minute and never drain the backlog. The tick's
 * deadline is checked before each send, not during one, so a send that
 * stalls just under it ends the tick up to this long after `TICK_DEADLINE_MS`.
 */
export const REPLAY_SEND_TIMEOUT_MS = 20_000;

/** Retry delays, sleep and the time limits. Mutable so tests can run the
 * retries and time-outs without waiting seconds of real time; nothing else
 * should touch it. */
export const copyTiming = {
  delaysMs: SEND_RETRY_DELAYS_MS,
  sleep: (ms: number): Promise<void> => scheduler.wait(ms),
  timeoutMs: SEND_TIMEOUT_MS,
  replaySendTimeoutMs: REPLAY_SEND_TIMEOUT_MS,
  spillTimeoutMs: SPILL_TIMEOUT_MS,
  watchdogMs: COPY_WATCHDOG_MS,
  spillReserveMs: SPILL_RESERVE_MS,
  spillHedgeMs: SPILL_HEDGE_MS,
  spillRetryMinMs: SPILL_RETRY_MIN_MS,
  spillErrorBackoffMs: SPILL_ERROR_BACKOFF_MS,
  spillMaxAttempts: SPILL_MAX_ATTEMPTS,
  spillMaxInFlight: SPILL_MAX_IN_FLIGHT,
  telemetrySpillTimeoutMs: TELEMETRY_SPILL_TIMEOUT_MS,
};

/** `within` gave up waiting. The work it raced may still be running, and may
 * still succeed. */
export class TimedOutError extends Error {
  override name = "TimedOutError";
}

/** `work`, rejected with a TimedOutError, "`what` timed out after `ms` ms", if it hasn't settled by then. */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let id: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => reject(new TimedOutError(`${what} timed out after ${ms} ms`)), ms);
  });
  try {
    // The race keeps a handler on the abandoned work, so its late rejection
    // isn't an unhandled one.
    return await Promise.race([work, timeout]);
  } finally {
    if (id !== undefined) clearTimeout(id);
  }
}

/**
 * Run `put` until one call succeeds or `totalMs` (counted from `started`) is
 * up, and resolve with how many were started. Another call starts whenever
 * the ones in flight have gone `copyTiming.spillHedgeMs` without settling
 * (they keep running), or, after a doubling backoff, when one was refused and
 * no other start is pending. At most `copyTiming.spillMaxAttempts` calls and
 * `copyTiming.spillMaxInFlight` unsettled at once, none started with under
 * `copyTiming.spillRetryMinMs` left.
 *
 * Rejects with the last refusal once nothing is in flight and no further call
 * can start, or with "spill timed out after `totalMs` ms" while any is still
 * stalled at the limit. `attempts` on the error says how many were started.
 */
export function hedgedPut(put: () => Promise<void>, totalMs: number, started = Date.now()): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let attempts = 0;
    let inFlight = 0;
    let refusals = 0;
    let lastError: unknown;
    let settled = false;
    let next: ReturnType<typeof setTimeout> | undefined;

    const finish = (act: () => void) => {
      if (settled) return;
      settled = true;
      if (next !== undefined) clearTimeout(next);
      clearTimeout(limit);
      act();
    };
    const fail = (e: unknown) =>
      finish(() => {
        const error = e instanceof Error ? e : new Error(String(e));
        try {
          Object.assign(error, { attempts });
        } catch {
          // A frozen error keeps its message and goes without the count.
        }
        reject(error);
      });
    const limit = setTimeout(
      () => fail(inFlight > 0 || lastError === undefined ? new Error(`spill timed out after ${totalMs} ms`) : lastError),
      Math.max(0, totalMs - (Date.now() - started)),
    );
    const canStart = () =>
      attempts < copyTiming.spillMaxAttempts &&
      inFlight < copyTiming.spillMaxInFlight &&
      (attempts === 0 || totalMs - (Date.now() - started) >= copyTiming.spillRetryMinMs);
    const schedule = (ms: number) => {
      if (next !== undefined) clearTimeout(next);
      next = setTimeout(start, ms);
    };
    const start = () => {
      next = undefined;
      if (settled) return;
      if (!canStart()) {
        // Nothing more will start. With puts still out, the limit decides.
        if (inFlight === 0) fail(lastError ?? new Error(`spill timed out after ${totalMs} ms`));
        return;
      }
      attempts++;
      inFlight++;
      // Wrapped, so a `put` that throws before returning a promise is a
      // refusal like any other.
      (async () => put())().then(
        () => finish(() => resolve(attempts)),
        (e: unknown) => {
          inFlight--;
          lastError = e;
          if (settled) return;
          if (!canStart()) {
            // With puts still out, the limit decides.
            if (inFlight === 0) fail(e);
            return;
          }
          // Nothing else is about to start (every put out was refused, or
          // the rest are stalled at the in-flight cap this refusal just
          // freed a place under): don't wait out the hedge timer.
          if (inFlight === 0 || next === undefined) schedule(Math.min(SPILL_ERROR_BACKOFF_MAX_MS, copyTiming.spillErrorBackoffMs * 2 ** refusals++));
        },
      );
      schedule(copyTiming.spillHedgeMs);
    };
    start();
  });
}

/** The part of the `BASIN_SPILL` R2 binding a copy writes with. */
export interface SpillBucket {
  put(key: string, value: Blob, options?: R2PutOptions): Promise<unknown>;
}

export const SPILL_PREFIX = "spill/";

/** `spill/<received_at ISO>/<uuid>.ndjson.gz`: a lexical list is oldest first. */
export function spillKey(receivedAt: Date): string {
  return `${SPILL_PREFIX}${receivedAt.toISOString()}/${crypto.randomUUID()}.ndjson.gz`;
}

/** The receive time a spill key was named for, or NaN for a foreign key. */
export function spillKeyTime(key: string): number {
  return Date.parse(key.slice(SPILL_PREFIX.length).split("/")[0] ?? "");
}

/**
 * Rows serialised as NDJSON into a gzip stream as they arrive, so a large copy
 * holds its compressed spill in memory rather than every parsed row.
 */
export class SpillWriter {
  rows = 0;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly out: Promise<ArrayBuffer>;

  constructor() {
    const gz = new CompressionStream("gzip");
    this.writer = gz.writable.getWriter();
    this.out = new Response(gz.readable).arrayBuffer();
  }

  async add(rows: LogRow[]): Promise<void> {
    if (!rows.length) return;
    await this.writer.write(new TextEncoder().encode(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`));
    this.rows += rows.length;
  }

  async finish(): Promise<Blob> {
    await this.writer.close();
    return new Blob([await this.out]);
  }
}

/** Gzipped NDJSON of `rows`, as a spill object holds them. */
export async function gzipRows(rows: LogRow[]): Promise<Blob> {
  const w = new SpillWriter();
  await w.add(rows);
  return w.finish();
}

/** Rows from a spill object's body. */
export async function gunzipRows(body: ReadableStream<Uint8Array>): Promise<LogRow[]> {
  const text = await new Response(body.pipeThrough(new DecompressionStream("gzip"))).text();
  return text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as LogRow);
}

export interface CopyOptions {
  /** Where rows go when the stream stays down. Absent loses them, reported. */
  spill?: SpillBucket;
  /**
   * Spill every row without trying the stream, and return normally once they
   * are spilled. For a report about the stream failing: sending it there would
   * hang the same way, past what is left of `waitUntil`. The replay delivers it
   * late.
   */
  spillOnly?: boolean;
  /** The least the spill gets; `copyTiming.spillTimeoutMs` when absent. */
  spillTimeoutMs?: number;
  /**
   * The caller's limit on the whole copy (`copyToBasin`'s watchdog), timed
   * from when `writeCopy` began. Given, the spill gets all the time left
   * before it, less `copyTiming.spillReserveMs`, when that is more than
   * `spillTimeoutMs`. Absent (the telemetry copy, which runs in what is left
   * of `waitUntil`), `spillTimeoutMs` is all it gets.
   */
  watchdogMs?: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Parse and send one request's copy, a chunk at a time. A chunk that fails to
 * parse is skipped and the rest still go out, so one bad chunk never costs its
 * siblings.
 *
 * A send the stream refused is retried from the copy's budget
 * (`SEND_RETRY_DELAYS_MS`). Once that is spent, a send times out
 * (`SEND_TIMEOUT_MS`, never retried), or the copy reaches `COPY_DEADLINE_MS`,
 * the stream is taken to be down: nothing more is sent, and
 * every row not yet sent (the failing batch, the batches behind it and the
 * bodies not yet parsed) goes to one spill object for the cron to replay. A
 * row is sent or spilled, never both. Whatever happened is reported through a
 * BasinCopyError, whose outcome counts the rows spilled and lost.
 */
export async function writeCopy(
  stream: LogStream,
  copy: BasinCopy,
  opts: CopyOptions = {},
): Promise<BasinOutcome> {
  const out: BasinOutcome = { rows: 0, skipped: 0, sends: 0, retries: 0, spilled: 0, lost: 0 };
  const batcher = new RowBatcher();
  // `Date.now()` advances across I/O, and every send and sleep is I/O.
  const started = Date.now();
  let parseError: string | undefined;
  let sendError: string | undefined;
  let spill: SpillWriter | undefined;
  let unspilled = 0;

  const send = async (batch: LogRow[]): Promise<boolean> => {
    if (opts.spillOnly) {
      sendError = "spill only";
      return false;
    }
    for (;;) {
      const elapsed = Date.now() - started;
      if (elapsed >= COPY_DEADLINE_MS) {
        sendError = `copy deadline of ${COPY_DEADLINE_MS} ms reached`;
        return false;
      }
      try {
        await within(stream.send(batch), Math.min(copyTiming.timeoutMs, COPY_DEADLINE_MS - elapsed), "send");
        return true;
      } catch (e) {
        // A timed-out send is still running and will most likely land; a
        // retry beside it would only send the rows twice (refs #166).
        const delay = e instanceof TimedOutError ? undefined : copyTiming.delaysMs[out.retries];
        if (delay === undefined || Date.now() - started + delay > SEND_RETRY_BUDGET_MS) {
          sendError = message(e);
          return false;
        }
        out.retries++;
        await copyTiming.sleep(delay);
      }
    }
  };

  const keep = async (rows: LogRow[]) => {
    if (!opts.spill) {
      unspilled += rows.length;
      return;
    }
    spill ??= new SpillWriter();
    await spill.add(rows);
  };

  const flush = async () => {
    while (batcher.ready.length > 0) {
      const batch = batcher.ready.shift()!;
      if (sendError === undefined && (await send(batch))) {
        out.sends++;
        out.rows += batch.length;
      } else {
        await keep(batch);
      }
    }
  };

  for (const body of copy.bodies) {
    let parsed: ParseResult;
    try {
      parsed = parseBody(copy, body);
    } catch (e) {
      parseError ??= message(e);
      out.skipped++;
      continue;
    }
    out.skipped += parsed.skipped;
    for (const row of parsed.rows) batcher.add(row);
    await flush();
  }
  batcher.cut();
  await flush();

  if (sendError !== undefined) {
    let spillError: string | undefined;
    if (!opts.spill) {
      spillError = "no spill bucket bound";
      out.lost = unspilled;
    } else if (spill) {
      try {
        const bucket = opts.spill;
        const writer = spill;
        const floor = opts.spillTimeoutMs ?? copyTiming.spillTimeoutMs;
        const left =
          opts.watchdogMs === undefined ? 0 : opts.watchdogMs - (Date.now() - started) - copyTiming.spillReserveMs;
        const total = Math.max(floor, left);
        const spillStarted = Date.now();
        // Finished once, outside the puts: the blob is an in-memory buffer
        // every put can send, and a gzip that fails is not an R2 refusal to
        // retry.
        const blob = await within(writer.finish(), total, "spill");
        const put = async () => {
          await bucket.put(spillKey(copy.receivedAt), blob, {
            httpMetadata: { contentType: "application/x-ndjson" },
            customMetadata: { rows: String(writer.rows) },
          });
        };
        try {
          const attempts = await hedgedPut(put, total, spillStarted);
          if (attempts > 1) out.spillAttempts = attempts;
        } catch (e) {
          const attempts = (e as { attempts?: number }).attempts ?? 1;
          if (attempts > 1) out.spillAttempts = attempts;
          throw e;
        }
        out.spilled = spill.rows;
      } catch (e) {
        spillError = message(e);
        out.lost = spill.rows;
      }
    }
    if (opts.spillOnly && spillError === undefined) return out;
    throw new BasinCopyError("send", sendError, out, spillError);
  }
  // A body that failed outright, or records a parser dropped from a body whose
  // siblings went out: either way rows are missing from the copy.
  if (parseError !== undefined || out.skipped > 0) {
    throw new BasinCopyError("parse", parseError ?? `${out.skipped} unparseable record(s) skipped`, out);
  }
  return out;
}

export interface BasinFailure {
  route: string;
  format: BasinFormat;
  ingestSource: string;
  bodyBytes: number;
  stage: "parse" | "send";
  error: string;
  /** Rows saved to the spill bucket for the replay. */
  spilledRows?: number;
  /** Rows neither sent nor spilled. Non-zero is data loss. */
  lostRows?: number;
  /** Why the spill didn't happen, when it didn't. */
  spillError?: string;
  /** Spill puts started, when more than one was (`BasinOutcome.spillAttempts`). */
  spillAttempts?: number;
}

export function classifyFailure(e: unknown): BasinFailure["stage"] {
  return e instanceof BasinCopyError ? e.stage : "send";
}

/** Rows are gone: a send failure whose rows didn't all reach the spill bucket. */
export function isBasinLoss(f: BasinFailure): boolean {
  return f.stage === "send" && !(f.spilledRows !== undefined && !f.lostRows);
}

/**
 * Error only when rows are gone. A send failure whose rows all reached the
 * spill bucket is a Warning, like an unparseable body: the replay sends them.
 */
export function basinFailureCLEF(f: BasinFailure, at: string): string {
  return `${JSON.stringify({
    "@t": at,
    "@l": isBasinLoss(f) ? "Error" : "Warning",
    "@mt":
      "Basin copy failed at {Stage}: {Route} for {IngestSource}: {Error}",
    Stage: f.stage,
    Route: f.route,
    Format: f.format,
    IngestSource: f.ingestSource,
    BodyBytes: f.bodyBytes,
    Error: f.error,
    SpilledRows: f.spilledRows,
    LostRows: f.lostRows,
    SpillError: f.spillError,
    SpillAttempts: f.spillAttempts,
  })}\n`;
}
