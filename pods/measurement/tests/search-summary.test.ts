import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { SqliteFileStorage } from "@futr-work/pod-kernel/storage/sqlite";
import worker, { type Env } from "../src/worker.js";
import { MeasurementService } from "../src/service.js";

const here = dirname(fileURLToPath(import.meta.url));
const schemaSql = readFileSync(join(here, "..", "schema.sql"), "utf8");
const TENANT = "tenant-a";
const day = (offset: number) => new Date(Date.UTC(2026, 10, 1 + offset)).toISOString().slice(0, 10);

/** Rows are written by the real collector from a stubbed Search Console, so stored shapes match production. */
async function harness(collected: number[], maxRowsPerWindow = 100) {
  const db = new SqliteFileStorage(":memory:");
  db.exec(schemaSql);
  const service = new MeasurementService(db);
  for (const name of ["alpha", "beta"]) {
    await service.registerResource({
      tenantId: TENANT, resourceId: `site:${name}.example`, resourceType: "site",
      sourceResourceId: `sc-domain:${name}.example`, displayName: name, activeFrom: "2025-01-01T00:00:00Z",
    });
  }
  const token = (label: string) => `stub-token-${label}`;
  const caller = async (label: string, tenantId: string, resourceIds: string[], actions: string[]) => ({
    callerId: label, tokenSha256: await sha256Hex(token(label)), grants: [{ tenantId, resourceIds, actions }],
  });
  const env: Env = {
    DB: db, POD_ID: "measurement-pod", POD_NAME: "Measurement Pod", POD_ROLE: "measurement", POD_LOB: "measurement-evidence",
    FACTORY_HUB_TOKEN: "test-hub-token",
    SCOPED_CALLER_GRANTS: JSON.stringify([
      await caller("admin", TENANT, ["*"], ["read", "write"]),
      await caller("beta-only", TENANT, ["site:beta.example"], ["read"]),
      await caller("other", "tenant-b", ["*"], ["read"]),
    ]),
    COLLECTOR_CREDENTIALS: JSON.stringify({
      "gsc:alpha": {
        kind: "gsc_oauth_refresh", tenantId: TENANT, clientId: "stub-client", clientSecret: token("client"), refreshToken: token("refresh"),
        tokenUri: "https://oauth2.googleapis.com/token",
        allowedProperties: { "site:alpha.example": ["sc-domain:alpha.example"] },
      },
    }),
    COLLECTOR_FETCH: (async (url: any, init: any) => {
      if (String(url).includes("oauth2.googleapis.com")) return Response.json({ access_token: token("access"), expires_in: 3600 });
      const body = JSON.parse(String(init.body));
      const date = body.startDate as string;
      const current = date >= day(7);
      // Property total is larger than the breakdown: Search Console withholds rare queries.
      const rows = body.dimensions.length === 1
        ? [{ keys: [date], clicks: current ? 10 : 5, impressions: current ? 200 : 100, position: current ? 4 : 8 }]
        : [
            { keys: [date, "https://alpha.example/a/", "big query"], clicks: current ? 3 : 1, impressions: current ? 100 : 50, position: 5 },
            { keys: [date, "https://alpha.example/a/", "small query"], clicks: 2, impressions: 20, position: 2 },
            { keys: [date, "https://alpha.example/b/", "big query"], clicks: 1, impressions: 30, position: 10 },
          ].slice(body.startRow ?? 0, (body.startRow ?? 0) + body.rowLimit);
      return Response.json({ rows });
    }) as any,
  };
  const call = async (label: string | null, path: string, body?: unknown) => {
    const res = await worker.fetch(
      new Request(`https://measurement-pod.example/api/measurement/${path}`, {
        method: body ? "POST" : "GET",
        headers: { ...(label ? { Authorization: `Bearer ${token(label)}` } : {}), "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  const schedule = await call("admin", "collectors/schedules", {
    tenantId: TENANT, resourceId: "site:alpha.example", connector: "gsc", sourceResourceId: "sc-domain:alpha.example",
    credentialRef: "gsc:alpha", cadenceSec: 86400, expectedLagSec: 0, dailyRequestBudget: 1000, maxRowsPerWindow,
    dimensions: ["date", "page", "query"], searchType: "web", zeroSpendConfirmed: true, enabled: true,
  });
  assert.ok(schedule.status < 300, JSON.stringify(schedule.json));
  const scheduleId = schedule.json.schedule?.scheduleId ?? schedule.json.scheduleId;
  for (const offset of collected) {
    const run = await call("admin", "collectors/run", { tenantId: TENANT, scheduleId, windowStart: day(offset), windowEnd: day(offset) });
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.notEqual(run.json.outcomes[0].windows?.[0]?.status, "failed", JSON.stringify(run.json));
  }
  return { db, call };
}

/** Copies stored rows with some columns replaced, as a later correction, other version or other tenant would. */
async function revise(db: any, metric: string, scope: string, on: string, changes: Record<string, string>) {
  const cols = (await db.prepare("SELECT name FROM pragma_table_info('ms_observations') WHERE name <> 'record_seq'").bind().all()).results.map((r: any) => r.name);
  const tag = `'${Object.values(changes).join("").replace(/\W/g, "")}-' || obs_id`;
  const swap: Record<string, string> = { obs_id: tag, idempotency_key: tag, ...changes };
  await db
    .prepare(`INSERT INTO ms_observations (${cols.join(",")}) SELECT ${cols.map((c: string) => swap[c] ?? c).join(",")} FROM ms_observations
              WHERE metric_id = ? AND window_start = ? AND json_extract(dimensions_json, '$.scope') = ?`)
    .bind(metric, on, scope)
    .run();
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);

test("summary uses property totals, compares complete periods, and keeps uncollected sites unknown", async () => {
  const { db, call } = await harness(range(0, 14));
  const { status, json } = await call("admin", `search/summary?tenantId=${TENANT}&days=7`);
  assert.equal(status, 200);
  assert.deepEqual(json.period, { windowStart: day(7), windowEnd: day(13), previousStart: day(0), previousEnd: day(6), days: 7 });
  const [alpha, beta] = json.sites;
  assert.equal(alpha.current.clicks, 70);
  assert.equal(alpha.current.impressions, 1400);
  near(alpha.current.position, 4);
  near(alpha.current.ctr, 0.05);
  assert.equal(alpha.previous.clicks, 35);
  near(alpha.previous.position, 8);
  assert.deepEqual(alpha.daily, []);
  assert.deepEqual(beta, { resourceId: "site:beta.example", collectedDays: { current: 0, previous: 0 }, truncatedDays: { current: 0, previous: 0 }, current: null, previous: null, daily: [] });

  const one = await call("admin", `search/summary?tenantId=${TENANT}&days=7&resourceId=site:alpha.example`);
  assert.equal(one.json.sites.length, 1);
  assert.equal(one.json.sites[0].daily.length, 14);
  assert.deepEqual(one.json.sites[0].daily[13], { date: day(13), clicks: 10, impressions: 200 });

  // A corrected revision replaces the day; it is never added to it.
  await revise(db, "gsc_clicks", "Property", day(13), { numerator: "17", source_revision: "2" });
  const corrected = await call("admin", `search/summary?tenantId=${TENANT}&days=7`);
  assert.equal(corrected.json.sites[0].current.clicks, 77);
});

test("breakdown ranks pages and queries from identified searches with their top counterpart", async () => {
  const { call } = await harness(range(0, 14));
  const pages = await call("admin", `search/breakdown?tenantId=${TENANT}&days=7&resourceId=site:alpha.example`);
  assert.equal(pages.status, 200);
  assert.equal(pages.json.basis, "identified_searches");
  assert.deepEqual(pages.json.pages.rows.map((r: any) => [r.page, r.topQuery, r.current.clicks, r.current.impressions]), [
    ["https://alpha.example/a/", "big query", 35, 840],
    ["https://alpha.example/b/", "big query", 7, 210],
  ]);
  near(pages.json.pages.rows[0].current.position, (100 * 5 + 20 * 2) / 120);
  assert.equal(pages.json.pages.rows[0].previous.clicks, 21);

  const one = await call("admin", `search/breakdown?tenantId=${TENANT}&days=7&resourceId=site:alpha.example&limit=1`);
  assert.equal(one.json.pages.rows.length, 1);
  assert.deepEqual(one.json.queries.rows.map((r: any) => [r.query, r.topPage, r.current.clicks]), [["big query", "https://alpha.example/a/", 28]]);
});

test("a missing day withholds the comparison, and row-limited days are counted", async () => {
  const gap = await harness(range(1, 14));
  const summary = await gap.call("admin", `search/summary?tenantId=${TENANT}&days=7`);
  assert.deepEqual(summary.json.sites[0].collectedDays, { current: 7, previous: 6 });
  assert.equal(summary.json.sites[0].previous, null);
  const pages = await gap.call("admin", `search/breakdown?tenantId=${TENANT}&days=7&resourceId=site:alpha.example`);
  assert.equal(pages.json.pages.rows[0].previous, null);

  const limited = await harness(range(7, 14), 1);
  const capped = await limited.call("admin", `search/summary?tenantId=${TENANT}&days=7`);
  assert.equal(capped.json.sites[0].truncatedDays.current, 7);
  assert.equal(capped.json.sites[0].current.clicks, 70);
});

test("scope, input and empty stores fail closed", async () => {
  const { call } = await harness([]);
  const empty = await call("admin", `search/summary?tenantId=${TENANT}`);
  assert.equal(empty.json.period, null);
  assert.equal(empty.json.sites[0].current, null);
  const alpha = `tenantId=${TENANT}&resourceId=site:alpha.example`;
  assert.equal((await call(null, `search/summary?${alpha}`)).status, 401);
  for (const path of [`search/summary?${alpha}`, `search/breakdown?${alpha}`, `search/summary?tenantId=${TENANT}`]) {
    assert.equal((await call("beta-only", path)).status, 403, path);
    assert.equal((await call("other", path)).status, 403, path);
  }
  for (const bad of ["days=1", "days=x", "windowEnd=2026-02-30", "limit=501"]) {
    assert.equal((await call("admin", `search/breakdown?${alpha}&${bad}`)).status, 400, bad);
  }
  assert.equal((await call("admin", `search/breakdown?tenantId=${TENANT}`)).status, 400);
});

test("incomplete, incompatible, non-web and other-tenant rows never change the figures", async () => {
  const { db, call } = await harness(range(0, 14));
  const summary = `search/summary?tenantId=${TENANT}&days=7`;
  const breakdown = `search/breakdown?tenantId=${TENANT}&days=7&resourceId=site:alpha.example`;
  const before = [(await call("admin", summary)).json, (await call("admin", breakdown)).json];
  db.exec("PRAGMA foreign_keys = OFF");
  for (const metric of ["gsc_clicks", "gsc_impressions", "gsc_position"]) {
    for (const scope of ["Property", "Breakdown"]) {
      await revise(db, metric, scope, day(12), { tenant_id: "'tenant-b'", numerator: "999" });
      await revise(db, metric, scope, day(12), { comparability_key: "'gsc:other:v2'", numerator: "998", source_revision: "9" });
      const image = `json_set(dimensions_json, '$.search_type', 'image')`;
      await revise(db, metric, scope, day(12), { dimensions_json: image, dimensions_hash: "'image-' || dimensions_hash", window_start: `'${day(20)}'`, window_end: `'${day(20)}'` });
    }
  }
  await db.prepare("INSERT INTO ms_coverage (tenant_id, resource_id, source, window_start, window_end, status, updated_at) VALUES (?, 'site:alpha.example', 'gsc_api', ?, ?, 'successful', 1)").bind(TENANT, day(20), day(20)).run();
  assert.deepEqual([(await call("admin", summary)).json, (await call("admin", breakdown)).json], before);

  await revise(db, "gsc_clicks", "Breakdown", day(13), { numerator: "0", source_revision: "2" });
  assert.equal((await call("admin", breakdown)).json.pages.rows[0].current.clicks, 30);

  await db.prepare("DELETE FROM ms_observations WHERE metric_id = 'gsc_clicks' AND window_start = ? AND json_extract(dimensions_json, '$.page') LIKE '%/b/'").bind(day(12)).run();
  const unpaired = (await call("admin", breakdown)).json.pages;
  assert.deepEqual([unpaired.withheldRows, unpaired.rows.map((r: any) => r.page)], [1, ["https://alpha.example/a/"]]);

  await db.prepare("DELETE FROM ms_observations WHERE metric_id = 'gsc_position' AND json_extract(dimensions_json, '$.scope') = 'Breakdown'").run();
  const none = (await call("admin", breakdown)).json.pages;
  assert.deepEqual([none.withheldRows, none.rows], [2, []]);

  // A day without its position is unknown, not a day with zero impressions.
  await db.prepare("DELETE FROM ms_observations WHERE metric_id = 'gsc_position' AND window_start = ? AND json_extract(dimensions_json, '$.scope') = 'Property'").bind(day(3)).run();
  const partial = (await call("admin", summary)).json.sites[0];
  assert.deepEqual(partial.collectedDays, { current: 7, previous: 6 });
  assert.equal(partial.previous, null);
});

test("days with no data count as collected zeros, and capped rows are not compared", async () => {
  const { db, call } = await harness(range(7, 14));
  for (const offset of range(0, 7)) {
    await db.prepare("INSERT INTO ms_coverage (tenant_id, resource_id, source, window_start, window_end, status, updated_at) VALUES (?, 'site:alpha.example', 'gsc_api', ?, ?, 'zero', 1)").bind(TENANT, day(offset), day(offset)).run();
  }
  const zero = (await call("admin", `search/summary?tenantId=${TENANT}&days=7`)).json.sites[0];
  assert.deepEqual(zero.previous, { clicks: 0, impressions: 0, ctr: null, position: null });

  // The same zeros prove nothing about web search once an image schedule could have written them.
  await db.prepare("UPDATE ms_collector_schedules SET search_type = 'image'").run();
  const ambiguous = (await call("admin", `search/summary?tenantId=${TENANT}&days=7`)).json.sites[0];
  assert.deepEqual(ambiguous.collectedDays, { current: 7, previous: 0 });
  assert.equal(ambiguous.previous, null);

  const capped = await harness(range(0, 14), 1);
  const summary = (await capped.call("admin", `search/summary?tenantId=${TENANT}&days=7`)).json.sites[0];
  assert.equal(summary.previous.clicks, 35);
  const pages = (await capped.call("admin", `search/breakdown?tenantId=${TENANT}&days=7&resourceId=site:alpha.example`)).json;
  assert.deepEqual(pages.truncatedDays, { current: 7, previous: 7 });
  assert.equal(pages.pages.rows[0].previous, null);
});
