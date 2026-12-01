import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { MeasurementService, ValidationError } from "../service.js";
import type { AtomicIngestGroupInput, CoverageStatus, ObservationInput } from "../types.js";
import { isOwnedDomainUrl } from "./buyer-panels.js";

export interface SerpBudgetPolicy {
  providerApproved: boolean;
  plannedRequests: number;
  maxRequests: number;
  costPerRequestUsd?: number | null;
  maxSpendUsd?: number | null;
}

export type SerpBudgetDecision =
  | { ok: true; estimatedSpendUsd: number }
  | { ok: false; errorClass: "provider_unapproved" | "budget_unconfirmed" | "request_cap_exceeded" | "spend_cap_exceeded"; reason: string };

export function assertSerpBudgetAuthorized(policy: SerpBudgetPolicy): SerpBudgetDecision {
  if (!policy || policy.providerApproved !== true) {
    return { ok: false, errorClass: "provider_unapproved", reason: "SERP/AIO provider is not explicitly operator-approved" };
  }
  if (!Number.isInteger(policy.plannedRequests) || policy.plannedRequests < 0 || !Number.isInteger(policy.maxRequests) || policy.maxRequests <= 0) {
    return { ok: false, errorClass: "budget_unconfirmed", reason: "Request budget limits must be positive integers" };
  }
  if (policy.plannedRequests > policy.maxRequests) {
    return { ok: false, errorClass: "request_cap_exceeded", reason: `Planned requests (${policy.plannedRequests}) exceed maxRequests (${policy.maxRequests})` };
  }
  if (typeof policy.costPerRequestUsd !== "number" || !Number.isFinite(policy.costPerRequestUsd) || policy.costPerRequestUsd < 0) {
    return { ok: false, errorClass: "budget_unconfirmed", reason: "costPerRequestUsd is unknown or invalid; stop before billable request" };
  }
  if (typeof policy.maxSpendUsd !== "number" || !Number.isFinite(policy.maxSpendUsd) || policy.maxSpendUsd < 0) {
    return { ok: false, errorClass: "budget_unconfirmed", reason: "maxSpendUsd ceiling is unknown or invalid; stop before billable request" };
  }
  const estimatedSpendUsd = Number((policy.plannedRequests * policy.costPerRequestUsd).toFixed(6));
  if (estimatedSpendUsd > policy.maxSpendUsd) {
    return {
      ok: false,
      errorClass: "spend_cap_exceeded",
      reason: `Estimated spend ($${estimatedSpendUsd}) exceeds maxSpendUsd ($${policy.maxSpendUsd})`,
    };
  }
  return { ok: true, estimatedSpendUsd };
}

export interface SerpOrganicResult {
  rank: number;
  url: string;
}

export interface SerpQueryCapture {
  queryId: string;
  query: string;
  status: "completed" | "failed" | "blocked";
  capturedAt: string;
  organicResults?: SerpOrganicResult[];
  aioPresent?: boolean;
  aioCitedUrls?: string[];
  aioMentioned?: boolean;
  aiModePresent?: boolean;
  aiModeCitedUrls?: string[];
  aiModeMentioned?: boolean;
  reason?: string | null;
}

export interface SerpAioIngestInput {
  tenantId: string;
  resourceId: string;
  panelId: string;
  panelVersion: string;
  provider: string;
  locale: string;
  language: string;
  device: "desktop" | "mobile";
  ownedDomains: string[];
  windowStart: string;
  windowEnd: string;
  windowTz?: string;
  budgetPolicy: SerpBudgetPolicy;
  captures: SerpQueryCapture[];
  adapterVersion?: string;
}

export interface SerpAioIngestResult {
  blocked: boolean;
  blockReason: string | null;
  provider: string;
  panelId: string;
  panelVersion: string;
  evidenceId: string;
  evidenceSha256: string;
  denominators: {
    plannedQueries: number;
    eligibleOrganic: number;
    eligibleAioSurfaces: number;
    aioPresentCount: number;
    aiModePresentCount: number;
  };
  metrics: {
    organicTop10Rate: number | null;
    aioPresenceRate: number | null;
    aioOwnedCitationRate: number | null;
    aiModePresenceRate: number | null;
    aiModeOwnedCitationRate: number | null;
  };
  coverageStatus: CoverageStatus;
  inserted: number;
  replayedNoop: number;
}

export async function ensureSerpAioDefinitions(
  service: MeasurementService,
  tenantId: string,
  now = Date.now()
): Promise<void> {
  const dims = {
    panel_id: { type: "string" as const, required: true },
    panel_version: { type: "string" as const, required: true },
    provider: { type: "string" as const, required: true },
    locale: { type: "string" as const, required: true },
    language: { type: "string" as const, required: true },
    device: { type: "string" as const, required: true },
  };
  const defs = [
    {
      metricId: "serp_organic_top10_rate",
      numeratorRule: "eligible organic queries with owned domain ranked 1..10",
      denominatorRule: "eligible completed organic SERP queries",
      comparabilityKey: "serp_organic:v1",
    },
    {
      metricId: "serp_aio_presence_rate",
      numeratorRule: "completed SERP captures where Google AI Overview rendered",
      denominatorRule: "eligible completed rendered SERP captures",
      comparabilityKey: "serp_aio_presence:v1",
    },
    {
      metricId: "serp_aio_owned_citation_rate",
      numeratorRule: "AIO captures citing an owned domain URL",
      denominatorRule: "captures where Google AI Overview was present (separate from organic denominator)",
      comparabilityKey: "serp_aio_citation:v1",
    },
    {
      metricId: "serp_ai_mode_presence_rate",
      numeratorRule: "completed captures where Google AI Mode rendered",
      denominatorRule: "eligible completed rendered SERP captures",
      comparabilityKey: "serp_ai_mode_presence:v1",
    },
    {
      metricId: "serp_ai_mode_owned_citation_rate",
      numeratorRule: "AI Mode captures citing an owned domain URL",
      denominatorRule: "captures where Google AI Mode was present (separate from AIO & organic)",
      comparabilityKey: "serp_ai_mode_citation:v1",
    },
  ];
  for (const d of defs) {
    await service.defineMetric(
      {
        tenantId,
        metricId: d.metricId,
        version: "1.0",
        family: "seo",
        unit: "ratio",
        valueType: "gauge",
        grain: "period",
        windowTz: "UTC",
        dimensionsSchema: dims,
        numeratorRule: d.numeratorRule,
        denominatorRule: d.denominatorRule,
        exclusionsRule: "failed/blocked queries excluded; organic, AIO, and AI Mode denominators never shared implicitly",
        aggregationRule: "last",
        comparabilityKey: d.comparabilityKey,
      },
      now
    );
  }
}

export async function ingestSerpAioCapture(
  service: MeasurementService,
  input: SerpAioIngestInput,
  now = Date.now()
): Promise<SerpAioIngestResult> {
  if (!input.tenantId?.trim()) throw new ValidationError("Field 'tenantId' must be a non-empty string");
  if (!input.resourceId?.trim()) throw new ValidationError("Field 'resourceId' must be a non-empty string");
  if (!input.panelId?.trim() || !input.panelVersion?.trim()) {
    throw new ValidationError("Field 'panelId' and 'panelVersion' are required");
  }
  if (!input.provider?.trim()) throw new ValidationError("Field 'provider' must be a non-empty string");
  if (!Array.isArray(input.captures) || input.captures.length === 0) {
    throw new ValidationError("Field 'captures' must contain at least one query capture");
  }

  await ensureSerpAioDefinitions(service, input.tenantId.trim(), now);
  const nowIso = new Date(now).toISOString();
  const source = `serp_aio:${input.provider.trim()}`;
  const windowTz = input.windowTz?.trim() || "UTC";

  const budgetCheck = assertSerpBudgetAuthorized(input.budgetPolicy);
  if (!budgetCheck.ok) {
    const canonicalBlocked = JSON.stringify({
      panelId: input.panelId.trim(),
      panelVersion: input.panelVersion.trim(),
      provider: input.provider.trim(),
      blocked: true,
      errorClass: budgetCheck.errorClass,
      reason: budgetCheck.reason,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
    });
    const evidenceSha256 = await sha256Hex(canonicalBlocked);
    const evidenceId = `ev_serp_blk_${evidenceSha256.slice(0, 20)}`;
    const runKey = `m4_blk_${(await sha256Hex(`${input.tenantId}:${input.resourceId}:${source}:${input.panelId}:${input.panelVersion}:${input.windowStart}:${input.windowEnd}`)).slice(0, 20)}`;
    await service.ingestAtomicBatch(
      {
        tenantId: input.tenantId.trim(),
        groups: [
          {
            resourceId: input.resourceId.trim(),
            source,
            runId: `run_${runKey}`,
            runIdempotencyKey: runKey,
            sourceResourceId: `${input.panelId.trim()}@${input.panelVersion.trim()}`,
            windowStart: input.windowStart,
            windowEnd: input.windowEnd,
            runStatus: "blocked",
            evidence: {
              evidenceId,
              uriPointer: `evidence://serp-aio/${input.tenantId.trim()}/${evidenceId}.json`,
              sha256: evidenceSha256,
              byteSize: new TextEncoder().encode(canonicalBlocked).byteLength,
              mediaType: "application/json",
              privacyClass: "internal",
              retentionClass: "365d",
              collectedAt: nowIso,
              sourceAsOf: nowIso,
              adapterName: `serp-aio-${input.provider.trim()}`,
              adapterVersion: input.adapterVersion || "1.0.0",
            },
            observations: [],
            coverage: {
              status: "blocked",
              sourceTotalText: String(input.captures.length),
              interpretedTotalText: "0",
              discrepancyText: budgetCheck.errorClass,
              reconciliationStatus: "unknown",
              freshnessAt: nowIso,
            },
          },
        ],
      },
      now
    );

    return {
      blocked: true,
      blockReason: budgetCheck.reason,
      provider: input.provider.trim(),
      panelId: input.panelId.trim(),
      panelVersion: input.panelVersion.trim(),
      evidenceId,
      evidenceSha256,
      denominators: {
        plannedQueries: input.captures.length,
        eligibleOrganic: 0,
        eligibleAioSurfaces: 0,
        aioPresentCount: 0,
        aiModePresentCount: 0,
      },
      metrics: {
        organicTop10Rate: null,
        aioPresenceRate: null,
        aioOwnedCitationRate: null,
        aiModePresenceRate: null,
        aiModeOwnedCitationRate: null,
      },
      coverageStatus: "blocked",
      inserted: 0,
      replayedNoop: 0,
    };
  }

  let eligibleOrganic = 0;
  let organicTop10 = 0;
  let eligibleAioSurfaces = 0;
  let aioPresentCount = 0;
  let aioOwnedCited = 0;
  let aiModePresentCount = 0;
  let aiModeOwnedCited = 0;
  let failedCount = 0;
  let blockedCount = 0;

  for (const c of input.captures) {
    if (c.status === "blocked") {
      blockedCount += 1;
      continue;
    }
    if (c.status === "failed") {
      failedCount += 1;
      continue;
    }
    eligibleAioSurfaces += 1;
    if (Array.isArray(c.organicResults)) {
      eligibleOrganic += 1;
      const hitTop10 = c.organicResults.some(
        (r) => typeof r.rank === "number" && r.rank >= 1 && r.rank <= 10 && isOwnedDomainUrl(r.url, input.ownedDomains)
      );
      if (hitTop10) organicTop10 += 1;
    }
    if (c.aioPresent === true) {
      aioPresentCount += 1;
      if ((c.aioCitedUrls || []).some((u) => isOwnedDomainUrl(u, input.ownedDomains))) {
        aioOwnedCited += 1;
      }
    }
    if (c.aiModePresent === true) {
      aiModePresentCount += 1;
      if ((c.aiModeCitedUrls || []).some((u) => isOwnedDomainUrl(u, input.ownedDomains))) {
        aiModeOwnedCited += 1;
      }
    }
  }

  const coverageStatus: CoverageStatus =
    eligibleAioSurfaces === 0
      ? blockedCount > 0 && failedCount === 0
        ? "blocked"
        : "failed"
      : eligibleAioSurfaces < input.captures.length
      ? "partial"
      : "successful";

  const canonicalEvidence = JSON.stringify({
    panelId: input.panelId.trim(),
    panelVersion: input.panelVersion.trim(),
    provider: input.provider.trim(),
    locale: input.locale.trim(),
    language: input.language.trim(),
    device: input.device,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    captures: input.captures,
  });
  const evidenceSha256 = await sha256Hex(canonicalEvidence);
  const evidenceId = `ev_serp_${evidenceSha256.slice(0, 24)}`;

  const dims = {
    panel_id: input.panelId.trim(),
    panel_version: input.panelVersion.trim(),
    provider: input.provider.trim(),
    locale: input.locale.trim(),
    language: input.language.trim(),
    device: input.device,
  };

  const candidates: Array<{ metricId: string; num: number; den: number }> = [];
  if (eligibleOrganic > 0) {
    candidates.push({ metricId: "serp_organic_top10_rate", num: organicTop10, den: eligibleOrganic });
  }
  if (eligibleAioSurfaces > 0) {
    candidates.push({ metricId: "serp_aio_presence_rate", num: aioPresentCount, den: eligibleAioSurfaces });
    candidates.push({ metricId: "serp_ai_mode_presence_rate", num: aiModePresentCount, den: eligibleAioSurfaces });
  }
  if (aioPresentCount > 0) {
    candidates.push({ metricId: "serp_aio_owned_citation_rate", num: aioOwnedCited, den: aioPresentCount });
  }
  if (aiModePresentCount > 0) {
    candidates.push({ metricId: "serp_ai_mode_owned_citation_rate", num: aiModeOwnedCited, den: aiModePresentCount });
  }

  const capturedTimestamps = input.captures
    .map((c) => (typeof c.capturedAt === "string" ? c.capturedAt.trim() : ""))
    .filter(Boolean)
    .sort();
  const deterministicAsOf = capturedTimestamps.length > 0 ? capturedTimestamps[capturedTimestamps.length - 1] : `${input.windowEnd}T23:59:59Z`;

  const observations: ObservationInput[] = [];
  for (const c of candidates) {
    const idem = await sha256Hex(
      `m4:${input.tenantId}:${input.resourceId}:${source}:${c.metricId}:${input.panelId}:${input.panelVersion}:${input.windowStart}:${input.windowEnd}:${evidenceSha256}`
    );
    observations.push({
      metricId: c.metricId,
      definitionVersion: "1.0",
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      windowTz,
      grain: "period",
      dimensions: dims,
      valueNum: Number((c.num / c.den).toFixed(6)),
      numerator: c.num,
      denominator: c.den,
      exclusions: { plannedQueries: input.captures.length, failed: failedCount, blocked: blockedCount },
      collectionRequestBudget: input.budgetPolicy.maxRequests,
      sampleTime: deterministicAsOf,
      gaugeReducer: "last",
      interpretationVersion: "serp-aio:v1",
      sourceRevision: 1,
      sourceAsOf: deterministicAsOf,
      idempotencyKey: `m4_${idem.slice(0, 32)}`,
    });
  }

  const runKey = `m4_run_${(await sha256Hex(`${input.tenantId}:${input.resourceId}:${source}:${input.panelId}:${input.panelVersion}:${input.windowStart}:${input.windowEnd}`)).slice(0, 24)}`;
  const group: AtomicIngestGroupInput = {
    resourceId: input.resourceId.trim(),
    source,
    runId: `run_${runKey}`,
    runIdempotencyKey: runKey,
    sourceResourceId: `${input.panelId.trim()}@${input.panelVersion.trim()}`,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    runStatus: coverageStatus === "blocked" ? "blocked" : coverageStatus === "failed" ? "failed" : coverageStatus === "partial" ? "partial" : "succeeded",
    evidence: {
      evidenceId,
      uriPointer: `evidence://serp-aio/${input.tenantId.trim()}/${evidenceId}.json`,
      sha256: evidenceSha256,
      byteSize: new TextEncoder().encode(canonicalEvidence).byteLength,
      mediaType: "application/json",
      privacyClass: "internal",
      retentionClass: "365d",
      collectedAt: nowIso,
      sourceAsOf: nowIso,
      adapterName: `serp-aio-${input.provider.trim()}`,
      adapterVersion: input.adapterVersion || "1.0.0",
    },
    observations,
    coverage: {
      status: coverageStatus,
      sourceTotalText: String(input.captures.length),
      interpretedTotalText: String(eligibleAioSurfaces),
      discrepancyText: String(input.captures.length - eligibleAioSurfaces),
      reconciliationStatus: eligibleAioSurfaces === input.captures.length ? "matched" : eligibleAioSurfaces > 0 ? "partial" : "unknown",
      freshnessAt: nowIso,
    },
  };

  const res = await service.ingestAtomicBatch({ tenantId: input.tenantId.trim(), groups: [group] }, now);
  return {
    blocked: false,
    blockReason: null,
    provider: input.provider.trim(),
    panelId: input.panelId.trim(),
    panelVersion: input.panelVersion.trim(),
    evidenceId,
    evidenceSha256,
    denominators: {
      plannedQueries: input.captures.length,
      eligibleOrganic,
      eligibleAioSurfaces,
      aioPresentCount,
      aiModePresentCount,
    },
    metrics: {
      organicTop10Rate: eligibleOrganic > 0 ? Number((organicTop10 / eligibleOrganic).toFixed(6)) : null,
      aioPresenceRate: eligibleAioSurfaces > 0 ? Number((aioPresentCount / eligibleAioSurfaces).toFixed(6)) : null,
      aioOwnedCitationRate: aioPresentCount > 0 ? Number((aioOwnedCited / aioPresentCount).toFixed(6)) : null,
      aiModePresenceRate: eligibleAioSurfaces > 0 ? Number((aiModePresentCount / eligibleAioSurfaces).toFixed(6)) : null,
      aiModeOwnedCitationRate: aiModePresentCount > 0 ? Number((aiModeOwnedCited / aiModePresentCount).toFixed(6)) : null,
    },
    coverageStatus,
    inserted: res.inserted,
    replayedNoop: res.replayedNoop,
  };
}
