import type { PodStorage } from "@futr-work/pod-kernel/storage";
import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { canonicalJson, ValidationError } from "./service.js";

/**
 * Read-only period summaries over stored Search Console observations.
 *
 * Site totals come only from `scope: Property` rows, which are the totals Search Console reports.
 * Page and query figures come from `scope: Breakdown` rows. Search Console withholds rare queries and
 * the collector caps rows per day, so those figures cover identified searches and can be below the site total.
 * A day counts as collected only with a complete set of property values, or when Search Console reported no
 * data for it. A period with uncollected days has no comparable previous value: missing is reported, never zero.
 */

const SOURCE = "gsc_api";
const SEARCH_TYPE = "web";
const CLICKS_KEY = "gsc:gsc_clicks:v1:count:UTC:daily";
const IMPRESSIONS_KEY = "gsc:gsc_impressions:v1:count:UTC:daily";
const POSITION_KEY = "gsc:gsc_position:v1:position:UTC:daily";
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

function periodEnding(windowEnd: string, days: number): SearchPeriod {
  return {
    windowStart: shiftDay(windowEnd, 1 - days),
    windowEnd,
    previousStart: shiftDay(windowEnd, 1 - 2 * days),
    previousEnd: shiftDay(windowEnd, -days),
    days,
  };
}

interface PropertyDay {
  clicks: number;
  impressions: number;
  weighted: number;
  truncated: boolean;
}

interface PropertyData {
  period: SearchPeriod | null;
  /** Complete collected days per resource, oldest first. */
  sites: Map<string, Array<[string, PropertyDay]>>;
}

function propertyHash(): Promise<string> {
  return sha256Hex(canonicalJson({ scope: "Property", search_type: SEARCH_TYPE, value_status: "measured" }));
}

// The exact dimensions hash keeps property reads on idx_ms_obs_compat instead of scanning every breakdown row;
// unary plus stops the planner from preferring a date index that would read all of them.
const PROPERTY_ROWS = (resourceId?: string) => `
  FROM ms_resources r CROSS JOIN ms_observations o
  WHERE r.tenant_id = ? AND r.resource_type = 'site'${resourceId ? " AND r.resource_id = ?" : ""}
    AND o.tenant_id = r.tenant_id AND o.resource_id = r.resource_id AND o.metric_id = ?
    AND o.comparability_key = ? AND o.dimensions_hash = ? AND +o.source = ? AND o.window_start = o.window_end`;

async function readProperty(db: PodStorage, tenantId: string, resourceId: string | undefined, input: SearchSummaryInput): Promise<PropertyData> {
  const days = requireInt(input.days, "days", 28, 7, 90);
  const hash = await propertyHash();
  const scope = [tenantId, ...(resourceId ? [resourceId] : [])];
  // Coverage does not record its search type, so a zero counts only where every Search Console schedule is for web.
  const zeroDays = `FROM ms_coverage c WHERE tenant_id = ?${resourceId ? " AND resource_id = ?" : ""} AND source = ? AND status = 'zero' AND window_start = window_end
    AND NOT EXISTS (SELECT 1 FROM ms_collector_schedules s
      WHERE s.tenant_id = c.tenant_id AND s.resource_id = c.resource_id AND s.connector = 'gsc' AND s.search_type <> '${SEARCH_TYPE}')`;
  let windowEnd = input.windowEnd?.trim();
  if (windowEnd) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(windowEnd) || !Number.isFinite(Date.parse(windowEnd)) || shiftDay(windowEnd, 0) !== windowEnd) {
      throw new ValidationError("'windowEnd' must be a calendar date (YYYY-MM-DD)");
    }
  } else {
    const [measured, zero] = await Promise.all([
      db
        .prepare(`SELECT MAX(o.window_start) AS latest ${PROPERTY_ROWS(resourceId)}`)
        .bind(...scope, "gsc_clicks", CLICKS_KEY, hash, SOURCE)
        .first<{ latest: string | null }>(),
      db.prepare(`SELECT MAX(window_start) AS latest ${zeroDays}`).bind(...scope, SOURCE).first<{ latest: string | null }>(),
    ]);
    windowEnd = [measured?.latest ?? "", zero?.latest ?? ""].sort()[1];
    if (!windowEnd) return { period: null, sites: new Map() };
  }
  const period = periodEnding(windowEnd, days);

  const read = async (metricId: string, comparabilityKey: string) =>
    (
      await db
        .prepare(
          `WITH ranked AS (
             SELECT o.resource_id, o.window_start AS day, o.numerator, o.exclusions_json,
                    ROW_NUMBER() OVER (PARTITION BY o.resource_id, o.window_start
                      ORDER BY o.source_revision DESC, o.created_at DESC, o.record_seq DESC) AS place
             ${PROPERTY_ROWS(resourceId)} AND +o.window_start >= ? AND +o.window_end <= ?
           )
           SELECT resource_id, day, numerator, exclusions_json FROM ranked WHERE place = 1`
        )
        .bind(...scope, metricId, comparabilityKey, hash, SOURCE, period.previousStart, period.windowEnd)
        .all<{ resource_id: string; day: string; numerator: number | null; exclusions_json: string | null }>()
    ).results || [];
  const [clicks, impressions, positions, zeros] = await Promise.all([
    read("gsc_clicks", CLICKS_KEY),
    read("gsc_impressions", IMPRESSIONS_KEY),
    read("gsc_position", POSITION_KEY),
    db
      .prepare(`SELECT resource_id, window_start AS day ${zeroDays} AND window_start >= ? AND window_end <= ?`)
      .bind(...scope, SOURCE, period.previousStart, period.windowEnd)
      .all<{ resource_id: string; day: string }>(),
  ]);

  const key = (row: { resource_id: string; day: string }) => `${row.day}|${row.resource_id}`;
  const impressionsAt = new Map(impressions.map((row) => [key(row), row.numerator]));
  const weightedAt = new Map(positions.map((row) => [key(row), row.numerator]));
  const collected = new Map<string, Map<string, PropertyDay>>();
  const put = (row: { resource_id: string; day: string }, value: PropertyDay) => {
    const site = collected.get(row.resource_id) ?? new Map<string, PropertyDay>();
    collected.set(row.resource_id, site.set(row.day, value));
  };
  for (const row of zeros.results || []) put(row, { clicks: 0, impressions: 0, weighted: 0, truncated: false });
  for (const row of clicks) {
    const shown = impressionsAt.get(key(row));
    const weighted = weightedAt.get(key(row));
    // An incomplete set stays uncollected. Position is legitimately absent only when nothing was shown.
    if (typeof row.numerator !== "number" || typeof shown !== "number" || (shown > 0 && typeof weighted !== "number")) {
      collected.get(row.resource_id)?.delete(row.day);
      continue;
    }
    put(row, {
      clicks: row.numerator,
      impressions: shown,
      weighted: weighted ?? 0,
      truncated: !!row.exclusions_json && row.exclusions_json.includes("breakdown_truncated"),
    });
  }
  return { period, sites: new Map(Array.from(collected, ([id, site]) => [id, Array.from(site).sort(([a], [b]) => (a < b ? -1 : 1))])) };
}

function comparePeriods(period: SearchPeriod | null, days: Array<[string, PropertyDay]>) {
  const current = period ? days.filter(([day]) => day >= period.windowStart) : [];
  const previous = period ? days.filter(([day]) => day < period.windowStart) : [];
  const sum = (rows: Array<[string, PropertyDay]>) =>
    totals(
      rows.reduce((n, [, d]) => n + d.clicks, 0),
      rows.reduce((n, [, d]) => n + d.impressions, 0),
      rows.reduce((n, [, d]) => n + d.weighted, 0)
    );
  const complete = !!period && current.length === period.days && previous.length === period.days;
  return {
    collectedDays: { current: current.length, previous: previous.length },
    // Days whose page and query rows hit the collection limit. Property totals are unaffected.
    truncatedDays: { current: current.filter(([, d]) => d.truncated).length, previous: previous.filter(([, d]) => d.truncated).length },
    current: current.length > 0 ? sum(current) : null,
    previous: complete ? sum(previous) : null,
  };
}

export async function searchSummary(db: PodStorage, input: SearchSummaryInput) {
  const tenantId = requireId(input.tenantId, "tenantId");
  const resourceId = input.resourceId === undefined ? undefined : requireId(input.resourceId, "resourceId");
  const [{ period, sites }, resources] = await Promise.all([
    readProperty(db, tenantId, resourceId, input),
    db
      .prepare(
        `SELECT resource_id FROM ms_resources
         WHERE tenant_id = ? AND resource_type = 'site'${resourceId ? " AND resource_id = ?" : ""} ORDER BY resource_id`
      )
      .bind(tenantId, ...(resourceId ? [resourceId] : []))
      .all<{ resource_id: string }>(),
  ]);
  return {
    tenantId,
    source: SOURCE,
    searchType: SEARCH_TYPE,
    period,
    sites: (resources.results || []).map(({ resource_id: id }) => {
      const days = sites.get(id) ?? [];
      return {
        resourceId: id,
        ...comparePeriods(period, days),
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
  const property = await readProperty(db, tenantId, resourceId, input);
  const period = property.period;
  const { collectedDays, truncatedDays, previous } = comparePeriods(period, property.sites.get(resourceId) ?? []);
  const base = {
    tenantId, resourceId, source: SOURCE, searchType: SEARCH_TYPE, by, period, basis: "identified_searches" as const, collectedDays, truncatedDays,
  };
  if (!period) return { ...base, withheldRows: 0, rows: [] };
  // A row missing from a capped day is unknown, so capped periods cannot be compared row by row.
  const comparable = previous !== null && truncatedDays.current === 0 && truncatedDays.previous === 0;
  // `by` and `other` are the two literals checked above, never caller text.
  const ranked = (metrics: string) => `
    WITH ranked AS (
      SELECT metric_id, window_start AS day, dimensions_hash, numerator, denominator,
             json_extract(dimensions_json, '$.${by}') AS label, json_extract(dimensions_json, '$.${other}') AS related,
             ROW_NUMBER() OVER (PARTITION BY metric_id, window_start, dimensions_hash ORDER BY ${LATEST_FIRST}) AS place
      FROM ms_observations
      WHERE tenant_id = ? AND resource_id = ? AND metric_id IN (${metrics}) AND source = ?
        AND comparability_key IN ('${CLICKS_KEY}', '${POSITION_KEY}')
        AND window_start = window_end AND window_start >= ? AND window_end <= ?
        AND json_extract(dimensions_json, '$.scope') = 'Breakdown' AND json_extract(dimensions_json, '$.search_type') = ?
        AND json_extract(dimensions_json, '$.value_status') = 'measured'
    )`;
  const res = await db
    .prepare(
      `${ranked("'gsc_clicks', 'gsc_position'")}, paired AS (
         SELECT label, day >= ? AS is_current,
           MAX(CASE WHEN metric_id = 'gsc_clicks' THEN numerator END) AS clicks,
           MAX(CASE WHEN metric_id = 'gsc_position' THEN denominator END) AS impressions,
           MAX(CASE WHEN metric_id = 'gsc_position' THEN numerator END) AS weighted
         FROM ranked WHERE place = 1 AND label IS NOT NULL GROUP BY day, dimensions_hash, label
       ), grouped AS (
         SELECT label,
           SUM(CASE WHEN is_current THEN clicks ELSE 0 END) AS clicks,
           SUM(CASE WHEN is_current THEN impressions ELSE 0 END) AS impressions,
           SUM(CASE WHEN is_current THEN weighted ELSE 0 END) AS weighted,
           SUM(CASE WHEN is_current THEN 0 ELSE clicks END) AS prev_clicks,
           SUM(CASE WHEN is_current THEN 0 ELSE impressions END) AS prev_impressions,
           SUM(CASE WHEN is_current THEN 0 ELSE weighted END) AS prev_weighted,
           MAX(clicks IS NULL OR impressions IS NULL OR weighted IS NULL) AS incomplete
         FROM paired GROUP BY label
       )
       SELECT withheld.total AS withheld, grouped.*
       FROM (SELECT COUNT(*) AS total FROM grouped WHERE incomplete) AS withheld
       LEFT JOIN grouped ON NOT grouped.incomplete AND grouped.impressions > 0
       ORDER BY impressions DESC, label ASC LIMIT ?`
    )
    .bind(tenantId, resourceId, SOURCE, period.previousStart, period.windowEnd, SEARCH_TYPE, period.windowStart, limit)
    .all<any>();
  // A label missing one of its paired values is withheld and counted, never shown with a partial sum.
  // The join always returns the count, so an empty list with withheld rows never looks like an empty site.
  const withheldRows = Number(res.results?.[0]?.withheld ?? 0);
  const rows = (res.results || []).filter((row) => row.label !== null);

  const related = new Map<string, string>();
  if (rows.length > 0) {
    const top = await db
      .prepare(
        `${ranked("'gsc_position'")}, grouped AS (
           SELECT label, related, SUM(denominator) AS impressions FROM ranked
           WHERE place = 1 AND related IS NOT NULL AND label IN (SELECT value FROM json_each(?)) GROUP BY label, related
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
    withheldRows,
    rows: rows.map((r) => ({
      [by]: String(r.label),
      [by === "page" ? "topQuery" : "topPage"]: related.get(r.label) ?? null,
      current: totals(Number(r.clicks), Number(r.impressions), Number(r.weighted)),
      previous: comparable ? totals(Number(r.prev_clicks), Number(r.prev_impressions), Number(r.prev_weighted)) : null,
    })),
  };
}
