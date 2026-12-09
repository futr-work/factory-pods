import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { loadPodConfig } from "../src/config.js";
import { DefaultPodHandler } from "../src/handler.js";
import { renderPodUiHtml } from "../src/ui.js";
import { TaskRecord } from "../src/types.js";

describe("Factory Pod Template Test Suite", () => {
  test("1. loadPodConfig applies defaults and environment overrides", () => {
    const config = loadPodConfig({
      POD_ID: "authority-seo-pod",
      POD_NAME: "Authority SEO Pod",
      POD_ROLE: "seo",
      POD_LOB: "authority-network",
      POD_CAPABILITIES: "keyword_clustering,schema_org",
    });

    assert.equal(config.id, "authority-seo-pod");
    assert.equal(config.name, "Authority SEO Pod");
    assert.equal(config.role, "seo");
    assert.equal(config.lob, "authority-network");
    assert.deepEqual(config.capabilities, ["keyword_clustering", "schema_org"]);
  });

  test("2. DefaultPodHandler executes task and reports progress", async () => {
    const handler = new DefaultPodHandler();
    const config = loadPodConfig();
    let publishedTopic = "";

    const task: TaskRecord = {
      id: 1,
      taskId: "task_test_101",
      topic: "seo.audit",
      source: "unit-test",
      spec: { domain: "landscaping.example.com" },
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const res = await handler.handle(task, {
      podConfig: config,
      now: Date.now(),
      publishEvent: async (topic, toPod, payload) => {
        publishedTopic = topic;
      },
    });

    assert.equal(res.taskId, "task_test_101");
    assert.equal(res.role, config.role);
    assert.equal(publishedTopic, "task.completed");
  });

  test("3. renderPodUiHtml produces valid cockpit markup", () => {
    const config = loadPodConfig();
    const html = renderPodUiHtml(config, []);

    assert.equal(html.includes("Factory Pod Cockpit"), true);
    assert.equal(html.includes("LOB:"), true);
    assert.equal(html.includes("Task Execution Ledger"), true);
  });

  test("4. AuthoritySeoPodHandler generates 2026 AI crawler governance robots.txt", () => {
    const handler = new DefaultPodHandler();
    const res = handler.generateRobotsTxt({ domain: "loans.example.com", allowAiSearch: true, allowAiTraining: false });

    assert.equal(res.robotsTxt.includes("User-agent: PerplexityBot"), true);
    assert.equal(res.robotsTxt.includes("User-agent: OAI-SearchBot"), true);
    assert.equal(res.robotsTxt.includes("User-agent: GPTBot\nUser-agent: CCBot\nUser-agent: Bytespider"), true);
    assert.equal(res.robotsTxt.includes("Sitemap: https://loans.example.com/sitemap.xml"), true);
    assert.equal(res.robotsTxt.includes("ai-train=no"), true);
  });

  test("4b. robots.txt allows AI training crawlers by default and repeats private paths per group", () => {
    const handler = new DefaultPodHandler();
    const res = handler.generateRobotsTxt({ domain: "quotes.example.com", disallowPaths: ["/quiz/start"] });
    const groups = res.robotsTxt.split("\n\n").filter((block) => block.includes("User-agent:"));

    assert.equal(res.robotsTxt.includes("Content-Signal: search=yes, ai-input=yes, ai-train=yes"), true);
    assert.equal(/^Disallow: \/$/m.test(res.robotsTxt), false);
    for (const agent of ["GPTBot", "ClaudeBot", "Google-Extended", "CCBot", "Googlebot", "OAI-SearchBot", "*"]) {
      const block = groups.find((g) => g.split("\n").includes(`User-agent: ${agent}`));
      assert.ok(block, agent);
      assert.match(block, /^Allow: \/$/m, agent);
      assert.match(block, /^Disallow: \/quiz\/start$/m, agent);
    }
    assert.match(res.summary, /Training Scrapers: ALLOWED/);
  });

  test("4c. IndexNow submission refuses to run without a configured key", async () => {
    const handler = new DefaultPodHandler();
    const res = await handler.submitIndexNow({ domain: "quotes.example.com", urls: ["https://quotes.example.com/"] }, { env: {} } as any);
    assert.equal(res.success, false);
    assert.equal(res.status, 400);
  });

  test("5. AuthoritySeoPodHandler generates schema.org JSON-LD", () => {
    const handler = new DefaultPodHandler();
    const schema = handler.generateSchemaJsonLd({
      type: "Organization",
      domain: "capital.example.com",
      name: "Example Capital Partners",
      description: "Direct middle-market private lending.",
      url: "https://capital.example.com",
    });

    assert.equal(schema["@context"], "https://schema.org");
    assert.equal(schema["@type"], "Organization");
    assert.equal(schema.name, "Example Capital Partners");
  });

  test("6. AuthoritySeoPodHandler audits and optimizes meta tags", () => {
    const handler = new DefaultPodHandler();
    const meta = handler.auditAndOptimizeMeta({
      title: "Commercial Equipment Financing & Bridge Loans | Example Capital",
      description: "Example Capital provides flexible commercial equipment financing and quick bridge loans with transparent terms for growing enterprises.",
      targetKeyword: "Commercial Equipment Financing",
      url: "https://capital.example.com/equipment-financing",
    });

    assert.equal(meta.title.hasKeyword, true);
    assert.equal(meta.title.optimalLength, true);
    assert.equal(meta.description.hasKeyword, true);
    assert.equal(meta.score, 100);
  });

  test("7. AuthoritySeoPodHandler executes submitIndexNow via handler", async () => {
    const handler = new DefaultPodHandler();
    const task: TaskRecord = {
      id: 2,
      taskId: "task_indexnow_01",
      topic: "seo.submit_indexnow",
      source: "cron",
      spec: {
        domain: "clinic.example.com",
        urls: ["https://clinic.example.com/guides/glp-1-care-cycle"],
      },
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const sent: { url: string; body: { urlList: string[] } }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response("", { status: 200 });
    }) as typeof fetch;
    let res;
    try {
      res = await handler.handle(task, {
        podConfig: loadPodConfig(),
        now: Date.now(),
        publishEvent: async () => {},
        env: { INDEXNOW_KEY: "test-indexnow-key-0000000000000000" },
      });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(res.result.host, "clinic.example.com");
    assert.equal(res.result.submitted, 1);
    assert.equal(res.result.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "https://api.indexnow.org/IndexNow");
    assert.deepEqual(sent[0].body.urlList, ["https://clinic.example.com/guides/glp-1-care-cycle"]);
  });

  test("8. AuthoritySeoPodHandler executes searchGoogleSerp with env api key", async () => {
    const handler = new DefaultPodHandler();
    const task: TaskRecord = {
      id: 3,
      taskId: "task_serp_01",
      topic: "seo.google_serp",
      source: "test",
      spec: { query: "online glp-1 prescription" },
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Fails closed if no key is supplied
    await assert.rejects(
      () => handler.handle(task, { podConfig: loadPodConfig(), now: Date.now(), publishEvent: async () => {} }),
      /SERPER_API_KEY is required/
    );
  });
});

describe("cockpit renders caller-supplied task fields as text", () => {
  test("a hostile taskId or status cannot add markup, and only the nonced script runs", () => {
    const config = loadPodConfig();
    const payload = '<img src=x onerror=alert(1)>';
    const tasks = [
      { id: 1, taskId: payload, topic: "t", source: "api", spec: {}, status: payload, retryCount: 0, maxRetries: 3, createdAt: 0, updatedAt: 0 },
      { id: 2, taskId: 42, topic: "t", source: "api", spec: {}, status: "completed", retryCount: 0, maxRetries: 3, createdAt: 0, updatedAt: 0 },
    ] as any;
    const html = renderPodUiHtml(config, tasks, [], null, "n0nce");
    assert.ok(!html.includes(payload), "payload is escaped");
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(html.includes(">42<"), "non-string ids still render");
    assert.ok(html.includes('<script nonce="n0nce">'));
    assert.doesNotMatch(html, /\son[a-z]+="/, "no inline handlers, which the CSP would block");
  });
});
