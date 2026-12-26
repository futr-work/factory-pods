import type { PodStorage } from "@futr-work/pod-kernel/storage";
import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { canonicalJson, ValidationError } from "./service.js";

/**
 * Read-only period summaries over stored Search Console observations.
 *
 * Site totals come only from `scope: Property` rows, which are the totals Search Console reports.
 * Page and query figures come from `scope: Breakdown` rows. Search Console withholds rare queries and
 * the collector caps rows per day, so those figures cover identified searches and can be below the site total.
 * A period with uncollected days has no comparable previous value: missing is reported, never zero.
 */

const SOURCE = "gsc_api";
const SEARCH_TYPE = "web";
const CLICKS_KEY = "gsc:gsc_clicks:v1:count:UTC:daily";
const POSITION_KEY = "gsc:gsc_position:v1:position:UTC:daily";
const COLLECTED = "('successful', 'partial', 'zero')";
const DAY_MS = 86_400_000;
const LATEST_FIRST = "source_revision DESC, created_at DESC, record_seq DESC";

export interface SearchTotals {
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
}

export interface SearchPeriod {
  windowStart: string;
  windowEnd: string;
  previousStart: string;
  previousEnd: string;
  days: number;
}

export interface SearchSummaryInput {
  tenantId: string;
  resourceId?: string;
  windowEnd?: string;
  days?: number;
}

export interface SearchBreakdownInput extends SearchSummaryInput {
  resourceId: string;
  by: string;
  limit?: number;
}

function shiftDay(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

function requireId(value: string | undefined, name: string): string {
  const id = (value ?? "").trim();
  if (!id || id.length > 128) throw new ValidationError(`'${name}' must be a non-empty string of at most 128 characters`);
  return id;
}

function requireInt(value: number | undefined, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(`'${name}' must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function totals(clicks: number, impressions: number, weighted: number): SearchTotals {
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : null,
    position: impressions > 0 ? weighted / impressions : null,
  };
}

async function resolvePeriod(db: PodStorage, tenantId: string, input: SearchSummaryInput): Promise<SearchPeriod | null> {
  const days = requireInt(input.days, "days", 28, 7, 90);
  let windowEnd = input.windowEnd?.trim();
  if (windowEnd) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(windowEnd) || !Number.isFinite(Date.parse(windowEnd)) || shiftDay(windowEnd, 0) !== windowEnd) {
      throw new ValidationError("'windowEnd' must be a calendar date (YYYY-MM-DD)");
    }
  } else {
    const row = await db
      .prepare(
        `SELECT MAX(window_end) AS latest FROM ms_coverage
         WHERE tenant_id = ? AND source = ? AND status IN ${COLLECTED}${input.resourceId ? " AND resource_id = ?" : ""}`
      )
      .bind(tenantId, SOURCE, ...(input.resourceId ? [input.resourceId] : []))
      .first<{ latest: string | null }>();
    if (!row?.latest) return null;
    windowEnd = row.latest;
  }
  return {
    windowStart: shiftDay(windowEnd, 1 - days),
    windowEnd,
    previousStart: shiftDay(windowEnd, 1 - 2 * days),
    previousEnd: shiftDay(windowEnd, -days),
    days,
  };
}

/** Distinct collected days per resource, split into the current and previous period. */
async function collectedDays(
  db: PodStorage,
  tenantId: string,
  resourceId: string | undefined,
  period: SearchPeriod
): Promise<Map<string, { current: number; previous: number }>> {
  const res = await db
    .prepare(
      `SELECT resource_id, window_start, window_end FROM ms_coverage
       WHERE tenant_id = ? AND source = ? AND status IN ${COLLECTED}
         AND window_end >= ? AND window_start <= ?${resourceId ? " AND resource_id = ?" : ""}`
    )
    .bind(tenantId, SOURCE, period.previousStart, period.windowEnd, ...(resourceId ? [resourceId] : []))
    .all<{ resource_id: string; window_start: string; window_end: string }>();
  const seen = new Map<string, Set<string>>();
  for (const row of res.results || []) {
    const set = seen.get(row.resource_id) ?? new Set<string>();
    seen.set(row.resource_id, set);
    const last = row.window_end < period.windowEnd ? row.window_end : period.windowEnd;
    for (let day = row.window_start > period.previousStart ? row.window_start : period.previousStart; day <= last; day = shiftDay(day, 1)) {
      set.add(day);
    }
  }
  return new Map(
    Array.from(seen, ([id, set]) => {
      const current = Array.from(set).filter((day) => day >= period.windowStart).length;
      return [id, { current, previous: set.size - current }];
    })
  );
}

export async function searchSummary(db: PodStorage, input: SearchSummaryInput) {
  const tenantId = requireId(input.tenantId, "tenantId");
  const resourceId = input.resourceId === undefined ? undefined : requireId(input.resourceId, "resourceId");
  const period = await resolvePeriod(db, tenantId, { ...input, resourceId });
  const resources = await db
    .prepare(
      `SELECT resource_id FROM ms_resources
       WHERE tenant_id = ? AND resource_type = 'site'${resourceId ? " AND resource_id = ?" : ""} ORDER BY resource_id`
    )
    .bind(tenantId, ...(resourceId ? [resourceId] : []))
    .all<{ resource_id: string }>();
  const ids = (resources.results || []).map((row) => row.resource_id);
  const base = { tenantId, source: SOURCE, searchType: SEARCH_TYPE, period };
  if (!period) {
    return { ...base, sites: ids.map((id) => ({ resourceId: id, collectedDays: { current: 0, previous: 0 }, current: null, previous: null, truncatedDays: 0, daily: [] })) };
  }

  // The exact property dimensions hash keeps this on idx_ms_obs_compat instead of scanning every breakdown row;
  // unary plus stops the planner from preferring the date index.
  const hash = await sha256Hex(canonicalJson({ scope: "Property", search_type: SEARCH_TYPE, value_status: "measured" }));
  const read = async (metricId: string, comparabilityKey: string) =>
    (
      await db
        .prepare(
          `WITH ranked AS (
             SELECT o.resource_id, o.window_start AS day, o.numerator, o.denominator, o.exclusions_json,
                    ROW_NUMBER() OVER (PARTITION BY o.resource_id, o.window_start ORDER BY o.source_revision DESC, o.created_at DESC, o.record_seq DESC) AS rank
             FROM ms_resources r CROSS JOIN ms_observations o
             WHERE r.tenant_id = ? AND r.resource_type = 'site'${resourceId ? " AND r.resource_id = ?" : ""}
               AND o.tenant_id = r.tenant_id AND o.resource_id = r.resource_id AND o.metric_id = ?
               AND o.comparability_key = ? AND o.dimensions_hash = ? AND +o.source = ?
               AND o.window_start = o.window_end AND +o.window_start >= ? AND +o.window_end <= ?
           )
           SELECT resource_id, day, numerator, denominator, exclusions_json FROM ranked WHERE rank = 1 ORDER BY resource_id, day`
        )
        .bind(
          tenantId,
          ...(resourceId ? [resourceId] : []),
          metricId,
          comparabilityKey,
          hash,
          SOURCE,
          period.previousStart,
          period.windowEnd
        )
        .all<{ resource_id: string; day: string; numerator: number; denominator: number | null; exclusions_json: string | null }>()
    ).results || [];
  const [clickRows, positionRows, covered] = await Promise.all([
    read("gsc_clicks", CLICKS_KEY),
    read("gsc_position", POSITION_KEY),
    collectedDays(db, tenantId, resourceId, period),
  ]);

  type Day = { clicks: number; impressions: number; weighted: number; truncated: boolean };
  const bySite = new Map<string, Map<string, Day>>();
  const slot = (id: string, day: string): Day => {
    const site = bySite.get(id) ?? new Map<string, Day>();
    bySite.set(id, site);
    const value = site.get(day) ?? { clicks: 0, impressions: 0, weighted: 0, truncated: false };
    site.set(day, value);
    return value;
  };
  for (const row of clickRows) {
    const day = slot(row.resource_id, row.day);
    day.clicks = Number(row.numerator ?? 0);
    day.truncated = !!row.exclusions_json && row.exclusions_json.includes("breakdown_truncated");
  }
  for (const row of positionRows) {
    const day = slot(row.resource_id, row.day);
    day.weighted = Number(row.numerator ?? 0);
    day.impressions = Number(row.denominator ?? 0);
  }

  return {
    ...base,
    sites: ids.map((id) => {
      const collected = covered.get(id) ?? { current: 0, previous: 0 };
      const days = Array.from(bySite.get(id) ?? new Map<string, Day>()).sort(([a], [b]) => (a < b ? -1 : 1));
      const sum = (rows: Array<[string, Day]>) =>
        totals(
          rows.reduce((n, [, d]) => n + d.clicks, 0),
          rows.reduce((n, [, d]) => n + d.impressions, 0),
          rows.reduce((n, [, d]) => n + d.weighted, 0)
        );
      const current = days.filter(([day]) => day >= period.windowStart);
      return {
        resourceId: id,
        collectedDays: collected,
        current: collected.current > 0 ? sum(current) : null,
        previous:
          collected.current === period.days && collected.previous === period.days
            ? sum(days.filter(([day]) => day < period.windowStart))
            : null,
        truncatedDays: current.filter(([, d]) => d.truncated).length,
        daily: resourceId ? days.map(([date, d]) => ({ date, clicks: d.clicks, impressions: d.impressions })) : [],
      };
    }),
  };
}

export async function searchBreakdown(db: PodStorage, input: SearchBreakdownInput) {
  const tenantId = requireId(input.tenantId, "tenantId");
  const resourceId = requireId(input.resourceId, "resourceId");
  if (input.by !== "page" && input.by !== "query") throw new ValidationError("'by' must be 'page' or 'query'");
  const by = input.by;
  const other = by === "page" ? "query" : "page";
  const limit = requireInt(input.limit, "limit", 100, 1, 500);
  const period = await resolvePeriod(db, tenantId, { ...input, resourceId });
  const base = { tenantId, resourceId, source: SOURCE, searchType: SEARCH_TYPE, by, period, basis: "identified_searches" as const };
  if (!period) return { ...base, collectedDays: { current: 0, previous: 0 }, rows: [] };

  const collected = (await collectedDays(db, tenantId, resourceId, period)).get(resourceId) ?? { current: 0, previous: 0 };
  const comparable = collected.current === period.days && collected.previous === period.days;
  // `by` and `other` are the two literals checked above, never caller text.
  const ranked = (metrics: string) => `
    WITH ranked AS (
      SELECT metric_id, window_start AS day, numerator, denominator,
             json_extract(dimensions_json, '$.${by}') AS label, json_extract(dimensions_json, '$.${other}') AS related,
             ROW_NUMBER() OVER (PARTITION BY metric_id, window_start, dimensions_hash ORDER BY ${LATEST_FIRST}) AS rank
      FROM ms_observations
      WHERE tenant_id = ? AND resource_id = ? AND metric_id IN (${metrics}) AND source = ?
        AND window_start = window_end AND window_start >= ? AND window_end <= ?
        AND json_extract(dimensions_json, '$.scope') = 'Breakdown' AND json_extract(dimensions_json, '$.search_type') = ?
    )`;
  const res = await db
    .prepare(
      `${ranked("'gsc_clicks', 'gsc_position'")}, periods AS (
         SELECT label, metric_id, numerator, denominator, day >= ? AS is_current FROM ranked WHERE rank = 1 AND label IS NOT NULL
       )
       SELECT label,
         SUM(CASE WHEN is_current AND metric_id = 'gsc_clicks' THEN numerator ELSE 0 END) AS clicks,
         SUM(CASE WHEN is_current AND metric_id = 'gsc_position' THEN denominator ELSE 0 END) AS impressions,
         SUM(CASE WHEN is_current AND metric_id = 'gsc_position' THEN numerator ELSE 0 END) AS weighted,
         SUM(CASE WHEN NOT is_current AND metric_id = 'gsc_clicks' THEN numerator ELSE 0 END) AS prev_clicks,
         SUM(CASE WHEN NOT is_current AND metric_id = 'gsc_position' THEN denominator ELSE 0 END) AS prev_impressions,
         SUM(CASE WHEN NOT is_current AND metric_id = 'gsc_position' THEN numerator ELSE 0 END) AS prev_weighted
       FROM periods GROUP BY label HAVING impressions > 0 ORDER BY impressions DESC, label ASC LIMIT ?`
    )
    .bind(tenantId, resourceId, SOURCE, period.previousStart, period.windowEnd, SEARCH_TYPE, period.windowStart, limit)
    .all<any>();
  const rows = res.results || [];

  const related = new Map<string, string>();
  if (rows.length > 0) {
    const top = await db
      .prepare(
        `${ranked("'gsc_position'")}, grouped AS (
           SELECT label, related, SUM(denominator) AS impressions FROM ranked
           WHERE rank = 1 AND related IS NOT NULL AND label IN (SELECT value FROM json_each(?)) GROUP BY label, related
         ), best AS (
           SELECT label, related, ROW_NUMBER() OVER (PARTITION BY label ORDER BY impressions DESC, related ASC) AS place FROM grouped
         )
         SELECT label, related FROM best WHERE place = 1`
      )
      .bind(tenantId, resourceId, SOURCE, period.windowStart, period.windowEnd, SEARCH_TYPE, JSON.stringify(rows.map((r) => r.label)))
      .all<{ label: string; related: string }>();
    for (const row of top.results || []) related.set(row.label, row.related);
  }

  return {
    ...base,
    collectedDays: collected,
    rows: rows.map((r) => ({
      [by]: String(r.label),
      [by === "page" ? "topQuery" : "topPage"]: related.get(r.label) ?? null,
      current: totals(Number(r.clicks), Number(r.impressions), Number(r.weighted)),
      previous: comparable ? totals(Number(r.prev_clicks), Number(r.prev_impressions), Number(r.prev_weighted)) : null,
    })),
  };
}
