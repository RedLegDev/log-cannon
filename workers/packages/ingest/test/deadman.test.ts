// The dead-man check: alert-evaluation staleness read from D1, the notice
// through the alert delivery code, the heartbeat, and /health/deadman. None
// of it may depend on Basin, so the only Basin here is the one the evaluator
// is held on.
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAlerts, type AlertsEnv } from "../src/alerts/evaluate";
import { insertAlert, insertDestination, recordEvaluation } from "../src/alerts/store";
import {
  HEALTH_CACHE_MS,
  NOTICE_LEASE_MS,
  deadmanTiming,
  __resetDeadmanCache,
  deadmanResponse,
  deadmanStatus,
  runDeadman,
  type AlertsHint,
  type DeadmanEnv,
} from "../src/deadman";

const NOW = new Date("2026-12-16T15:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const LOGS = { send: async () => {} };

const baseEnv = (over: Partial<DeadmanEnv> = {}): DeadmanEnv => ({
  KEYS_DB: env.KEYS_DB,
  ALERTS_MODE: "live",
  BASIN_WRITE: "true",
  LOGS,
  SAASMAIL_API_KEY: "mailkey",
  SAASMAIL_API_URL: "https://mail.example.com",
  ALERT_FROM_EMAIL: "alerts@example.com",
  ...over,
});

const addAlert = (over: Record<string, unknown> = {}, created = at(-24 * 60)) =>
  insertAlert(
    env.KEYS_DB,
    {
      name: "Example Errors",
      description: "",
      query: "SELECT count(*) AS cnt FROM logs.events WHERE ts > now() - INTERVAL '5 minutes'",
      condition: "cnt > 100",
      interval_seconds: 60,
      cooldown_seconds: 300,
      recipients: ["ops@example.com"],
      destination_ids: [],
      subject: "Example errors",
      enabled: true,
      ...over,
    } as never,
    created,
  );

/** Record an evaluation as the evaluator does: the log row and the alert's latest-run columns. */
const ranAt = (id: string, when: Date, status: "ok" | "error" = "ok") =>
  recordEvaluation(env.KEYS_DB, {
    alertId: id,
    evaluatedAt: when,
    mode: "live",
    status,
    wouldSend: false,
    sent: false,
    value: status === "ok" ? { cnt: 0 } : null,
    error: status === "ok" ? null : "Query error: Query exceeded 30 seconds",
    durationMs: 5,
  });

const alarmRow = () =>
  env.KEYS_DB.prepare("SELECT holder, expires_at FROM cron_leases WHERE name = 'deadman-alarm'").first<{ holder: string; expires_at: number }>();

const check = (s: Awaited<ReturnType<typeof deadmanStatus>>, name: string) => s.checks.find((c) => c.name === name)!;

beforeEach(async () => {
  for (const t of ["alerts", "alert_destinations", "alert_evaluations", "alert_firings", "cron_leases"]) {
    await env.KEYS_DB.prepare(`DELETE FROM ${t}`).run();
  }
  __resetDeadmanCache();
});
afterEach(() => vi.restoreAllMocks());

describe("deadmanStatus", () => {
  it("passes with alerts off, and with none enabled", async () => {
    await addAlert({ enabled: false });
    expect((await deadmanStatus(baseEnv({ ALERTS_MODE: "off" }), NOW)).ok).toBe(true);
    const s = await deadmanStatus(baseEnv(), NOW);
    expect(s.ok).toBe(true);
    expect(check(s, "alert-evaluation").ageSeconds).toBeUndefined();
  });

  it("passes while the newest evaluation is inside the limit, and fails past it", async () => {
    const quiet = await addAlert();
    const busy = await addAlert({ name: "Busy" });
    await ranAt(quiet, at(-45));
    await ranAt(busy, at(-10));
    const fresh = await deadmanStatus(baseEnv(), NOW);
    expect(fresh.ok).toBe(true);
    expect(check(fresh, "alert-evaluation")).toMatchObject({ ok: true, ageSeconds: 600, staleAfterSeconds: 600 });

    const stale = await deadmanStatus(baseEnv(), at(1));
    expect(stale.ok).toBe(false);
    expect(check(stale, "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 660 });
    expect(check(stale, "alert-evaluation").detail).toContain("None of the 2 enabled alert(s) has evaluated cleanly since");
  });

  it("doesn't count an evaluation that errored: alerts that run and can't query are dark too", async () => {
    const one = await addAlert();
    const two = await addAlert({ name: "Two" });
    await ranAt(one, at(-12));
    await ranAt(two, at(-12));
    // Basin SQL starts failing: every alert still runs each minute, and errors.
    for (let m = -11; m <= 0; m++) {
      await ranAt(one, at(m), "error");
      await ranAt(two, at(m), "error");
    }
    const s = await deadmanStatus(baseEnv(), NOW);
    expect(check(s, "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 720 });
    expect(check(s, "alert-evaluation").detail).toContain(`Alerts are still being run (newest at ${NOW.toISOString()}) and every run since has errored.`);
    // One alert evaluating cleanly is enough: the evaluator is working.
    await ranAt(two, at(1));
    expect((await deadmanStatus(baseEnv(), at(1))).ok).toBe(true);
  });

  it("reads as the whole lookback dark when nothing in it evaluated cleanly", async () => {
    const id = await addAlert({}, at(-72 * 60));
    await ranAt(id, at(-30 * 60));
    // The limit plus an hour: the window is kept short because every read walks it while runs are erroring.
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 70 * 60 });
  });

  it("gives an alert that was just switched on the limit before its first run is missed", async () => {
    const id = await addAlert({ enabled: false });
    await ranAt(id, at(-600));
    await env.KEYS_DB.prepare("UPDATE alerts SET enabled = 1, updated_at = ? WHERE id = ?").bind(at(-1).toISOString(), id).run();
    const s = check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation");
    expect(s).toMatchObject({ ok: true, settling: true });
    expect(s.ageSeconds).toBeUndefined();
    expect((await deadmanStatus(baseEnv(), at(9))).ok).toBe(true);
    expect(check(await deadmanStatus(baseEnv(), at(10)), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 660 });
  });

  it("editing one alert while alerting is dark changes nothing: the others were still due", async () => {
    const edited = await addAlert();
    const other = await addAlert({ name: "Other" });
    await ranAt(edited, at(-20));
    await ranAt(other, at(-20));
    expect((await deadmanStatus(baseEnv(), NOW)).ok).toBe(false);
    await env.KEYS_DB.prepare("UPDATE alerts SET updated_at = ? WHERE id = ?").bind(NOW.toISOString(), edited).run();
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 1200 });
  });

  it("a short-interval alert added beside hourly ones doesn't shorten the limit until it has had its own", async () => {
    const hourly = await addAlert({ interval_seconds: 3600 });
    await ranAt(hourly, at(-50));
    await addAlert({ name: "Fast" }, at(-1));
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: true, staleAfterSeconds: 7200 });
    expect(check(await deadmanStatus(baseEnv(), at(10)), "alert-evaluation")).toMatchObject({ ok: false, staleAfterSeconds: 600 });
  });

  it("ages an alert that has never run from when it was created", async () => {
    await addAlert({}, at(-5));
    expect((await deadmanStatus(baseEnv(), NOW)).ok).toBe(true);
    const s = await deadmanStatus(baseEnv(), at(6));
    expect(check(s, "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 660 });
  });

  it("takes DEADMAN_STALE_MINUTES, and never less than twice the shortest interval", async () => {
    const id = await addAlert({ interval_seconds: 3600 });
    await ranAt(id, at(-90));
    // 10 minutes would call an hourly alert stale between its runs.
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: true, staleAfterSeconds: 7200 });
    expect((await deadmanStatus(baseEnv(), at(31))).ok).toBe(false);

    const fast = await addAlert({ name: "Fast" });
    await ranAt(fast, at(-4));
    expect((await deadmanStatus(baseEnv({ DEADMAN_STALE_MINUTES: "3" }), NOW)).ok).toBe(false);
    expect((await deadmanStatus(baseEnv({ DEADMAN_STALE_MINUTES: "5" }), NOW)).ok).toBe(true);
    // Not a number: the default.
    expect(check(await deadmanStatus(baseEnv({ DEADMAN_STALE_MINUTES: "soon" }), NOW), "alert-evaluation").staleAfterSeconds).toBe(600);
  });

  it("Basin SQL failing every short-interval alert is dark at the short limit, whatever a slow alert last did", async () => {
    const daily = await addAlert({ interval_seconds: 86_400 });
    const minutely = await addAlert({ name: "Minutely" });
    await ranAt(daily, at(-120));
    await ranAt(minutely, at(-12));
    for (let m = -11; m <= 0; m++) await ranAt(minutely, at(m), "error");
    // The daily alert's clean run two hours ago doesn't stretch the limit to two days.
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 720, staleAfterSeconds: 600 });
  });

  it("can fail for alerts that run daily: the lookback reaches past the limit", async () => {
    const id = await addAlert({ interval_seconds: 86_400 }, at(-10 * 24 * 60));
    await ranAt(id, at(-47 * 60));
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: true, staleAfterSeconds: 172_800 });
    expect(check(await deadmanStatus(baseEnv(), at(2 * 60)), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 49 * 3600 });
    // And with no good evaluation anywhere in the lookback.
    expect((await deadmanStatus(baseEnv(), at(30 * 24 * 60))).ok).toBe(false);
  });

  it("fails ingest-write when BASIN_WRITE is off or the stream isn't bound", async () => {
    expect((await deadmanStatus(baseEnv(), NOW)).ok).toBe(true);
    for (const over of [{ BASIN_WRITE: "false" }, { BASIN_WRITE: undefined }, { LOGS: undefined }]) {
      const s = await deadmanStatus(baseEnv(over), NOW);
      expect(s.ok).toBe(false);
      expect(check(s, "ingest-write").detail).toContain("storing nothing");
    }
  });
});

// The case this exists for: Basin stops taking rows, the evaluator holds every
// tick, and its only report goes to Basin.
describe("a Basin stall, end to end", () => {
  it("the evaluator holds every tick without a word, and the check fails once the limit passes", async () => {
    let newest = "2026-12-16T14:59:00.000";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const query = JSON.parse(String(init?.body)).query as string;
      const rows = query.includes("max(received_at)") ? [{ newest }] : [{ cnt: 0 }];
      return new Response(JSON.stringify({ success: true, result: { rows, metrics: { bytes_scanned: 1 } } }));
    });
    const alertsEnv: AlertsEnv = { ...baseEnv(), BASIN_SQL_TOKEN: "t", BASIN_SQL_ACCOUNT: "acct", BASIN_SQL_BUCKET: "bucket", ALERT_BATCH_MODE: "off" };
    const emitted: string[] = [];
    const evaluate = (when: Date) => runAlerts(alertsEnv, { now: () => when, emit: async (l) => void emitted.push(...l) });
    await addAlert();

    expect((await evaluate(NOW)).evaluated).toHaveLength(1);
    expect((await deadmanStatus(baseEnv(), NOW)).ok).toBe(true);

    // Basin's newest row stays at 14:59 while the clock moves on.
    for (let m = 1; m <= 11; m++) {
      const t = await evaluate(at(m));
      if (m >= 3) expect(t).toMatchObject({ skipped: "basin-behind", evaluated: [] });
    }
    // All the evaluator said, and it said it to Basin: one Warning, on the :10 tick.
    expect(emitted.map((l) => JSON.parse(l)["@mt"])).toEqual(["Alerts held: Basin behind the evaluation window"]);
    const during = await deadmanStatus(baseEnv(), at(11));
    expect(during.ok).toBe(true); // the 2-minute tick still ran: 9 minutes dark

    expect((await evaluate(at(13))).skipped).toBe("basin-behind");
    const dark = await deadmanStatus(baseEnv(), at(13));
    expect(dark.ok).toBe(false);
    expect(check(dark, "alert-evaluation").ageSeconds).toBe(11 * 60);

    // Basin catches up: the next tick evaluates and the check passes again.
    newest = "2026-12-16T15:12:00.000";
    expect((await evaluate(at(14))).evaluated).toHaveLength(1);
    expect((await deadmanStatus(baseEnv(), at(14))).ok).toBe(true);
  });
});

describe("runDeadman", () => {
  let calls: { url: string; method: string; body: string }[];
  let emitted: Record<string, unknown>[];
  let order: string[];
  let respond: (url: string) => Response;

  const run = (e: DeadmanEnv, when: Date, hint?: AlertsHint | null) =>
    runDeadman(e, {
      now: () => when,
      emit: async (lines) => {
        order.push("emit");
        emitted.push(...lines.map((l) => JSON.parse(l)));
      },
      hint,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        order.push("fetch");
        calls.push({ url, method: init?.method ?? "GET", body: init?.body instanceof FormData ? String(init.body.get("payload")) : String(init?.body ?? "") });
        return respond(url);
      }) as typeof fetch,
    });

  beforeEach(() => {
    calls = [];
    emitted = [];
    order = [];
    respond = () => new Response("ok");
  });

  /** One enabled alert whose last run was `minutes` before NOW. */
  const lastRan = async (minutes: number) => ranAt(await addAlert(), at(-minutes));

  it("does nothing while every check passes", async () => {
    await lastRan(1);
    const t = await run(baseEnv({ DEADMAN_EMAILS: "oncall@example.com" }), NOW);
    expect(t.status.ok).toBe(true);
    expect(t.notice).toBeUndefined();
    expect(calls).toEqual([]);
    expect(emitted).toEqual([]);
    expect(await alarmRow()).toBeNull();
  });

  it("emails once when alerting goes dark, repeats on the interval, and says when it recovers", async () => {
    const id = await addAlert();
    await ranAt(id, at(-11));
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com, second@example.com" });

    const raised = await run(e, NOW, { skipped: "basin-behind", basinNewest: "2026-12-16T14:46:00.000Z" });
    expect(raised).toMatchObject({ notice: "raised", delivered: 2 });
    expect(calls.map((c) => c.url)).toEqual(["https://mail.example.com/api/send", "https://mail.example.com/api/send"]);
    const mail = JSON.parse(calls[0].body);
    expect(mail).toMatchObject({ to: "oncall@example.com", fromAddress: "alerts@example.com", subject: "Log Cannon dead-man: alerting has stopped" });
    expect(mail.bodyText).toContain("it has been 11 minutes. None of the 1 enabled alert(s) has evaluated cleanly since, for any source.");
    expect(mail.bodyText).toContain("Basin's newest row was received at 2026-12-16T14:46:00.000Z");
    expect(mail.bodyText).toContain("This notice does not depend on Basin.");
    expect(mail.bodyText).toContain("minutes_since_last_good_evaluation: 11");
    // The alarm dates from the last good evaluation, not from when the check first failed.
    expect(await alarmRow()).toEqual({ holder: at(-11).toISOString(), expires_at: at(60).getTime() });

    // Still dark: nothing more until the repeat interval is up.
    for (const m of [1, 30, 59]) expect((await run(e, at(m))).notice).toBeUndefined();
    expect(calls).toHaveLength(2);
    const repeat = await run(e, at(60));
    expect(repeat).toMatchObject({ notice: "repeat", delivered: 2 });
    expect(JSON.parse(calls[2].body).subject).toBe("Log Cannon dead-man: alerting is still stopped");
    expect(JSON.parse(calls[2].body).bodyText).toContain(`Failing since ${at(-11).toISOString()}`);
    expect((await alarmRow())?.expires_at).toBe(at(120).getTime());

    // An evaluation lands.
    await ranAt(id, at(75));
    const recovered = await run(e, at(76));
    expect(recovered).toMatchObject({ notice: "recovered", delivered: 2 });
    const done = JSON.parse(calls[4].body);
    expect(done.subject).toBe("Log Cannon dead-man: every check passes again");
    expect(done.bodyText).toContain(`A check was failing from ${at(-11).toISOString()} to ${at(76).toISOString()}`);
    expect(await alarmRow()).toBeNull();
    expect((await run(e, at(77))).notice).toBeUndefined();
    expect(calls).toHaveLength(6);

    expect(emitted.map((l) => [l["@l"], l.State])).toEqual([["Error", "raised"], ["Error", "repeat"], ["Information", "recovered"]]);
    expect(emitted[0].Failing).toEqual(["alert-evaluation"]);
  });

  it("delivers before it writes to Basin, which may be what is down", async () => {
    await lastRan(20);
    await run(baseEnv({ DEADMAN_EMAILS: "oncall@example.com" }), NOW);
    expect(order).toEqual(["fetch", "emit"]);
  });

  it("a notice nothing accepted is tried again on the next tick", async () => {
    await lastRan(20);
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    respond = () => new Response("mail down", { status: 503 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run(e, NOW)).toMatchObject({ notice: "raised", delivered: 0 });
    // Kept, undelivered, with when the failure began.
    expect(await alarmRow()).toEqual({ holder: at(-20).toISOString(), expires_at: 0 });
    expect(error.mock.calls.some((c) => String(c[0]).includes("deadman-notice-failed"))).toBe(true);
    // Nothing is written to Basin for a notice that will be sent again.
    expect(emitted).toEqual([]);

    respond = () => new Response("ok");
    expect(await run(e, at(1))).toMatchObject({ notice: "raised", delivered: 1 });
    // Still the first notice, and the start hasn't moved with the failed delivery.
    expect(JSON.parse(calls[1].body).subject).toBe("Log Cannon dead-man: alerting has stopped");
    expect(await alarmRow()).toEqual({ holder: at(-20).toISOString(), expires_at: at(61).getTime() });

    // The same for a repeat, and for the recovery notice.
    respond = () => new Response("mail down", { status: 503 });
    expect(await run(e, at(61))).toMatchObject({ notice: "repeat", delivered: 0 });
    expect((await alarmRow())?.expires_at).toBe(at(61).getTime()); // unchanged: due again next tick
    await ranAt((await env.KEYS_DB.prepare("SELECT id FROM alerts").first<{ id: string }>())!.id, at(62));
    expect(await run(e, at(62))).toMatchObject({ notice: "recovered", delivered: 0 });
    expect(await alarmRow()).not.toBeNull();
    respond = () => new Response("ok");
    expect(await run(e, at(63))).toMatchObject({ notice: "recovered", delivered: 1 });
    expect(await alarmRow()).toBeNull();
    expect(emitted.map((l) => l.State)).toEqual(["raised", "recovered"]);
  });

  it("delivers to alert destinations, with the webhook payload alerts use", async () => {
    await lastRan(20);
    const hook = await insertDestination(env.KEYS_DB, { name: "Pager", type: "webhook", config: JSON.stringify({ url: "https://hooks.example.com/page", headers: { "X-Token": "s3cret" } }), enabled: true } as never, NOW);
    const t = await run(baseEnv({ DEADMAN_DESTINATION_IDS: hook, DEADMAN_EMAILS: "oncall@example.com" }), NOW, null);
    expect(t).toMatchObject({ notice: "raised", delivered: 2 });
    expect(calls.map((c) => c.url)).toEqual(["https://hooks.example.com/page", "https://mail.example.com/api/send"]);
    const payload = JSON.parse(calls[0].body);
    expect(payload).toMatchObject({
      alert_id: "deadman",
      alert_name: "Log Cannon dead-man: alerting has stopped",
      query_result: { state: "raised", "alert-evaluation": "failing", "ingest-write": "ok", minutes_since_last_good_evaluation: 20 },
    });
    expect(payload.description).toContain("alerts-tick-failed");
  });

  it("counts a destination id that doesn't resolve as a failed delivery", async () => {
    await lastRan(20);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await run(baseEnv({ DEADMAN_DESTINATION_IDS: "missing" }), NOW);
    expect(t).toMatchObject({ notice: "raised", delivered: 0 });
    expect((await alarmRow())?.expires_at).toBe(0);
  });

  it("a lease left by a tick that died mid-send silences the alarm for NOTICE_LEASE_MS, and the notice is still the first", async () => {
    await lastRan(20);
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    // What a tick leaves when it dies while sending: its lease and the undelivered alarm.
    await env.KEYS_DB.prepare("INSERT INTO cron_leases (name, holder, expires_at) VALUES ('deadman-notice', 'dead', ?), ('deadman-alarm', ?, 0)")
      .bind(NOW.getTime() + NOTICE_LEASE_MS, at(-20).toISOString())
      .run();
    expect((await run(e, at(1))).notice).toBeUndefined();
    expect(await run(e, at(2))).toMatchObject({ notice: "raised", delivered: 1 });
    expect((await alarmRow())?.expires_at).toBe(at(62).getTime());
    expect(await env.KEYS_DB.prepare("SELECT name FROM cron_leases WHERE name = 'deadman-notice'").first()).toBeNull();
  });

  it("a tick that finds another still sending leaves the alarm alone, so 'running again' can't overtake 'stopped'", async () => {
    const id = await addAlert();
    await ranAt(id, at(-20));
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    let sending!: () => void;
    const started = new Promise<void>((r) => (sending = r));
    const first = runDeadman(e, {
      now: () => NOW,
      emit: async () => {},
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: "slow", method: "POST", body: String(init?.body ?? "") });
        sending();
        await slow;
        return new Response("ok");
      }) as typeof fetch,
    });
    await started;
    // An evaluation lands while the first tick's mail is still in flight.
    await ranAt(id, at(1));
    const second = await run(e, at(1));
    expect(second.status.ok).toBe(true);
    expect(second.notice).toBeUndefined();
    expect(calls).toHaveLength(1);
    release();
    expect(await first).toMatchObject({ notice: "raised", delivered: 1 });
    // The next tick says it recovered, once.
    expect(await run(e, at(2))).toMatchObject({ notice: "recovered", delivered: 1 });
    expect((await run(e, at(3))).notice).toBeUndefined();
    expect(JSON.parse(calls[1].body).subject).toBe("Log Cannon dead-man: every check passes again");
    expect(await alarmRow()).toBeNull();
  });

  it("editing the only alert while the alarm is up keeps every channel failing", async () => {
    const id = await addAlert();
    await ranAt(id, at(-20));
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com", DEADMAN_PING_URL: "https://beat.example.com/abc123" });
    expect((await run(e, NOW)).notice).toBe("raised");
    // Nothing established to judge by, but an edit doesn't end an outage.
    await env.KEYS_DB.prepare("UPDATE alerts SET updated_at = ? WHERE id = ?").bind(at(1).toISOString(), id).run();
    const t = await run(e, at(2));
    expect(t.status.ok).toBe(false);
    expect(check(t.status, "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 22 * 60 });
    expect(t.notice).toBeUndefined();
    expect(calls.at(-1)!.url).toBe("https://beat.example.com/abc123/fail");
    expect((await deadmanResponse(e, at(2))).status).toBe(503);
    // An evaluation ends cleanly: that is the recovery, though the alert is still settling.
    await ranAt(id, at(3));
    __resetDeadmanCache();
    expect((await deadmanResponse(e, at(3))).status).toBe(200);
  });

  it("without an alarm, an alert just edited passes as settling", async () => {
    const id = await addAlert();
    await ranAt(id, at(-20));
    await env.KEYS_DB.prepare("UPDATE alerts SET updated_at = ? WHERE id = ?").bind(at(-1).toISOString(), id).run();
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: true, settling: true });
  });

  it("sends the heartbeat without waiting for the notice or the evaluation's outcome", async () => {
    await lastRan(20);
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com", DEADMAN_PING_URL: "https://beat.example.com/abc123" });
    let outcome!: (h: AlertsHint) => void;
    const pending = new Promise<AlertsHint>((r) => (outcome = r));
    const ticking = run(e, NOW, pending as never);
    await vi.waitFor(() => expect(calls.map((c) => c.url)).toEqual(["https://beat.example.com/abc123/fail"]));
    outcome({ skipped: "basin-behind", basinNewest: null });
    expect(await ticking).toMatchObject({ notice: "raised", delivered: 1, ping: 200 });
    expect(JSON.parse(calls[1].body).bodyText).toContain("Basin returned no recent rows");
  });

  it("cuts a notice whose deliveries hang, short of the lease, and tries again next tick", async () => {
    await lastRan(20);
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    deadmanTiming.noticeDeliveryMs = 20;
    try {
      const t = await runDeadman(e, { now: () => NOW, emit: async () => {}, fetch: (() => new Promise<Response>(() => {})) as typeof fetch });
      expect(t).toMatchObject({ notice: "raised", delivered: 0 });
    } finally {
      deadmanTiming.noticeDeliveryMs = 60_000;
    }
    expect(error.mock.calls.some((c) => String(c[0]).includes("notice delivery timed out after 20 ms"))).toBe(true);
    expect((await alarmRow())?.expires_at).toBe(0);
    expect(await env.KEYS_DB.prepare("SELECT name FROM cron_leases WHERE name = 'deadman-notice'").first()).toBeNull();
    expect(await run(e, at(1))).toMatchObject({ notice: "raised", delivered: 1 });
  });

  it("turning alerts off while the alarm is up isn't reported as alerting running again", async () => {
    const id = await addAlert();
    await ranAt(id, at(-20));
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    expect((await run(e, NOW)).notice).toBe("raised");
    expect((await run({ ...e, ALERTS_MODE: "off" }, at(1))).notice).toBe("recovered");
    const mail = JSON.parse(calls[1].body);
    expect(mail.subject).toBe("Log Cannon dead-man: every check passes again");
    expect(mail.bodyText).toContain("passes only because there is nothing to watch");
    expect(mail.bodyText).toContain("no alert is running");
    expect(mail.bodyText).not.toContain("check those sources by hand");
  });

  it("an accepted notice is marked sent before the Basin record, so a record that never lands doesn't resend it", async () => {
    await lastRan(20);
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    const deps = { now: () => NOW, emit: () => Promise.reject(new Error("cut mid-emit")), fetch: (async () => new Response("ok")) as typeof fetch };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runDeadman(e, deps);
    expect((await alarmRow())?.expires_at).toBe(at(60).getTime());
    expect((await run(e, at(1))).notice).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("a new failure before the recovery notice was accepted is raised as new, with its own start", async () => {
    const id = await addAlert();
    await ranAt(id, at(-20));
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    expect((await run(e, NOW)).notice).toBe("raised");
    await ranAt(id, at(1));
    respond = () => new Response("mail down", { status: 503 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run(e, at(2))).toMatchObject({ notice: "recovered", delivered: 0 });
    expect(await run(e, at(3))).toMatchObject({ notice: "recovered", delivered: 0 });
    expect((await alarmRow())?.holder).toBe(at(-20).toISOString());
    // Dark again, half an hour on, with the recovery never delivered.
    respond = () => new Response("ok");
    const again = await run(e, at(31));
    expect(again).toMatchObject({ notice: "raised", delivered: 1 });
    expect(await alarmRow()).toEqual({ holder: at(1).toISOString(), expires_at: at(91).getTime() });
    expect(JSON.parse(calls.at(-1)!.body).subject).toBe("Log Cannon dead-man: alerting has stopped");
  });

  it("logs a destination lookup that fails once, as what it was", async () => {
    await lastRan(20);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = env.KEYS_DB;
    const db = { prepare: (q: string) => { if (q.includes("alert_destinations")) throw new Error("D1_ERROR: lookup"); return real.prepare(q); } } as unknown as D1Database;
    await run(baseEnv({ KEYS_DB: db, DEADMAN_DESTINATION_IDS: "d1" }), NOW);
    const failed = error.mock.calls.map((c) => String(c[0])).find((l) => l.includes("deadman-notice-failed"))!;
    expect(JSON.parse(failed).attempts).toEqual([{ target: "destinations", ok: false, error: "D1_ERROR: lookup" }]);
  });

  it("says the queries are erroring when the tick ran and every evaluation failed", async () => {
    const id = await addAlert();
    await ranAt(id, at(-20));
    await ranAt(id, NOW, "error");
    const e = baseEnv({ DEADMAN_EMAILS: "oncall@example.com" });
    await run(e, NOW, { evaluated: [{ status: "error" }] });
    const body = JSON.parse(calls[0].body).bodyText as string;
    expect(body).toContain("every run since has errored");
    expect(body).toContain("all 1 alert(s) it evaluated failed");
    expect(body).not.toContain("may be clearing");
  });

  it("with D1 down, says so on the heartbeat and doesn't throw", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error("D1_ERROR: unavailable"); } } as unknown as D1Database;
    const t = await run(baseEnv({ KEYS_DB: broken, DEADMAN_PING_URL: "https://beat.example.com/abc123", DEADMAN_EMAILS: "oncall@example.com" }), NOW);
    expect(t.status).toMatchObject({ ok: false, checks: [{ name: "state", ok: false }] });
    expect(calls.map((c) => c.url)).toEqual(["https://beat.example.com/abc123/fail"]);
    expect(error.mock.calls.some((c) => String(c[0]).includes("deadman-status-failed"))).toBe(true);
  });

  it("with no one to tell, still records the change once", async () => {
    await lastRan(20);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await run(baseEnv(), NOW)).notice).toBe("raised");
    expect((await run(baseEnv(), at(1))).notice).toBeUndefined();
    expect(calls).toEqual([]);
    expect(emitted).toHaveLength(1);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("deadman-alarm"))).toHaveLength(1);
    expect(await alarmRow()).not.toBeNull();
  });

  it("raises for ingest storing nothing, whatever the alerts are doing", async () => {
    await lastRan(1);
    const t = await run(baseEnv({ BASIN_WRITE: "false", DEADMAN_EMAILS: "oncall@example.com" }), NOW);
    expect(t).toMatchObject({ notice: "raised", delivered: 1 });
    expect(JSON.parse(calls[0].body).subject).toBe("Log Cannon dead-man: ingest is storing nothing");
    expect(JSON.parse(calls[0].body).bodyText).toContain("ingest is answering 2xx and storing nothing");
    expect(emitted[0].Failing).toEqual(["ingest-write"]);
  });

  it("pings the heartbeat URL while healthy and its /fail while not", async () => {
    const id = await addAlert();
    await ranAt(id, at(-1));
    const e = baseEnv({ DEADMAN_PING_URL: "https://beat.example.com/abc123/" });
    expect((await run(e, NOW)).ping).toBe(200);
    expect(calls).toEqual([{ url: "https://beat.example.com/abc123/", method: "POST", body: expect.stringContaining('"status":"ok"') }]);

    expect((await run(e, at(30))).ping).toBe(200);
    expect(calls[1].url).toBe("https://beat.example.com/abc123/fail");
    expect(JSON.parse(calls[1].body)).toMatchObject({ status: "failing", checks: [{ name: "alert-evaluation", ok: false, age_seconds: 1860 }, { name: "ingest-write", ok: true }] });
    // The sentences stay inside: the heartbeat body is the public status.
    expect(calls[1].body).not.toContain("detail");

    // A query string stays a query string: /fail goes on the path.
    await run(baseEnv({ DEADMAN_PING_URL: "https://beat.example.com/abc123?rid=1" }), at(30));
    expect(calls[2].url).toBe("https://beat.example.com/abc123/fail?rid=1");
  });

  it("a heartbeat that fails is logged and never stops the tick", async () => {
    await lastRan(1);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    respond = () => {
      throw new Error("connection refused");
    };
    const t = await run(baseEnv({ DEADMAN_PING_URL: "https://beat.example.com/abc123" }), NOW);
    expect(t.ping).toBe("connection refused");
    respond = () => new Response("gone", { status: 404 });
    expect((await run(baseEnv({ DEADMAN_PING_URL: "https://beat.example.com/abc123" }), NOW)).ping).toBe(404);
    expect(error.mock.calls.filter((c) => String(c[0]).includes("deadman-ping-failed"))).toHaveLength(2);
  });
});

describe("GET /health/deadman", () => {
  it("answers 200 with the ages while every check passes, and 503 when one fails", async () => {
    const id = await addAlert();
    await ranAt(id, at(-2));
    const ok = await deadmanResponse(baseEnv(), NOW);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect(await ok.json()).toEqual({
      status: "ok",
      checked_at: NOW.toISOString(),
      checks: [
        { name: "alert-evaluation", ok: true, age_seconds: 120, stale_after_seconds: 600 },
        { name: "ingest-write", ok: true },
      ],
    });

    __resetDeadmanCache();
    const failing = await deadmanResponse(baseEnv(), at(20));
    expect(failing.status).toBe(503);
    expect(await failing.json()).toMatchObject({ status: "failing", checks: [{ name: "alert-evaluation", ok: false, age_seconds: 1320 }, { name: "ingest-write", ok: true }] });
  });

  it("reuses a status for HEALTH_CACHE_MS, so a caller can't run up D1 reads", async () => {
    const id = await addAlert();
    await ranAt(id, at(-2));
    const prepare = vi.spyOn(env.KEYS_DB, "prepare");
    await deadmanResponse(baseEnv(), NOW);
    await deadmanResponse(baseEnv(), new Date(NOW.getTime() + HEALTH_CACHE_MS - 1));
    expect(prepare).toHaveBeenCalledTimes(2); // the alerts and the evaluations
    const next = await deadmanResponse(baseEnv(), new Date(NOW.getTime() + HEALTH_CACHE_MS));
    expect(prepare).toHaveBeenCalledTimes(4);
    expect(((await next.json()) as { checked_at: string }).checked_at).toBe(new Date(NOW.getTime() + HEALTH_CACHE_MS).toISOString());
  });

  it("answers 503 when D1 can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error("D1_ERROR: unavailable"); } } as unknown as D1Database;
    const prepare = vi.spyOn(broken, "prepare");
    const res = await deadmanResponse(baseEnv({ KEYS_DB: broken }), NOW);
    const again = await deadmanResponse(baseEnv({ KEYS_DB: broken }), new Date(NOW.getTime() + 1_000));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "failing", error: "status unavailable" });
    // The failure is kept like a result: an outage isn't a D1 read per request.
    expect(again.status).toBe(503);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("is routed, unauthenticated, and answers GET and HEAD only", async () => {
    const head = await SELF.fetch("https://logs.example.com/health/deadman", { method: "HEAD" });
    expect(head.status).toBe(503);
    expect(await head.text()).toBe("");
    // The test Worker has no stream bound, so ingest-write fails: a 503 with a body.
    const res = await SELF.fetch("https://logs.example.com/health/deadman");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "failing", checks: [{ name: "alert-evaluation", ok: true }, { name: "ingest-write", ok: false }] });
    expect((await SELF.fetch("https://logs.example.com/health/deadman", { method: "POST" })).status).toBe(405);
    expect((await SELF.fetch("https://logs.example.com/health")).status).toBe(200);
  });
});
