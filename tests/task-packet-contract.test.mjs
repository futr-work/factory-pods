import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = join(rootDir, "contracts", "task-packet.v1.json");

test("contracts/task-packet.v1.json is a valid closed JSON Schema contract", () => {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.title, "TaskPacketV1");
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.schemaVersion.const, "task-packet.v1");

  for (const field of [
    "schemaVersion", "taskId", "scope", "repo", "host",
    "originSurface", "status", "sourceCaptureId", "evidence",
    "createdAt", "updatedAt",
  ]) {
    assert.ok(schema.required.includes(field), `required missing ${field}`);
    assert.ok(schema.properties[field], `properties missing ${field}`);
  }

  const taskIdRe = new RegExp(schema.properties.taskId.pattern);
  assert.equal(taskIdRe.test("tsk_0123456789abcdef"), true);
  assert.equal(taskIdRe.test("202611282354-inbox-19b025c8"), true);
  assert.equal(taskIdRe.test("202611282354-inbox-19b025c8-2"), true);
  assert.equal(taskIdRe.test("6072876"), false);
  assert.equal(taskIdRe.test("task_repo_1_12345"), false);
});
