// Scaffolding and packaging must never ship operator-local state: env files, local D1 databases,
// build output, installed dependencies or VCS metadata. Every probe runs on a throwaway copy of the
// repository so nothing here reads or writes the real checkout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SENTINEL = "fp-sentinel-operator-local-do-not-ship";
const TEMPLATES = ["starter", "model-governor", "sentinel-radar", "authority-seo", "measurement", "accounts"];

function scratch(prefix) {
  return mkdtempSync(join(tmpdir(), `factory-pods-${prefix}-`));
}

// Copy the repository without installed dependencies, VCS data or generated template bundles.
function copyRepo(dest) {
  cpSync(repoRoot, dest, {
    recursive: true,
    filter: (src) => {
      const rel = relative(repoRoot, src);
      if (!rel) return true;
      return !/^(?:node_modules|\.git|dist|\.wrangler)(?:\/|$)/.test(rel) && !rel.startsWith(join("packages", "create-factory-pod", "templates"));
    },
  });
}

// Plant every operator-local artifact the filters must drop. `.dev.vars.example` must survive.
function plantOperatorLocal(podDir) {
  const write = (name, body) => writeFileSync(join(podDir, name), body);
  write(".env", `SECRET=${SENTINEL}\n`);
  write(".env.local", `SECRET=${SENTINEL}\n`);
  write(".env.production", `SECRET=${SENTINEL}\n`);
  write(".dev.vars", `FACTORY_HUB_TOKEN=${SENTINEL}\n`);
  write(".dev.vars.production", `FACTORY_HUB_TOKEN=${SENTINEL}\n`);
  write("package-lock.json", `{"sentinel":"${SENTINEL}"}\n`);
  write("debug.log", `${SENTINEL}\n`);
  write(".DS_Store", SENTINEL);
  mkdirSync(join(podDir, "data"), { recursive: true });
  writeFileSync(join(podDir, "data", "pod.sqlite"), SENTINEL);
  writeFileSync(join(podDir, "data", "pod.sqlite-wal"), SENTINEL);
  mkdirSync(join(podDir, ".wrangler", "state"), { recursive: true });
  writeFileSync(join(podDir, ".wrangler", "state", "kv.json"), `{"sentinel":"${SENTINEL}"}`);
  mkdirSync(join(podDir, "dist"), { recursive: true });
  writeFileSync(join(podDir, "dist", "worker.js"), `// ${SENTINEL}`);
  mkdirSync(join(podDir, "node_modules", "planted"), { recursive: true });
  writeFileSync(join(podDir, "node_modules", "planted", "index.js"), `// ${SENTINEL}`);
}

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(root, full));
    }
  };
  walk(root);
  return out;
}

function assertNoSentinel(root, label) {
  const leaked = listFiles(root).filter((file) => {
    try {
      return readFileSync(join(root, file), "utf8").includes(SENTINEL);
    } catch {
      return false;
    }
  });
  assert.deepEqual(leaked, [], `${label}: operator-local files leaked into the scaffold output`);
}

// Only the deployable pod content may survive a copy: sources, migrations, config, tests, example env.
function assertRuntimeSurvived(sourceDir, out, label) {
  const expected = ["pod.toml", "wrangler.jsonc", "package.json", "tsconfig.json", ".dev.vars.example", "src/main.ts"];
  if (existsSync(join(sourceDir, "src", "mcp.ts"))) expected.push("src/mcp.ts");
  if (existsSync(join(sourceDir, "migrations"))) expected.push("migrations");
  if (existsSync(join(sourceDir, "schema.sql"))) expected.push("schema.sql");
  for (const file of expected) assert.ok(existsSync(join(out, file)), `${label}: ${file} missing from output`);

  const tests = listFiles(out).filter((f) => f.startsWith("tests/") && f.endsWith(".test.ts"));
  assert.ok(tests.length > 0, `${label}: no TypeScript tests survived`);
}

for (const template of TEMPLATES) {
  test(`create-factory-pod ships no operator-local files for ${template}`, () => {
    const work = scratch(`create-${template}`);
    try {
      const repo = join(work, "repo");
      copyRepo(repo);
      const source = join(repo, "pods", template);
      plantOperatorLocal(source);
      const out = join(work, `probe-${template}`);
      execFileSync(process.execPath, [join(repo, "packages/create-factory-pod/bin/create.js"), out, "--template", template], {
        cwd: repo,
        stdio: "pipe",
      });
      const label = `create.js ${template}`;
      assertNoSentinel(out, label);
      assertRuntimeSurvived(source, out, label);

      const podName = basename(out);
      const wrangler = readFileSync(join(out, "wrangler.jsonc"), "utf8");
      assert.match(wrangler, new RegExp(`"name":\\s*"${podName}"`), `${label}: worker name not rewritten`);
      assert.match(wrangler, new RegExp(`"database_name":\\s*"${podName}-db"`), `${label}: database name not rewritten`);

      // A fresh local auth token is generated, and it is never the planted one.
      const devVars = readFileSync(join(out, ".dev.vars"), "utf8");
      assert.match(devVars, /^FACTORY_HUB_TOKEN=[0-9a-f]{64}$/m, `${label}: .dev.vars must carry a fresh token`);
      assert.ok(!devVars.includes(SENTINEL), `${label}: .dev.vars reused the planted token`);

      assert.ok(existsSync(join(out, "tests", "support", "no-network.mjs")), `${label}: network guard missing`);
      assert.equal(JSON.parse(readFileSync(join(out, "package.json"), "utf8")).scripts.scaffold, undefined, `${label}: nested scaffold script survived`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
}

for (const template of TEMPLATES.filter((name) => name !== "measurement" && name !== "accounts")) {
  test(`in-pod scaffolder ships no operator-local files for ${template}`, () => {
    const work = scratch(`scaffold-${template}`);
    try {
      const repo = join(work, "repo");
      copyRepo(repo);
      const podDir = join(repo, "pods", template);
      plantOperatorLocal(podDir);
      const out = join(work, `probe-${template}`);
      execFileSync(
        process.execPath,
        [join(podDir, "bin", "scaffold.js"), "--name", `probe-${template}`, "--role", "probe", "--domain", "test", "--out", out, "--no-db"],
        { cwd: podDir, stdio: "pipe" },
      );
      const label = `scaffold.js ${template}`;
      assertNoSentinel(out, label);
      assertRuntimeSurvived(podDir, out, label);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
}

test("bundle-templates ships no operator-local files", () => {
  const work = scratch("bundle");
  try {
    const repo = join(work, "repo");
    copyRepo(repo);
    for (const template of TEMPLATES) plantOperatorLocal(join(repo, "pods", template));
    const pkgDir = join(repo, "packages", "create-factory-pod");
    execFileSync(process.execPath, [join(pkgDir, "bin", "bundle-templates.js")], { cwd: pkgDir, stdio: "pipe" });

    const templatesDir = join(pkgDir, "templates");
    assertNoSentinel(templatesDir, "bundle-templates.js");
    for (const template of TEMPLATES) {
      const dir = join(templatesDir, template);
      assert.ok(existsSync(join(dir, "src", "main.ts")), `bundle-templates.js: ${template} lost src/main.ts`);
      assert.ok(existsSync(join(dir, ".dev.vars.example")), `bundle-templates.js: ${template} lost .dev.vars.example`);
      assert.ok(existsSync(join(dir, "tests")), `bundle-templates.js: ${template} lost its tests`);
    }
    assert.ok(existsSync(join(templatesDir, "_support", "no-network.mjs")), "bundle-templates.js: _support guard missing");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("relative Markdown links resolve", () => {
  const files = execFileSync("git", ["ls-files", "*.md"], { cwd: repoRoot, encoding: "utf8" }).split("\n").filter(Boolean);
  const broken = [];
  for (const file of files) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    const dir = dirname(join(repoRoot, file));
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const path = target.split("#")[0];
      if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path)) continue;
      if (!existsSync(join(dir, decodeURIComponent(path)))) broken.push(`${file}: ${target}`);
    }
  }
  assert.deepEqual(broken, [], "broken relative Markdown links");
});
