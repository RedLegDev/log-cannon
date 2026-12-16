// The dead-man check: is alerting itself still alive, said somewhere other
// than Basin.
//
// The evaluator holds a whole tick while Basin trails the evaluation window
// (`runAlerts`, `skipped: "basin-behind"`), and reports that with a Warning
// written to Basin, the store that is behind. A cron that stops firing, a
// lease that never frees and a D1 outage are quieter still. In each case no
// alert for any source evaluates, and nothing says so.
//
// This reads only D1 and the Worker's own config, never Basin:
//
//   alert-evaluation  the newest evaluation, by any alert, that didn't end
//                     in an error (`alert_evaluations`). A held or missing
//                     tick records nothing and a failing Basin query records
//                     an error, so its age is how long alerting has been
//                     dark, whatever the cause.
//   ingest-write      `BASIN_WRITE` on and the `LOGS` binding present.
//                     Without both, ingest answers 2xx and stores nothing.
//
// and says what it finds two ways, both for a monitor outside the Worker:
//
//   GET /health/deadman   200 while every check passes, 503 otherwise.
//   DEADMAN_PING_URL      a heartbeat the cron sends each minute: the URL
//                         while healthy, the URL with "/fail" on its path
//                         otherwise.
//
// It keeps no state and sends no notice of its own. Who is told, how often
// and when it clears are the outside monitor's job: it has to exist anyway,
// because nothing in here can report a cron or a Worker that has stopped.

import { alertsMode } from "./alerts/evaluate";
import { basinWriteEnabled, within, type LogStream } from "./basin";

export interface DeadmanEnv {
  KEYS_DB: D1Database;
  ALERTS_MODE?: string;
  BASIN_WRITE?: string;
  LOGS?: LogStream;
  /** Minutes without a clean alert evaluation before the check fails. Default 10. */
  DEADMAN_STALE_MINUTES?: string | number;
  /** Heartbeat URL (a secret: whoever holds it can keep the monitor quiet). */
  DEADMAN_PING_URL?: string;
}

export const DEFAULT_STALE_MINUTES = 10;

function minutes(v: string | number | undefined, fallback: number): number {
  const n = typeof v === "number" ? v : v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 24 * 60 ? n : fallback;
}

export type CheckName = "alert-evaluation" | "ingest-write" | "state";

export interface DeadmanCheck {
  name: CheckName;
  ok: boolean;
  /** Seconds since the newest alert evaluation that didn't error, when there is one to age. */
  ageSeconds?: number;
  /** The age at which this check fails. */
  staleAfterSeconds?: number;
  /** One plain sentence, for the Worker's log. Not served on `/health/deadman`. */
  detail: string;
}

export interface DeadmanStatus {
  ok: boolean;
  checkedAt: string;
  checks: DeadmanCheck[];
}

/**
 * How far past the stale limit the newest good evaluation is looked for;
 * with none in that window the age reads as the window. Short on purpose:
 * while every run is erroring, each read walks every row in the window.
 */
export const LOOKBACK_MARGIN_MS = 3_600_000;

/**
 * Longest the D1 reads may take together. A D1 that hangs is an outage too,
 * and without a limit the heartbeat would never be sent and a poll would
 * never be answered or cached.
 */
export const STATUS_TIMEOUT_MS = 4_000;
/** Mutable so a test can run the limit without waiting. */
export const deadmanTiming = { statusTimeoutMs: STATUS_TIMEOUT_MS };

/** Every check, from D1 and the Worker's config alone. Throws if D1 does, or takes too long. */
export async function deadmanStatus(env: DeadmanEnv, now: Date): Promise<DeadmanStatus> {
  const checks = [await within(alertEvaluationCheck(env, now), deadmanTiming.statusTimeoutMs, "D1 read"), ingestWriteCheck(env)];
  return { ok: checks.every((c) => c.ok), checkedAt: now.toISOString(), checks };
}

async function alertEvaluationCheck(env: DeadmanEnv, now: Date): Promise<DeadmanCheck> {
  const name = "alert-evaluation";
  if (alertsMode(env.ALERTS_MODE) === "off") return { name, ok: true, detail: "ALERTS_MODE is off, so there is nothing to watch." };
  const f = await env.KEYS_DB.prepare(
    "SELECT count(*) AS enabled, min(interval_seconds) AS min_interval, max(last_run_at) AS newest_run FROM alerts WHERE enabled = 1",
  ).first<{ enabled: number; min_interval: number | null; newest_run: string | null }>();
  if (!f?.enabled) return { name, ok: true, detail: "No alert is enabled, so there is nothing to watch." };
  // Twice the shortest interval, so a deployment whose only alerts run hourly
  // isn't stale between runs. The shortest of every enabled alert, erroring
  // ones included: with Basin SQL failing, the short-interval alerts error
  // first, and a slow alert that last ran cleanly must not stretch the limit
  // to its own.
  const staleAfterSeconds = Math.max(minutes(env.DEADMAN_STALE_MINUTES, DEFAULT_STALE_MINUTES) * 60, 2 * (f.min_interval ?? 0));
  // An evaluation that errored doesn't count: with Basin SQL failing, every
  // alert still "runs" each interval and none of them can fire.
  const lookbackMs = staleAfterSeconds * 1000 + LOOKBACK_MARGIN_MS;
  const good = await env.KEYS_DB.prepare(
    "SELECT evaluated_at FROM alert_evaluations WHERE evaluated_at > ? AND status != 'error' ORDER BY evaluated_at DESC LIMIT 1",
  )
    .bind(new Date(now.getTime() - lookbackMs).toISOString())
    .first<{ evaluated_at: string }>();
  const newestGood = Date.parse(good?.evaluated_at ?? "");
  const ageSeconds = Math.max(0, Math.round((Number.isFinite(newestGood) ? now.getTime() - newestGood : lookbackMs) / 1000));
  const ok = ageSeconds <= staleAfterSeconds;
  const since = good
    ? `The newest evaluation that didn't error was at ${good.evaluated_at}`
    : `No evaluation in the last ${Math.round(lookbackMs / 60_000)} minutes ended without an error`;
  // Only a run newer than the newest good one, or with none, inside the
  // lookback: an old `last_run_at` after a long hold is not a run that errored.
  const floor = good?.evaluated_at ?? new Date(now.getTime() - lookbackMs).toISOString();
  const erroring = f.newest_run && f.newest_run > floor ? ` Alerts are still being run (newest at ${f.newest_run}) and every run since has errored.` : "";
  return {
    name,
    ok,
    ageSeconds,
    staleAfterSeconds,
    detail: ok
      ? `${since}, ${ageSeconds} s ago (${f.enabled} enabled).`
      : `${since}. None of the ${f.enabled} enabled alert(s) has evaluated cleanly since, for any source.${erroring}`,
  };
}

function ingestWriteCheck(env: DeadmanEnv): DeadmanCheck {
  const ok = basinWriteEnabled(env.BASIN_WRITE, env.LOGS);
  return {
    name: "ingest-write",
    ok,
    detail: ok
      ? "BASIN_WRITE is on and the LOGS stream is bound."
      : "BASIN_WRITE is not \"true\" or the LOGS stream binding is missing: ingest is answering 2xx and storing nothing.",
  };
}

/** What `/health/deadman` and the heartbeat carry: the verdicts and ages, not the sentences. */
export function publicStatus(s: DeadmanStatus) {
  return {
    status: s.ok ? "ok" : "failing",
    checked_at: s.checkedAt,
    checks: s.checks.map((c) => ({
      name: c.name,
      ok: c.ok,
      ...(c.ageSeconds !== undefined ? { age_seconds: c.ageSeconds } : {}),
      ...(c.staleAfterSeconds !== undefined ? { stale_after_seconds: c.staleAfterSeconds } : {}),
    })),
  };
}

/**
 * How long one isolate reuses a status for `/health/deadman`. The path is
 * unauthenticated, so this keeps a steady caller to two D1 reads per 30 s per
 * isolate. Requests that arrive while a read is out each do their own.
 */
export const HEALTH_CACHE_MS = 30_000;
let cached: { at: number; status: DeadmanStatus | null } | undefined;

export function __resetDeadmanCache(): void {
  cached = undefined;
}

/** `GET /health/deadman`. A D1 failure is a 503 too: the check can't pass. */
export async function deadmanResponse(env: DeadmanEnv, now: Date): Promise<Response> {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  let entry = cached;
  if (!entry || now.getTime() - entry.at >= HEALTH_CACHE_MS || now.getTime() < entry.at) {
    // Only a settled result is shared, a failure included, so a D1 outage
    // isn't a read per request. The pending read is never shared: a promise
    // belongs to the request that made it, and one that never settles would
    // hold every later request (see `resolveKey`).
    const status = await deadmanStatus(env, now).catch((e) => {
      console.error(JSON.stringify({ event: "deadman-status-failed", error: e instanceof Error ? e.message : String(e) }));
      return null;
    });
    entry = cached = { at: now.getTime(), status };
  }
  const { at, status } = entry;
  if (!status) {
    return new Response(JSON.stringify({ status: "failing", checked_at: new Date(at).toISOString(), checks: [], error: "status unavailable" }), {
      status: 503,
      headers,
    });
  }
  return new Response(JSON.stringify(publicStatus(status)), { status: status.ok ? 200 : 503, headers });
}

// --- The cron's heartbeat ---

const PING_TIMEOUT_MS = 5_000;

export interface DeadmanTick {
  status: DeadmanStatus;
  /** The heartbeat's HTTP status, or the error. */
  ping: number | string;
}

/**
 * Read the status and send the heartbeat: `url` while healthy, `url` with
 * "/fail" added to its path (ahead of any query string) otherwise, which is
 * the convention the common heartbeat monitors share. The body is the public
 * status, for a monitor that keeps it. A D1 failure is sent as failing.
 * Never throws.
 */
export async function runDeadman(env: DeadmanEnv, url: string, now: Date, doFetch: typeof fetch = fetch): Promise<DeadmanTick> {
  let status: DeadmanStatus;
  try {
    status = await deadmanStatus(env, now);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ event: "deadman-status-failed", error }));
    status = { ok: false, checkedAt: now.toISOString(), checks: [{ name: "state", ok: false, detail: `D1 could not be read: ${error}` }] };
  }
  try {
    let target = url;
    if (!status.ok) {
      const failing = new URL(url);
      failing.pathname = `${failing.pathname.replace(/\/+$/, "")}/fail`;
      target = failing.toString();
    }
    const res = await doFetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(publicStatus(status)),
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (res.status >= 400) console.error(JSON.stringify({ event: "deadman-ping-failed", status: res.status }));
    return { status, ping: res.status };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ event: "deadman-ping-failed", error }));
    return { status, ping: error };
  }
}
