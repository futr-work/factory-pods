import { D1Storage, PodStorage, toPodStorage } from "@futr-work/pod-kernel/storage";
import { loadPodConfig } from "./config.js";
import { TincanClient } from "@futr-work/pod-kernel/tincan";
import { setHubAuthToken } from "./skill-engine.js";
import { activeHandler } from "./handler.js";
import { renderPodUiHtml } from "./ui.js";
import { TaskRecord } from "./types.js";
import { getModelCatalog, resolveOptimalModel, recordUsage, getTelemetryStats, mapModel, getSubscriptionAdvisor } from "./governor.js";
import { isPrivateLedgerRoute, authGate, modelApprovalRoute } from "./auth.js";
import { cockpitSecurityHeaders, newCspNonce } from "@futr-work/pod-kernel/auth";
import { EvidenceError, saveEvidence } from "./evidence.js";
import { evidenceScorecard } from "./evidence-scorecard.js";
import { runDiscovery, runScheduledDiscovery } from "./discovery.js";
import { probeStatus } from "./probe-limits.js";
import { runProbeCycle, recordProbe } from "./probe.js";
import { analyzeUsage, getUsageReport, runDailyUsageAnalysis } from "./analyzer.js";
import { listInferenceModels, runChatCompletion } from "./inference.js";
import { ensureSchema } from "./schema.js";
import { callersToday, setCallerPolicy, type PolicyPatch } from "./routing.js";

interface Env {
  DB: D1Database | PodStorage;
  FACTORY_HUB?: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
  POD_ID?: string;
  POD_NAME?: string;
  POD_ROLE?: string;
  POD_LOB?: string;
  FACTORY_HUB_URL?: string;
  FACTORY_HUB_TOKEN?: string;
  GOVERNOR_ADMIN_TOKEN?: string;
  OPENROUTER_API_KEY?: string;
  ORCAROUTER_API_KEY?: string;
  ORCAROUTER_BASE_URL?: string;
  FIREWORKS_API_KEY?: string;
  FIREWORKS_BASE_URL?: string;
  CEREBRAS_API_KEY?: string;
  CEREBRAS_BASE_URL?: string;
  OPENSCALE_API_KEY?: string;
  OPENSCALE_BASE_URL?: string;
  GEMINI_API_KEY?: string;
  GEMINI_BASE_URL?: string;
  GEMINI_FREE_TIER?: string;
  GOVERNOR_CLIENT_TOKEN?: string;
  TIER1_MAX_OUTPUT_COST_PER_1M?: string;
  DEFAULT_CALLER_TIER?: string;
  DEFAULT_CALLER_MAX_TIER?: string;
  DEFAULT_CALLER_DAILY_BUDGET_USD?: string;
  GOVERNOR_DAILY_BUDGET_USD?: string;
  /** HD-set daily ceiling for probing PAID models. Default 0: paid models are never probed automatically. */
  PROBE_BUDGET_USD_DAILY?: string;
  PROBE_REQUESTS_DAILY?: string;
  GOVERNOR_QUOTA_FAILOVER_CALLERS?: string;
}

const json = (body: any, status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });

export default {
  async fetch(request: Request, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const config = loadPodConfig(env as any);
    setHubAuthToken(config.hubToken);
    const tincan = new TincanClient(config, env.FACTORY_HUB);
    const db: PodStorage = toPodStorage(env.DB);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Governor-Caller, X-Governor-Category, X-Governor-Require-Output, X-Governor-Recover-On, X-Governor-Timeout-Ms",
      "Access-Control-Expose-Headers": "X-Governor-Model, X-Governor-Tier, X-Governor-Caller, X-Governor-Attempts",
    };

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Auth gate: everything but /health needs a credential; admin routes need the admin token.
    const denied = authGate(request, env);
    if (denied) {
      const h = new Headers(denied.headers);
      for (const [k, v] of Object.entries(corsHeaders)) h.set(k, v);
      return new Response(denied.body, { status: denied.status, headers: h });
    }

    // Additive schema upgrades on the Worker's own D1 binding (see schema.ts). Only after auth, never for /health.
    if (url.pathname !== "/health") {
      await ensureSchema(db).catch((err) => console.error("[governor] schema upgrade failed:", err?.message || err));
    }

    if (isPrivateLedgerRoute(url.pathname)) {
      const headers = { ...corsHeaders, "Cache-Control": "private, no-store" };
      try {
        if (method === "GET" && url.pathname === "/api/governor/usage-receipts") {
          const id = url.searchParams.get("id");
          if (!id || id.length > 128 || url.searchParams.getAll("id").length !== 1) {
            return json({ error: "one usage receipt id is required" }, 400, headers);
          }
          const row = await db.prepare("SELECT * FROM llm_usage_events WHERE id = ?").bind(id).first();
          return row ? json({ rows: [row] }, 200, headers) : json({ error: "usage receipt not found" }, 404, headers);
        }
        if (method === "POST" && url.pathname === "/api/governor/evidence") {
          const receipt = await saveEvidence(db, request);
          return json(receipt, receipt.created ? 201 : 200, headers);
        }
        if (method === "GET" && url.pathname === "/api/governor/scorecard") {
          return json(await evidenceScorecard(db, url.searchParams), 200, headers);
        }
        return json({ error: "unsupported evidence operation" }, 405, headers);
      } catch (err) {
        if (err instanceof EvidenceError) return json({ error: err.message }, err.status, headers);
        console.error("[governor] evidence storage operation failed");
        return json({ error: "evidence storage unavailable" }, 503, headers);
      }
    }

    // Health Check
    if (url.pathname === "/health") {
      return new Response(
        JSON.stringify({
          status: "healthy",
          podId: config.id,
          name: config.name,
          role: config.role,
          lob: config.lob,
          edge: true,
          timestamp: Date.now(),
        }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Cockpit UI
    if ((method === "GET" || method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
      const tasks = await getTasks(db, 30);
      const messages = await getMessages(db, 20);
      const stats = await getTelemetryStats(db);
      const catalog = await getModelCatalog(db);
      const hbRow = await db.prepare("SELECT value_json FROM pod_info WHERE key = 'heartbeat'").first<any>();
      const lastHb = hbRow?.value_json ? JSON.parse(hbRow.value_json) : null;
      const usageReport = await getUsageReport(db).catch(() => null);
      const nonce = newCspNonce();
      const html = renderPodUiHtml(config, tasks, messages, stats, catalog, lastHb, usageReport, nonce);

      if (method === "HEAD") {
        return new Response(null, { status: 200, headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" } });
      }
      return new Response(html, { status: 200, headers: { ...corsHeaders, ...cockpitSecurityHeaders(nonce), "Content-Type": "text/html; charset=utf-8" } });
    }

    // API: List Model Catalog with Pricing and Benchmarks (and OpenAI-compatible /v1/models)
    if (method === "GET" && (url.pathname === "/api/models" || url.pathname === "/v1/models" || url.pathname === "/models" || url.pathname === "/api/inference/models")) {
      if (url.pathname !== "/api/models") {
        const caller = (request.headers.get("X-Governor-Caller") || "agent-client").slice(0, 200);
        return json({ object: "list", data: await listInferenceModels(db, env, caller) }, 200, corsHeaders);
      }
      const catalog = await getModelCatalog(db);
      return new Response(JSON.stringify({ catalog }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // API: Route to the best QUALIFIED model (measured by probes; paid ones approved by HD).
    if (method === "GET" && url.pathname === "/api/models/route") {
      const category = url.searchParams.get("category") || "general_reasoning";
      const maxCost = url.searchParams.get("maxOutputCostPer1M");
      const model = await resolveOptimalModel(db, category, {
        excludeFamily: url.searchParams.get("excludeFamily") || undefined,
        maxOutputCostPer1M: maxCost === null ? undefined : Number(maxCost),
      });
      if (!model) return json({ recommendedModel: null, reason: `no qualified model for category ${category}` }, 404, corsHeaders);
      return json({ recommendedModel: model }, 200, corsHeaders);
    }

    if (method === "GET" && url.pathname === "/api/governor/probe-status") {
      return json(await probeStatus(db, env.PROBE_REQUESTS_DAILY), 200, corsHeaders);
    }

    // API: Probe history for one model (read-only).
    if (method === "GET" && url.pathname === "/api/governor/probes") {
      const model = url.searchParams.get("model");
      const rows = await db.prepare(`SELECT * FROM model_probes ${model ? "WHERE model_id = ?" : ""} ORDER BY created_at DESC LIMIT 100`)
        .bind(...(model ? [model] : [])).all<any>();
      return json({ probes: rows.results ?? [] }, 200, corsHeaders);
    }

    // ADMIN: approve / revoke a model for routing. Paid models never qualify without this (ruling #1).
    const adminModel = modelApprovalRoute(url.pathname);
    if (method === "POST" && adminModel) {
      let id: string;
      try { id = decodeURIComponent(adminModel[1]); }
      catch { return json({ error: "invalid model ID encoding" }, 400, corsHeaders); }
      const row = await db.prepare("SELECT * FROM model_catalog WHERE id = ?").bind(id).first<any>();
      if (!row) return json({ error: `unknown model ${id}` }, 404, corsHeaders);
      if (adminModel[2] === "approve") {
        const body = (await request.json().catch(() => ({}))) as any;
        await db.prepare("UPDATE model_catalog SET approved_by = ?, approved_at = ? WHERE id = ?")
          .bind(String(body.by || "hd"), Date.now(), id).run();
      } else {
        await db.prepare("UPDATE model_catalog SET approved_by = NULL, approved_at = NULL, lifecycle = CASE WHEN tier = 'PAID' AND lifecycle = 'qualified' THEN 'candidate' ELSE lifecycle END WHERE id = ?")
          .bind(id).run();
      }
      const updated = await db.prepare("SELECT * FROM model_catalog WHERE id = ?").bind(id).first<any>();
      return json({ model: mapModel(updated) }, 200, corsHeaders);
    }

    // Daily usage analysis: read the stored report, or analyze a day now.
    if (method === "GET" && url.pathname === "/api/governor/usage-report") {
      const date = url.searchParams.get("date") ?? undefined;
      const window = url.searchParams.get("window");
      if (window !== null && (window !== "today" || date !== undefined))
        return json({ error: "Use window=today for current UTC usage, or date for a closed report." }, 400, corsHeaders);
      const now = Date.now();
      const report = window === "today"
        ? await analyzeUsage(db, new Date(now).setUTCHours(0, 0, 0, 0), now, now)
        : await getUsageReport(db, date);
      if (!report) return json({ error: date ? `no report for ${date}` : "no usage report yet" }, 404, corsHeaders);
      // report.pods[] is per caller (pod_id = X-Governor-Caller) for the reported day; callersToday is live spend vs budget.
      return json({ report, callersToday: await callersToday(db, env) }, 200, { ...corsHeaders, "Cache-Control": "private, no-store" });
    }
    if (method === "POST" && url.pathname === "/api/governor/analyze") {
      const body = (await request.json().catch(() => ({}))) as { date?: string; force?: boolean };
      try {
        const { report, generated } = await runDailyUsageAnalysis(db, Date.now(), { date: body.date, force: body.force === true });
        return json({ report, generated }, 200, corsHeaders);
      } catch (err: any) {
        return json({ error: err.message }, 400, corsHeaders);
      }
    }

    // ADMIN: run discovery or one probe cycle now.
    if (method === "POST" && url.pathname === "/api/governor/discover") {
      return json({ discovery: await runDiscovery(db, env) }, 200, corsHeaders);
    }
    if (method === "POST" && url.pathname === "/api/governor/probe") {
      const body = (await request.json().catch(() => ({}))) as any;
      if (body.model) {
        const row = await db.prepare("SELECT * FROM model_catalog WHERE id = ?").bind(String(body.model)).first<any>();
        if (!row) return json({ error: "unknown model" }, 404, corsHeaders);
        if (row.tier !== "FREE_TIER" && !row.approved_by) return json({ error: "paid model: approve it first (spend gate)" }, 409, corsHeaders);
        const { probeModel } = await import("./probe.js");
        const target = { id: row.id, provider: row.provider, modelName: row.model_name, tier: row.tier, inputCostPer1M: row.input_cost_per_1m, outputCostPer1M: row.output_cost_per_1m };
        const r = await probeModel(db, target, env);
        return json({ probe: r, lifecycle: await recordProbe(db, target, r, Date.now()) }, r.blocked ? 429 : 200, corsHeaders);
      }
      return json({ cycle: await runProbeCycle(db, env) }, 200, corsHeaders);
    }

    // ADMIN: record probe results from local worker nodes for OAuth subscription models
    if (method === "POST" && url.pathname === "/api/governor/probe-result") {
      const body = (await request.json().catch(() => ({}))) as any;
      if (!body.modelId || !body.provider || body.passed === undefined || !body.total || !body.device) {
        return json({ error: "Missing required fields (modelId, provider, passed, total, device)" }, 400, corsHeaders);
      }
      const now = Date.now();
      let row = await db.prepare("SELECT * FROM model_catalog WHERE id = ?").bind(String(body.modelId)).first<any>();
      if (!row) {
        const modelName = String(body.modelName || body.modelId);
        const family = String(body.family || body.provider);
        const category = String(body.category || "coding");
        await db.prepare(`
          INSERT INTO model_catalog (
            id, provider, model_name, family, category, tier,
            input_cost_per_1m, output_cost_per_1m, source, first_seen_at, last_seen_at, lifecycle, status
          ) VALUES (?, ?, ?, ?, ?, 'OAUTH', 0, 0, 'oauth_device', ?, ?, 'candidate', 'active')
        `).bind(body.modelId, body.provider, modelName, family, category, now, now).run();
        row = await db.prepare("SELECT * FROM model_catalog WHERE id = ?").bind(String(body.modelId)).first<any>();
      }
      const target = {
        id: row.id,
        provider: row.provider,
        modelName: row.model_name,
        tier: row.tier,
        inputCostPer1M: row.input_cost_per_1m,
        outputCostPer1M: row.output_cost_per_1m,
      };
      const probeRes = {
        modelId: target.id,
        passed: Number(body.passed),
        total: Number(body.total),
        latencyMs: body.latencyMs !== undefined ? Number(body.latencyMs) : null,
        tokensPerSec: body.tokensPerSec !== undefined ? Number(body.tokensPerSec) : null,
        promptTokens: Number(body.promptTokens || 0),
        completionTokens: Number(body.completionTokens || 0),
        costUsd: 0,
        device: String(body.device),
        error: body.error ? String(body.error) : undefined,
        providerError: Boolean(body.providerError || body.error),
      };
      const lifecycle = await recordProbe(db, target, probeRes, now);
      return json({ status: "recorded", modelId: target.id, lifecycle, device: probeRes.device, probe: probeRes }, 200, corsHeaders);
    }

    // API: Subscription Advisor
    if (method === "GET" && url.pathname === "/api/governor/subscription-advisor") {
      const days = Number(url.searchParams.get("days") || 30);
      const minDays = url.searchParams.has("minDays") ? Number(url.searchParams.get("minDays")) : undefined;
      const minEvents = url.searchParams.has("minEvents") ? Number(url.searchParams.get("minEvents")) : undefined;
      const report = await getSubscriptionAdvisor(db, { days, minDays, minEvents });
      return json(report, 200, corsHeaders);
    }

    // Quotas: record or inspect rate limits / exhausted OAuth providers
    if (method === "GET" && url.pathname === "/api/governor/quotas") {
      const rows = await db.prepare("SELECT * FROM provider_quotas ORDER BY updated_at DESC").all<any>();
      return json({ quotas: rows.results ?? [] }, 200, corsHeaders);
    }
    if (method === "POST" && url.pathname === "/api/governor/quotas") {
      const body = (await request.json().catch(() => ({}))) as any;
      if (!body.provider || !body.status) {
        return json({ error: "Missing required fields (provider, status)" }, 400, corsHeaders);
      }
      const now = Date.now();
      await db.prepare(`
        INSERT INTO provider_quotas (provider, status, error, exhausted_at, resets_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET
          status = excluded.status,
          error = excluded.error,
          exhausted_at = excluded.exhausted_at,
          resets_at = excluded.resets_at,
          updated_at = excluded.updated_at
      `).bind(
        body.provider,
        body.status,
        body.error ?? null,
        body.status !== "active" ? now : null,
        body.resetsAt ?? null,
        now
      ).run();
      return json({ status: "recorded", provider: body.provider, quotaStatus: body.status }, 200, corsHeaders);
    }

    // API: Record LLM Usage Telemetry
    if (method === "POST" && url.pathname === "/api/telemetry/log") {
      try {
        const body = (await request.json()) as any;
        if (!body.podId || !body.modelId) {
          return new Response(JSON.stringify({ error: "Missing required fields (podId, modelId)" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        if (body.status === "empty_output" || body.status === "upstream_timeout") return json({ error: "status is reserved for governor-generated completions" }, 400, corsHeaders);
        const event = await recordUsage(db, {
          podId: body.podId,
          taskId: body.taskId,
          provider: body.provider || "unknown",
          modelId: body.modelId,
          promptTokens: parseInt(body.promptTokens || "0", 10),
          completionTokens: parseInt(body.completionTokens || "0", 10),
          latencyMs: parseInt(body.latencyMs || "0", 10),
          tier: body.tier,
          actualCost: body.actualCost,
          status: ["error", "rate_limited", "usage_unavailable", "cancelled"].includes(body.status) ? body.status : undefined,
        });
        return new Response(JSON.stringify({ status: "recorded", event }), {
          status: 201,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      } catch (err: any) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // ADMIN: per-caller policy (tier range, category, daily budget). Caller '*' is the stored default.
    const callerPath = url.pathname.match(/^\/api\/governor\/callers\/(.+)$/);
    if (method === "POST" && callerPath) {
      const body = (await request.json().catch(() => ({}))) as PolicyPatch;
      try {
        return json({ policy: await setCallerPolicy(db, decodeURIComponent(callerPath[1]), body, env) }, 200, corsHeaders);
      } catch (err: any) {
        return json({ error: err.message }, 400, corsHeaders);
      }
    }
    if (method === "GET" && url.pathname === "/api/governor/callers") {
      return json({ callers: await callersToday(db, env) }, 200, corsHeaders);
    }

    // API: OpenAI-compatible chat completions (agent clients, any OpenAI client) and the legacy pod contract.
    // The body passes upstream unchanged except `model`: tools, tool_choice, parallel_tool_calls, structured
    // content and tool-role messages included. The provider's response (tool_calls, finish_reason) comes back as-is.
    const isOpenAiPath = url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions" || url.pathname === "/api/inference/chat/completions";
    if (method === "POST" && (url.pathname === "/api/inference" || isOpenAiPath)) {
      const fail = (status: number, message: string, code: string, extra: Record<string, unknown> = {}, failoverOnDailyQuota = false) => {
        if (!isOpenAiPath) return json({ error: message, code, ...extra }, status, corsHeaders);
        if (code === "free_pool_exhausted" && failoverOnDailyQuota) {
          // OpenAI-compatible clients may retry transient 429s internally before the agent can switch accounts.
          return json({ error: { message: "Daily limit exhausted. " + message, type: "insufficient_quota", code, ...extra } },
            status, { ...corsHeaders, "x-should-retry": "false" });
        }
        const type = code === "free_pool_exhausted" ? "rate_limit_exceeded" : code === "budget_exceeded" ? "insufficient_quota" : "governor_error";
        return json({ error: { message, type, code, ...extra } }, status, corsHeaders);
      };
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || (!isOpenAiPath && !body.podId) || !Array.isArray(body.messages) || body.messages.length === 0) {
        return fail(400, "podId and a non-empty messages array are required", "invalid_request");
      }
      const validMessages = body.messages.every((m) => Boolean(m) && typeof m === "object" && typeof (m as { role?: unknown }).role === "string");
      // The legacy contract is text-only; the OpenAI contract allows array/null content (tool calls, images).
      const legacyText = isOpenAiPath || body.messages.every((m) => typeof (m as { content?: unknown }).content === "string");
      if (!validMessages || !legacyText) return fail(400, "each message needs a string role" + (isOpenAiPath ? "" : " and content"), "invalid_request");

      // model: "auto", "auto:<category>", a catalog id, or a model name.
      const rawModel = body.model === undefined ? "auto" : body.model;
      if (typeof rawModel !== "string" || !rawModel.trim() || rawModel === "auto:") {
        return fail(400, "model must be a non-empty model name, auto, or auto:<category>", "invalid_request");
      }
      const autoCategory = rawModel.startsWith("auto:") ? rawModel.slice(5) : undefined;
      const pinned = rawModel === "auto" || autoCategory !== undefined ? undefined : rawModel;
      const callerId = (request.headers.get("X-Governor-Caller") || String(body.podId || "") || "agent-client").slice(0, 200);
      const failoverOnDailyQuota = isOpenAiPath && (env.GOVERNOR_QUOTA_FAILOVER_CALLERS ?? "").split(",").some(id => id.trim() === callerId);
      const category = (typeof body.category === "string" ? body.category : undefined) ?? request.headers.get("X-Governor-Category") ?? autoCategory;

      const forward: Record<string, unknown> = { ...body };
      for (const k of ["podId", "taskId", "category", "excludeFamily", "maxTokens", "model"]) delete forward[k];
      if (body.maxTokens !== undefined && forward.max_tokens === undefined) forward.max_tokens = body.maxTokens;
      if (!isOpenAiPath) delete forward.stream;

      let recoveryTimeoutMs: number | undefined;
      const recovery = request.headers.get("X-Governor-Recover-On");
      const override = request.headers.get("X-Governor-Timeout-Ms");
      if (recovery !== null || override !== null) {
        if (!isOpenAiPath || recovery !== "upstream_timeout" || request.headers.get("X-Governor-Require-Output") !== "text" ||
            forward.stream !== true || !pinned || (override !== null && !/^\d+$/.test(override))) {
          return fail(400, "invalid timeout recovery options", "invalid_request");
        }
        recoveryTimeoutMs = override === null ? 120000 : Number(override);
        if (recoveryTimeoutMs < 1000 || recoveryTimeoutMs > 120000) return fail(400, "timeout_ms must be 1000–120000", "invalid_request");
      }
      const out = await runChatCompletion(db, env, {
        callerId,
        taskId: typeof body.taskId === "string" ? body.taskId : undefined,
        category: category || undefined,
        model: pinned, recoveryTimeoutMs, failoverOnDailyQuota,
        requireTextForModel: isOpenAiPath && request.headers.get("X-Governor-Require-Output") === "text" ? rawModel : undefined,
        excludeFamily: typeof body.excludeFamily === "string" ? body.excludeFamily : undefined,
        body: forward,
      }, undefined, undefined, { signal: request.signal, waitUntil: ctx && (task => ctx.waitUntil(task)) });
      if (!out.ok) {
        if (out.upstreamTimeout) return json({error:out.upstreamTimeout},504,{...corsHeaders,
          "X-Governor-Caller":callerId,"X-Governor-Model":out.upstreamTimeout.model,"X-Governor-Tier":"0",
          "X-Governor-Attempts":String(out.attempts.length)});
        return fail(out.status, out.error, out.code, {
          requested_model: rawModel,
          model: out.model ?? null,
          attempts: out.attempts,
          ...out.emptyOutput,
          ...(out.budget ? { budget: { callerId, spentTodayUsd: out.budget.spentTodayUsd, dailyBudgetUsd: out.budget.policy.dailyBudgetUsd } } : {}),
        }, failoverOnDailyQuota);
      }
      const routedHeaders = {
        ...corsHeaders,
        "X-Governor-Model": out.model.id,
        "X-Governor-Tier": String(out.tier),
        "X-Governor-Caller": callerId,
        "X-Governor-Attempts": String(out.attempts.length + 1),
      };
      if (out.kind === "stream") {
        return new Response(out.stream, {
          status: 200,
          headers: { ...routedHeaders, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
        });
      }
      if (isOpenAiPath) return json(out.data, 200, routedHeaders);
      return json(
        {
          ok: true,
          model: out.model.id,
          provider: out.model.provider,
          content: String(out.data.choices?.[0]?.message?.content ?? ""),
          usage: out.usage,
          latencyMs: out.latencyMs,
        },
        200,
        routedHeaders,
      );
    }

    // API: Get Telemetry & TokenMaxxing Analytics
    if (method === "GET" && url.pathname === "/api/telemetry/stats") {
      const stats = await getTelemetryStats(db);
      return new Response(JSON.stringify({ stats }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // API: Ingest & Execute Task
    if (method === "POST" && url.pathname === "/api/task") {
      try {
        const body = (await request.json()) as any;
        const taskId = body.taskId || `task_${Date.now()}`;
        const topic = body.topic || "generic.task";
        const source = body.source || "api";
        const spec = body.spec || {};
        const now = Date.now();

        // Save task as running in D1
        const insertRes = await db.prepare(`
          INSERT INTO tasks (task_id, topic, source, spec_json, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'running', ?, ?)
        `)
          .bind(taskId, topic, source, JSON.stringify(spec), now, now)
          .run();

        const id = insertRes.meta.last_row_id || 0;
        const taskRecord: TaskRecord = {
          id,
          taskId,
          topic,
          source,
          spec,
          status: "running",
          createdAt: now,
          updatedAt: now,
        };

        // Execute pluggable business handler
        try {
          const result = await activeHandler.handle(taskRecord, {
            podConfig: config,
            now,
            db,
            env: env as any,
            publishEvent: async (evTopic, toPod, payload) => {
              await tincan.publish(evTopic, toPod, payload);
              await logMessage(db, "outbound", evTopic, config.id, toPod, payload);
            },
          });

          // Mark completed
          await db.prepare(`
            UPDATE tasks SET status = 'completed', result_json = ?, updated_at = ? WHERE task_id = ?
          `)
            .bind(JSON.stringify(result), Date.now(), taskId)
            .run();

          return new Response(JSON.stringify({ success: true, taskId, status: "completed", result }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        } catch (execErr: any) {
          // Mark failed
          await db.prepare(`
            UPDATE tasks SET status = 'failed', error_message = ?, updated_at = ? WHERE task_id = ?
          `)
            .bind(execErr?.message || String(execErr), Date.now(), taskId)
            .run();

          return new Response(JSON.stringify({ error: execErr?.message || "Task execution failed", taskId }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      } catch (err: any) {
        return new Response(JSON.stringify({ error: err?.message || "Invalid payload" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // API: List Tasks
    if (method === "GET" && url.pathname === "/api/tasks") {
      const limit = parseInt(url.searchParams.get("limit") || "50", 10);
      const tasks = await getTasks(db, limit);
      return new Response(JSON.stringify({ tasks }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // API: Heartbeat Status and Trigger
    if (url.pathname === "/api/heartbeat") {
      if (method === "GET") {
        const row = await db.prepare("SELECT value_json, updated_at FROM pod_info WHERE key = 'heartbeat'").first<any>();
        const parsed = row?.value_json ? JSON.parse(row.value_json) : null;
        return new Response(
          JSON.stringify({
            status: "healthy",
            podId: config.id,
            heartbeat: parsed || { status: "healthy", lastHeartbeat: Date.now(), deliveredToHub: false, hubUrl: config.hubUrl },
          }),
          { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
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

        return new Response(
          JSON.stringify({
            success: true,
            status: "healthy",
            podId: config.id,
            deliveredToHub: ok,
            hubUrl: config.hubUrl,
            lastHeartbeat: now,
            message: ok
              ? "Heartbeat delivered to Factory Hub mesh"
              : "Heartbeat recorded locally (mesh hub offline or unreachable)",
          }),
          {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  },

  // Scheduled cron worker: runs periodic heartbeats & polls Factory Hub for tasks
  async scheduled(event: any, env: Env): Promise<void> {
    const config = loadPodConfig(env as any);
    setHubAuthToken(config.hubToken);
    const tincan = new TincanClient(config, env.FACTORY_HUB);
    const db: PodStorage = toPodStorage(env.DB);
    await ensureSchema(db).catch((err) => console.error("[governor] schema upgrade failed:", err?.message || err));

    // 1. Send heartbeat & persist locally
    const hbOk = await tincan.sendHeartbeat();
    await recordPodHeartbeat(db, config.id, {
      status: "healthy",
      lastHeartbeat: Date.now(),
      hubUrl: config.hubUrl,
      deliveredToHub: hbOk,
      role: config.role,
      capabilities: config.capabilities,
    });

    // 1b. Model radar: discovery daily (or after a failed run, hourly retry), probes every tick.
    // Both helpers decide their own cadence from stored state, so a tick may do nothing and that is correct.
    try {
      const discovery = await runScheduledDiscovery(db, env);
      if (discovery) {
        const newIds = discovery.flatMap((r) => r.newIds);
        if (newIds.length) await tincan.publish("model.discovered", "pod:pm", { count: newIds.length, ids: newIds.slice(0, 50), reports: discovery.map((r) => ({ ...r, newIds: undefined })) });
      }
      const cycle = await runProbeCycle(db, env);
      console.log(`[governor] probe cycle: ${cycle.probed.length} probed, ${cycle.skippedPaid.length} paid skipped (budget $${cycle.budget})`);
    } catch (err: any) {
      console.error("[governor] radar error:", err?.message || err);
    }

    // 1c. Daily model usage analysis: yesterday's calls, cost and latency beside probe results.
    try {
      const { report, generated } = await runDailyUsageAnalysis(db, Date.now());
      if (generated) {
        await tincan.publish("model.usage_report", "pod:pm", {
          date: report.date,
          totals: report.totals,
          recommendations: report.recommendations.slice(0, 10),
          modelsReported: report.models.length,
        });
        console.log(`[governor] usage report ${report.date}: ${report.totals.calls} calls, $${report.totals.costUsd}, ${report.recommendations.length} recommendations`);
      }
    } catch (err: any) {
      console.error("[governor] usage analysis error:", err?.message || err);
    }

    // 2. Poll for pending tasks assigned to this pod
    const messages = await tincan.pollInbox(5);
    for (const msg of messages) {
      if (msg.topic === "task.assigned" && msg.payload) {
        const payload = msg.payload;
        const taskId = payload.taskId || msg.id;
        const now = Date.now();

        await db.prepare(`
          INSERT INTO tasks (task_id, topic, source, spec_json, status, created_at, updated_at)
          VALUES (?, ?, 'factory-hub-mesh', ?, 'running', ?, ?)
          ON CONFLICT(task_id) DO NOTHING
        `)
          .bind(taskId, msg.topic, JSON.stringify(payload.spec || payload), now, now)
          .run();

        const taskRecord: TaskRecord = {
          id: 0,
          taskId,
          topic: msg.topic,
          source: "factory-hub-mesh",
          spec: payload.spec || payload,
          status: "running",
          createdAt: now,
          updatedAt: now,
        };

        try {
          const result = await activeHandler.handle(taskRecord, {
            podConfig: config,
            now,
            db,
            env: env as any,
            publishEvent: async (evTopic, toPod, pl) => {
              await tincan.publish(evTopic, toPod, pl);
            },
          });

          await db.prepare("UPDATE tasks SET status = 'completed', result_json = ?, updated_at = ? WHERE task_id = ?")
            .bind(JSON.stringify(result), Date.now(), taskId)
            .run();
        } catch (err: any) {
          await db.prepare("UPDATE tasks SET status = 'failed', error_message = ?, updated_at = ? WHERE task_id = ?")
            .bind(err?.message || "Execution error", Date.now(), taskId)
            .run();
        }

        // Acknowledge envelope on Factory Hub
        await tincan.acknowledge(msg.id);
      }
    }
  },
};

async function getTasks(db: PodStorage, limit = 50): Promise<TaskRecord[]> {
  try {
    const res = await db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?").bind(limit).all<any>();
    return res.results.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      topic: r.topic,
      source: r.source,
      spec: JSON.parse(r.spec_json),
      status: r.status,
      result: r.result_json ? JSON.parse(r.result_json) : undefined,
      errorMessage: r.error_message,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  } catch {
    return [];
  }
}

async function getMessages(db: PodStorage, limit = 30): Promise<any[]> {
  try {
    const res = await db.prepare("SELECT * FROM tincan_messages ORDER BY created_at DESC LIMIT ?").bind(limit).all<any>();
    return res.results;
  } catch {
    return [];
  }
}

async function logMessage(db: PodStorage, direction: string, topic: string, fromPod: string, toPod: string, payload: any) {
  try {
    const msgId = `tc_pod_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    await db.prepare(`
      INSERT INTO tincan_messages (id, direction, topic, from_pod, to_pod, payload_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'delivered', ?)
    `)
      .bind(msgId, direction, topic, fromPod, toPod, JSON.stringify(payload), Date.now())
      .run();
  } catch {}
}

async function recordPodHeartbeat(db: PodStorage, podId: string, info: Record<string, any>): Promise<void> {
  try {
    const now = Date.now();
    await db.prepare(`
      INSERT INTO pod_info (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `)
      .bind("heartbeat", JSON.stringify({ podId, ...info, updatedAt: now }), now)
      .run();
  } catch (err) {
    console.warn("[worker] Failed to record pod heartbeat locally:", err);
  }
}
