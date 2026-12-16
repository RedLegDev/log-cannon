// The dead-man check: alert-evaluation staleness read from D1, served on
// /health/deadman and sent on the heartbeat. None of it may depend on Basin,
// so the only Basin here is the one the evaluator is held on.
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAlerts, type AlertsEnv } from "../src/alerts/evaluate";
import { insertAlert, recordEvaluation } from "../src/alerts/store";
import { scheduled } from "../src/index";
import { HEALTH_CACHE_MS, __resetDeadmanCache, deadmanResponse, deadmanStatus, deadmanTiming, runDeadman, type DeadmanEnv } from "../src/deadman";

const NOW = new Date("2026-12-16T15:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const LOGS = { send: async () => {} };

const baseEnv = (over: Partial<DeadmanEnv> = {}): DeadmanEnv => ({ KEYS_DB: env.KEYS_DB, ALERTS_MODE: "live", BASIN_WRITE: "true", LOGS, ...over });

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

  it("a slow alert that last ran cleanly doesn't hide failing queries on the fast ones", async () => {
    const daily = await addAlert({ interval_seconds: 86_400 });
    const minutely = await addAlert({ name: "Minutely" });
    await ranAt(daily, at(-120));
    await ranAt(minutely, at(-12));
    for (let m = -11; m <= 0; m++) await ranAt(minutely, at(m), "error");
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 720, staleAfterSeconds: 600 });
  });

  it("reads as the whole lookback dark when nothing in it evaluated cleanly, a new alert's first minute included", async () => {
    const id = await addAlert({}, at(-72 * 60));
    await ranAt(id, at(-30 * 60));
    // The limit plus an hour: the window is short because every read walks it while runs are erroring.
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 70 * 60 });
    await ranAt(id, NOW);
    expect((await deadmanStatus(baseEnv(), NOW)).ok).toBe(true);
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

  it("can fail for alerts that run daily: the lookback reaches past the limit", async () => {
    const id = await addAlert({ interval_seconds: 86_400 }, at(-10 * 24 * 60));
    await ranAt(id, at(-47 * 60));
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation")).toMatchObject({ ok: true, staleAfterSeconds: 172_800 });
    expect(check(await deadmanStatus(baseEnv(), at(2 * 60)), "alert-evaluation")).toMatchObject({ ok: false, ageSeconds: 49 * 3600 });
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
    const alertsEnv = { ...baseEnv(), BASIN_SQL_TOKEN: "t", BASIN_SQL_ACCOUNT: "acct", BASIN_SQL_BUCKET: "bucket", ALERT_BATCH_MODE: "off" } as AlertsEnv;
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
    expect((await deadmanStatus(baseEnv(), at(11))).ok).toBe(true); // the 2-minute tick still ran: 9 minutes dark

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

describe("runDeadman (the heartbeat)", () => {
  let calls: { url: string; method: string; body: string }[];
  let respond: () => Response;
  const beat = (url: string, when: Date, e = baseEnv()) =>
    runDeadman(e, url, when, (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? "GET", body: String(init?.body ?? "") });
      return respond();
    }) as typeof fetch);

  beforeEach(() => {
    calls = [];
    respond = () => new Response("ok");
  });

  it("pings the URL while healthy and its /fail while not, with the public status as the body", async () => {
    const id = await addAlert();
    await ranAt(id, at(-1));
    expect((await beat("https://beat.example.com/abc123/", NOW)).ping).toBe(200);
    expect(calls).toEqual([{ url: "https://beat.example.com/abc123/", method: "POST", body: expect.stringContaining('"status":"ok"') }]);

    const failing = await beat("https://beat.example.com/abc123/", at(30));
    expect(failing.status.ok).toBe(false);
    expect(calls[1].url).toBe("https://beat.example.com/abc123/fail");
    expect(JSON.parse(calls[1].body)).toMatchObject({ status: "failing", checks: [{ name: "alert-evaluation", ok: false, age_seconds: 1860 }, { name: "ingest-write", ok: true }] });
    // The sentences stay inside.
    expect(calls[1].body).not.toContain("detail");
  });

  it("puts /fail on the path, ahead of a query string", async () => {
    await beat("https://beat.example.com/abc123?rid=1", NOW, baseEnv({ BASIN_WRITE: "false" }));
    expect(calls[0].url).toBe("https://beat.example.com/abc123/fail?rid=1");
  });

  it("with D1 down, pings /fail and doesn't throw", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error("D1_ERROR: unavailable"); } } as unknown as D1Database;
    const t = await beat("https://beat.example.com/abc123", NOW, baseEnv({ KEYS_DB: broken }));
    expect(t.status).toMatchObject({ ok: false, checks: [{ name: "state", ok: false }] });
    expect(calls.map((c) => c.url)).toEqual(["https://beat.example.com/abc123/fail"]);
    expect(error.mock.calls.some((c) => String(c[0]).includes("deadman-status-failed"))).toBe(true);
  });

  it("a D1 that hangs is cut and reported as failing, on the heartbeat and the poll", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const hung = { prepare: () => ({ first: () => new Promise(() => {}), bind: () => ({ first: () => new Promise(() => {}) }) }) } as unknown as D1Database;
    deadmanTiming.statusTimeoutMs = 20;
    try {
      const t = await beat("https://beat.example.com/abc123", NOW, baseEnv({ KEYS_DB: hung }));
      expect(t.status.checks[0].detail).toContain("D1 read timed out after 20 ms");
      expect(calls[0].url).toBe("https://beat.example.com/abc123/fail");
      expect((await deadmanResponse(baseEnv({ KEYS_DB: hung }), NOW)).status).toBe(503);
    } finally {
      deadmanTiming.statusTimeoutMs = 4_000;
    }
  });

  it("doesn't call a long hold 'erroring': an old last run is not a run that errored", async () => {
    const id = await addAlert();
    await ranAt(id, at(-75));
    const held = check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation");
    expect(held.ok).toBe(false);
    expect(held.detail).not.toContain("errored");
    await ranAt(id, at(-1), "error");
    expect(check(await deadmanStatus(baseEnv(), NOW), "alert-evaluation").detail).toContain("every run since has errored");
  });

  it("a heartbeat that fails is logged and never throws", async () => {
    const id = await addAlert();
    await ranAt(id, at(-1));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    respond = () => {
      throw new Error("connection refused");
    };
    expect((await beat("https://beat.example.com/abc123", NOW)).ping).toBe("connection refused");
    respond = () => new Response("gone", { status: 404 });
    expect((await beat("https://beat.example.com/abc123", NOW)).ping).toBe(404);
    expect((await beat("not a url", NOW, baseEnv({ BASIN_WRITE: "false" }))).ping).toEqual(expect.stringContaining("Invalid URL"));
    expect(error.mock.calls.filter((c) => String(c[0]).includes("deadman-ping-failed"))).toHaveLength(3);
  });
});

describe("scheduled", () => {
  it("sends the heartbeat from the cron when DEADMAN_PING_URL is set, and reads nothing when it isn't", async () => {
    const pings: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      pings.push(String(input));
      return new Response("ok");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const base = { ...env, LOGS, BASIN_WRITE: "true", ALERTS_MODE: "off" };
    await scheduled(base as never);
    expect(pings).toEqual([]);
    await scheduled({ ...base, DEADMAN_PING_URL: "https://beat.example.com/abc123" } as never);
    expect(pings).toEqual(["https://beat.example.com/abc123"]);
    await scheduled({ ...base, BASIN_WRITE: "false", DEADMAN_PING_URL: "https://beat.example.com/abc123" } as never);
    expect(pings[1]).toBe("https://beat.example.com/abc123/fail");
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

  it("reuses a settled status for HEALTH_CACHE_MS", async () => {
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

  it("answers 503 when D1 can't be read, and keeps that answer like any other", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error("D1_ERROR: unavailable"); } } as unknown as D1Database;
    const prepare = vi.spyOn(broken, "prepare");
    const res = await deadmanResponse(baseEnv({ KEYS_DB: broken }), NOW);
    const again = await deadmanResponse(baseEnv({ KEYS_DB: broken }), new Date(NOW.getTime() + 1_000));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "failing", error: "status unavailable" });
    expect(again.status).toBe(503);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("is routed, unauthenticated, and answers GET and HEAD only", async () => {
    // The test Worker has no stream bound, so ingest-write fails: a 503 with a body.
    const res = await SELF.fetch("https://logs.example.com/health/deadman");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "failing", checks: [{ name: "alert-evaluation", ok: true }, { name: "ingest-write", ok: false }] });
    const head = await SELF.fetch("https://logs.example.com/health/deadman", { method: "HEAD" });
    expect(head.status).toBe(503);
    expect(await head.text()).toBe("");
    expect((await SELF.fetch("https://logs.example.com/health/deadman", { method: "POST" })).status).toBe(405);
    expect((await SELF.fetch("https://logs.example.com/health")).status).toBe(200);
  });
});
