import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { loadPodConfig } from "../src/config.js";
import { DefaultPodHandler } from "../src/handler.js";
import { renderPodUiHtml } from "../src/ui.js";
import { TaskRecord } from "../src/types.js";

describe("Autonomous Worker Pod Chassis Test Suite", () => {
  test("1. loadPodConfig applies defaults and environment overrides", () => {
    const config = loadPodConfig({
      POD_ID: "sample-worker-pod",
      POD_NAME: "Sample Worker Pod",
      POD_ROLE: "worker",
      POD_DOMAIN: "telemetry",
      POD_CAPABILITIES: "data_processing,stream_filtering",
    });

    assert.equal(config.id, "sample-worker-pod");
    assert.equal(config.name, "Sample Worker Pod");
    assert.equal(config.role, "worker");
    assert.equal(config.lob, "telemetry");
    assert.deepEqual(config.capabilities, ["data_processing", "stream_filtering"]);
  });

  test("2. Governor handler refuses to answer without storage (no fabricated fallback)", async () => {
    const handler = new DefaultPodHandler();
    const config = loadPodConfig();
    let publishedTopic = "";

    const task: TaskRecord = {
      id: 1,
      taskId: "task_test_101",
      topic: "data.process",
      source: "unit-test",
      spec: { recordId: "rec_101" },
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await assert.rejects(
      handler.handle(task, {
        podConfig: config,
        now: Date.now(),
        publishEvent: async (topic) => {
          publishedTopic = topic;
        },
      }),
      /needs D1/,
    );
    assert.equal(publishedTopic, "", "nothing published without real data");
  });

  test("3. renderPodUiHtml produces valid cockpit markup", () => {
    const config = loadPodConfig();
    const html = renderPodUiHtml(config, []);

    assert.equal(html.includes("Worker Pod Cockpit"), true);
    assert.equal(html.includes("DOMAIN:"), true);
    assert.equal(html.includes("Task Execution Ledger"), true);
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
    const html = renderPodUiHtml(config, tasks, [], undefined, [], null, null, "n0nce");
    assert.ok(!html.includes(payload), "payload is escaped");
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(html.includes(">42<"), "non-string ids still render");
    assert.ok(html.includes('<script nonce="n0nce">'));
    assert.doesNotMatch(html, /\son[a-z]+="/, "no inline handlers, which the CSP would block");
  });
});
