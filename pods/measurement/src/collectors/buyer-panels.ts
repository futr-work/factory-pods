import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { MeasurementService, ValidationError } from "../service.js";
import type { AtomicIngestGroupInput, CoverageStatus, ObservationInput } from "../types.js";

export type BuyerSurfaceKind = "consumer_interface" | "api_model_sample";
export type BuyerSampleStatus = "completed" | "failed" | "blocked";

export interface BuyerQuestionItem {
  questionId: string;
  prompt: string;
  intent: string;
}

export interface BuyerPanelDefinition {
  panelId: string;
  panelVersion: string;
  locale: string;
  language: string;
  device: "desktop" | "mobile" | "api";
  activeFrom: string;
  activeTo?: string | null;
  brandNames: string[];
  ownedDomains: string[];
  questions: BuyerQuestionItem[];
}

export interface BuyerAnswerSample {
  questionId: string;
  status: BuyerSampleStatus;
  capturedAt: string;
  answerText?: string | null;
  citedUrls?: string[];
  consultedUrls?: string[];
  selectedBrands?: string[];
  sessionState?: "logged_out" | "authorized_session" | "api_stateless";
  reason?: string | null;
}

export interface BuyerPanelIngestInput {
  tenantId: string;
  resourceId: string;
  panel: BuyerPanelDefinition;
  surfaceKind: BuyerSurfaceKind;
  surfaceName: string;
  surfaceVersion: string;
  windowStart: string;
  windowEnd: string;
  windowTz?: string;
  samples: BuyerAnswerSample[];
  collectionRequestBudget?: number | null;
  adapterVersion?: string;
}

export interface BuyerAnswerClassification {
  mentioned: boolean;
  selected: boolean;
  ownedCitations: string[];
  thirdPartyCitations: string[];
  consultedSources: string[];
}

export interface BuyerPanelIngestResult {
  surfaceKind: BuyerSurfaceKind;
  surfaceName: string;
  panelId: string;
  panelVersion: string;
  evidenceId: string;
  evidenceSha256: string;
  counts: {
    planned: number;
    attempted: number;
    completed: number;
    failed: number;
    blocked: number;
  };
  rates: {
    mentionRate: number | null;
    selectionRate: number | null;
    ownedCitationRate: number | null;
    thirdPartyCitationRate: number | null;
  };
  coverageStatus: CoverageStatus;
  inserted: number;
  replayedNoop: number;
}

function normalizeHost(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function isOwnedDomainUrl(rawUrl: string, ownedDomains: string[]): boolean {
  const host = normalizeHost(rawUrl);
  if (!host) return false;
  return ownedDomains.some((d) => {
    const clean = d.trim().toLowerCase().replace(/^www\./, "");
    return clean.length > 0 && (host === clean || host.endsWith(`.${clean}`));
  });
}

export function classifyBuyerAnswer(params: {
  answerText: string;
  citedUrls: string[];
  consultedUrls?: string[];
  selectedBrands?: string[];
  brandNames: string[];
  ownedDomains: string[];
}): BuyerAnswerClassification {
  const lowerAnswer = params.answerText.toLowerCase();
  const cleanBrands = params.brandNames.map((b) => b.trim().toLowerCase()).filter(Boolean);

  const mentioned = cleanBrands.some((b) => lowerAnswer.includes(b));
  const selected = Array.isArray(params.selectedBrands)
    ? params.selectedBrands.some((sb) => cleanBrands.includes(sb.trim().toLowerCase()))
    : false;

  const uniqueCited = Array.from(new Set(params.citedUrls.map((u) => u.trim()).filter(Boolean)));
  const ownedCitations: string[] = [];
  const thirdPartyCitations: string[] = [];
  for (const url of uniqueCited) {
    if (isOwnedDomainUrl(url, params.ownedDomains)) {
      ownedCitations.push(url);
    } else if (normalizeHost(url)) {
      thirdPartyCitations.push(url);
    }
  }
  const consultedSources = Array.from(
    new Set((params.consultedUrls || []).map((u) => u.trim()).filter((u) => normalizeHost(u) !== null))
  );

  return {
    mentioned,
    selected,
    ownedCitations,
    thirdPartyCitations,
    consultedSources,
  };
}

function metricPrefixForSurface(surfaceKind: BuyerSurfaceKind): string {
  return surfaceKind === "consumer_interface" ? "buyer_panel_consumer" : "buyer_panel_api";
}

export async function ensureBuyerPanelDefinitions(
  service: MeasurementService,
  tenantId: string,
  surfaceKind: BuyerSurfaceKind,
  now = Date.now()
): Promise<void> {
  const prefix = metricPrefixForSurface(surfaceKind);
  const windowTz = "UTC";
  const dimsSchema = {
    panel_id: { type: "string" as const, required: true },
    panel_version: { type: "string" as const, required: true },
    surface_kind: { type: "string" as const, required: true, enum: [surfaceKind] },
    surface_name: { type: "string" as const, required: true },
    locale: { type: "string" as const, required: true },
    language: { type: "string" as const, required: true },
    device: { type: "string" as const, required: true },
  };
  const metrics = [
    {
      metricId: `${prefix}_mention_rate`,
      numeratorRule: "completed answers mentioning brand",
      denominatorRule: "eligible completed answers (excludes failed and blocked)",
    },
    {
      metricId: `${prefix}_selection_rate`,
      numeratorRule: "completed answers recommending/selecting brand",
      denominatorRule: "eligible completed answers (excludes failed and blocked)",
    },
    {
      metricId: `${prefix}_owned_citation_rate`,
      numeratorRule: "completed answers citing an owned domain URL",
      denominatorRule: "eligible completed answers (excludes failed and blocked)",
    },
    {
      metricId: `${prefix}_third_party_citation_rate`,
      numeratorRule: "completed answers citing a third-party URL",
      denominatorRule: "eligible completed answers (excludes failed and blocked)",
    },
  ];
  for (const m of metrics) {
    await service.defineMetric(
      {
        tenantId,
        metricId: m.metricId,
        version: "1.0",
        family: "seo",
        unit: "ratio",
        valueType: "gauge",
        grain: "period",
        windowTz,
        dimensionsSchema: dimsSchema,
        numeratorRule: m.numeratorRule,
        denominatorRule: m.denominatorRule,
        exclusionsRule: "failed and blocked samples excluded from denominator and tracked in coverage",
        aggregationRule: "last",
        comparabilityKey: `${prefix}:v1:${surfaceKind}`,
      },
      now
    );
  }
}

export async function ingestBuyerPanelRun(
  service: MeasurementService,
  input: BuyerPanelIngestInput,
  now = Date.now()
): Promise<BuyerPanelIngestResult> {
  if (!input.tenantId?.trim()) throw new ValidationError("Field 'tenantId' must be a non-empty string");
  if (!input.resourceId?.trim()) throw new ValidationError("Field 'resourceId' must be a non-empty string");
  if (input.surfaceKind !== "consumer_interface" && input.surfaceKind !== "api_model_sample") {
    throw new ValidationError("Field 'surfaceKind' must be 'consumer_interface' or 'api_model_sample'");
  }
  if (!input.surfaceName?.trim()) throw new ValidationError("Field 'surfaceName' must be a non-empty string");
  if (!input.surfaceVersion?.trim()) throw new ValidationError("Field 'surfaceVersion' must be a non-empty string");
  if (!input.panel?.panelId?.trim() || !input.panel?.panelVersion?.trim()) {
    throw new ValidationError("Field 'panel.panelId' and 'panel.panelVersion' are required");
  }
  if (!Array.isArray(input.panel.questions) || input.panel.questions.length === 0) {
    throw new ValidationError("Field 'panel.questions' must contain at least one question");
  }
  if (!Array.isArray(input.samples)) {
    throw new ValidationError("Field 'samples' must be an array");
  }

  const questionIds = new Set(input.panel.questions.map((q) => q.questionId.trim()).filter(Boolean));
  if (questionIds.size !== input.panel.questions.length) {
    throw new ValidationError("Panel questions must have unique non-empty questionId values");
  }

  const planned = input.panel.questions.length;
  let completed = 0;
  let failed = 0;
  let blocked = 0;
  let mentions = 0;
  let selections = 0;
  let ownedCited = 0;
  let thirdPartyCited = 0;

  const seenQuestions = new Set<string>();
  const sampleClassifications: Array<Record<string, unknown>> = [];

  for (const s of input.samples) {
    const qid = s.questionId?.trim();
    if (!qid || !questionIds.has(qid)) {
      throw new ValidationError(`Sample references unknown questionId '${s.questionId}'`);
    }
    if (seenQuestions.has(qid)) {
      throw new ValidationError(`Duplicate sample for questionId '${qid}'`);
    }
    seenQuestions.add(qid);

    if (s.status === "blocked") {
      blocked += 1;
      sampleClassifications.push({ questionId: qid, status: "blocked", reason: s.reason || "surface_blocked" });
    } else if (s.status === "failed") {
      failed += 1;
      sampleClassifications.push({ questionId: qid, status: "failed", reason: s.reason || "capture_failed" });
    } else if (s.status === "completed") {
      completed += 1;
      const cls = classifyBuyerAnswer({
        answerText: typeof s.answerText === "string" ? s.answerText : "",
        citedUrls: Array.isArray(s.citedUrls) ? s.citedUrls : [],
        consultedUrls: Array.isArray(s.consultedUrls) ? s.consultedUrls : [],
        selectedBrands: Array.isArray(s.selectedBrands) ? s.selectedBrands : [],
        brandNames: input.panel.brandNames || [],
        ownedDomains: input.panel.ownedDomains || [],
      });
      if (cls.mentioned) mentions += 1;
      if (cls.selected) selections += 1;
      if (cls.ownedCitations.length > 0) ownedCited += 1;
      if (cls.thirdPartyCitations.length > 0) thirdPartyCited += 1;
      sampleClassifications.push({
        questionId: qid,
        status: "completed",
        capturedAt: s.capturedAt,
        sessionState: s.sessionState || (input.surfaceKind === "api_model_sample" ? "api_stateless" : "logged_out"),
        ...cls,
      });
    } else {
      throw new ValidationError(`Invalid sample status '${s.status}'`);
    }
  }

  const attempted = seenQuestions.size;
  const unattempted = planned - attempted;
  let coverageStatus: CoverageStatus;
  if (completed === 0 && blocked > 0 && failed === 0) {
    coverageStatus = "blocked";
  } else if (completed === 0) {
    coverageStatus = failed > 0 ? "failed" : "not-collected";
  } else if (completed < planned) {
    coverageStatus = "partial";
  } else {
    coverageStatus = "successful";
  }

  await ensureBuyerPanelDefinitions(service, input.tenantId.trim(), input.surfaceKind, now);

  const canonicalEvidence = JSON.stringify({
    panelId: input.panel.panelId.trim(),
    panelVersion: input.panel.panelVersion.trim(),
    surfaceKind: input.surfaceKind,
    surfaceName: input.surfaceName.trim(),
    surfaceVersion: input.surfaceVersion.trim(),
    locale: input.panel.locale.trim(),
    language: input.panel.language.trim(),
    device: input.panel.device,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    counts: { planned, attempted, completed, failed, blocked, unattempted },
    classifications: sampleClassifications,
  });
  const evidenceSha256 = await sha256Hex(canonicalEvidence);
  const evidenceId = `ev_panel_${evidenceSha256.slice(0, 24)}`;
  const source = `${input.surfaceKind}:${input.surfaceName.trim()}`;
  const prefix = metricPrefixForSurface(input.surfaceKind);
  const windowTz = input.windowTz?.trim() || "UTC";
  const nowIso = new Date(now).toISOString();
  const capturedTimestamps = input.samples
    .map((s) => (typeof s.capturedAt === "string" ? s.capturedAt.trim() : ""))
    .filter(Boolean)
    .sort();
  const deterministicAsOf = capturedTimestamps.length > 0 ? capturedTimestamps[capturedTimestamps.length - 1] : `${input.windowEnd}T23:59:59Z`;

  const dimensions = {
    panel_id: input.panel.panelId.trim(),
    panel_version: input.panel.panelVersion.trim(),
    surface_kind: input.surfaceKind,
    surface_name: input.surfaceName.trim(),
    locale: input.panel.locale.trim(),
    language: input.panel.language.trim(),
    device: input.panel.device,
  };
  const exclusions = {
    planned,
    attempted,
    completed,
    failed,
    blocked,
    unattempted,
    surfaceVersion: input.surfaceVersion.trim(),
  };

  const observations: ObservationInput[] = [];
  if (completed > 0) {
    const pairs: Array<[string, number]> = [
      [`${prefix}_mention_rate`, mentions],
      [`${prefix}_selection_rate`, selections],
      [`${prefix}_owned_citation_rate`, ownedCited],
      [`${prefix}_third_party_citation_rate`, thirdPartyCited],
    ];
    for (const [metricId, num] of pairs) {
      const rate = Number((num / completed).toFixed(6));
      const idem = await sha256Hex(
        `m3:${input.tenantId}:${input.resourceId}:${source}:${metricId}:${input.panel.panelId}:${input.panel.panelVersion}:${input.windowStart}:${input.windowEnd}:${evidenceSha256}`
      );
      observations.push({
        metricId,
        definitionVersion: "1.0",
        windowStart: input.windowStart,
        windowEnd: input.windowEnd,
        windowTz,
        grain: "period",
        dimensions,
        valueNum: rate,
        numerator: num,
        denominator: completed,
        exclusions,
        collectionRequestBudget: input.collectionRequestBudget ?? null,
        sampleTime: deterministicAsOf,
        gaugeReducer: "last",
        interpretationVersion: `panel-cls:v1`,
        sourceRevision: 1,
        sourceAsOf: deterministicAsOf,
        idempotencyKey: `m3_${idem.slice(0, 32)}`,
      });
    }
  }

  const runIdempotencyKey = `m3_run_${(
    await sha256Hex(`${input.tenantId}:${input.resourceId}:${source}:${input.panel.panelId}:${input.panel.panelVersion}:${input.windowStart}:${input.windowEnd}`)
  ).slice(0, 24)}`;

  const group: AtomicIngestGroupInput = {
    resourceId: input.resourceId.trim(),
    source,
    runId: `run_${runIdempotencyKey}`,
    runIdempotencyKey,
    sourceResourceId: `${input.panel.panelId.trim()}@${input.panel.panelVersion.trim()}`,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    runStatus: coverageStatus === "blocked" ? "blocked" : coverageStatus === "failed" ? "failed" : coverageStatus === "partial" ? "partial" : "succeeded",
    evidence: {
      evidenceId,
      uriPointer: `evidence://buyer-panel/${input.tenantId.trim()}/${evidenceId}.json`,
      sha256: evidenceSha256,
      byteSize: new TextEncoder().encode(canonicalEvidence).byteLength,
      mediaType: "application/json",
      privacyClass: "internal",
      retentionClass: "365d",
      collectedAt: nowIso,
      sourceAsOf: nowIso,
      adapterName: `buyer-panel-${input.surfaceKind}`,
      adapterVersion: input.adapterVersion || "1.0.0",
    },
    observations,
    coverage: {
      status: coverageStatus,
      sourceTotalText: String(planned),
      interpretedTotalText: String(completed),
      discrepancyText: completed === planned ? "0" : String(planned - completed),
      reconciliationStatus: completed === planned ? "matched" : completed > 0 ? "partial" : "unknown",
      freshnessAt: nowIso,
    },
  };

  const res = await service.ingestAtomicBatch({ tenantId: input.tenantId.trim(), groups: [group] }, now);
  return {
    surfaceKind: input.surfaceKind,
    surfaceName: input.surfaceName.trim(),
    panelId: input.panel.panelId.trim(),
    panelVersion: input.panel.panelVersion.trim(),
    evidenceId,
    evidenceSha256,
    counts: { planned, attempted, completed, failed, blocked },
    rates: {
      mentionRate: completed > 0 ? Number((mentions / completed).toFixed(6)) : null,
      selectionRate: completed > 0 ? Number((selections / completed).toFixed(6)) : null,
      ownedCitationRate: completed > 0 ? Number((ownedCited / completed).toFixed(6)) : null,
      thirdPartyCitationRate: completed > 0 ? Number((thirdPartyCited / completed).toFixed(6)) : null,
    },
    coverageStatus,
    inserted: res.inserted,
    replayedNoop: res.replayedNoop,
  };
}

export function compareBuyerPanelPeriods(
  prior: Pick<BuyerPanelIngestResult, "surfaceKind" | "surfaceName" | "panelId" | "panelVersion" | "rates" | "counts">,
  current: Pick<BuyerPanelIngestResult, "surfaceKind" | "surfaceName" | "panelId" | "panelVersion" | "rates" | "counts">
): {
  comparable: true;
  surfaceKind: BuyerSurfaceKind;
  deltaMentionRate: number | null;
  deltaSelectionRate: number | null;
  deltaOwnedCitationRate: number | null;
  deltaThirdPartyCitationRate: number | null;
} {
  if (prior.surfaceKind !== current.surfaceKind) {
    throw new ValidationError(
      `Cannot compare incompatible buyer-panel surface kinds ('${prior.surfaceKind}' vs '${current.surfaceKind}')`
    );
  }
  if (prior.surfaceName !== current.surfaceName || prior.panelId !== current.panelId || prior.panelVersion !== current.panelVersion) {
    throw new ValidationError("Buyer-panel trend comparison requires matching surfaceName, panelId, and panelVersion");
  }
  if (prior.counts.completed === 0 || current.counts.completed === 0) {
    throw new ValidationError("Two comparable completed periods are required before computing a buyer-panel trend");
  }
  const diff = (a: number | null, b: number | null) =>
    a === null || b === null ? null : Number((b - a).toFixed(6));
  return {
    comparable: true,
    surfaceKind: current.surfaceKind,
    deltaMentionRate: diff(prior.rates.mentionRate, current.rates.mentionRate),
    deltaSelectionRate: diff(prior.rates.selectionRate, current.rates.selectionRate),
    deltaOwnedCitationRate: diff(prior.rates.ownedCitationRate, current.rates.ownedCitationRate),
    deltaThirdPartyCitationRate: diff(prior.rates.thirdPartyCitationRate, current.rates.thirdPartyCitationRate),
  };
}
