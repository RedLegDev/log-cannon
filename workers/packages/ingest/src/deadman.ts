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
// and says what it finds three ways, none of which touch Basin:
//
//   GET /health/deadman   200 while every check passes, 503 otherwise. For an
//                         outside poller, which is the only thing that can
//                         see a dead cron or a dead Worker.
//   DEADMAN_PING_URL      a heartbeat the cron sends each minute: the URL
//                         while healthy, the URL with "/fail" on its path
//                         otherwise. For a
//                         heartbeat monitor, which alarms when pings stop.
//   DEADMAN_EMAILS /      a notice through the alert delivery code (email or
//   DEADMAN_DESTINATION_IDS  webhook) when a check starts failing, hourly
//                         while it stays failed, and once when it recovers.
//                         It is sent from the cron and keeps its state in D1,
//                         so it covers a stalled Basin but not a dead cron or
//                         a D1 outage.

import { deliverAlert, type DeliveryEnv, type DeliveryResult } from "./alerts/deliver";
import { alertsMode } from "./alerts/evaluate";
import { acquireLease, destinationsByIds, releaseLease, type AlertRow } from "./alerts/store";
import { basinWriteEnabled, within, type LogStream } from "./basin";

export interface DeadmanEnv extends DeliveryEnv {
  KEYS_DB: D1Database;
  ALERTS_MODE?: string;
  BASIN_WRITE?: string;
  LOGS?: LogStream;
  /** Minutes without an alert evaluation before the check fails. Default 10. */
  DEADMAN_STALE_MINUTES?: string | number;
  /** Comma-separated addresses the notice is emailed to. */
  DEADMAN_EMAILS?: string;
  /** Comma-separated alert destination ids the notice is delivered to. */
  DEADMAN_DESTINATION_IDS?: string;
  /** Minutes between notices while a check stays failed. Default 60. */
  DEADMAN_REPEAT_MINUTES?: string | number;
  /** Heartbeat URL (a secret: whoever holds it can keep the monitor quiet). */
  DEADMAN_PING_URL?: string;
}

export const DEFAULT_STALE_MINUTES = 10;
export const DEFAULT_REPEAT_MINUTES = 60;

function minutes(v: string | number | undefined, fallback: number): number {
  const n = typeof v === "number" ? v : v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 24 * 60 ? n : fallback;
}

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export type CheckName = "alert-evaluation" | "ingest-write" | "state";

export interface DeadmanCheck {
  name: CheckName;
  ok: boolean;
  /** Seconds since the newest alert evaluation that didn't error, when there is one to age. */
  ageSeconds?: number;
  /** The age at which this check fails. */
  staleAfterSeconds?: number;
  /**
   * Passing only because every enabled alert was created or changed too
   * recently to have missed a run. Not evidence that alerting works, so it
   * never clears an alarm.
   */
  settling?: boolean;
  /** Passing because nothing is there to watch: alerts are off, or none is enabled. */
  unwatched?: boolean;
  /** One plain sentence. Internal: not served on `/health/deadman`. */
  detail: string;
}

export interface DeadmanStatus {
  ok: boolean;
  checkedAt: string;
  checks: DeadmanCheck[];
}

interface EnabledAlert {
  interval_seconds: number;
  updated_at: string;
  last_run_at: string | null;
}

/**
 * How far past the stale limit the newest good evaluation is looked for;
 * with none in that window the age reads as the window. Short on purpose:
 * while every run is erroring, each read walks every row in the window.
 */
export const LOOKBACK_MARGIN_MS = 3_600_000;

/** Every check, from D1 and the Worker's config alone. Throws if D1 does. */
export async function deadmanStatus(env: DeadmanEnv, now: Date): Promise<DeadmanStatus> {
  const checks = [await alertEvaluationCheck(env, now), ingestWriteCheck(env)];
  return { ok: checks.every((c) => c.ok), checkedAt: now.toISOString(), checks };
}

async function alertEvaluationCheck(env: DeadmanEnv, now: Date): Promise<DeadmanCheck> {
  const name = "alert-evaluation";
  const mode = alertsMode(env.ALERTS_MODE);
  if (mode === "off") return { name, ok: true, unwatched: true, detail: "ALERTS_MODE is off, so there is nothing to watch." };
  const enabled = (
    await env.KEYS_DB.prepare("SELECT interval_seconds, updated_at, last_run_at FROM alerts WHERE enabled = 1").all<EnabledAlert>()
  ).results;
  if (!enabled.length) return { name, ok: true, unwatched: true, detail: "No alert is enabled, so there is nothing to watch." };
  const staleFloor = minutes(env.DEADMAN_STALE_MINUTES, DEFAULT_STALE_MINUTES) * 60;
  // An alert just created, edited or switched back on isn't expected to have
  // run yet, so it is left out until it has had its own limit. Only that
  // alert: the rest are still expected to be running, so editing one alert
  // during an outage neither clears the alarm nor puts it off.
  const established = enabled.filter((a) => {
    const changed = Date.parse(a.updated_at);
    return !Number.isFinite(changed) || now.getTime() - changed > Math.max(staleFloor, 2 * a.interval_seconds) * 1000;
  });
  const newestGoodAfter = (after: number) =>
    env.KEYS_DB.prepare("SELECT evaluated_at FROM alert_evaluations WHERE evaluated_at > ? AND status != 'error' ORDER BY evaluated_at DESC LIMIT 1")
      .bind(new Date(after).toISOString())
      .first<{ evaluated_at: string }>();
  if (!established.length) {
    // Nothing to judge by, which passes, unless an alarm is already up: an
    // edit doesn't end an outage, so the poll and the heartbeat keep saying
    // so until an evaluation ends cleanly.
    const alarm = await env.KEYS_DB.prepare("SELECT holder, expires_at FROM cron_leases WHERE name = ?").bind(ALARM).first<{ holder: string; expires_at: number }>();
    const began = Date.parse(alarm?.holder ?? "");
    if (alarm && alarm.expires_at !== RECOVERY_PENDING && Number.isFinite(began) && !(await newestGoodAfter(began))) {
      return {
        name,
        ok: false,
        ageSeconds: Math.max(0, Math.round((now.getTime() - began) / 1000)),
        staleAfterSeconds: staleFloor,
        detail: `Failing since ${alarm.holder}. Every enabled alert has been changed since, and none has evaluated cleanly.`,
      };
    }
    return {
      name,
      ok: true,
      settling: true,
      detail: `All ${enabled.length} enabled alert(s) were created or changed too recently to have missed a run.`,
    };
  }
  // Twice the shortest interval, so a deployment whose only alerts run hourly
  // isn't stale between runs. The shortest of every established alert,
  // erroring ones included: with Basin SQL failing, the short-interval alerts
  // error first, and a slow alert that last ran cleanly must not stretch the
  // limit to its own. The cost is that a deployment whose shortest-interval
  // alerts are all broken, beside healthy slower ones, reads as dark.
  const staleAfterSeconds = Math.max(staleFloor, 2 * Math.min(...established.map((a) => a.interval_seconds)));
  // An evaluation that errored doesn't count: with Basin SQL failing, every
  // alert still "runs" each interval and none of them can fire. The lookback
  // reaches past the limit, or daily alerts could never read as stale.
  const lookbackMs = staleAfterSeconds * 1000 + LOOKBACK_MARGIN_MS;
  const lookback = now.getTime() - lookbackMs;
  const good = await newestGoodAfter(lookback);
  // Aged from the newest good evaluation. With none in the lookback, from
  // when the longest-standing alert last changed, and no further back than
  // the lookback: alerting can't have worked before there was an alert.
  const newestGood = Date.parse(good?.evaluated_at ?? "");
  const oldestChange = Math.min(...established.map((a) => Date.parse(a.updated_at)).filter(Number.isFinite), now.getTime());
  const reference = Number.isFinite(newestGood) ? newestGood : Math.max(lookback, oldestChange);
  const ageSeconds = Math.max(0, Math.round((now.getTime() - reference) / 1000));
  const ok = ageSeconds <= staleAfterSeconds;
  const since = good
    ? `The newest evaluation that didn't error was at ${good.evaluated_at}`
    : `No evaluation in the last ${Math.round(lookbackMs / 60_000)} minutes ended without an error`;
  const newestRun = enabled.reduce((m, a) => (a.last_run_at && a.last_run_at > m ? a.last_run_at : m), "");
  const erroring = newestRun > (good?.evaluated_at ?? "") ? ` Alerts are still being run (newest at ${newestRun}) and every run since has errored.` : "";
  return {
    name,
    ok,
    ageSeconds,
    staleAfterSeconds,
    detail: ok
      ? `${since}, ${ageSeconds} s ago (${enabled.length} enabled).`
      : `${since}, and it has been ${Math.round(ageSeconds / 60)} minutes. None of the ${enabled.length} enabled alert(s) has evaluated cleanly since, for any source.${erroring}`,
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

/** What `/health/deadman` serves: the verdicts and ages, not the sentences. */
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
 * unauthenticated, so this is what bounds the D1 reads a caller can cause.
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
    // isn't a read per request. Requests that arrive while a read is out do
    // their own: a promise belongs to the request that made it, and one that
    // never settles would hold every later request (see `resolveKey`).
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

// --- The cron tick ---

/**
 * What this tick's alert evaluation said. `null`: it threw before it could
 * say. `undefined`: it hadn't finished when the check ran.
 */
export interface AlertsHint {
  skipped?: "off" | "lease-held" | "basin-behind";
  basinNewest?: string | null;
  /** The evaluations the tick ran, for whether any ended without an error. */
  evaluated?: { status: string }[];
}

export interface DeadmanDeps {
  now: () => Date;
  /** One CLEF line per state change, for the record once Basin is back. Never throws. */
  emit: (lines: string[]) => Promise<void>;
  /**
   * This tick's alert evaluation, to say why alerting is dark. A promise is
   * awaited only once the heartbeat is on its way.
   */
  hint?: AlertsHint | null | Promise<AlertsHint | null | undefined>;
  fetch?: typeof fetch;
}

export interface DeadmanTick {
  status: DeadmanStatus;
  /** A notice was due this tick. */
  notice?: "raised" | "repeat" | "recovered";
  /** Deliveries accepted for that notice. 0 with targets set means it failed. */
  delivered?: number;
  /** The heartbeat's HTTP status, or the error; absent with no ping URL. */
  ping?: number | string;
}

/**
 * The alarm's state: a `cron_leases` row named for it, present while a check
 * is failing, so the table needs no new column. `holder` is when the failure
 * began (the last good evaluation, when that is what failed) and `expires_at`
 * when the next notice is due: 0 until the first one has been accepted, and
 * `RECOVERY_PENDING` once the checks pass and the recovery notice is owed.
 */
const RECOVERY_PENDING = -1;
const ALARM = "deadman-alarm";
/** The lease a tick holds while it reads that row, sends and writes it back. */
const NOTICE_LEASE = "deadman-notice";
const PING_TIMEOUT_MS = 5_000;
/**
 * How long the notice lease holds. Ticks overlap when a delivery is slow, and
 * without the lease a later tick could send "running again" and clear the
 * alarm while an earlier one was still sending "stopped". An invocation that
 * dies mid-send leaves the lease behind, and this is how long that silences
 * the alarm.
 */
export const NOTICE_LEASE_MS = 2 * 60_000;
/**
 * Longest one notice's deliveries may take together. Each target has its own
 * timeout and they are tried in turn, so several hanging ones could outlast
 * the lease; this keeps the send, and the record after it, inside it.
 */
export const NOTICE_DELIVERY_MS = 60_000;

/** Mutable so a test can run the delivery limit without waiting a minute. */
export const deadmanTiming = { noticeDeliveryMs: NOTICE_DELIVERY_MS };

export async function runDeadman(env: DeadmanEnv, deps: DeadmanDeps): Promise<DeadmanTick> {
  const now = deps.now();
  const doFetch = deps.fetch ?? fetch;
  const url = env.DEADMAN_PING_URL?.trim();
  let status: DeadmanStatus;
  try {
    status = await deadmanStatus(env, now);
  } catch (e) {
    // D1 can't be read. The notice keeps its state there, so all that is left
    // is to say so on the heartbeat (and `/health/deadman` answers 503).
    const error = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ event: "deadman-status-failed", error }));
    status = { ok: false, checkedAt: now.toISOString(), checks: [{ name: "state", ok: false, detail: `D1 could not be read: ${error}` }] };
    const tick: DeadmanTick = { status };
    if (url) tick.ping = await ping(url, status, doFetch);
    return tick;
  }
  const tick: DeadmanTick = { status };
  // The heartbeat leaves first and doesn't wait for the notice: a delivery
  // can take a minute, and the Basin record after it longer with Basin down.
  const beat = url ? ping(url, status, doFetch) : undefined;
  try {
    const hint = await Promise.resolve(deps.hint).catch(() => null);
    await notify(env, deps, hint, status, tick, now, doFetch);
  } catch (e) {
    // The alarm's bookkeeping failed. The heartbeat is unaffected.
    console.error(JSON.stringify({ event: "deadman-notice-failed", error: e instanceof Error ? e.message : String(e) }));
  }
  if (beat) tick.ping = await beat;
  return tick;
}

/** When what is failing began: the last good evaluation, or, for a check with no age, now. */
function failingSince(status: DeadmanStatus, now: Date): string {
  const c = status.checks.find((x) => x.name === "alert-evaluation" && !x.ok);
  return new Date(now.getTime() - (c?.ageSeconds ?? 0) * 1000).toISOString();
}

async function notify(env: DeadmanEnv, deps: DeadmanDeps, hint: AlertsHint | null | undefined, status: DeadmanStatus, tick: DeadmanTick, now: Date, doFetch: typeof fetch): Promise<void> {
  const db = env.KEYS_DB;
  const repeatMs = minutes(env.DEADMAN_REPEAT_MINUTES, DEFAULT_REPEAT_MINUTES) * 60_000;
  const hasTargets = list(env.DEADMAN_EMAILS).length + list(env.DEADMAN_DESTINATION_IDS).length > 0;

  /**
   * Send one notice. `commit` writes the alarm's new state once a delivery
   * was accepted, and runs before the Basin record: with Basin down that
   * write spends seconds on retries, and an invocation cut during it must not
   * leave an accepted notice looking unsent, to be sent again every minute.
   */
  const send = async (kind: NonNullable<DeadmanTick["notice"]>, since: string, commit: () => Promise<unknown>): Promise<boolean> => {
    tick.notice = kind;
    console.warn(JSON.stringify({ event: "deadman-alarm", kind, since, checks: status.checks }));
    if (hasTargets) {
      // Cut short of the lease. A delivery cut here may still land, and the
      // notice is then sent again next tick: twice, never out of order.
      const result = await within(deliverNotice(env, kind, status, since, now, hint, doFetch), deadmanTiming.noticeDeliveryMs, "notice delivery").catch(
        (e): DeliveryResult => ({ delivered: 0, attempts: [{ target: "all", ok: false, error: e instanceof Error ? e.message : String(e) }] }),
      );
      tick.delivered = result.delivered;
      if (result.delivered === 0) {
        console.error(JSON.stringify({ event: "deadman-notice-failed", kind, attempts: result.attempts }));
        return false;
      }
    }
    await commit();
    // Only for a notice that counted, so one that is retried every minute
    // doesn't write a row each time.
    await deps.emit([noticeCLEF(kind, status, since, now)]);
    return true;
  };
  const setDue = (at: number) => db.prepare("UPDATE cron_leases SET expires_at = ? WHERE name = ?").bind(at, ALARM).run();

  // One tick at a time from the read to the write. A tick that finds the
  // lease held leaves the alarm to the next one.
  const holder = crypto.randomUUID();
  if (!(await acquireLease(db, NOTICE_LEASE, holder, now.getTime(), NOTICE_LEASE_MS))) return;
  try {
    let alarm = await db.prepare("SELECT holder, expires_at FROM cron_leases WHERE name = ?").bind(ALARM).first<{ holder: string; expires_at: number }>();
    if (!status.ok) {
      if (alarm?.expires_at === RECOVERY_PENDING) {
        // Failing again before the last recovery notice was accepted. This is
        // a new failure with its own start, not the old one continuing.
        await db.prepare("DELETE FROM cron_leases WHERE name = ?").bind(ALARM).run();
        alarm = null;
      }
      if (!alarm) {
        // Recorded before the notice is sent, so a notice nothing accepts is
        // tried again next tick with the same start time.
        alarm = { holder: failingSince(status, now), expires_at: 0 };
        await db.prepare("INSERT INTO cron_leases (name, holder, expires_at) VALUES (?, ?, 0) ON CONFLICT(name) DO NOTHING").bind(ALARM, alarm.holder).run();
      }
      if (alarm.expires_at <= now.getTime()) {
        await send(alarm.expires_at === 0 ? "raised" : "repeat", alarm.holder, () => setDue(now.getTime() + repeatMs));
      }
    } else if (alarm && !status.checks.some((c) => c.settling)) {
      // The row goes only once the notice was accepted, so a recovery notice
      // nothing accepted is tried again next tick rather than dropped.
      const sent = await send("recovered", alarm.holder, () => db.prepare("DELETE FROM cron_leases WHERE name = ?").bind(ALARM).run());
      if (!sent && alarm.expires_at !== RECOVERY_PENDING) await setDue(RECOVERY_PENDING);
    }
  } finally {
    await releaseLease(db, NOTICE_LEASE, holder).catch(() => {});
  }
}

/**
 * The heartbeat: the URL while healthy, the URL with "/fail" added to its
 * path (ahead of any query string) otherwise, which is the convention the
 * common heartbeat monitors share. The body is the public
 * status, for a monitor that keeps it. Never throws.
 */
async function ping(url: string, status: DeadmanStatus, doFetch: typeof fetch): Promise<number | string> {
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
    return res.status;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ event: "deadman-ping-failed", error }));
    return error;
  }
}

/** The subject line, named for what is failing; alerting first, as the wider loss. */
function subject(kind: NonNullable<DeadmanTick["notice"]>, status: DeadmanStatus): string {
  if (kind === "recovered") return "Log Cannon dead-man: every check passes again";
  const still = kind === "repeat";
  if (status.checks.some((c) => !c.ok && c.name !== "ingest-write")) return `Log Cannon dead-man: alerting ${still ? "is still stopped" : "has stopped"}`;
  return `Log Cannon dead-man: ingest is ${still ? "still " : ""}storing nothing`;
}

/** Why alerting is dark, from this tick's evaluation, in a sentence. */
function cause(hint: AlertsHint | null | undefined): string {
  if (hint?.skipped === "basin-behind") {
    return hint.basinNewest
      ? `This minute's evaluation was held because Basin's newest row was received at ${hint.basinNewest}, behind the evaluation window: rows are not reaching Basin, or are reaching it late.`
      : "This minute's evaluation was held because Basin returned no recent rows or its freshness query failed.";
  }
  if (hint?.skipped === "lease-held") return "This minute's evaluation was skipped because an earlier one still holds the alerts lease.";
  if (hint === null) return "This minute's evaluation failed before it could run; the Worker's logs have it as alerts-tick-failed.";
  if (hint === undefined) return "This minute's evaluation had not finished when this was sent.";
  const ran = hint.evaluated ?? [];
  if (!ran.length) return "This minute's evaluation ran and no alert was due.";
  if (ran.every((e) => e.status === "error")) return `This minute's evaluation ran and all ${ran.length} alert(s) it evaluated failed: the queries are erroring.`;
  return "This minute's evaluation ran and at least one alert evaluated cleanly, so this may be clearing.";
}

async function deliverNotice(
  env: DeadmanEnv,
  kind: NonNullable<DeadmanTick["notice"]>,
  status: DeadmanStatus,
  since: string,
  now: Date,
  hint: AlertsHint | null | undefined,
  doFetch: typeof fetch,
): Promise<DeliveryResult> {
  const failing = status.checks.filter((c) => !c.ok);
  const description =
    kind === "recovered"
      ? [
          `Every check passes again. A check was failing from ${since} to ${now.toISOString()}.`,
          status.checks.some((c) => c.unwatched)
            ? "Alert evaluation passes only because there is nothing to watch (alerts are off, or none is enabled): no alert is running."
            : "If alert evaluation was what failed, alerts with a window shorter than that gap never looked at part of it, so check those sources by hand.",
        ].join(" ")
      : [
          ...failing.map((c) => c.detail),
          failing.some((c) => c.name === "alert-evaluation") ? cause(hint) : "",
          `Failing since ${since}. This notice does not depend on Basin. It repeats every ${minutes(env.DEADMAN_REPEAT_MINUTES, DEFAULT_REPEAT_MINUTES)} minutes until the checks pass.`,
        ]
          .filter(Boolean)
          .join(" ");
  // The alert delivery code's own shapes, so the email and the webhook
  // payload look like any other alert's.
  const destinationIds = list(env.DEADMAN_DESTINATION_IDS);
  const alert: AlertRow = {
    id: "deadman",
    name: subject(kind, status),
    description,
    query: "(none: this check reads alert run times in D1 and the Worker's config, not Basin)",
    condition: "every check ok",
    interval_seconds: 60,
    cooldown_seconds: 0,
    recipients: JSON.stringify(list(env.DEADMAN_EMAILS)),
    destination_ids: JSON.stringify(destinationIds),
    subject: subject(kind, status),
    enabled: 1,
    created_at: since,
    updated_at: since,
    last_triggered_at: null,
    shadow_last_triggered_at: null,
    last_run_at: null,
    last_status: null,
    last_value: null,
    last_error: null,
    last_error_reported_at: null,
  };
  const row: Record<string, unknown> = { state: kind, since };
  for (const c of status.checks) row[c.name] = c.ok ? "ok" : "failing";
  const age = status.checks.find((c) => c.name === "alert-evaluation")?.ageSeconds;
  if (age !== undefined) row.minutes_since_last_good_evaluation = Math.round(age / 60);

  const result: DeliveryResult = { delivered: 0, attempts: [] };
  const merge = (r: DeliveryResult) => {
    result.delivered += r.delivered;
    result.attempts.push(...r.attempts);
  };
  // `deliverAlert` sends to destinations or, with none, to recipients. Here
  // both lists are targets, so each gets its own call.
  if (destinationIds.length) {
    try {
      const destinations = await destinationsByIds(env.KEYS_DB, destinationIds);
      if (destinations.length) merge(await deliverAlert(env, { ...alert, recipients: "[]" }, destinations, row, now, doFetch));
      else result.attempts.push({ target: "destinations", ok: false, error: "no DEADMAN_DESTINATION_IDS destination was found" });
    } catch (e) {
      result.attempts.push({ target: "destinations", ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (list(env.DEADMAN_EMAILS).length) merge(await deliverAlert(env, { ...alert, destination_ids: "[]" }, [], row, now, doFetch));
  return result;
}

/** Not in the `[id] …` shape, so the "an alert cannot evaluate" alert doesn't match it. */
function noticeCLEF(kind: NonNullable<DeadmanTick["notice"]>, status: DeadmanStatus, since: string, now: Date): string {
  return JSON.stringify({
    "@t": now.toISOString(),
    "@l": kind === "recovered" ? "Information" : "Error",
    "@m": `${subject(kind, status)} (since ${since})`,
    "@mt": "Dead-man {State}: alerting checks {Failing}",
    State: kind,
    Since: since,
    Failing: status.checks.filter((c) => !c.ok).map((c) => c.name),
    Checks: status.checks,
  });
}
