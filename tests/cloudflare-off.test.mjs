// Cloudflare-off CI gate: every pod must boot through src/main.ts on SQLite
// using plain Node (no Cloudflare Workers / wrangler / miniflare runtime).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const podsDir = join(rootDir, "pods");
const tsxCli = join(rootDir, "node_modules", "tsx", "dist", "cli.mjs");

const CLOUDFLARE_ONLY_IMPORT_RE = /\bfrom\s+["']cloudflare:[^"']+["']|\bimport\s*\(\s*["']cloudflare:[^"']+["']\s*\)|\brequire\s*\(\s*["']cloudflare:[^"']+["']\s*\)/;
const SQLITE_STORAGE_IMPORT_RE = /@futr-work\/pod-kernel\/storage\/sqlite/;

function listPodDirs() {
  return readdirSync(podsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function collectSourceFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(?:[cm]?ts|[cm]?js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function auditPodCloudflareOffPortability(podDir) {
  const errors = [];
  const mainTs = join(podDir, "src", "main.ts");
  if (!existsSync(mainTs)) {
    errors.push("missing src/main.ts local Node entrypoint");
  } else {
    const mainSrc = readFileSync(mainTs, "utf8");
    if (!SQLITE_STORAGE_IMPORT_RE.test(mainSrc)) {
      errors.push("src/main.ts must use @futr-work/pod-kernel/storage/sqlite (SqliteFileStorage)");
    }
    if (CLOUDFLARE_ONLY_IMPORT_RE.test(mainSrc)) {
      errors.push("src/main.ts imports Cloudflare-only runtime module");
    }
  }
  const pkgPath = join(podDir, "package.json");
  if (!existsSync(pkgPath)) {
    errors.push("missing package.json");
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const serveScript = pkg?.scripts?.serve ?? "";
    if (!serveScript.includes("src/main.ts")) {
      errors.push(`package.json scripts.serve must invoke src/main.ts (got: ${JSON.stringify(serveScript)})`);
    }
  }
  for (const file of collectSourceFiles(join(podDir, "src"))) {
    const src = readFileSync(file, "utf8");
    if (CLOUDFLARE_ONLY_IMPORT_RE.test(src)) {
      errors.push(`${file} imports a Cloudflare-only runtime module`);
    }
  }
  return errors;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findSqliteFiles(dir) {
  const found = [];
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findSqliteFiles(full));
    } else if (entry.name.endsWith(".sqlite")) {
      found.push(full);
    }
  }
  return found;
}

async function waitForHealth(baseUrl, child, getLogs, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "no response";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`pod exited early with code ${child.exitCode}:\n${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.status === 200) {
        return await res.json();
      }
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${baseUrl}/health (${lastErr}):\n${getLogs()}`);
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const winner = await Promise.race([
    exited.then(() => "exited"),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000)),
  ]);
  if (winner === "timeout" && child.exitCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

const pods = listPodDirs();

test("cloudflare-off gate rejects a Workers-only pod without src/main.ts or SQLite", () => {
  const fakeDir = mkdtempSync(join(tmpdir(), "workers-only-pod-"));
  try {
    const errs = auditPodCloudflareOffPortability(fakeDir);
    assert.ok(errs.length >= 2, `expected portability errors, got: ${JSON.stringify(errs)}`);
    assert.ok(errs.some((e) => e.includes("src/main.ts")), "must fail when src/main.ts is missing");
  } finally {
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("at least one pod exists under pods/", () => {
  assert.ok(pods.length > 0, "expected pods/* directories");
  assert.ok(existsSync(tsxCli), `expected local tsx CLI at ${tsxCli}`);
});

for (const pod of pods) {
  test(`cloudflare-off: ${pod} boots via src/main.ts on SQLite with zero Workers runtime`, async () => {
    const podDir = join(podsDir, pod);
    const staticErrors = auditPodCloudflareOffPortability(podDir);
    assert.deepEqual(staticErrors, [], `${pod} failed static Cloudflare-off audit: ${staticErrors.join("; ")}`);

    const port = await findFreePort();
    const isolatedTmp = mkdtempSync(join(tmpdir(), `cf-off-${pod}-`));
    const dbFile = join(isolatedTmp, `${pod}.sqlite`);
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith("CLOUDFLARE_") || key.startsWith("WRANGLER_") || key.startsWith("CF_")) {
        delete cleanEnv[key];
      }
    }
    cleanEnv.PORT = String(port);
    cleanEnv.TMPDIR = isolatedTmp;
    cleanEnv.POD_ID = `cf-off-${pod}`;
    cleanEnv.MEASUREMENT_DB_PATH = dbFile;
    cleanEnv.ACCOUNTS_DB_PATH = dbFile;
    const scopedToken = "cf-off-scoped-test-token";
    const scopedSha = createHash("sha256").update(scopedToken).digest("hex");
    cleanEnv.FACTORY_HUB_TOKEN = "cf-off-synthetic-test-token";
    cleanEnv.SCOPED_CALLER_GRANTS = JSON.stringify([
      {
        callerId: "cf-off-ci",
        tokenSha256: scopedSha,
        grants: [{ tenantId: "cf-off-tenant", resourceIds: ["*"], actions: ["read", "write"] }],
      },
    ]);
    cleanEnv.HUB_URL = "http://127.0.0.1:9";

    const logs = [];
    const child = spawn(process.execPath, [tsxCli, "src/main.ts", "serve"], {
      cwd: podDir,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => logs.push(chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => logs.push(chunk.toString("utf8")));
    const getLogs = () => logs.join("").slice(-4000);

    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const health = await waitForHealth(baseUrl, child, getLogs);
      assert.equal(health.status, "healthy", `${pod} /health must report healthy: ${JSON.stringify(health)}`);

      const sqliteFiles = findSqliteFiles(isolatedTmp);
      assert.ok(sqliteFiles.length >= 1, `${pod} must initialize a local SQLite database file under ${isolatedTmp}`);
      const activeDb = sqliteFiles[0];
      assert.ok(statSync(activeDb).size > 0, `${pod} SQLite file ${activeDb} is empty`);
      const ro = new DatabaseSync(activeDb, { readOnly: true });
      try {
        const tables = ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
        assert.ok(tables.length > 0, `${pod} SQLite schema must contain at least one table`);
      } finally {
        ro.close();
      }

      if (pod === "accounts" || pod === "measurement") {
        const apiPath = pod === "accounts"
          ? "/api/accounts/principals?tenantId=cf-off-tenant"
          : "/api/measurement/collectors/status?tenantId=cf-off-tenant";
        const unauthRes = await fetch(`${baseUrl}${apiPath}`, { signal: AbortSignal.timeout(3000) });
        assert.equal(unauthRes.status, 401, `${pod} ${apiPath} must enforce auth on local SQLite runtime`);
        const authRes = await fetch(`${baseUrl}${apiPath}`, {
          headers: { Authorization: `Bearer ${scopedToken}` },
          signal: AbortSignal.timeout(3000),
        });
        assert.equal(authRes.status, 200, `${pod} authenticated ${apiPath} failed on local SQLite runtime (got ${authRes.status}: ${await authRes.text()})`);
      } else {
        const rootRes = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(3000) });
        assert.equal(rootRes.status, 200, `${pod} GET / must return 200 HTML`);
        const taskBody = pod === "model-governor"
          ? {
              taskId: `cf_off_${pod}_1`,
              topic: "model.track_usage",
              source: "cloudflare-off-test",
              spec: { podId: `cf-off-${pod}`, modelId: "synthetic-model", provider: "synthetic", promptTokens: 10, completionTokens: 5, latencyMs: 12 },
            }
          : {
              taskId: `cf_off_${pod}_1`,
              topic: "cloudflare.off.ci",
              source: "cloudflare-off-test",
              spec: { probe: true, pod },
            };
        const taskRes = await fetch(`${baseUrl}/api/task`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(taskBody),
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(taskRes.status, 200, `${pod} POST /api/task must persist & execute on SQLite (got ${taskRes.status}: ${await taskRes.text()})`);
      }
    } finally {
      await stopChild(child);
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });
}
