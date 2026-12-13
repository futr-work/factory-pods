import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TASK_PACKET_SCHEMA_VERSION,
  TASK_ID_RE,
  ZID_RE,
  ORIGIN_SURFACES,
  TASK_PACKET_STATUSES,
  mintTaskId,
  mintZid,
  resolveZidCollisions,
  createTaskPacket,
  validateTaskPacket,
} from "../src/task-packet.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("task-packet.v1 deterministic identity & validation", () => {
  it("mints deterministic, idempotent tsk_ IDs across retries and timezone offsets", () => {
    const a = mintTaskId({
      originSurface: "inbox",
      sourceCaptureId: "capture-001",
      repo: "example-org/sample-repo",
      createdAt: "2026-11-28T23:54:00.000Z",
    });
    const b = mintTaskId({
      originSurface: "inbox",
      sourceCaptureId: "capture-001",
      repo: "example-org/sample-repo",
      createdAt: "2026-11-28T15:54:00-08:00",
    });
    assert.equal(a, b);
    assert.match(a, /^tsk_[a-f0-9]{16}$/);

    const differentCapture = mintTaskId({
      originSurface: "inbox",
      sourceCaptureId: "capture-002",
      repo: "example-org/sample-repo",
      createdAt: "2026-11-28T23:54:00.000Z",
    });
    assert.notEqual(a, differentCapture);
  });

  it("mints deterministic Zettelkasten zids and resolves same-minute collisions by full hash order", () => {
    const h1 = "19b025c8" + "a".repeat(56);
    const h2 = "19b025c8" + "b".repeat(56);
    const h3 = "19b025c8" + "0".repeat(56);
    assert.equal(
      mintZid({ createdAt: "2026-11-28T23:54:12Z", source: "inbox", contentHash: h1 }),
      "202611282354-inbox-19b025c8",
    );
    assert.equal(
      mintZid({ createdAt: "2026-11-28T23:54:12Z", source: "inbox", contentHash: h1, collisionIndex: 2 }),
      "202611282354-inbox-19b025c8-2",
    );

    const mapForward = resolveZidCollisions([
      { createdAt: "2026-11-28T23:54:00Z", source: "inbox", contentHash: h1 },
      { createdAt: "2026-11-28T23:54:45Z", source: "inbox", contentHash: h2 },
      { createdAt: "2026-11-28T23:54:10Z", source: "inbox", contentHash: h3 },
    ]);
    const mapReverse = resolveZidCollisions([
      { createdAt: "2026-11-28T23:54:45Z", source: "inbox", contentHash: h2 },
      { createdAt: "2026-11-28T23:54:10Z", source: "inbox", contentHash: h3 },
      { createdAt: "2026-11-28T23:54:00Z", source: "inbox", contentHash: h1 },
    ]);
    assert.deepEqual([...mapForward.entries()].sort(), [...mapReverse.entries()].sort());
    assert.equal(mapForward.get(`202611282354|inbox|${h3}`), "202611282354-inbox-19b025c8");
    assert.equal(mapForward.get(`202611282354|inbox|${h1}`), "202611282354-inbox-19b025c8-2");
    assert.equal(mapForward.get(`202611282354|inbox|${h2}`), "202611282354-inbox-19b025c8-3");
  });

  it("creates and validates full task-packet.v1 payloads for both tsk_ and zid schemes", () => {
    const contentHash = "19b025c8" + "f".repeat(56);
    const tskPacket = createTaskPacket({
      scope: "Implement task-packet.v1 schema",
      repo: "futr-work/factory-pods",
      host: "worker-01",
      originSurface: "inbox",
      status: "classified",
      sourceCaptureId: "inbox-" + contentHash,
      createdAt: "2026-11-28T23:54:00Z",
      contentHash,
      classificationReceipt: {
        receiptId: "cls_001",
        decision: "work",
        digest: "a".repeat(64),
        classifiedAt: "2026-11-28T23:54:05Z",
      },
      issueLink: {
        provider: "github",
        ref: "futr-work/factory-pods#101",
        url: "https://github.com/futr-work/factory-pods/issues/101",
      },
      hubNote: {
        zid: "202611282354-inbox-19b025c8",
        owner: "coordinator-1",
        contributors: ["worker-1", "verifier-1"],
      },
      evidence: [
        {
          kind: "receipt",
          ref: "runs/2026-11/sample/receipt.json",
          sha256: "b".repeat(64),
          recordedAt: "2026-11-28T23:55:00Z",
        },
      ],
    });
    assert.equal(tskPacket.schemaVersion, TASK_PACKET_SCHEMA_VERSION);
    assert.match(tskPacket.taskId, /^tsk_[a-f0-9]{16}$/);
    assert.equal(tskPacket.zid, "202611282354-inbox-19b025c8");
    assert.equal(validateTaskPacket(tskPacket).valid, true);

    const zidPacket = createTaskPacket({
      scope: "Hub-keyed task",
      repo: "futr-work/factory-pods",
      host: "worker-01",
      originSurface: "voice",
      sourceCaptureId: "voice-cap-1",
      createdAt: "2026-11-28T23:54:00Z",
      idScheme: "zid",
      contentHash,
    });
    assert.equal(zidPacket.taskId, "202611282354-voice-19b025c8");
    assert.equal(zidPacket.zid, "202611282354-voice-19b025c8");
    assert.equal(validateTaskPacket(zidPacket).valid, true);
  });

  it("rejects opaque row counters, unknown fields, and inverted timestamps", () => {
    const valid = createTaskPacket({
      scope: "Baseline task",
      repo: "futr-work/factory-pods",
      host: "worker-01",
      originSurface: "cli",
      sourceCaptureId: "cap-1",
      createdAt: "2026-11-28T23:54:00Z",
    });

    assert.equal(validateTaskPacket({ ...valid, taskId: "6072876" }).valid, false);
    assert.equal(validateTaskPacket({ ...valid, unexpectedField: true }).valid, false);
    assert.equal(validateTaskPacket({ ...valid, updatedAt: "2026-11-28T23:53:00Z" }).valid, false);
    assert.equal(validateTaskPacket({ ...valid, repo: "not-a-repo" }).valid, false);
    assert.equal(
      validateTaskPacket({
        ...valid,
        taskId: "202611282354-inbox-19b025c8",
        zid: "202611282354-voice-aaaaaaaa",
      }).valid,
      false,
    );
    assert.equal(
      validateTaskPacket({
        ...valid,
        hubNote: { zid: "202611282354-inbox-19b025c8", contributors: ["a", "a"] },
      }).valid,
      false,
    );
  });

  it("rejects timezone-less timestamps and unsupported idScheme values", () => {
    assert.throws(
      () =>
        mintTaskId({
          originSurface: "inbox",
          sourceCaptureId: "cap-1",
          repo: "futr-work/factory-pods",
          createdAt: "2026-11-28T23:54:00",
        }),
      /explicit timezone offset/,
    );
    assert.throws(
      () =>
        mintZid({
          createdAt: "2026-11-28T23:54:00",
          source: "inbox",
          contentHash: "a".repeat(64),
        }),
      /explicit timezone offset/,
    );
    assert.throws(
      () =>
        createTaskPacket({
          scope: "Bad scheme",
          repo: "futr-work/factory-pods",
          host: "worker-01",
          originSurface: "cli",
          sourceCaptureId: "cap-1",
          createdAt: "2026-11-28T23:54:00Z",
          idScheme: "bogus" as "tsk",
        }),
      /Unsupported idScheme/,
    );
  });

  it("stays aligned with contracts/task-packet.v1.json", () => {
    const schema = JSON.parse(readFileSync(join(REPO_ROOT, "contracts", "task-packet.v1.json"), "utf8"));
    assert.equal(schema.properties.schemaVersion.const, TASK_PACKET_SCHEMA_VERSION);
    assert.equal(schema.properties.taskId.pattern, TASK_ID_RE.source);
    assert.equal(schema.properties.zid.pattern, ZID_RE.source);
    assert.deepEqual(schema.properties.originSurface.enum, [...ORIGIN_SURFACES]);
    assert.deepEqual(schema.properties.status.enum, [...TASK_PACKET_STATUSES]);
  });
});
