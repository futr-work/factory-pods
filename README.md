[![Factory Pods by Futr Work — the open-source toolkit for modular AI pods](./factory-pods-banner.png)](https://futr.work/)

# Factory Pods

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![MCP Spec](https://img.shields.io/badge/MCP-2026--07--28-orange.svg)](docs/pod-contract.md)
[![npm](https://img.shields.io/npm/v/@futr-work/pod-kernel.svg?label=%40futr-work%2Fpod-kernel)](https://www.npmjs.com/package/@futr-work/pod-kernel)
[![CI](https://github.com/futr-work/factory-pods/actions/workflows/ci.yml/badge.svg)](https://github.com/futr-work/factory-pods/actions/workflows/ci.yml)
[![futr.work](https://img.shields.io/badge/by-futr.work-black.svg)](https://futr.work)

> **Autonomous edge workers with durable state, a shared auth gate, and an MCP interface, deployed to Cloudflare with no servers to run.**

Factory Pods is Futr Work’s open-source TypeScript toolkit for building workers on Cloudflare. Start with a
reference pod, run it locally, and deploy it to your own account. Each pod keeps its own state in D1.

**What this repository ships:** six runnable reference templates (`starter`, `model-governor`, `sentinel-radar`,
`authority-seo`, `measurement`, `accounts`), the `@futr-work/pod-kernel` runtime, and the `create-factory-pod`
scaffolder. Everything here is MIT-licensed source you run yourself.

**What it does not ship:** the twelve hosted business products (voice receptionist, missed-call text-back, review
booster, and so on) described at [futr.work/pods](https://futr.work/pods). Those are operated services built on this
toolkit, not pod sources in this repository. The reference templates are infrastructure examples; they are not
drop-in copies of the hosted products.

[View the hosted pod catalog](https://futr.work/pods) · [View self-hosting instructions](docs/self-hosting.md)

---

## ⚡ 60-Second Quickstart

**Prerequisites:** Node.js `>= 22.19.0` (npm workspaces). A Cloudflare account is only required when deploying; local development and tests run offline.

### Option A: Scaffold a standalone pod

```bash
npm create @futr-work/factory-pod@latest my-worker
cd my-worker
npm install
npx wrangler d1 execute DB --local --file=schema.sql
npm run dev -- --local
```

Visit `http://localhost:8787` to see your pod's live dark-mode cockpit (HTTP Basic Auth password: the random `FACTORY_HUB_TOKEN` the scaffolder wrote to `.dev.vars`) and MCP tools.

To deploy globally to your Cloudflare account:
```bash
npx wrangler d1 create my-worker-db   # paste the database_id into wrangler.jsonc
npx wrangler d1 execute DB --remote --file=schema.sql
npx wrangler secret put FACTORY_HUB_TOKEN
npx wrangler deploy
```

### Option B: Clone & run from this monorepo

```bash
git clone https://github.com/futr-work/factory-pods.git
cd factory-pods
npm install
npm test
```

Run the `starter` pod locally with Wrangler:

```bash
cd pods/starter
cp .dev.vars.example .dev.vars
# Set FACTORY_HUB_TOKEN in .dev.vars (e.g. openssl rand -hex 32)
npx wrangler d1 execute DB --local --file=schema.sql
npm run dev -- --local
```

Every pod ships a `.dev.vars.example` (never commit `.dev.vars`) and a `wrangler.jsonc` with a `REPLACE_WITH_D1_DATABASE_ID` placeholder to fill in before `wrangler deploy`.

---

## 🚀 Why Edge Pods

Factory Pods run as Cloudflare Workers (V8 isolates) rather than wrapping a headless browser in a container. The properties below are architectural; none is a benchmark.

| Property | How Factory Pods provide it |
|---|---|
| **Idle cost** | No always-on server. Cloudflare bills Workers and D1 by usage; see Cloudflare's current pricing. |
| **Execution model** | Deterministic API calls and MCP tools, not DOM scraping or browser automation. |
| **State** | One Cloudflare D1 (SQLite) database per pod. |
| **Footprint** | One small bundle per pod. `npx wrangler deploy --dry-run` reports 20–40 KiB gzipped for `starter` and `model-governor` at the time of writing. |
| **Protocol** | MCP (Model Context Protocol 2026-07-28), see [Pod Contract](docs/pod-contract.md). |
| **Shared security** | One auth gate and one Tincan mesh client in `@futr-work/pod-kernel`, used by every pod. |

Latency and failover timings are **not** claimed here: no benchmark exists in this repository. Add one before publishing a number.

---

## 🧭 The Reference Pods

Every pod lives in `pods/<name>` and ships a `pod.toml` manifest that tests keep in sync with its `wrangler.jsonc` name and registered MCP tools. Each one is also a scaffolder template: `npm create @futr-work/factory-pod@latest my-pod -- --template <name>`.

| Pod | Role | What it does |
|---|---|---|
| [`starter`](pods/starter) | Chassis | Blank canvas: D1 state, the five core MCP tools, cockpit UI. The default template. |
| [`model-governor`](pods/model-governor) | AI routing | Model radar: daily discovery of new models (OpenRouter, OrcaRouter), budget-capped capability probes, a stored daily usage analysis (calls, failures, p50/p95 latency, cost), plus 429 failover, cost telemetry and subscription routing advice. HTTP API; no MCP endpoint. |
| [`sentinel-radar`](pods/sentinel-radar) | Sentinel | Proactive anomaly, AI-crawler and security probes. HTTP API; no MCP endpoint. |
| [`authority-seo`](pods/authority-seo) | SEO governance | Site audits, AI-crawler robots.txt, Schema.org JSON-LD, metadata, IndexNow. |
| [`measurement`](pods/measurement) | Measurement | Low-frequency typed evidence & time-series plane (SEO, analytics, decimal spend, telemetry rollups), MCP v2 + Code Mode, and Worldview-ready projection cursor. |
| [`accounts`](pods/accounts) | Accounts & Access | Vault-agnostic, zero-secret account/connection/asset ownership registry with pluggable secret backends (Infisical, 1Password, LastPass, Bitwarden, CF Secret, OAuth2 PKCE) and MCP v2 + Code Mode. |

---

## <a id="building-custom-pods"></a>🛠️ Building Custom Pods

You can use the lightweight TypeScript chassis to create custom micro-workers for proprietary billing audits, compliance checks, or custom deal scanners.

### 1. The Pod Structure

Every pod conforms to the [Pod Contract](docs/pod-contract.md):
- **`pod.toml`**: Manifest declaring name, role, harness, and the MCP tools the pod registers.
- **`src/handler.ts`**: The single file where you implement your custom logic.
- **`schema.sql`**: SQLite D1 schema for persistent state.
- **`wrangler.jsonc`**: Cloudflare deployment configuration.

### 2. Implementing Your Custom Logic

In [`src/handler.ts`](pods/starter/src/handler.ts), implement the `TaskHandler` interface. Cloudflare Workers edge composition wraps storage at the worker boundary with `toPodStorage(env.DB)` (or `new D1Storage(env.DB)`), ensuring domain logic and custom handlers interact strictly with the composed, branded `PodStorage` seam (`@futr-work/pod-kernel/storage`) without raw D1 coupling or backend branching:

```typescript
import { TaskRecord, HandlerContext, TaskHandler } from "./types.js";
import { PodStorage } from "@futr-work/pod-kernel/storage";

export class MyCustomHandler implements TaskHandler {
  public name = "my-custom-handler";

  public canHandle(topic: string, _spec: any): boolean {
    return topic === "audit.run";
  }

  public async handle(task: TaskRecord, context: HandlerContext): Promise<any> {
    const { podConfig, now, storage } = context;

    // 1. Read persistent state through the shared PodStorage seam
    const results = storage
      ? (await storage.prepare("SELECT * FROM audits WHERE target = ?").bind(task.spec.target).all()).results
      : [];

    // 2. Perform sub-second deterministic checks or AI calls
    const output = await performAudit(task.spec);

    // 3. Atomically write results through PodStorage
    if (storage) {
      await storage.prepare(
        "INSERT INTO audits (id, target, status, created_at) VALUES (?, ?, ?, ?)"
      ).bind(task.taskId, task.spec.target, "completed", now).run();
    }
    // 4. Return structured receipt
    return {
      status: "completed",
      receipt: { taskId: task.taskId, output, auditCount: results.length },
    };
  }
}
```

The `starter` pod implements the five core MCP tools (`submit_task`, `task_status`, `approve`, `cancel`, `get_receipt`) with Bearer-token auth and an HTML cockpit. Domain pods register their own tools; see each `pod.toml`.

---

## 🏛️ Monorepo Architecture

This repository is organized as an npm workspaces monorepo:

```text
factory-pods/
├── packages/
│   ├── kernel/                    # @futr-work/pod-kernel: shared contract types, durable jobs, gates, MCP,
│                                  #   plus the auth gate and Tincan mesh clients every pod imports
│   └── create-factory-pod/        # @futr-work/create-factory-pod: the CLI scaffolder
├── pods/                          # Reference pods (see table above)
├── tools/                         # Operator-only tooling; never copied into a scaffolded pod
├── tests/                         # Repository checks: manifests, packaging, public hygiene
├── docs/
│   ├── architecture.md            # Why edge pods beat browser bots
│   ├── pod-contract.md            # MCP 2026-07-28 specification
│   └── self-hosting.md            # Self-hosting on Cloudflare
```

`pods/*` is a copy source. The CLI scaffolder and `bundle-templates.js` share one filter in
`packages/create-factory-pod/bin/template-filter.js`; the four pods that ship a `bin/scaffold.js` (`starter`,
`model-governor`, `sentinel-radar`, `authority-seo`) apply the same exclusion rules from their own copy.
Operator-local state therefore never travels with a template: env files, local database files, build output,
installed dependencies and VCS metadata, while `.env.example` and `.dev.vars.example` ship as documentation.
Anything operator-specific belongs in `tools/`, never in a pod.

### Running Tests Across All Pods

```bash
npm install
npm test          # every workspace package and pod
npm run test:root # repository checks: pod.toml manifests and packaging
npm run test:tools
```

Tests are hermetic: they never contact a live hub or any external endpoint. `test:tools` covers the operator
scripts under `tools/`, which need Python 3.9+ on PATH.

---

## 🔒 What CI enforces

Every push and pull request runs, and must pass:

- **gitleaks** over the full history, failing the build on any finding.
- **Public hygiene** (`npm run check:public`): no absolute home paths, personal handles, tailnet hostnames, Cloudflare account subdomains or real D1 database ids in tracked files.
- **Build, type check and tests** for every package and pod.
- **Packaging** (`npm run test:root`): scaffolding and tarball bundling never carry operator-local env files, local database files or build output. The probes build their fixture from tracked files, so untracked state in a checkout cannot influence the result.
- **Operator tooling** (`npm run test:tools`): the scripts under `tools/` keep passing offline.
- **Quickstart end to end**: packs the kernel and scaffolder, scaffolds a pod in an empty directory, installs it from the packed tarballs, type-checks and tests it.

---

## ☁️ futr.work

Factory Pods are MIT-licensed and free to self-host. [futr.work](https://futr.work) builds and runs autonomous worker fleets on top of them.

---

## 📄 License

MIT © [futr.work](https://futr.work)

