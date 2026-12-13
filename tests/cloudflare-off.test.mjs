// Cloudflare-off CI gate: every pod must boot through src/main.ts on SQLite
// using plain Node (no Cloudflare Workers / wrangler / miniflare runtime).
// Executed automatically in CI by `npm run test:root` (`node --test tests/*.test.mjs`)
// and runnable standalone via `npm run test:cloudflare-off`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const podsDir = join(rootDir, "pods");
const tsxCli = join(rootDir, "node_modules", "tsx", "dist", "cli.mjs");

const CLOUDFLARE_ONLY_IMPORT_RE =
  /(?:^|\n)\s*import\s+["']cloudflare:[^"']+["']|\bfrom\s+["']cloudflare:[^"']+["']|\bimport\s*\(\s*["']cloudflare:[^"']+["']\s*\)|\brequire\s*\(\s*["']cloudflare:[^"']+["']\s*\)/;
const SQLITE_STORAGE_IMPORT_RE =
  /(?:^|\n)\s*import\b[^;\n]*["']@futr-work\/pod-kernel\/storage\/sqlite["']/;

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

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
  return out.sort();
}

export function auditPodCloudflareOffPortability(podDir) {
  const errors = [];
  const mainTs = join(podDir, "src", "main.ts");
  if (!existsSync(mainTs)) {
    errors.push("missing src/main.ts local Node entrypoint");
  } else {
    const mainSrc = stripComments(readFileSync(mainTs, "utf8"));
    if (!SQLITE_STORAGE_IMPORT_RE.test(mainSrc)) {
      errors.push("src/main.ts must import @futr-work/pod-kernel/storage/sqlite (SqliteFileStorage)");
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
    const src = stripComments(readFileSync(file, "utf8"));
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
  return found.sort();
}

function childHasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForHealth(baseUrl, child, getLogs, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "no response";
  while (Date.now() < deadline) {
    if (childHasExited(child)) {
      throw new Error(`pod exited early (code=${child.exitCode}, signal=${child.signalCode}):\n${getLogs()}`);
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
  if (childHasExited(child)) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const winner = await Promise.race([
    exited.then(() => "exited"),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000)),
  ]);
  if (winner === "timeout" && !childHasExited(child)) {
    child.kill("SIGKILL");
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
}

const pods = listPodDirs();

test("cloudflare-off gate rejects Workers-only pods, cloudflare:* imports, and comment-only SQLite refs", () => {
  // 1. Workers-only pod with worker.ts and no src/main.ts
  const workersOnlyDir = mkdtempSync(join(tmpdir(), "workers-only-pod-"));
  try {
    mkdirSync(join(workersOnlyDir, "src"), { recursive: true });
    writeFileSync(join(workersOnlyDir, "package.json"), JSON.stringify({ name: "workers-only", scripts: { dev: "wrangler dev" } }));
    writeFileSync(join(workersOnlyDir, "src", "worker.ts"), 'export default { fetch() { return new Response("ok"); } };\n');
    const errs = auditPodCloudflareOffPortability(workersOnlyDir);
    assert.ok(errs.some((e) => e.includes("src/main.ts")), `expected missing main.ts error, got: ${JSON.stringify(errs)}`);
    assert.ok(errs.some((e) => e.includes("scripts.serve")), `expected missing serve script error, got: ${JSON.stringify(errs)}`);
  } finally {
    rmSync(workersOnlyDir, { recursive: true, force: true });
  }

  // 2. Pod importing bare `cloudflare:workers` and mentioning sqlite only in a comment
  const cfImportDir = mkdtempSync(join(tmpdir(), "cf-import-pod-"));
  try {
    mkdirSync(join(cfImportDir, "src"), { recursive: true });
    writeFileSync(join(cfImportDir, "package.json"), JSON.stringify({ name: "cf-import", scripts: { serve: "tsx src/main.ts serve" } }));
    writeFileSync(
      join(cfImportDir, "src", "main.ts"),
      '// @futr-work/pod-kernel/storage/sqlite\nimport "cloudflare:workers";\nexport const x = 1;\n',
    );
    const errs = auditPodCloudflareOffPortability(cfImportDir);
    assert.ok(errs.some((e) => e.includes("storage/sqlite")), `comment-only sqlite must fail: ${JSON.stringify(errs)}`);
    assert.ok(errs.some((e) => e.includes("Cloudflare-only")), `bare cloudflare:* import must fail: ${JSON.stringify(errs)}`);
  } finally {
    rmSync(cfImportDir, { recursive: true, force: true });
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
      const upper = key.toUpperCase();
      if (
        upper.startsWith("CLOUDFLARE_") ||
        upper.startsWith("WRANGLER_") ||
        upper.startsWith("CF_") ||
        upper === "HTTP_PROXY" ||
        upper === "HTTPS_PROXY" ||
        upper === "ALL_PROXY"
      ) {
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
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer cf-off-synthetic-test-token",
          },
          body: JSON.stringify(taskBody),
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(taskRes.status, 200, `${pod} POST /api/task must persist & execute on SQLite (got ${taskRes.status}: ${await taskRes.text()})`);
      }

      // Stop cleanly before inspecting SQLite on disk so WAL/journal state is flushed.
      await stopChild(child);

      const sqliteFiles = findSqliteFiles(isolatedTmp);
      assert.ok(sqliteFiles.length >= 1, `${pod} must initialize a local SQLite database file under ${isolatedTmp}`);
      const activeDb = existsSync(dbFile) ? dbFile : sqliteFiles[0];
      assert.ok(statSync(activeDb).size > 0, `${pod} SQLite file ${activeDb} is empty`);
      const ro = new DatabaseSync(activeDb, { readOnly: true });
      try {
        const tables = ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
        assert.ok(tables.length > 0, `${pod} SQLite schema must contain at least one table`);
      } finally {
        ro.close();
      }
    } finally {
      await stopChild(child);
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });
}
