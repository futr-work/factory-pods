import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { MeasurementService, ValidationError } from "../service.js";
import type { AtomicIngestGroupInput, CoverageStatus, ObservationInput } from "../types.js";

export type AnalyticsProvider = "ga4" | "posthog";
export type ReferralChannel = "organic_search" | "ai_referral" | "paid_search" | "direct" | "other";

const AI_REFERRAL_HOSTS = [
  "chatgpt.com",
  "chat.openai.com",
  "perplexity.ai",
  "claude.ai",
  "gemini.google.com",
  "copilot.microsoft.com",
  "poe.com",
];

const SEARCH_HOSTS = ["google.", "bing.com", "duckduckgo.com", "search.yahoo.com", "search.brave.com", "ecosia.org"];

const PII_KEY_RE = /^(email|user_email|phone|phone_number|ssn|ip|ip_address|client_ip|distinct_user_email|full_name)$/i;
const EMAIL_VALUE_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const IPV4_VALUE_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const DECIMAL_MONEY_RE = /^-?\d+(?:\.\d{1,6})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

export function assertNoPiiPayload(value: unknown, path = "payload"): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (EMAIL_VALUE_RE.test(value) || IPV4_VALUE_RE.test(value)) {
      throw new ValidationError(`PII-shaped value rejected at '${path}'`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoPiiPayload(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PII_KEY_RE.test(k)) {
        throw new ValidationError(`Disallowed PII field '${k}' rejected at '${path}'`);
      }
      assertNoPiiPayload(v, `${path}.${k}`);
    }
  }
}

export function classifyReferralChannel(params: {
  rawSource?: string | null;
  rawMedium?: string | null;
  rawReferrer?: string | null;
  classifierVersion?: string;
}): { channel: ReferralChannel; aiPlatform: string | null; classifierVersion: string } {
  const version = params.classifierVersion?.trim() || "referral-cls:v1";
  const src = (params.rawSource || "").trim().toLowerCase();
  const med = (params.rawMedium || "").trim().toLowerCase();
  let refHost = "";
  if (params.rawReferrer && params.rawReferrer.trim()) {
    try {
      refHost = new URL(params.rawReferrer.trim()).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      refHost = params.rawReferrer.trim().toLowerCase().replace(/^www\./, "");
    }
  }

  for (const host of AI_REFERRAL_HOSTS) {
    if (refHost === host || refHost.endsWith(`.${host}`) || src.includes(host.split(".")[0])) {
      return { channel: "ai_referral", aiPlatform: host, classifierVersion: version };
    }
  }
  if (med === "cpc" || med === "ppc" || med === "paid_search" || med === "paid") {
    return { channel: "paid_search", aiPlatform: null, classifierVersion: version };
  }
  if (med === "organic" || SEARCH_HOSTS.some((h) => refHost.includes(h) || src.includes(h.replace(".", "")))) {
    return { channel: "organic_search", aiPlatform: null, classifierVersion: version };
  }
  if ((src === "(direct)" || src === "direct" || !src) && !refHost) {
    return { channel: "direct", aiPlatform: null, classifierVersion: version };
  }
  return { channel: "other", aiPlatform: null, classifierVersion: version };
}

export interface AnalyticsOutcomeRow {
  rawSource?: string | null;
  rawMedium?: string | null;
  rawReferrer?: string | null;
  sessions?: number | null;
  users?: number | null;
  qualifiedOutcomes?: number | null;
  conversions?: number | null;
  eligibleDenominator?: number | null;
}

export interface AnalyticsOutcomeIngestInput {
  tenantId: string;
  resourceId: string;
  provider: AnalyticsProvider;
  propertyId: string;
  outcomeDefinitionVersion: string;
  outcomeConfigured: boolean;
  classifierVersion?: string;
  windowStart: string;
  windowEnd: string;
  windowTz: string;
  sourceTotalSessions?: number | null;
  consentLimitationNote?: string | null;
  rows: AnalyticsOutcomeRow[];
  adapterVersion?: string;
}

export interface AnalyticsOutcomeIngestResult {
  provider: AnalyticsProvider;
  propertyId: string;
  outcomeConfigured: boolean;
  classifierVersion: string;
  evidenceId: string;
  evidenceSha256: string;
  coverageStatus: CoverageStatus;
  inserted: number;
  replayedNoop: number;
}

export async function ensureAnalyticsDefinitions(
  service: MeasurementService,
  tenantId: string,
  provider: AnalyticsProvider,
  windowTz = "UTC",
  now = Date.now()
): Promise<void> {
  const dims = {
    provider: { type: "string" as const, required: true, enum: [provider] },
    property_id: { type: "string" as const, required: true },
    channel: { type: "string" as const, required: true },
    outcome_version: { type: "string" as const, required: true },
  };
  const metrics = [
    { metricId: `${provider}_sessions`, unit: "sessions" },
    { metricId: `${provider}_users`, unit: "users" },
    { metricId: `${provider}_qualified_outcomes`, unit: "outcomes" },
    { metricId: `${provider}_conversions`, unit: "conversions" },
  ];
  for (const m of metrics) {
    await service.defineMetric(
      {
        tenantId,
        metricId: m.metricId,
        version: "1.0",
        family: "analytics",
        unit: m.unit,
        valueType: "integer",
        grain: "day",
        windowTz,
        dimensionsSchema: dims,
        exclusionsRule: "GA4 and PostHog kept strictly separate; unconfigured outcomes never synthesize zero",
        aggregationRule: "sum",
        comparabilityKey: `${provider}:${m.metricId}:v1`,
      },
      now
    );
  }
}

export async function ingestAnalyticsOutcomes(
  service: MeasurementService,
  input: AnalyticsOutcomeIngestInput,
  now = Date.now()
): Promise<AnalyticsOutcomeIngestResult> {
  if (!input.tenantId?.trim()) throw new ValidationError("Field 'tenantId' must be a non-empty string");
  if (!input.resourceId?.trim()) throw new ValidationError("Field 'resourceId' must be a non-empty string");
  if (input.provider !== "ga4" && input.provider !== "posthog") {
    throw new ValidationError("Field 'provider' must be 'ga4' or 'posthog'");
  }
  if (!input.propertyId?.trim()) throw new ValidationError("Field 'propertyId' must be a non-empty string");
  if (!input.outcomeDefinitionVersion?.trim()) {
    throw new ValidationError("Field 'outcomeDefinitionVersion' must be a non-empty string");
  }
  if (!Array.isArray(input.rows)) throw new ValidationError("Field 'rows' must be an array");

  // Enforce strict zero-PII boundary before touching storage
  assertNoPiiPayload(input.rows, "rows");

  const resolvedTz = input.windowTz?.trim() || "UTC";
  await ensureAnalyticsDefinitions(service, input.tenantId.trim(), input.provider, resolvedTz, now);
  const classifierVersion = input.classifierVersion?.trim() || "referral-cls:v1";
  const nowIso = new Date(now).toISOString();
  const deterministicAsOf = `${input.windowEnd}T23:59:59Z`;
  const source = `analytics:${input.provider}`;

  // Aggregate by classified channel while preserving raw rows in the evidence digest
  const byChannel = new Map<
    string,
    { sessions: number; users: number; qualifiedOutcomes: number; conversions: number; hasOutcomes: boolean; hasConversions: boolean }
  >();
  let totalSessions = 0;

  for (const row of input.rows) {
    const cls = classifyReferralChannel({
      rawSource: row.rawSource,
      rawMedium: row.rawMedium,
      rawReferrer: row.rawReferrer,
      classifierVersion,
    });
    const key = cls.aiPlatform ? `${cls.channel}:${cls.aiPlatform}` : cls.channel;
    const acc = byChannel.get(key) || {
      sessions: 0,
      users: 0,
      qualifiedOutcomes: 0,
      conversions: 0,
      hasOutcomes: false,
      hasConversions: false,
    };
    if (typeof row.sessions === "number" && Number.isFinite(row.sessions) && row.sessions >= 0) {
      acc.sessions += row.sessions;
      totalSessions += row.sessions;
    }
    if (typeof row.users === "number" && Number.isFinite(row.users) && row.users >= 0) {
      acc.users += row.users;
    }
    if (input.outcomeConfigured && typeof row.qualifiedOutcomes === "number" && Number.isFinite(row.qualifiedOutcomes) && row.qualifiedOutcomes >= 0) {
      acc.qualifiedOutcomes += row.qualifiedOutcomes;
      acc.hasOutcomes = true;
    }
    if (input.outcomeConfigured && typeof row.conversions === "number" && Number.isFinite(row.conversions) && row.conversions >= 0) {
      acc.conversions += row.conversions;
      acc.hasConversions = true;
    }
    byChannel.set(key, acc);
  }

  const canonicalEvidence = JSON.stringify({
    provider: input.provider,
    propertyId: input.propertyId.trim(),
    outcomeDefinitionVersion: input.outcomeDefinitionVersion.trim(),
    outcomeConfigured: input.outcomeConfigured,
    classifierVersion,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    windowTz: input.windowTz,
    consentLimitationNote: input.consentLimitationNote || null,
    rows: input.rows,
  });
  const evidenceSha256 = await sha256Hex(canonicalEvidence);
  const evidenceId = `ev_an_${input.provider}_${evidenceSha256.slice(0, 20)}`;

  const observations: ObservationInput[] = [];
  for (const [channel, acc] of byChannel.entries()) {
    const dims = {
      provider: input.provider,
      property_id: input.propertyId.trim(),
      channel,
      outcome_version: input.outcomeDefinitionVersion.trim(),
    };
    const metricValues: Array<[string, number]> = [
      [`${input.provider}_sessions`, acc.sessions],
      [`${input.provider}_users`, acc.users],
    ];
    // Never synthesize 0 conversions when outcomes are unconfigured
    if (input.outcomeConfigured && acc.hasOutcomes) {
      metricValues.push([`${input.provider}_qualified_outcomes`, acc.qualifiedOutcomes]);
    }
    if (input.outcomeConfigured && acc.hasConversions) {
      metricValues.push([`${input.provider}_conversions`, acc.conversions]);
    }
    for (const [metricId, val] of metricValues) {
      const idem = await sha256Hex(
        `m5a:${input.tenantId}:${input.resourceId}:${source}:${metricId}:${channel}:${classifierVersion}:${input.windowStart}:${input.windowEnd}:${evidenceSha256}`
      );
      observations.push({
        metricId,
        definitionVersion: "1.0",
        windowStart: input.windowStart,
        windowEnd: input.windowEnd,
        windowTz: resolvedTz,
        grain: "day",
        dimensions: dims,
        valueNum: Math.round(val),
        exclusions: input.consentLimitationNote ? { consentLimitation: input.consentLimitationNote } : null,
        interpretationVersion: classifierVersion,
        sourceRevision: 1,
        sourceAsOf: deterministicAsOf,
        idempotencyKey: `m5a_${idem.slice(0, 32)}`,
      });
    }
  }

  const coverageStatus: CoverageStatus = !input.outcomeConfigured
    ? observations.length > 0
      ? "partial"
      : "blocked"
    : observations.length > 0
    ? "successful"
    : "not-collected";

  const sourceTotalStr = typeof input.sourceTotalSessions === "number" ? String(input.sourceTotalSessions) : null;
  const reconciled =
    sourceTotalStr === null
      ? "unknown"
      : Number(sourceTotalStr) === totalSessions
      ? "matched"
      : "mismatch";

  const runKey = `m5a_run_${(await sha256Hex(`${input.tenantId}:${input.resourceId}:${source}:${input.propertyId}:${classifierVersion}:${input.windowStart}:${input.windowEnd}`)).slice(0, 22)}`;
  const group: AtomicIngestGroupInput = {
    resourceId: input.resourceId.trim(),
    source,
    runId: `run_${runKey}`,
    runIdempotencyKey: runKey,
    sourceResourceId: input.propertyId.trim(),
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    runStatus: coverageStatus === "blocked" ? "blocked" : coverageStatus === "partial" ? "partial" : "succeeded",
    evidence: {
      evidenceId,
      uriPointer: `evidence://analytics/${input.tenantId.trim()}/${evidenceId}.json`,
      sha256: evidenceSha256,
      byteSize: new TextEncoder().encode(canonicalEvidence).byteLength,
      mediaType: "application/json",
      privacyClass: "pii_minimized",
      retentionClass: "365d",
      collectedAt: nowIso,
      sourceAsOf: nowIso,
      adapterName: `analytics-${input.provider}`,
      adapterVersion: input.adapterVersion || "1.0.0",
    },
    observations,
    coverage: {
      status: coverageStatus,
      sourceTotalText: sourceTotalStr,
      interpretedTotalText: String(totalSessions),
      discrepancyText: sourceTotalStr === null ? null : String(totalSessions - Number(sourceTotalStr)),
      reconciliationStatus: reconciled,
      freshnessAt: nowIso,
    },
  };

  const res = await service.ingestAtomicBatch({ tenantId: input.tenantId.trim(), groups: [group] }, now);
  return {
    provider: input.provider,
    propertyId: input.propertyId.trim(),
    outcomeConfigured: input.outcomeConfigured,
    classifierVersion,
    evidenceId,
    evidenceSha256,
    coverageStatus,
    inserted: res.inserted,
    replayedNoop: res.replayedNoop,
  };
}

export interface PaidAdSpendRecordInput {
  campaignId: string;
  billingDate: string;
  amountText: string;
  currency: string;
  grossOrNet: "gross" | "net";
  refundText?: string | null;
  creditText?: string | null;
  taxText?: string | null;
  sourceRevision?: number;
}

export interface PaidAdSpendIngestInput {
  tenantId: string;
  resourceId: string;
  adPlatform: string;
  adAccountId: string;
  accountTz: string;
  windowStart: string;
  windowEnd: string;
  collectionRequestBudget: number;
  providerTotalAmountText?: string | null;
  records: PaidAdSpendRecordInput[];
  adapterVersion?: string;
}

export interface PaidAdSpendIngestResult {
  adPlatform: string;
  adAccountId: string;
  evidenceId: string;
  evidenceSha256: string;
  recordCount: number;
  reconciliationStatus: "matched" | "mismatch" | "unknown";
  inserted: number;
  replayedNoop: number;
}

function validateMoneyText(val: string | null | undefined, field: string, required: boolean): string | null {
  if (val === null || val === undefined || val === "") {
    if (required) throw new ValidationError(`Field '${field}' must be a valid decimal money string`);
    return null;
  }
  const trimmed = String(val).trim();
  if (!DECIMAL_MONEY_RE.test(trimmed)) {
    throw new ValidationError(`Field '${field}' must match exact decimal format (got '${trimmed}')`);
  }
  return trimmed;
}

function toMicros(decimalStr: string): bigint {
  const neg = decimalStr.startsWith("-");
  const clean = neg ? decimalStr.slice(1) : decimalStr;
  const [whole, frac = ""] = clean.split(".");
  const padded = (frac + "000000").slice(0, 6);
  const micros = BigInt(whole) * 1_000_000n + BigInt(padded);
  return neg ? -micros : micros;
}

export async function ingestPaidAdSpendBatch(
  service: MeasurementService,
  input: PaidAdSpendIngestInput,
  now = Date.now()
): Promise<PaidAdSpendIngestResult> {
  if (!input.tenantId?.trim()) throw new ValidationError("Field 'tenantId' must be a non-empty string");
  if (!input.resourceId?.trim()) throw new ValidationError("Field 'resourceId' must be a non-empty string");
  if (!input.adPlatform?.trim()) throw new ValidationError("Field 'adPlatform' must be a non-empty string");
  if (!input.adAccountId?.trim()) throw new ValidationError("Field 'adAccountId' must be a non-empty string");
  if (!input.accountTz?.trim()) throw new ValidationError("Field 'accountTz' must be a non-empty string");
  if (!Number.isInteger(input.collectionRequestBudget) || input.collectionRequestBudget <= 0) {
    throw new ValidationError("Field 'collectionRequestBudget' must be a positive integer (separate from media spend)");
  }
  if (!Array.isArray(input.records) || input.records.length === 0) {
    throw new ValidationError("Field 'records' must contain at least one read-only spend record");
  }

  assertNoPiiPayload(input.records, "records");

  const metricId = `ad_spend_${input.adPlatform.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;
  await service.defineMetric(
    {
      tenantId: input.tenantId.trim(),
      metricId,
      version: "1.0",
      family: "spend",
      unit: "currency_decimal",
      valueType: "decimal_string",
      grain: "day",
      windowTz: input.accountTz.trim(),
      dimensionsSchema: {
        ad_platform: { type: "string", required: true },
        ad_account_id: { type: "string", required: true },
        campaign_id: { type: "string", required: true },
      },
      exclusionsRule: "read-only spend ledger; exact decimal strings, never float; collection request budget tracked separately",
      aggregationRule: "exact_decimal_sum",
      comparabilityKey: `spend:${metricId}:v1`,
    },
    now
  );

  const nowIso = new Date(now).toISOString();
  const source = `ad_spend:${input.adPlatform.trim().toLowerCase()}`;
  const canonicalEvidence = JSON.stringify({
    adPlatform: input.adPlatform.trim(),
    adAccountId: input.adAccountId.trim(),
    accountTz: input.accountTz.trim(),
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    records: input.records,
  });
  const evidenceSha256 = await sha256Hex(canonicalEvidence);
  const evidenceId = `ev_spend_${evidenceSha256.slice(0, 22)}`;

  let sumMicros = 0n;
  const observations: ObservationInput[] = [];
  for (const r of input.records) {
    if (!r.campaignId?.trim()) throw new ValidationError("Each spend record requires 'campaignId'");
    if (!r.billingDate?.trim()) throw new ValidationError("Each spend record requires 'billingDate'");
    const currency = (r.currency || "").trim().toUpperCase();
    if (!CURRENCY_RE.test(currency)) {
      throw new ValidationError(`Invalid ISO-4217 currency '${r.currency}'`);
    }
    if (r.grossOrNet !== "gross" && r.grossOrNet !== "net") {
      throw new ValidationError("Field 'grossOrNet' must be 'gross' or 'net'");
    }
    const amountText = validateMoneyText(r.amountText, "amountText", true)!;
    const refundText = validateMoneyText(r.refundText, "refundText", false);
    const creditText = validateMoneyText(r.creditText, "creditText", false);
    const taxText = validateMoneyText(r.taxText, "taxText", false);
    sumMicros += toMicros(amountText);

    const rev = typeof r.sourceRevision === "number" && Number.isInteger(r.sourceRevision) && r.sourceRevision >= 1 ? r.sourceRevision : 1;
    const idem = await sha256Hex(
      `m5s:${input.tenantId}:${input.resourceId}:${source}:${r.campaignId}:${r.billingDate}:${currency}:${r.grossOrNet}:${rev}:${evidenceSha256}`
    );
    observations.push({
      metricId,
      definitionVersion: "1.0",
      windowStart: r.billingDate.trim(),
      windowEnd: r.billingDate.trim(),
      windowTz: input.accountTz.trim(),
      grain: "day",
      dimensions: {
        ad_platform: input.adPlatform.trim(),
        ad_account_id: input.adAccountId.trim(),
        campaign_id: r.campaignId.trim(),
      },
      valueText: amountText,
      currency,
      billingDate: r.billingDate.trim(),
      grossOrNet: r.grossOrNet,
      refundText,
      creditText,
      taxText,
      collectionRequestBudget: input.collectionRequestBudget,
      interpretationVersion: "ad-spend:v1",
      sourceRevision: rev,
      sourceAsOf: `${r.billingDate.trim()}T23:59:59Z`,
      idempotencyKey: `m5s_${idem.slice(0, 32)}`,
    });
  }

  let reconciliationStatus: "matched" | "mismatch" | "unknown" = "unknown";
  let discrepancyText: string | null = null;
  const providerTotal = validateMoneyText(input.providerTotalAmountText, "providerTotalAmountText", false);
  if (providerTotal !== null) {
    const diff = sumMicros - toMicros(providerTotal);
    reconciliationStatus = diff === 0n ? "matched" : "mismatch";
    discrepancyText = `${diff} micros`;
  }

  const runKey = `m5s_run_${(await sha256Hex(`${input.tenantId}:${input.resourceId}:${source}:${input.adAccountId}:${input.windowStart}:${input.windowEnd}`)).slice(0, 22)}`;
  const group: AtomicIngestGroupInput = {
    resourceId: input.resourceId.trim(),
    source,
    runId: `run_${runKey}`,
    runIdempotencyKey: runKey,
    sourceResourceId: input.adAccountId.trim(),
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    runStatus: "succeeded",
    evidence: {
      evidenceId,
      uriPointer: `evidence://ad-spend/${input.tenantId.trim()}/${evidenceId}.json`,
      sha256: evidenceSha256,
      byteSize: new TextEncoder().encode(canonicalEvidence).byteLength,
      mediaType: "application/json",
      privacyClass: "restricted",
      retentionClass: "2555d",
      collectedAt: nowIso,
      sourceAsOf: nowIso,
      adapterName: `ad-spend-${input.adPlatform.trim().toLowerCase()}`,
      adapterVersion: input.adapterVersion || "1.0.0",
    },
    observations,
    coverage: {
      status: "successful",
      sourceTotalText: providerTotal,
      interpretedTotalText: `${sumMicros} micros`,
      discrepancyText,
      reconciliationStatus,
      freshnessAt: nowIso,
    },
  };

  const res = await service.ingestAtomicBatch({ tenantId: input.tenantId.trim(), groups: [group] }, now);
  return {
    adPlatform: input.adPlatform.trim(),
    adAccountId: input.adAccountId.trim(),
    evidenceId,
    evidenceSha256,
    recordCount: input.records.length,
    reconciliationStatus,
    inserted: res.inserted,
    replayedNoop: res.replayedNoop,
  };
}
