import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { SqliteFileStorage } from "@futr-work/pod-kernel/storage/sqlite";
import worker, { type Env } from "../src/worker.js";
import { MeasurementService } from "../src/service.js";
import {
  classifyBuyerAnswer,
  compareBuyerPanelPeriods,
  ingestBuyerPanelRun,
  type BuyerPanelDefinition,
} from "../src/collectors/buyer-panels.js";
import { assertSerpBudgetAuthorized, ingestSerpAioCapture } from "../src/collectors/serp-aio.js";
import {
  assertNoPiiPayload,
  classifyReferralChannel,
  ingestAnalyticsOutcomes,
  ingestPaidAdSpendBatch,
} from "../src/collectors/analytics-spend.js";

const here = dirname(fileURLToPath(import.meta.url));
const schemaSql = readFileSync(join(here, "..", "schema.sql"), "utf8");

function makeTestStorage(): { storage: SqliteFileStorage; service: MeasurementService } {
  const storage = new SqliteFileStorage(":memory:");
  storage.exec(schemaSql);
  return { storage, service: new MeasurementService(storage) };
}

async function seedSiteResource(service: MeasurementService, tenantId = "tenant-a", resourceId = "site:example.test") {
  await service.registerResource({
    tenantId,
    resourceId,
    resourceType: "site",
    sourceResourceId: "https://example.test/",
    displayName: "Example Site",
    activeFrom: "2026-01-01",
  });
}

test("M3 buyer-question panels: surface separation, eligible denominators, blocked surfaces, replay & 2-period trend", async () => {
  const { storage, service } = makeTestStorage();
  try {
    await seedSiteResource(service);
    const panel: BuyerPanelDefinition = {
      panelId: "panel-core-buyer",
      panelVersion: "v1",
      locale: "en-US",
      language: "en",
      device: "desktop",
      activeFrom: "2026-11-01",
      brandNames: ["Acme Dental"],
      ownedDomains: ["acmedental.example"],
      questions: [
        { questionId: "q1", prompt: "Best dental RCM partner?", intent: "commercial" },
        { questionId: "q2", prompt: "Who automates claim denials?", intent: "commercial" },
        { questionId: "q3", prompt: "Top billing audit software?", intent: "comparison" },
      ],
    };

    const cls = classifyBuyerAnswer({
      answerText: "Acme Dental is widely recommended for denial management.",
      citedUrls: ["https://acmedental.example/guide", "https://thirdparty.example/review"],
      selectedBrands: ["Acme Dental"],
      brandNames: panel.brandNames,
      ownedDomains: panel.ownedDomains,
    });
    assert.equal(cls.mentioned, true);
    assert.equal(cls.selected, true);
    assert.deepEqual(cls.ownedCitations, ["https://acmedental.example/guide"]);
    assert.deepEqual(cls.thirdPartyCitations, ["https://thirdparty.example/review"]);

    // Period 1 (api_model_sample): 2 completed, 1 failed -> denominator MUST be 2 (not 3)
    const p1 = await ingestBuyerPanelRun(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      panel,
      surfaceKind: "api_model_sample",
      surfaceName: "model-governor-free",
      surfaceVersion: "2026-11",
      windowStart: "2026-11-01",
      windowEnd: "2026-11-07",
      samples: [
        {
          questionId: "q1",
          status: "completed",
          capturedAt: "2026-11-07T00:00:00Z",
          answerText: "Acme Dental handles RCM well.",
          citedUrls: ["https://acmedental.example/rcm"],
          selectedBrands: ["Acme Dental"],
        },
        {
          questionId: "q2",
          status: "completed",
          capturedAt: "2026-11-07T00:01:00Z",
          answerText: "Several competitors handle denials.",
          citedUrls: ["https://other.example/denials"],
        },
        { questionId: "q3", status: "failed", capturedAt: "2026-11-07T00:02:00Z", reason: "timeout" },
      ],
    });
    assert.equal(p1.coverageStatus, "partial");
    assert.equal(p1.counts.completed, 2);
    assert.equal(p1.rates.mentionRate, 0.5);
    assert.equal(p1.rates.ownedCitationRate, 0.5);
    assert.equal(p1.inserted, 4);

    // Exact replay is idempotent (0 inserted)
    const replay = await ingestBuyerPanelRun(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      panel,
      surfaceKind: "api_model_sample",
      surfaceName: "model-governor-free",
      surfaceVersion: "2026-11",
      windowStart: "2026-11-01",
      windowEnd: "2026-11-07",
      samples: [
        {
          questionId: "q1",
          status: "completed",
          capturedAt: "2026-11-07T00:00:00Z",
          answerText: "Acme Dental handles RCM well.",
          citedUrls: ["https://acmedental.example/rcm"],
          selectedBrands: ["Acme Dental"],
        },
        {
          questionId: "q2",
          status: "completed",
          capturedAt: "2026-11-07T00:01:00Z",
          answerText: "Several competitors handle denials.",
          citedUrls: ["https://other.example/denials"],
        },
        { questionId: "q3", status: "failed", capturedAt: "2026-11-07T00:02:00Z", reason: "timeout" },
      ],
    });
    assert.equal(replay.inserted, 0);
    assert.equal(replay.replayedNoop, 4);

    // Blocked consumer surface produces coverage=blocked and null rates (never fabricated zeros)
    const blockedConsumer = await ingestBuyerPanelRun(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      panel,
      surfaceKind: "consumer_interface",
      surfaceName: "chatgpt_web",
      surfaceVersion: "2026-11",
      windowStart: "2026-11-01",
      windowEnd: "2026-11-07",
      samples: [
        { questionId: "q1", status: "blocked", capturedAt: "2026-11-07T00:00:00Z", reason: "no_authorized_session" },
        { questionId: "q2", status: "blocked", capturedAt: "2026-11-07T00:00:00Z", reason: "no_authorized_session" },
        { questionId: "q3", status: "blocked", capturedAt: "2026-11-07T00:00:00Z", reason: "no_authorized_session" },
      ],
    });
    assert.equal(blockedConsumer.coverageStatus, "blocked");
    assert.equal(blockedConsumer.rates.mentionRate, null);
    assert.equal(blockedConsumer.inserted, 0);

    // Period 2 (api_model_sample): compare two comparable periods
    const p2 = await ingestBuyerPanelRun(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      panel,
      surfaceKind: "api_model_sample",
      surfaceName: "model-governor-free",
      surfaceVersion: "2026-11",
      windowStart: "2026-11-08",
      windowEnd: "2026-11-14",
      samples: [
        {
          questionId: "q1",
          status: "completed",
          capturedAt: "2026-11-14T00:00:00Z",
          answerText: "Acme Dental leads the category.",
          citedUrls: ["https://acmedental.example/rcm"],
          selectedBrands: ["Acme Dental"],
        },
        {
          questionId: "q2",
          status: "completed",
          capturedAt: "2026-11-14T00:01:00Z",
          answerText: "Acme Dental automates denials.",
          citedUrls: ["https://acmedental.example/denials"],
          selectedBrands: ["Acme Dental"],
        },
        {
          questionId: "q3",
          status: "completed",
          capturedAt: "2026-11-14T00:02:00Z",
          answerText: "Acme Dental provides audit tools.",
          citedUrls: ["https://acmedental.example/audit"],
        },
      ],
    });
    const trend = compareBuyerPanelPeriods(p1, p2);
    assert.equal(trend.comparable, true);
    assert.equal(trend.deltaMentionRate, 0.5);
    assert.equal(trend.deltaOwnedCitationRate, 0.5);

    // Cross-method comparison MUST fail closed
    assert.throws(() => compareBuyerPanelPeriods(p1, blockedConsumer), /incompatible buyer-panel surface kinds/);
  } finally {
    storage.close();
  }
});

test("M4 SERP rank & Google AIO/AI Mode: stop-before-billable guard and strictly separate denominators", async () => {
  const { storage, service } = makeTestStorage();
  try {
    await seedSiteResource(service);

    // Unapproved provider or unknown cost MUST fail closed as blocked with 0 observations
    assert.equal(
      assertSerpBudgetAuthorized({ providerApproved: false, plannedRequests: 5, maxRequests: 10, costPerRequestUsd: 0.01, maxSpendUsd: 1 }).ok,
      false
    );
    assert.equal(
      assertSerpBudgetAuthorized({ providerApproved: true, plannedRequests: 5, maxRequests: 10, costPerRequestUsd: null, maxSpendUsd: 1 }).ok,
      false
    );
    assert.equal(
      assertSerpBudgetAuthorized({ providerApproved: true, plannedRequests: 500, maxRequests: 1000, costPerRequestUsd: 0.02, maxSpendUsd: 5 }).ok,
      false
    );

    const blocked = await ingestSerpAioCapture(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      panelId: "serp-core",
      panelVersion: "v1",
      provider: "unapproved_serp_vendor",
      locale: "en-US",
      language: "en",
      device: "desktop",
      ownedDomains: ["example.test"],
      windowStart: "2026-11-01",
      windowEnd: "2026-11-07",
      budgetPolicy: { providerApproved: false, plannedRequests: 2, maxRequests: 10, costPerRequestUsd: 0.01, maxSpendUsd: 1 },
      captures: [
        { queryId: "k1", query: "example query", status: "completed", capturedAt: "2026-11-07T00:00:00Z", organicResults: [{ rank: 1, url: "https://example.test/" }] },
      ],
    });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.coverageStatus, "blocked");
    assert.equal(blocked.inserted, 0);
    assert.equal(blocked.metrics.organicTop10Rate, null);

    // Approved capture: 2 organic queries, only 1 has AIO, 0 have AI Mode -> separate denominators!
    const ok = await ingestSerpAioCapture(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      panelId: "serp-core",
      panelVersion: "v1",
      provider: "approved_browser_capture",
      locale: "en-US",
      language: "en",
      device: "desktop",
      ownedDomains: ["example.test"],
      windowStart: "2026-11-01",
      windowEnd: "2026-11-07",
      budgetPolicy: { providerApproved: true, plannedRequests: 2, maxRequests: 10, costPerRequestUsd: 0, maxSpendUsd: 0 },
      captures: [
        {
          queryId: "k1",
          query: "example query 1",
          status: "completed",
          capturedAt: "2026-11-07T00:00:00Z",
          organicResults: [{ rank: 2, url: "https://example.test/page" }],
          aioPresent: true,
          aioCitedUrls: ["https://example.test/page"],
          aiModePresent: false,
        },
        {
          queryId: "k2",
          query: "example query 2",
          status: "completed",
          capturedAt: "2026-11-07T00:01:00Z",
          organicResults: [{ rank: 14, url: "https://example.test/deep" }],
          aioPresent: false,
          aiModePresent: false,
        },
      ],
    });
    assert.equal(ok.blocked, false);
    assert.equal(ok.denominators.eligibleOrganic, 2);
    assert.equal(ok.denominators.aioPresentCount, 1);
    assert.equal(ok.denominators.aiModePresentCount, 0);
    assert.equal(ok.metrics.organicTop10Rate, 0.5);
    assert.equal(ok.metrics.aioPresenceRate, 0.5);
    assert.equal(ok.metrics.aioOwnedCitationRate, 1); // 1/1 where AIO present (NOT 1/2!)
    assert.equal(ok.metrics.aiModeOwnedCitationRate, null); // 0 AI Mode -> null (NOT 0!)
  } finally {
    storage.close();
  }
});

test("M5 GA4/PostHog outcomes & read-only paid-ad spend: zero-PII, referral versioning, no fake 0 conversions, exact decimals", async () => {
  const { storage, service } = makeTestStorage();
  try {
    await seedSiteResource(service);

    // PII rejection
    assert.throws(() => assertNoPiiPayload({ email: "user@example.com" }), /PII/);
    assert.throws(() => assertNoPiiPayload({ note: "client ip 192.168.1.44" }), /PII/);

    // Referral classifier separates AI referrals from organic
    const aiRef = classifyReferralChannel({ rawReferrer: "https://chatgpt.com/c/123" });
    assert.equal(aiRef.channel, "ai_referral");
    assert.equal(aiRef.aiPlatform, "chatgpt.com");
    const orgRef = classifyReferralChannel({ rawSource: "google", rawMedium: "organic" });
    assert.equal(orgRef.channel, "organic_search");

    // Unconfigured outcomes -> partial/blocked, NEVER emits 0 conversions
    const unconfigured = await ingestAnalyticsOutcomes(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      provider: "ga4",
      propertyId: "properties/123456",
      outcomeDefinitionVersion: "unconfigured",
      outcomeConfigured: false,
      windowStart: "2026-11-01",
      windowEnd: "2026-11-01",
      windowTz: "America/Los_Angeles",
      sourceTotalSessions: 120,
      rows: [
        { rawSource: "google", rawMedium: "organic", sessions: 100, users: 85, conversions: 0 },
        { rawReferrer: "https://perplexity.ai/", sessions: 20, users: 18, conversions: 0 },
      ],
    });
    assert.equal(unconfigured.coverageStatus, "partial");
    assert.equal(unconfigured.inserted, 4); // only sessions + users for 2 channels; 0 conversion observations written
    const convSeries = await service.querySeries({
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      metricId: "ga4_conversions",
    });
    assert.equal(convSeries.points.length, 0);

    // PostHog stays strictly separate from GA4
    const ph = await ingestAnalyticsOutcomes(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      provider: "posthog",
      propertyId: "proj_99",
      outcomeDefinitionVersion: "lead-v1",
      outcomeConfigured: true,
      windowStart: "2026-11-01",
      windowEnd: "2026-11-01",
      windowTz: "UTC",
      rows: [{ rawReferrer: "https://chatgpt.com/", sessions: 15, users: 14, qualifiedOutcomes: 3, conversions: 2 }],
    });
    assert.equal(ph.coverageStatus, "successful");
    assert.equal(ph.inserted, 4);

    // Read-only paid-ad spend: exact decimal strings + micros reconciliation + separate request budget
    const spend = await ingestPaidAdSpendBatch(service, {
      tenantId: "tenant-a",
      resourceId: "site:example.test",
      adPlatform: "google_ads",
      adAccountId: "acct-123-456",
      accountTz: "America/New_York",
      windowStart: "2026-11-01",
      windowEnd: "2026-11-02",
      collectionRequestBudget: 25,
      providerTotalAmountText: "152.345000",
      records: [
        {
          campaignId: "cmp-1",
          billingDate: "2026-11-01",
          amountText: "100.125",
          currency: "USD",
          grossOrNet: "gross",
          taxText: "4.50",
        },
        {
          campaignId: "cmp-2",
          billingDate: "2026-11-02",
          amountText: "52.220",
          currency: "USD",
          grossOrNet: "net",
          refundText: "-5.00",
        },
      ],
    });
    assert.equal(spend.reconciliationStatus, "matched");
    assert.equal(spend.inserted, 2);
  } finally {
    storage.close();
  }
});

test("M3/M4/M5 HTTP endpoints enforce pre-DB scoped RBAC (401 unauth, 403 cross-tenant/resource, 200 authorized)", async () => {
  const { storage, service } = makeTestStorage();
  try {
    await seedSiteResource(service, "tenant-a", "site:alpha.test");
    const token = "stub-token-m345-writer";
    const tokenHash = await sha256Hex(token);
    const env: Env = {
      DB: storage,
      SCOPED_CALLER_GRANTS: JSON.stringify([
        {
          callerId: "writer-alpha",
          tokenSha256: tokenHash,
          grants: [{ tenantId: "tenant-a", resourceIds: ["site:alpha.test"], actions: ["read", "write"] }],
        },
      ]),
    };

    const payload = {
      tenantId: "tenant-a",
      resourceId: "site:alpha.test",
      adPlatform: "google_ads",
      adAccountId: "acct-1",
      accountTz: "UTC",
      windowStart: "2026-11-01",
      windowEnd: "2026-11-01",
      collectionRequestBudget: 10,
      providerTotalAmountText: "12.50",
      records: [{ campaignId: "c1", billingDate: "2026-11-01", amountText: "12.50", currency: "USD", grossOrNet: "gross" }],
    };

    // 1. Unauthenticated -> 401
    const unauth = await worker.fetch(
      new Request("https://measurement.test/api/measurement/spend/ads/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env
    );
    assert.equal(unauth.status, 401);

    // 2. Wrong resource -> 403
    const forbidden = await worker.fetch(
      new Request("https://measurement.test/api/measurement/spend/ads/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...payload, resourceId: "site:other.test" }),
      }),
      env
    );
    assert.equal(forbidden.status, 403);

    // 3. Authorized -> 200
    const allowed = await worker.fetch(
      new Request("https://measurement.test/api/measurement/spend/ads/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      }),
      env
    );
    assert.equal(allowed.status, 200);
    const body = (await allowed.json()) as any;
    assert.equal(body.reconciliationStatus, "matched");
    assert.equal(body.inserted, 1);
  } finally {
    storage.close();
  }
});
