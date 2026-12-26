import { toPodStorage, type D1DatabaseLike, type PodStorage } from "@futr-work/pod-kernel/storage";
import {
  authGate,
  authorizeScopedCaller,
  parseScopedCallerGrants,
  resolveScopedCaller,
  type ResolvedCaller,
} from "@futr-work/pod-kernel/auth";
import { TincanClient } from "@futr-work/pod-kernel/tincan";
import { loadPodConfig } from "./config.js";
import { activeHandler } from "./handler.js";
import { createMeasurementMcpHandler } from "./mcp.js";
import {
  ConflictError,
  ensureMeasurementSchemaUpgraded,
  ForbiddenError,
  MeasurementService,
  NotFoundError,
  ValidationError,
} from "./service.js";
import { searchBreakdown, searchSummary } from "./search-summary.js";
import { renderPodUiHtml } from "./ui.js";
import { MeasurementCollectorScheduler } from "./collectors/scheduler.js";
import { AccountsPodClient, type AccountsPodFetcher } from "./collectors/accounts-client.js";
import { parseCollectorCredentials, resolveCollectorCredential } from "./collectors/credentials.js";
import { ingestBuyerPanelRun } from "./collectors/buyer-panels.js";
import { ingestSerpAioCapture } from "./collectors/serp-aio.js";
import { ingestAnalyticsOutcomes, ingestPaidAdSpendBatch } from "./collectors/analytics-spend.js";
import type { FetchLike } from "./collectors/gsc.js";
import type { CollectorConnector, TaskRecord } from "./types.js";

export interface Env {
  DB: D1Database | D1DatabaseLike | PodStorage;
  FACTORY_HUB?: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
  ACCOUNTS_POD?: AccountsPodFetcher;
  ACCOUNTS_POD_URL?: string;
  ACCOUNTS_POD_TOKEN?: string;
  ACCOUNTS_ALLOW_LOOPBACK_HTTP?: string;
  CODE_LOADER?: any;
  POD_ID?: string;
  POD_NAME?: string;
  POD_ROLE?: string;
  POD_LOB?: string;
  FACTORY_HUB_URL?: string;
  FACTORY_HUB_TOKEN?: string;
  SCOPED_CALLER_GRANTS?: string;
  COLLECTOR_CREDENTIALS?: string;
  COLLECTOR_FETCH?: FetchLike;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Version, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

const upgradedDbs = new WeakMap<object, Promise<unknown>>();

async function ensureDbReady(rawDb: unknown, storage: PodStorage): Promise<void> {
  if (!rawDb || (typeof rawDb !== "object" && typeof rawDb !== "function")) {
    await ensureMeasurementSchemaUpgraded(storage);
    return;
  }
  let pending = upgradedDbs.get(rawDb as object);
  if (!pending) {
    pending = ensureMeasurementSchemaUpgraded(storage).catch((err) => {
      upgradedDbs.delete(rawDb as object);
      throw err;
    });
    upgradedDbs.set(rawDb as object, pending);
  }
  await pending;
}

function hasAnyTenantActionGrant(
  caller: { grants: Array<{ tenantId: string; resourceIds: string[]; actions: string[] }> },
  tenantId: string,
  action: string
): boolean {
  return caller.grants.some(
    (g) =>
      g.tenantId === tenantId &&
      g.resourceIds.length > 0 &&
      (g.actions.includes("*") || g.actions.includes(action))
  );
}

function hasAnyTenantWriteGrant(
  caller: { grants: Array<{ tenantId: string; resourceIds: string[]; actions: string[] }> },
  tenantId: string
): boolean {
  return hasAnyTenantActionGrant(caller, tenantId, "write");
}

function errorResponse(err: unknown): Response {
  if (err instanceof ValidationError) return jsonResponse({ error: err.message }, 400);
  if (err instanceof ForbiddenError) return jsonResponse({ error: err.message }, 403);
  if (err instanceof ConflictError) return jsonResponse({ error: err.message }, 409);
  if (err instanceof NotFoundError) return jsonResponse({ error: err.message }, 404);
  const message = err instanceof Error ? err.message : "Internal error";
  return jsonResponse({ error: message }, 500);
}

function accountsClientFor(env: Env): AccountsPodClient | undefined {
  if ((!env.ACCOUNTS_POD && !env.ACCOUNTS_POD_URL) || !env.ACCOUNTS_POD_TOKEN) return undefined;
  return new AccountsPodClient({
    serviceBinding: env.ACCOUNTS_POD,
    baseUrl: env.ACCOUNTS_POD_URL,
    token: env.ACCOUNTS_POD_TOKEN,
    fetchImpl: env.COLLECTOR_FETCH,
    allowLoopbackHttp: env.ACCOUNTS_ALLOW_LOOPBACK_HTTP === "1",
  });
}

async function parseJsonBody(request: Request): Promise<Record<string, any>> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new ValidationError("Invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("JSON body must be an object");
  }
  return parsed as Record<string, any>;
}

/**
 * Authorize measurement domain routes strictly via scoped caller credentials & server-side grants.
 * A shared FACTORY_HUB_TOKEN alone NEVER grants tenant data access (fails closed).
 */
async function resolveAndAuthorize(
  request: Request,
  env: Env,
  req: { tenantId: string; resourceId?: string; action: string }
): Promise<{ caller: ResolvedCaller; denied: null } | { caller: null; denied: Response }> {
  const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
  const caller = await resolveScopedCaller(request, configured);
  const denied = authorizeScopedCaller(caller, req, "measurement-pod");
  if (denied) return { caller: null, denied };
  return { caller: caller!, denied: null };
}

export default {
  async fetch(request: Request, env: Env, ctx?: any): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const config = loadPodConfig(env as any);

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 1. Open liveness probe only (no tenant data)
    if (url.pathname === "/health") {
      return jsonResponse({
        status: "healthy",
        podId: config.id,
        name: config.name,
        role: config.role,
        lob: config.lob,
        mcpVersion: "2026-07-28",
        codeMode: true,
        timestamp: Date.now(),
      });
    }

    const db: PodStorage = toPodStorage(env.DB);
    const service = new MeasurementService(db);

    // 2. Scoped measurement REST & Worldview projection API (/api/measurement/*)
    //    Authenticated strictly via scoped caller credentials (never accepts ungranted shared hub token).
    if (url.pathname.startsWith("/api/measurement/")) {
      try {
        const preAuthCallers = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
        const preAuthCaller = await resolveScopedCaller(request, preAuthCallers);
        if (!preAuthCaller) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: {
              ...CORS_HEADERS,
              "Content-Type": "application/json",
              "WWW-Authenticate": 'Basic realm="measurement-pod"',
            },
          });
        }
        // Fail closed BEFORE touching/migrating DB on /evidence/:id/authorize or /collectors/status when caller lacks required tenant grant!
        const preEvAuthMatch = method === "GET" ? url.pathname.match(/^\/api\/measurement\/evidence\/([^/]+)\/authorize$/) : null;
        if (preEvAuthMatch) {
          const preTenantId = (url.searchParams.get("tenantId") || "").trim();
          if (!preTenantId) {
            return jsonResponse({ error: "Query param 'tenantId' must be a non-empty string" }, 400);
          }
          if (!hasAnyTenantActionGrant(preAuthCaller, preTenantId, "evidence:read")) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
        }
        if (method === "GET" && url.pathname === "/api/measurement/collectors/status") {
          const preTenantId = (url.searchParams.get("tenantId") || "").trim();
          if (!preTenantId) {
            return jsonResponse({ error: "Query parameter 'tenantId' is required" }, 400);
          }
          const preResourceId = (url.searchParams.get("resourceId") || "").trim() || undefined;
          if (preResourceId) {
            const preDenied = authorizeScopedCaller(preAuthCaller, { tenantId: preTenantId, resourceId: preResourceId, action: "read" }, "measurement-pod");
            if (preDenied) return preDenied;
          } else if (!hasAnyTenantActionGrant(preAuthCaller, preTenantId, "read")) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
        }
        let preParsedCollectorBody: Record<string, any> | null = null;
        if (method === "POST" && url.pathname === "/api/measurement/collectors/schedules") {
          preParsedCollectorBody = await parseJsonBody(request);
          const preTenantId = typeof preParsedCollectorBody.tenantId === "string" ? preParsedCollectorBody.tenantId.trim() : "";
          const preResourceId = typeof preParsedCollectorBody.resourceId === "string" ? preParsedCollectorBody.resourceId.trim() : "";
          const preDenied = authorizeScopedCaller(preAuthCaller, { tenantId: preTenantId, resourceId: preResourceId, action: "write" }, "measurement-pod");
          if (preDenied) return preDenied;
        }
        if (method === "POST" && url.pathname === "/api/measurement/collectors/run") {
          preParsedCollectorBody = await parseJsonBody(request);
          const preTenantId = typeof preParsedCollectorBody.tenantId === "string" ? preParsedCollectorBody.tenantId.trim() : "";
          const preResourceId =
            typeof preParsedCollectorBody.resourceId === "string" && preParsedCollectorBody.resourceId.trim()
              ? preParsedCollectorBody.resourceId.trim()
              : undefined;
          const preScheduleId =
            typeof preParsedCollectorBody.scheduleId === "string" && preParsedCollectorBody.scheduleId.trim()
              ? preParsedCollectorBody.scheduleId.trim()
              : undefined;
          const preConnector =
            typeof preParsedCollectorBody.connector === "string" && preParsedCollectorBody.connector.trim()
              ? preParsedCollectorBody.connector.trim()
              : undefined;
          if (!preTenantId) {
            return jsonResponse({ error: "Field 'tenantId' must be a non-empty string" }, 400);
          }
          if (preConnector && preConnector !== "gsc" && preConnector !== "bing_webmaster") {
            return jsonResponse({ error: "Field 'connector' must be 'gsc' or 'bing_webmaster'" }, 400);
          }
          if (!hasAnyTenantWriteGrant(preAuthCaller, preTenantId)) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          if (!preScheduleId && preResourceId) {
            const preDenied = authorizeScopedCaller(preAuthCaller, { tenantId: preTenantId, resourceId: preResourceId, action: "write" }, "measurement-pod");
            if (preDenied) return preDenied;
          }
        }
        if (method === "POST" && url.pathname === "/api/measurement/collectors/sync-from-accounts") {
          preParsedCollectorBody = await parseJsonBody(request);
          const preTenantId = typeof preParsedCollectorBody.tenantId === "string" ? preParsedCollectorBody.tenantId.trim() : "";
          if (!preTenantId) {
            return jsonResponse({ error: "Field 'tenantId' must be a non-empty string" }, 400);
          }
          const preDenied = authorizeScopedCaller(
            preAuthCaller,
            { tenantId: preTenantId, resourceId: "*", action: "write" },
            "measurement-pod"
          );
          if (preDenied) return preDenied;
        }
        if (
          method === "POST" &&
          (url.pathname === "/api/measurement/panels/buyer-questions/ingest" ||
            url.pathname === "/api/measurement/panels/serp-aio/ingest" ||
            url.pathname === "/api/measurement/outcomes/analytics/ingest" ||
            url.pathname === "/api/measurement/spend/ads/ingest")
        ) {
          preParsedCollectorBody = await parseJsonBody(request);
          const preTenantId = typeof preParsedCollectorBody.tenantId === "string" ? preParsedCollectorBody.tenantId.trim() : "";
          const preResourceId = typeof preParsedCollectorBody.resourceId === "string" ? preParsedCollectorBody.resourceId.trim() : "";
          const preDenied = authorizeScopedCaller(
            preAuthCaller,
            { tenantId: preTenantId, resourceId: preResourceId, action: "write" },
            "measurement-pod"
          );
          if (preDenied) return preDenied;
        }
        await ensureDbReady(env.DB, db);
        // POST /api/measurement/resources
        if (method === "POST" && url.pathname === "/api/measurement/resources") {
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "write" });
          if (denied) return denied;
          const result = await service.registerResource(body as any);
          return jsonResponse(result, 201);
        }

        // POST /api/measurement/definitions (tenant-scoped catalog)
        if (method === "POST" && url.pathname === "/api/measurement/definitions") {
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId: "*", action: "write" });
          if (denied) return denied;
          const result = await service.defineMetric({ ...body, tenantId } as any);
          return jsonResponse(result, 201);
        }

        // POST /api/measurement/runs
        if (method === "POST" && url.pathname === "/api/measurement/runs") {
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "write" });
          if (denied) return denied;
          const { run, existing } = await service.createRun(body as any);
          return jsonResponse({ ...run, existing }, existing ? 200 : 201);
        }

        // POST /api/measurement/runs/:runId/attempts
        const attemptMatch = url.pathname.match(/^\/api\/measurement\/runs\/([^/]+)\/attempts$/);
        if (method === "POST" && attemptMatch) {
          const runId = decodeURIComponent(attemptMatch[1]);
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          // Look up run's resourceId after confirming caller identity so cross-tenant access fails closed
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          const runRow = await db
            .prepare("SELECT resource_id FROM ms_runs WHERE run_id = ? AND tenant_id = ?")
            .bind(runId, tenantId)
            .first<any>();
          if (!runRow) {
            // Check whether caller even has write access to tenant; if not -> 403
            const tenantCheck = authorizeScopedCaller(caller, { tenantId, resourceId: "*", action: "write" }, "measurement-pod");
            if (tenantCheck) return tenantCheck;
            return jsonResponse({ error: `Run '${runId}' not found` }, 404);
          }
          const denied = authorizeScopedCaller(caller, { tenantId, resourceId: runRow.resource_id, action: "write" }, "measurement-pod");
          if (denied) return denied;
          const attempt = await service.recordAttempt({ ...body, tenantId, runId } as any);
          return jsonResponse(attempt, 201);
        }

        // GET /api/measurement/runs/:runId
        const getRunMatch = url.pathname.match(/^\/api\/measurement\/runs\/([^/]+)$/);
        if (method === "GET" && getRunMatch) {
          const runId = decodeURIComponent(getRunMatch[1]);
          const tenantId = (url.searchParams.get("tenantId") || "").trim();
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          const runRow = await db
            .prepare("SELECT resource_id FROM ms_runs WHERE run_id = ? AND tenant_id = ?")
            .bind(runId, tenantId)
            .first<any>();
          if (!runRow) {
            const tenantCheck = authorizeScopedCaller(caller, { tenantId, resourceId: "*", action: "read" }, "measurement-pod");
            if (tenantCheck) return tenantCheck;
            return jsonResponse({ error: `Run '${runId}' not found` }, 404);
          }
          const denied = authorizeScopedCaller(caller, { tenantId, resourceId: runRow.resource_id, action: "read" }, "measurement-pod");
          if (denied) return denied;
          const run = await service.getRun(tenantId, runId);
          return jsonResponse(run, 200);
        }

        // POST /api/measurement/ingest
        if (method === "POST" && url.pathname === "/api/measurement/ingest") {
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "write" });
          if (denied) return denied;
          const result = await service.ingestBatch(body as any);
          return jsonResponse(result, 200);
        }

        // POST /api/measurement/ingest-atomic (multi-group / up to 1,000 observations and 1,000 groups in one atomic transaction)
        if (method === "POST" && url.pathname === "/api/measurement/ingest-atomic") {
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          if (!tenantId) {
            return jsonResponse({ error: "Field 'tenantId' must be a non-empty string" }, 400);
          }
          if (!hasAnyTenantWriteGrant(caller, tenantId)) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          if (!Array.isArray(body.groups) || body.groups.length === 0 || body.groups.length > 1000) {
            const tenantDenied = authorizeScopedCaller(caller, { tenantId, resourceId: "*", action: "write" }, "measurement-pod");
            if (tenantDenied) return tenantDenied;
            return jsonResponse({ error: "Field 'groups' must contain 1 to 1000 items" }, 400);
          }
          const uniqueResourceIds = new Set<string>();
          for (let i = 0; i < body.groups.length; i++) {
            const g = body.groups[i];
            if (!g || typeof g !== "object" || Array.isArray(g)) {
              return jsonResponse({ error: `groups[${i}] must be a JSON object` }, 400);
            }
            const rid = typeof g.resourceId === "string" ? g.resourceId.trim() : "";
            if (!rid) {
              return jsonResponse({ error: `groups[${i}].resourceId must be a non-empty string` }, 400);
            }
            uniqueResourceIds.add(rid);
          }
          for (const rid of uniqueResourceIds) {
            const denied = authorizeScopedCaller(caller, { tenantId, resourceId: rid, action: "write" }, "measurement-pod");
            if (denied) return denied;
          }
          const result = await service.ingestAtomicBatch(body as any);
          return jsonResponse(result, 200);
        }

        // POST /api/measurement/imports/stage (stage an invisible chunk for all-or-nothing atomic finalization up to 20,000 obs)
        if (method === "POST" && url.pathname === "/api/measurement/imports/stage") {
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          if (!tenantId) {
            return jsonResponse({ error: "Field 'tenantId' must be a non-empty string" }, 400);
          }
          if (!hasAnyTenantWriteGrant(caller, tenantId)) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          if (!Array.isArray(body.groups) || body.groups.length === 0 || body.groups.length > 1000) {
            const tenantDenied = authorizeScopedCaller(caller, { tenantId, resourceId: "*", action: "write" }, "measurement-pod");
            if (tenantDenied) return tenantDenied;
            return jsonResponse({ error: "Field 'groups' must contain 1 to 1000 items" }, 400);
          }
          const uniqueResourceIds = new Set<string>();
          for (let i = 0; i < body.groups.length; i++) {
            const g = body.groups[i];
            if (!g || typeof g !== "object" || Array.isArray(g)) {
              return jsonResponse({ error: `groups[${i}] must be a JSON object` }, 400);
            }
            const rid = typeof g.resourceId === "string" ? g.resourceId.trim() : "";
            if (!rid) {
              return jsonResponse({ error: `groups[${i}].resourceId must be a non-empty string` }, 400);
            }
            uniqueResourceIds.add(rid);
          }
          for (const rid of uniqueResourceIds) {
            const denied = authorizeScopedCaller(caller, { tenantId, resourceId: rid, action: "write" }, "measurement-pod");
            if (denied) return denied;
          }
          const result = await service.stageImportChunk(body as any, Date.now(), {
            callerId: caller.callerId,
            authorizeResourceWrite: (rid: string) => {
              const denied = authorizeScopedCaller(caller, { tenantId, resourceId: rid, action: "write" }, "measurement-pod");
              if (denied) throw new ForbiddenError("forbidden");
            },
          });
          return jsonResponse(result, result.existing ? 200 : 201);
        }

        // POST /api/measurement/imports/:importId/commit (authorizes and commits the EXACT same read snapshot atomically)
        const commitImportMatch = url.pathname.match(/^\/api\/measurement\/imports\/([^/]+)\/commit$/);
        if (method === "POST" && commitImportMatch) {
          const importId = decodeURIComponent(commitImportMatch[1]);
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          if (!tenantId) {
            return jsonResponse({ error: "Field 'tenantId' must be a non-empty string" }, 400);
          }
          if (!hasAnyTenantWriteGrant(caller, tenantId)) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          const result = await service.commitStagedImport(
            {
              tenantId,
              importId,
              expectedChunks: body.expectedChunks,
            },
            Date.now(),
            {
              authorizeResourceWrite: (rid: string) => {
                const denied = authorizeScopedCaller(caller, { tenantId, resourceId: rid, action: "write" }, "measurement-pod");
                if (denied) throw new ForbiddenError("forbidden");
              },
            }
          );
          return jsonResponse(result, 200);
        }

        // POST /api/measurement/imports/:importId/abort (authorizes and discards ONLY the exact authorized snapshot rows)
        const abortImportMatch = url.pathname.match(/^\/api\/measurement\/imports\/([^/]+)\/abort$/);
        if (method === "POST" && abortImportMatch) {
          const importId = decodeURIComponent(abortImportMatch[1]);
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          if (!tenantId) {
            return jsonResponse({ error: "Field 'tenantId' must be a non-empty string" }, 400);
          }
          if (!hasAnyTenantWriteGrant(caller, tenantId)) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          const result = await service.abortStagedImport(tenantId, importId, {
            authorizeResourceWrite: (rid: string) => {
              const denied = authorizeScopedCaller(caller, { tenantId, resourceId: rid, action: "write" }, "measurement-pod");
              if (denied) throw new ForbiddenError("forbidden");
            },
          });
          return jsonResponse(result, 200);
        }

        // POST /api/measurement/annotations
        if (method === "POST" && url.pathname === "/api/measurement/annotations") {
          const body = await parseJsonBody(request);
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "write" });
          if (denied) return denied;
          const result = await service.annotateWork(body as any);
          return jsonResponse(result, 201);
        }

        // POST /api/measurement/collectors/schedules (register/update read-only GSC or Bing collector schedule)
        if (method === "POST" && url.pathname === "/api/measurement/collectors/schedules") {
          const body = preParsedCollectorBody ?? (await parseJsonBody(request));
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "write" });
          if (denied) return denied;
          const scheduler = new MeasurementCollectorScheduler(db, service, {
            collectorCredentialsRaw: env.COLLECTOR_CREDENTIALS,
            fetchImpl: env.COLLECTOR_FETCH,
            accountsClient: accountsClientFor(env),
          });
          const result = await scheduler.upsertSchedule(body as any);
          return jsonResponse(result, 201);
        }

        // GET /api/measurement/collectors/status (freshness, last success/attempt, failures, cooldown, quota, backlog)
        if (method === "GET" && url.pathname === "/api/measurement/collectors/status") {
          const tenantId = (url.searchParams.get("tenantId") || "").trim();
          const resourceId = (url.searchParams.get("resourceId") || "").trim() || undefined;
          const connectorRaw = (url.searchParams.get("connector") || "").trim() || undefined;
          if (!tenantId) {
            return jsonResponse({ error: "Query parameter 'tenantId' is required" }, 400);
          }
          if (connectorRaw && connectorRaw !== "gsc" && connectorRaw !== "bing_webmaster") {
            return jsonResponse({ error: "Query parameter 'connector' must be 'gsc' or 'bing_webmaster'" }, 400);
          }
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          if (resourceId) {
            const denied = authorizeScopedCaller(caller, { tenantId, resourceId, action: "read" }, "measurement-pod");
            if (denied) return denied;
          } else if (!hasAnyTenantActionGrant(caller, tenantId, "read")) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          const scheduler = new MeasurementCollectorScheduler(db, service, {
            collectorCredentialsRaw: env.COLLECTOR_CREDENTIALS,
            fetchImpl: env.COLLECTOR_FETCH,
            accountsClient: accountsClientFor(env),
          });
          const items = await scheduler.getCollectorStatus({
            tenantId,
            resourceId,
            connector: connectorRaw as CollectorConnector | undefined,
            allowedResourceFilter: (rid: string) =>
              authorizeScopedCaller(caller, { tenantId, resourceId: rid, action: "read" }, "measurement-pod") === null,
          });
          const includeAccounts = url.searchParams.get("includeAccounts") === "1" || url.searchParams.get("includeAccounts") === "true";
          if (includeAccounts && (env.ACCOUNTS_POD || env.ACCOUNTS_POD_URL) && env.ACCOUNTS_POD_TOKEN) {
            try {
              const credentialsMap = parseCollectorCredentials(env.COLLECTOR_CREDENTIALS);
              const accountsClient = new AccountsPodClient({
                serviceBinding: env.ACCOUNTS_POD,
                baseUrl: env.ACCOUNTS_POD_URL,
                token: env.ACCOUNTS_POD_TOKEN,
                fetchImpl: env.COLLECTOR_FETCH,
                allowLoopbackHttp: env.ACCOUNTS_ALLOW_LOOPBACK_HTTP === "1",
              });
              const plan = await accountsClient.fetchCollectorPlan(tenantId, credentialsMap);
              const byKey = new Map(plan.bindings.map((b) => [`${b.resourceId}|${b.connector}`, b]));
              const enriched = items.map((item) => {
                const match = byKey.get(`${item.resourceId}|${item.connector}`);
                if (!match) return item;
                return {
                  ...item,
                  accountsBinding: {
                    accountId: match.accountId,
                    accountLabel: match.accountLabel,
                    ownerEmail: match.ownerEmail,
                    vaultBackendId: match.vaultBackendId,
                    vaultDriver: match.vaultDriver,
                    vaultUri: match.vaultUri,
                    connectionStatus: match.connectionStatus,
                    hasOverlap: match.hasOverlap,
                  },
                };
              });
              const allowedOverlaps = plan.overlaps.filter(
                (ov) => authorizeScopedCaller(caller, { tenantId, resourceId: ov.resourceId, action: "read" }, "measurement-pod") === null
              );
              return jsonResponse(
                { items: enriched, accountsAvailable: true, accountsSource: plan.source, accountsOverlaps: allowedOverlaps },
                200
              );
            } catch {
              return jsonResponse({ items, accountsAvailable: false, accountsStatus: "unavailable" }, 200);
            }
          }
          return jsonResponse({ items }, 200);
        }

        // POST /api/measurement/collectors/sync-from-accounts (sync canonical GSC/Bing schedules from accounts-pod)
        if (method === "POST" && url.pathname === "/api/measurement/collectors/sync-from-accounts") {
          const body = preParsedCollectorBody ?? (await parseJsonBody(request));
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId: "*", action: "write" });
          if (denied) return denied;
          if ((!env.ACCOUNTS_POD && !env.ACCOUNTS_POD_URL) || !env.ACCOUNTS_POD_TOKEN) {
            throw new ValidationError("accounts-pod integration is not configured on measurement-pod");
          }
          if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
            throw new ValidationError("Field 'dryRun' must be a boolean");
          }
          if (body.zeroSpendConfirmed !== undefined && typeof body.zeroSpendConfirmed !== "boolean") {
            throw new ValidationError("Field 'zeroSpendConfirmed' must be a boolean");
          }
          const dryRun = body.dryRun ?? true;
          const zeroSpendConfirmed = body.zeroSpendConfirmed ?? false;
          const brandGroup = typeof body.brandGroup === "string" && body.brandGroup.trim() ? body.brandGroup.trim() : undefined;
          const gscDimensions = Array.isArray(body.gscDimensions)
            ? body.gscDimensions.map((d: unknown) => String(d).trim()).filter(Boolean)
            : ["date", "page", "query"];
          const maxRowsPerWindow = typeof body.maxRowsPerWindow === "number" ? body.maxRowsPerWindow : 2500;
          const cadenceSec = typeof body.cadenceSec === "number" ? body.cadenceSec : 86400;
          const dailyRequestBudget = typeof body.dailyRequestBudget === "number" ? body.dailyRequestBudget : 100;

          const credentialsMap = parseCollectorCredentials(env.COLLECTOR_CREDENTIALS);
          const accountsClient = new AccountsPodClient({
            serviceBinding: env.ACCOUNTS_POD,
            baseUrl: env.ACCOUNTS_POD_URL,
            token: env.ACCOUNTS_POD_TOKEN,
            fetchImpl: env.COLLECTOR_FETCH,
            allowLoopbackHttp: env.ACCOUNTS_ALLOW_LOOPBACK_HTTP === "1",
          });
          const plan = await accountsClient.fetchCollectorPlan(tenantId, credentialsMap, { brandGroup });
          const scheduler = new MeasurementCollectorScheduler(db, service, {
            collectorCredentialsRaw: env.COLLECTOR_CREDENTIALS,
            fetchImpl: env.COLLECTOR_FETCH,
            accountsClient,
          });

          const synced: Array<{
            resourceId: string;
            connector: CollectorConnector;
            sourceResourceId: string;
            credentialRef: string;
            accountId: string;
            applied: boolean;
            scheduleId?: string;
          }> = [];
          const skippedUnconfigured: Array<{
            resourceId: string;
            connector: CollectorConnector;
            sourceResourceId: string;
            credentialRef: string;
            reason: string;
          }> = [];

          for (const binding of plan.bindings) {
            const credCheck = resolveCollectorCredential(credentialsMap, {
              credentialRef: binding.credentialRef,
              connector: binding.connector,
              tenantId,
              resourceId: binding.resourceId,
              sourceResourceId: binding.sourceResourceId,
            });
            if (!credCheck.ok) {
              skippedUnconfigured.push({
                resourceId: binding.resourceId,
                connector: binding.connector,
                sourceResourceId: binding.sourceResourceId,
                credentialRef: binding.credentialRef,
                reason: credCheck.errorClass,
              });
              continue;
            }
            if (!dryRun) {
              const existingRes = await db
                .prepare("SELECT 1 FROM ms_resources WHERE tenant_id = ? AND resource_id = ?")
                .bind(tenantId, binding.resourceId)
                .first<any>();
              if (!existingRes) {
                await service.registerResource({
                  tenantId,
                  resourceId: binding.resourceId,
                  resourceType: "site",
                  sourceResourceId: binding.sourceResourceId,
                  displayName: binding.canonicalName,
                  activeFrom: new Date().toISOString().slice(0, 10),
                });
              }
              const sched = await scheduler.upsertSchedule({
                tenantId,
                resourceId: binding.resourceId,
                connector: binding.connector,
                sourceResourceId: binding.sourceResourceId,
                credentialRef: binding.credentialRef,
                cadenceSec,
                dailyRequestBudget,
                maxRowsPerWindow,
                dimensions: binding.connector === "gsc" ? gscDimensions : ["date", "query", "page"],
                zeroSpendConfirmed,
                enabled: zeroSpendConfirmed,
              });
              synced.push({
                resourceId: binding.resourceId,
                connector: binding.connector,
                sourceResourceId: binding.sourceResourceId,
                credentialRef: binding.credentialRef,
                accountId: binding.accountId,
                applied: true,
                scheduleId: sched.scheduleId,
              });
            } else {
              synced.push({
                resourceId: binding.resourceId,
                connector: binding.connector,
                sourceResourceId: binding.sourceResourceId,
                credentialRef: binding.credentialRef,
                accountId: binding.accountId,
                applied: false,
              });
            }
          }

          return jsonResponse(
            {
              tenantId,
              dryRun,
              accountsSource: plan.source,
              totalAssets: plan.totalAssets,
              syncedCount: synced.length,
              skippedCount: skippedUnconfigured.length,
              overlapCount: plan.overlaps.length,
              synced,
              skippedUnconfigured,
              overlaps: plan.overlaps,
            },
            200
          );
        }

        // POST /api/measurement/collectors/run (run due schedules or explicit idempotent backfill windows)
        if (method === "POST" && url.pathname === "/api/measurement/collectors/run") {
          const body = preParsedCollectorBody ?? (await parseJsonBody(request));
          const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
          const resourceId = typeof body.resourceId === "string" && body.resourceId.trim() ? body.resourceId.trim() : undefined;
          const scheduleId = typeof body.scheduleId === "string" && body.scheduleId.trim() ? body.scheduleId.trim() : undefined;
          const connectorRaw = typeof body.connector === "string" && body.connector.trim() ? body.connector.trim() : undefined;
          if (!tenantId) {
            return jsonResponse({ error: "Field 'tenantId' must be a non-empty string" }, 400);
          }
          if (connectorRaw && connectorRaw !== "gsc" && connectorRaw !== "bing_webmaster") {
            return jsonResponse({ error: "Field 'connector' must be 'gsc' or 'bing_webmaster'" }, 400);
          }
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          if (!hasAnyTenantWriteGrant(caller, tenantId)) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          const scheduler = new MeasurementCollectorScheduler(db, service, {
            collectorCredentialsRaw: env.COLLECTOR_CREDENTIALS,
            fetchImpl: env.COLLECTOR_FETCH,
            accountsClient: accountsClientFor(env),
          });
          if (scheduleId) {
            const sched = await scheduler.getScheduleById(tenantId, scheduleId);
            if (!sched) {
              const wildcardDenied = authorizeScopedCaller(caller, { tenantId, resourceId: "*", action: "write" }, "measurement-pod");
              if (wildcardDenied) return jsonResponse({ error: "forbidden" }, 403);
              return jsonResponse({ error: `Schedule '${scheduleId}' not found` }, 404);
            }
            const denied = authorizeScopedCaller(caller, { tenantId, resourceId: sched.resourceId, action: "write" }, "measurement-pod");
            if (denied) return jsonResponse({ error: "forbidden" }, 403);
          } else if (resourceId) {
            const denied = authorizeScopedCaller(caller, { tenantId, resourceId, action: "write" }, "measurement-pod");
            if (denied) return jsonResponse({ error: "forbidden" }, 403);
          }
          const outcomes = await scheduler.runSchedules(
            {
              tenantId,
              scheduleId,
              resourceId,
              connector: connectorRaw as CollectorConnector | undefined,
              windowStart: typeof body.windowStart === "string" ? body.windowStart : undefined,
              windowEnd: typeof body.windowEnd === "string" ? body.windowEnd : undefined,
              maxWindows: typeof body.maxWindows === "number" ? body.maxWindows : undefined,
              force: Boolean(body.force),
            },
            {
              allowedResourceFilter: (rid: string) =>
                authorizeScopedCaller(caller, { tenantId, resourceId: rid, action: "write" }, "measurement-pod") === null,
            }
          );
          return jsonResponse({ outcomes }, 200);
        }

        // POST /api/measurement/panels/buyer-questions/ingest (M3: versioned buyer-question panels by interface)
        if (method === "POST" && url.pathname === "/api/measurement/panels/buyer-questions/ingest") {
          const body = preParsedCollectorBody ?? (await parseJsonBody(request));
          const result = await ingestBuyerPanelRun(service, body as any);
          return jsonResponse(result, 200);
        }

        // POST /api/measurement/panels/serp-aio/ingest (M4: SERP rank + Google AIO/AI Mode with stop-before-billable guard)
        if (method === "POST" && url.pathname === "/api/measurement/panels/serp-aio/ingest") {
          const body = preParsedCollectorBody ?? (await parseJsonBody(request));
          const result = await ingestSerpAioCapture(service, body as any);
          return jsonResponse(result, 200);
        }

        // POST /api/measurement/outcomes/analytics/ingest (M5: GA4 / PostHog outcomes, zero-PII, versioned referral classifier)
        if (method === "POST" && url.pathname === "/api/measurement/outcomes/analytics/ingest") {
          const body = preParsedCollectorBody ?? (await parseJsonBody(request));
          const result = await ingestAnalyticsOutcomes(service, body as any);
          return jsonResponse(result, 200);
        }

        // POST /api/measurement/spend/ads/ingest (M5: read-only paid-ad spend ledger with exact decimals)
        if (method === "POST" && url.pathname === "/api/measurement/spend/ads/ingest") {
          const body = preParsedCollectorBody ?? (await parseJsonBody(request));
          const result = await ingestPaidAdSpendBatch(service, body as any);
          return jsonResponse(result, 200);
        }

        // GET /api/measurement/series
        if (method === "GET" && url.pathname === "/api/measurement/series") {
          const tenantId = (url.searchParams.get("tenantId") || "").trim();
          const resourceId = (url.searchParams.get("resourceId") || "").trim();
          const metricId = (url.searchParams.get("metricId") || "").trim();
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "read" });
          if (denied) return denied;
          const rawDims = url.searchParams.get("dimensions");
          let dimensions: Record<string, any> | undefined;
          if (rawDims) {
            try {
              dimensions = JSON.parse(rawDims);
            } catch {
              throw new ValidationError("Query param 'dimensions' must be valid JSON");
            }
          }
          const result = await service.querySeries({
            tenantId,
            resourceId,
            metricId,
            definitionVersion: url.searchParams.get("definitionVersion") || undefined,
            windowStart: url.searchParams.get("windowStart") || undefined,
            windowEnd: url.searchParams.get("windowEnd") || undefined,
            dimensions,
            includeSuperseded: url.searchParams.get("includeSuperseded") === "true",
            limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined,
            offset: url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : undefined,
          });
          return jsonResponse(result, 200);
        }

        // GET /api/measurement/search/summary and /search/breakdown (read-only Search Console period comparison)
        if (method === "GET" && (url.pathname === "/api/measurement/search/summary" || url.pathname === "/api/measurement/search/breakdown")) {
          const param = (name: string) => url.searchParams.get(name)?.trim() || undefined;
          const number = (name: string) => (param(name) === undefined ? undefined : Number(param(name)));
          const tenantId = param("tenantId") ?? "";
          const resourceId = param("resourceId");
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "read" });
          if (denied) return denied;
          const input = { tenantId, resourceId, windowEnd: param("windowEnd"), days: number("days") };
          return jsonResponse(
            url.pathname.endsWith("/summary")
              ? await searchSummary(db, input)
              : await searchBreakdown(db, { ...input, resourceId: resourceId ?? "", by: param("by") ?? "page", limit: number("limit") }),
            200
          );
        }

        // GET /api/measurement/coverage
        if (method === "GET" && url.pathname === "/api/measurement/coverage") {
          const tenantId = (url.searchParams.get("tenantId") || "").trim();
          const resourceId = url.searchParams.get("resourceId")?.trim() || undefined;
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "read" });
          if (denied) return denied;
          const result = await service.queryCoverage({
            tenantId,
            resourceId,
            source: url.searchParams.get("source") || undefined,
            limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined,
            offset: url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : undefined,
          });
          return jsonResponse(result, 200);
        }

        // GET /api/measurement/evidence/:evidenceId/authorize (strictly enforces narrower `evidence:read` capability!)
        const evAuthMatch = url.pathname.match(/^\/api\/measurement\/evidence\/([^/]+)\/authorize$/);
        if (method === "GET" && evAuthMatch) {
          const evidenceId = decodeURIComponent(evAuthMatch[1]);
          const tenantId = (url.searchParams.get("tenantId") || "").trim();
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          if (!tenantId) {
            return jsonResponse({ error: "Query param 'tenantId' must be a non-empty string" }, 400);
          }
          if (!hasAnyTenantActionGrant(caller, tenantId, "evidence:read")) {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          const evRow = await db
            .prepare("SELECT resource_id FROM ms_evidence WHERE evidence_id = ? AND tenant_id = ?")
            .bind(evidenceId, tenantId)
            .first<any>();
          if (!evRow) {
            const tenantCheck = authorizeScopedCaller(
              caller,
              { tenantId, resourceId: "*", action: "evidence:read" },
              "measurement-pod"
            );
            if (tenantCheck) return tenantCheck;
            return jsonResponse({ error: `Evidence '${evidenceId}' not found` }, 404);
          }
          const denied = authorizeScopedCaller(
            caller,
            { tenantId, resourceId: evRow.resource_id, action: "evidence:read" },
            "measurement-pod"
          );
          if (denied) return denied;
          const meta = await service.getEvidenceMetadata(tenantId, evidenceId);
          return jsonResponse(meta, 200);
        }

        // GET /api/measurement/evidence/:evidenceId (metadata only, never file bytes)
        const evMatch = url.pathname.match(/^\/api\/measurement\/evidence\/([^/]+)$/);
        if (method === "GET" && evMatch) {
          const evidenceId = decodeURIComponent(evMatch[1]);
          const tenantId = (url.searchParams.get("tenantId") || "").trim();
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const caller = await resolveScopedCaller(request, configured);
          if (!caller) return jsonResponse({ error: "unauthorized" }, 401);
          const evRow = await db
            .prepare("SELECT resource_id FROM ms_evidence WHERE evidence_id = ? AND tenant_id = ?")
            .bind(evidenceId, tenantId)
            .first<any>();
          if (!evRow) {
            const tenantCheck = authorizeScopedCaller(caller, { tenantId, resourceId: "*", action: "read" }, "measurement-pod");
            if (tenantCheck) return tenantCheck;
            return jsonResponse({ error: `Evidence '${evidenceId}' not found` }, 404);
          }
          const denied = authorizeScopedCaller(caller, { tenantId, resourceId: evRow.resource_id, action: "read" }, "measurement-pod");
          if (denied) return denied;
          const meta = await service.getEvidenceMetadata(tenantId, evidenceId);
          return jsonResponse(meta, 200);
        }

        // GET /api/measurement/events?tenantId=...&since_cursor=... (Worldview-ready cursor delta feed)
        if (method === "GET" && url.pathname === "/api/measurement/events") {
          const tenantId = (url.searchParams.get("tenantId") || "").trim();
          const resourceId = url.searchParams.get("resourceId")?.trim() || undefined;
          const { denied } = await resolveAndAuthorize(request, env, { tenantId, resourceId, action: "read" });
          if (denied) return denied;
          const sinceCursor = Number(url.searchParams.get("since_cursor") || url.searchParams.get("sinceCursor") || "0");
          const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined;
          const result = await service.queryEvents({ tenantId, resourceId, sinceCursor, limit });
          return jsonResponse(result, 200);
        }

        return jsonResponse({ error: "Not found" }, 404);
      } catch (err) {
        return errorResponse(err);
      }
    }

    // 3. MCP v2 + Code Mode endpoint (/mcp or /api/mcp)
    //    Accepts either a valid scoped caller credential OR the hub token (individual domain tools still enforce scoped grants).
    if (url.pathname === "/mcp" || url.pathname === "/api/mcp") {
      if (method === "POST") {
        const hubDenied = authGate(request, env as any, "measurement-pod");
        if (hubDenied) {
          const configured = parseScopedCallerGrants(env.SCOPED_CALLER_GRANTS);
          const scoped = await resolveScopedCaller(request, configured);
          if (!scoped) return hubDenied;
        }
        try {
          await ensureDbReady(env.DB, db);
        } catch (err) {
          return errorResponse(err);
        }
      }
      const mcpHandler = createMeasurementMcpHandler(env as any, config);
      return mcpHandler(request, env, ctx);
    }

    // 3b. Scoped Measurement Task Dispatch (/api/task)
    //     Runs BEFORE the hub-token-only operator gate so valid scoped callers can submit tasks,
    //     while ungranted hub tokens fail closed (401). Normalizes the payload once for both
    //     authorization and handler execution.
    if (method === "POST" && url.pathname === "/api/task") {
      try {
        const body = await parseJsonBody(request);
        const taskId = typeof body.taskId === "string" && body.taskId ? body.taskId : `task_${Date.now()}`;
        const topic = typeof body.topic === "string" && body.topic ? body.topic : "measurement.coverage";
        const source = typeof body.source === "string" && body.source ? body.source : "api";
        const rawSpec = body.spec && typeof body.spec === "object" && !Array.isArray(body.spec) ? body.spec : {};
        const normalizedPayload =
          rawSpec.payload && typeof rawSpec.payload === "object" && !Array.isArray(rawSpec.payload)
            ? rawSpec.payload
            : rawSpec;
        const action = rawSpec.action || (topic.includes(".") ? topic.split(".")[1] : "coverage");

        const isWriteAction = ["register", "register_resource", "define", "define_metric", "ingest", "record", "annotate"].includes(action);
        const requiredAction = isWriteAction ? "write" : "read";
        const targetTenantId = typeof normalizedPayload.tenantId === "string" ? normalizedPayload.tenantId.trim() : "";
        const targetResourceId =
          action === "define" || action === "define_metric"
            ? "*"
            : typeof normalizedPayload.resourceId === "string" && normalizedPayload.resourceId.trim()
              ? normalizedPayload.resourceId.trim()
              : undefined;

        const { caller, denied: taskDenied } = await resolveAndAuthorize(request, env, {
          tenantId: targetTenantId,
          resourceId: targetResourceId,
          action: requiredAction,
        });
        if (taskDenied) return taskDenied;
        await ensureDbReady(env.DB, db);

        const normalizedSpec = { action, payload: normalizedPayload };
        const now = Date.now();
        const leaseExpiresAt = now + 15 * 60 * 1000;
        const tincan = new TincanClient(config, env.FACTORY_HUB);

        const insertRes = await db
          .prepare(
            `INSERT INTO tasks (task_id, owner_id, topic, source, spec_json, status, lease_expires_at, retry_count, max_retries, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'running', ?, 0, 3, ?, ?)`
          )
          .bind(taskId, caller.callerId, topic, source, JSON.stringify(normalizedSpec), leaseExpiresAt, now, now)
          .run();

        const taskRecord: TaskRecord = {
          id: Number(insertRes.meta.last_row_id || 0),
          taskId,
          topic,
          source,
          spec: normalizedSpec,
          status: "running",
          leaseExpiresAt,
          retryCount: 0,
          maxRetries: 3,
          createdAt: now,
          updatedAt: now,
        };

        try {
          const result = await activeHandler.handle(taskRecord, {
            podConfig: config,
            now,
            storage: db,
            publishEvent: async (evTopic, toPod, payload) => {
              await tincan.publish(evTopic, toPod, payload);
            },
          });

          await db
            .prepare("UPDATE tasks SET status = 'completed', result_json = ?, lease_expires_at = NULL, updated_at = ? WHERE task_id = ?")
            .bind(JSON.stringify(result), Date.now(), taskId)
            .run();

          return jsonResponse({ success: true, taskId, status: "completed", result }, 200);
        } catch (execErr: any) {
          await db
            .prepare("UPDATE tasks SET status = 'failed', error_message = ?, lease_expires_at = NULL, updated_at = ? WHERE task_id = ?")
            .bind(execErr?.message || String(execErr), Date.now(), taskId)
            .run();
          return errorResponse(execErr);
        }
      } catch (err) {
        return errorResponse(err);
      }
    }

    // 4. Operator Cockpit & Hub Mesh routes — protected by shared kernel authGate
    const denied = authGate(request, env as any, "measurement-pod");
    if (denied) return denied;
    try {
      await ensureDbReady(env.DB, db);
    } catch (err) {
      return errorResponse(err);
    }

    const tincan = new TincanClient(config, env.FACTORY_HUB);

    if ((method === "GET" || method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
      const snapshot = await service.getCockpitSnapshot();
      const tasks = await getTasks(db, 30);
      const hbRow = await db.prepare("SELECT value_json FROM pod_info WHERE key = 'heartbeat'").first<any>();
      const lastHb = hbRow?.value_json ? JSON.parse(hbRow.value_json) : null;
      const html = renderPodUiHtml(config, snapshot, tasks, lastHb);
      return new Response(method === "HEAD" ? null : html, {
        status: 200,
        headers: { ...CORS_HEADERS, "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (method === "GET" && url.pathname === "/api/tasks") {
      const limit = Number.parseInt(url.searchParams.get("limit") || "50", 10) || 50;
      const tasks = await getTasks(db, Math.min(Math.max(limit, 1), 100));
      return jsonResponse({ tasks }, 200);
    }

    if (url.pathname === "/api/heartbeat") {
      if (method === "GET") {
        const row = await db.prepare("SELECT value_json FROM pod_info WHERE key = 'heartbeat'").first<any>();
        const parsed = row?.value_json ? JSON.parse(row.value_json) : null;
        return jsonResponse({
          status: "healthy",
          podId: config.id,
          heartbeat: parsed || { status: "healthy", lastHeartbeat: Date.now(), deliveredToHub: false, hubUrl: config.hubUrl },
        });
      }
      if (method === "POST") {
        const ok = await tincan.sendHeartbeat();
        const now = Date.now();
        await recordPodHeartbeat(db, config.id, {
          status: "healthy",
          lastHeartbeat: now,
          hubUrl: config.hubUrl,
          deliveredToHub: ok,
          role: config.role,
          capabilities: config.capabilities,
        });
        return jsonResponse({ success: true, status: "healthy", podId: config.id, deliveredToHub: ok, lastHeartbeat: now });
      }
    }

    return jsonResponse({ error: "Not found" }, 404);
  },

  async scheduled(_event: any, env: Env): Promise<void> {
    const config = loadPodConfig(env as any);
    const tincan = new TincanClient(config, env.FACTORY_HUB);
    const db: PodStorage = toPodStorage(env.DB);
    await ensureDbReady(env.DB, db);

    const hbOk = await tincan.sendHeartbeat();
    await recordPodHeartbeat(db, config.id, {
      status: "healthy",
      lastHeartbeat: Date.now(),
      hubUrl: config.hubUrl,
      deliveredToHub: hbOk,
      role: config.role,
      capabilities: config.capabilities,
    });

    // Run due read-only scheduled collectors (bounded; never interrupts heartbeat or task sweep)
    try {
      const collectorService = new MeasurementService(db);
      const scheduler = new MeasurementCollectorScheduler(db, collectorService, {
        collectorCredentialsRaw: env.COLLECTOR_CREDENTIALS,
        fetchImpl: env.COLLECTOR_FETCH,
        accountsClient: accountsClientFor(env),
      });
      await scheduler.runDueSchedules({ maxSchedules: 5, maxWindows: 1 });
    } catch {
      // Errors are durably recorded per-schedule in ms_collector_schedules & ms_coverage
    }

    // Sweep expired task leases
    const now = Date.now();
    await db
      .prepare(
        `UPDATE tasks
         SET status = CASE WHEN retry_count < max_retries THEN 'pending' ELSE 'failed' END,
             error_message = 'Task execution lease expired',
             retry_count = retry_count + 1,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`
      )
      .bind(now, now)
      .run();

    // Poll Tincan inbox for assigned measurement tasks
    const messages = await tincan.pollInbox(5);
    for (const msg of messages) {
      if (msg.topic === "task.assigned" && msg.payload) {
        const taskId = msg.payload.taskId || msg.id;
        const ts = Date.now();
        await db
          .prepare(
            `INSERT INTO tasks (task_id, topic, source, spec_json, status, lease_expires_at, retry_count, max_retries, created_at, updated_at)
             VALUES (?, ?, 'factory-hub-mesh', ?, 'running', ?, 0, 3, ?, ?)
             ON CONFLICT(task_id) DO NOTHING`
          )
          .bind(taskId, msg.topic, JSON.stringify(msg.payload.spec || msg.payload), ts + 15 * 60 * 1000, ts, ts)
          .run();

        try {
          const result = await activeHandler.handle(
            {
              id: 0,
              taskId,
              topic: msg.topic,
              source: "factory-hub-mesh",
              spec: msg.payload.spec || msg.payload,
              status: "running",
              retryCount: 0,
              maxRetries: 3,
              createdAt: ts,
              updatedAt: ts,
            },
            {
              podConfig: config,
              now: ts,
              storage: db,
              publishEvent: async (evTopic, toPod, pl) => {
                await tincan.publish(evTopic, toPod, pl);
              },
            }
          );
          await db
            .prepare("UPDATE tasks SET status = 'completed', result_json = ?, lease_expires_at = NULL, updated_at = ? WHERE task_id = ?")
            .bind(JSON.stringify(result), Date.now(), taskId)
            .run();
        } catch (err: any) {
          await db
            .prepare("UPDATE tasks SET status = 'failed', error_message = ?, lease_expires_at = NULL, updated_at = ? WHERE task_id = ?")
            .bind(err?.message || "Execution error", Date.now(), taskId)
            .run();
        }
        await tincan.acknowledge(msg.id);
      }
    }
  },
};

async function getTasks(db: PodStorage, limit = 50): Promise<TaskRecord[]> {
  try {
    const res = await db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?").bind(limit).all<any>();
    return (res.results || []).map((r) => ({
      id: r.id,
      taskId: r.task_id,
      topic: r.topic,
      source: r.source,
      spec: JSON.parse(r.spec_json || "{}"),
      status: r.status,
      result: r.result_json ? JSON.parse(r.result_json) : undefined,
      errorMessage: r.error_message,
      leaseExpiresAt: r.lease_expires_at,
      retryCount: r.retry_count,
      maxRetries: r.max_retries,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  } catch {
    return [];
  }
}

async function recordPodHeartbeat(db: PodStorage, podId: string, info: Record<string, any>): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO pod_info (key, value_json, updated_at)
       VALUES ('heartbeat', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    )
    .bind(JSON.stringify({ podId, ...info, updatedAt: now }), now)
    .run();
}
