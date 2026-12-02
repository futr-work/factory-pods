# `accounts-pod` — Vault-Agnostic Account, Connection & Asset Ownership Registry

Autonomous edge pod for eliminating "account blindness" across multi-account, multi-provider, multi-agent portfolios.

## Design Principles

- **Zero raw secrets in D1 or Git**: Stores only the structured ownership graph (`Principals → Provider Accounts → Connections → Assets & Bindings`) plus non-secret `vault://<backendId>/<locator>` pointers.
- **Pluggable secret backends**: Swap connections between `infisical`, `onepassword_connect`, `lastpass`, `bitwarden`, `cf_secret`, and `oauth_broker` via one atomic `switch-vault` call without modifying consumer pods.
- **Canonical ownership & overlap tracking**: Database-enforced unique canonical binding per `(tenant, asset, provider)`, while preserving every discovered secondary/overlapping account so dual-account conflicts and missing grants are visible instead of silently overwritten.
- **Scoped caller authorization**: Enforces `SCOPED_CALLER_GRANTS` (SHA-256 token hashes + explicit tenant/resource/action grants) across both HTTP `/api/accounts/*` and MCP v2 + Code Mode (`acc_*` tools).

## Quickstart

```bash
npm install
npm run check
npm test
npm run dev
```

## Endpoints

- `GET /health` — open liveness probe
- `GET /` or `GET /ui` — operator overview and aggregate counts (`FACTORY_HUB_TOKEN`)
- `GET /ui?tenantId=...` or `GET /?tenantId=...` — latest 20 audit events for one tenant (scoped credential with tenant-wide read access)
- `POST /mcp` — MCP 2026-07-28 + Code Mode (`acc_who_owns`, `acc_query_matrix`, `acc_overlaps_and_gaps`, `acc_upsert_binding`, `acc_switch_vault`, `acc_ingest_discovery`, `acc_oauth_start`, `acc_oauth_status`)
- `GET/POST /api/accounts/vault-backends`
- `GET/POST /api/accounts/principals`
- `GET/POST /api/accounts/provider-accounts`
- `GET/POST /api/accounts/connections` and `POST /api/accounts/connections/:id/switch-vault`
- `GET/POST /api/accounts/assets`
- `POST /api/accounts/bindings` and `POST /api/accounts/bindings/:id/canonical`
- `POST /api/accounts/discover`
- `GET /api/accounts/who-owns?tenantId=...&assetId=...`
- `GET /api/accounts/matrix?tenantId=...`
- `GET /api/accounts/overlaps-and-gaps?tenantId=...`
- `GET /api/accounts/audit?tenantId=...`
- `GET /api/accounts/oauth/providers?tenantId=...`
- `GET /api/accounts/oauth/sessions?tenantId=...`
- `POST /api/accounts/oauth/start`, `POST /api/accounts/oauth/complete`, `POST /api/accounts/oauth/sessions/:sessionId/cancel`
- `GET /api/accounts/oauth/callback` — static zero-secret OAuth redirect landing page (requires a scoped or hub credential)

## Runtime Secrets & Configuration

- `FACTORY_HUB_TOKEN` — operator cockpit & mesh auth token.
- `SCOPED_CALLER_GRANTS` — JSON array of `ScopedCallerConfig` entries (SHA-256 token hashes + explicit tenant/resource/action grants).
- `VAULT_BACKEND_CREDENTIALS` — optional Worker secret JSON map keyed strictly by `"<tenantId>:<backendId>"` supplying operator-pinned vault endpoints and runtime credentials for OAuth broker vault writes (never read from tenant-writable D1 config). Expected fields per driver:
  - `infisical`: `{ "projectId", "environment", "bearerToken", "baseUrl"? }`
  - `onepassword_connect`: `{ "connectUrl", "connectToken" }`
  - `lastpass`: `{ "bridgeUrl", "authToken" }`
  - `bitwarden`: `{ "bridgeUrl", "accessToken" }`
  - `cf_secret`: `{ "rawJson" }`
- `OAUTH_ALLOWED_HOSTS` — optional comma-separated allowlist of custom OAuth2 authorize/token hostnames beyond the built-in provider templates (`gsc`, `bing_webmaster`, `github`, `cloudflare`).
