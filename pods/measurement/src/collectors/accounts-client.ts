import type { CollectorConnector } from "../types.js";
import type { CollectorCredentialEntry } from "./credentials.js";
import type { FetchLike } from "./gsc.js";
import { redactCollectorSecrets } from "./credentials.js";

const MAX_ACCOUNTS_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_ACCOUNTS_TIMEOUT_MS = 10_000;
const VALID_COLLECTOR_PROVIDERS = new Set<CollectorConnector>(["gsc", "bing_webmaster"]);

export interface AccountsPodFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface AccountsCollectorBinding {
  assetId: string;
  canonicalName: string;
  resourceId: string;
  connector: CollectorConnector;
  sourceResourceId: string;
  accountId: string;
  accountLabel: string;
  ownerEmail: string | null;
  connectionId: string | null;
  credentialRef: string;
  vaultBackendId: string | null;
  vaultDriver: string | null;
  vaultUri: string | null;
  connectionStatus: string | null;
  hasOverlap: boolean;
  isCanonical: boolean;
}

export interface AccountsPortfolioPlan {
  tenantId: string;
  source: "service_binding" | "http";
  totalAssets: number;
  bindings: AccountsCollectorBinding[];
  overlaps: Array<{
    assetId: string;
    resourceId: string;
    connector: CollectorConnector;
    canonicalAccountId: string | null;
    count: number;
  }>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateAccountsBaseUrl(rawUrl: string, allowLoopbackHttp = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("ACCOUNTS_POD_URL is invalid");
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(allowLoopbackHttp && parsed.protocol === "http:" && isLoopback)) {
    throw new Error("ACCOUNTS_POD_URL must use https://");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("ACCOUNTS_POD_URL must not contain credentials, query, or fragment");
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Resolve the server-side COLLECTOR_CREDENTIALS key for an accounts-pod binding.
 * Priority:
 *  1. Explicit `binding.metadata.credentialRef` (if present)
 *  2. Exact match on `connectionId` or stripped `conn:` prefix against `credentialsMap`
 *  3. Normalized colon-to-hyphen form of `connectionId` (e.g. `conn:bing:huw-quoteotter` -> `bing-huw-quoteotter`)
 *  4. Matching entry in `credentialsMap` authorized for `(tenantId, resourceId, sourceResourceId, connector)`
 */
export function resolveCredentialRefForBinding(
  binding: {
    connectionId?: string | null;
    metadata?: Record<string, unknown>;
    connector: CollectorConnector;
    resourceId: string;
    sourceResourceId: string;
    tenantId: string;
  },
  credentialsMap: Record<string, CollectorCredentialEntry>
): string {
  const explicitMeta = binding.metadata && typeof binding.metadata.credentialRef === "string" ? binding.metadata.credentialRef.trim() : "";
  if (explicitMeta) return explicitMeta;

  const connId = typeof binding.connectionId === "string" ? binding.connectionId.trim() : "";
  if (connId) {
    if (Object.prototype.hasOwnProperty.call(credentialsMap, connId)) return connId;
    const stripped = connId.replace(/^conn:/, "");
    if (Object.prototype.hasOwnProperty.call(credentialsMap, stripped)) return stripped;
    const hyphenated = stripped.replaceAll(":", "-");
    if (Object.prototype.hasOwnProperty.call(credentialsMap, hyphenated)) return hyphenated;
  }

  for (const [ref, entry] of Object.entries(credentialsMap)) {
    const connectorOk =
      (binding.connector === "gsc" && (entry.kind === "gsc_service_account" || entry.kind === "gsc_oauth_refresh")) ||
      (binding.connector === "bing_webmaster" && entry.kind === "bing_api_key");
    if (!connectorOk) continue;
    if (entry.tenantId !== binding.tenantId) continue;
    const allowed = entry.allowedProperties[binding.resourceId];
    if (Array.isArray(allowed) && allowed.includes(binding.sourceResourceId)) {
      return ref;
    }
  }

  if (connId) {
    return connId.replace(/^conn:/, "").replaceAll(":", "-");
  }
  return "";
}

async function readBoundedResponseJson(resp: Response, maxBytes: number): Promise<any> {
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`accounts-pod response exceeded ${maxBytes}-byte limit`);
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    const text = new TextDecoder().decode(merged);
    return text.trim() ? JSON.parse(text) : null;
  }
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error(`accounts-pod response exceeded ${maxBytes}-byte limit`);
  }
  const text = new TextDecoder().decode(buf);
  return text.trim() ? JSON.parse(text) : null;
}

export class AccountsPodClient {
  private readonly serviceBinding?: AccountsPodFetcher;
  private readonly baseUrl?: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: {
    serviceBinding?: AccountsPodFetcher;
    baseUrl?: string;
    token: string;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    allowLoopbackHttp?: boolean;
  }) {
    if (!isNonEmptyString(opts.token)) {
      throw new Error("ACCOUNTS_POD_TOKEN is required to query accounts-pod");
    }
    if (!opts.serviceBinding && !isNonEmptyString(opts.baseUrl)) {
      throw new Error("Either ACCOUNTS_POD service binding or ACCOUNTS_POD_URL is required");
    }
    this.serviceBinding = opts.serviceBinding;
    this.baseUrl = opts.baseUrl ? validateAccountsBaseUrl(opts.baseUrl, opts.allowLoopbackHttp) : undefined;
    this.token = opts.token.trim();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_ACCOUNTS_TIMEOUT_MS;
  }

  public async fetchCollectorPlan(
    tenantId: string,
    credentialsMap: Record<string, CollectorCredentialEntry> = {},
    opts: { brandGroup?: string } = {}
  ): Promise<AccountsPortfolioPlan> {
    const cleanTenant = tenantId.trim();
    if (!cleanTenant) {
      throw new Error("tenantId is required");
    }
    const qs = new URLSearchParams({ tenantId: cleanTenant, assetKind: "site" });
    if (opts.brandGroup && opts.brandGroup.trim()) {
      qs.set("brandGroup", opts.brandGroup.trim());
    }
    const path = `/api/accounts/matrix?${qs.toString()}`;
    const url = this.serviceBinding ? `https://accounts-pod.internal${path}` : `${this.baseUrl}${path}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let data: any;
    try {
      const init: RequestInit = {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          "User-Agent": "FactoryPods-MeasurementAccountsClient/1.0",
        },
        redirect: "manual",
        signal: controller.signal,
      };
      const resp = this.serviceBinding ? await this.serviceBinding.fetch(url, init) : await this.fetchImpl(url, init);
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel?.().catch(() => {});
        throw new Error(`accounts-pod redirect blocked (HTTP ${resp.status})`);
      }
      if (!resp.ok) {
        await resp.body?.cancel?.().catch(() => {});
        throw new Error(`accounts-pod query failed (HTTP ${resp.status})`);
      }
      data = await readBoundedResponseJson(resp, MAX_ACCOUNTS_RESPONSE_BYTES);
    } catch (err: any) {
      throw new Error(redactCollectorSecrets(err?.message || String(err), [this.token]));
    } finally {
      clearTimeout(timer);
    }

    if (!data || typeof data !== "object" || !Array.isArray(data.assets)) {
      throw new Error("accounts-pod returned malformed matrix payload");
    }
    if (data.tenantId !== cleanTenant) {
      throw new Error("accounts-pod matrix tenantId mismatch");
    }

    const bindings: AccountsCollectorBinding[] = [];
    const overlaps: AccountsPortfolioPlan["overlaps"] = [];

    for (const row of data.assets) {
      const asset = row?.asset;
      const byProv = row?.bindingsByProvider;
      if (!asset || typeof asset !== "object" || !isNonEmptyString(asset.assetId) || !byProv || typeof byProv !== "object") {
        continue;
      }
      const assetId = asset.assetId.trim();
      const canonicalName = isNonEmptyString(asset.canonicalName) ? asset.canonicalName.trim() : assetId;
      const assetMeta = asset.metadata && typeof asset.metadata === "object" ? asset.metadata : {};
      const resourceId = isNonEmptyString(assetMeta.measurementResourceId)
        ? assetMeta.measurementResourceId.trim()
        : assetId;

      for (const connector of VALID_COLLECTOR_PROVIDERS) {
        const entry = byProv[connector];
        if (!entry || typeof entry !== "object") continue;
        const canonical = entry.canonical;
        const hasOverlap = Boolean(entry.hasOverlap);
        const count = typeof entry.count === "number" ? entry.count : 0;
        if (hasOverlap) {
          overlaps.push({
            assetId,
            resourceId,
            connector,
            canonicalAccountId: canonical && isNonEmptyString(canonical.accountId) ? canonical.accountId.trim() : null,
            count,
          });
        }
        if (!canonical || typeof canonical !== "object" || !isNonEmptyString(canonical.externalResourceId) || !isNonEmptyString(canonical.accountId)) {
          continue;
        }
        const sourceResourceId = canonical.externalResourceId.trim();
        const connectionId = isNonEmptyString(canonical.connectionId) ? canonical.connectionId.trim() : null;
        const credentialRef = resolveCredentialRefForBinding(
          {
            connectionId,
            metadata: canonical.metadata && typeof canonical.metadata === "object" ? canonical.metadata : undefined,
            connector,
            resourceId,
            sourceResourceId,
            tenantId: cleanTenant,
          },
          credentialsMap
        );
        bindings.push({
          assetId,
          canonicalName,
          resourceId,
          connector,
          sourceResourceId,
          accountId: canonical.accountId.trim(),
          accountLabel: isNonEmptyString(canonical.accountLabel) ? canonical.accountLabel.trim() : canonical.accountId.trim(),
          ownerEmail: isNonEmptyString(canonical.ownerEmail) ? canonical.ownerEmail.trim() : null,
          connectionId,
          credentialRef,
          vaultBackendId: isNonEmptyString(canonical.vaultBackendId) ? canonical.vaultBackendId.trim() : null,
          vaultDriver: isNonEmptyString(canonical.vaultDriver) ? canonical.vaultDriver.trim() : null,
          vaultUri: isNonEmptyString(canonical.vaultUri) ? canonical.vaultUri.trim() : null,
          connectionStatus: isNonEmptyString(canonical.connectionStatus) ? canonical.connectionStatus.trim() : null,
          hasOverlap,
          isCanonical: true,
        });
      }
    }

    return {
      tenantId: cleanTenant,
      source: this.serviceBinding ? "service_binding" : "http",
      totalAssets: data.assets.length,
      bindings,
      overlaps,
    };
  }
}
