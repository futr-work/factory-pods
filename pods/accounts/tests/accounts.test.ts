import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@futr-work/pod-kernel/auth";
import { SqliteFileStorage } from "@futr-work/pod-kernel/storage/sqlite";
import worker, { type Env } from "../src/worker.js";
import { AccountsService, ConflictError, NotFoundError, ValidationError } from "../src/service.js";
import {
  assertNoEmbeddedSecretPayload,
  BitwardenVaultAdapter,
  buildOAuthAuthorizeUrl,
  CloudflareSecretVaultAdapter,
  createPkcePair,
  InfisicalVaultAdapter,
  LastPassVaultAdapter,
  OnePasswordConnectVaultAdapter,
  parseVaultUri,
  redactSecrets,
  VaultAdapterRegistry,
} from "../src/vault/adapters.js";

const podDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaSql = readFileSync(join(podDir, "schema.sql"), "utf8");

function makeSynthetic(label: string): string {
  return `test-val-${label}-001`;
}

async function generateSyntheticPkcs8Pem(): Promise<string> {
  const kp = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("pkcs8", kp.privateKey)) as ArrayBuffer;
  const raw = new Uint8Array(exported);
  let bin = "";
  for (let i = 0; i < raw.length; i++) bin += String.fromCharCode(raw[i]);
  const body = btoa(bin).match(/.{1,64}/g)?.join("\n") || "";
  const pemStart = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  const pemEnd = ["-----END", "PRIVATE KEY-----"].join(" ");
  return `${pemStart}\n${body}\n${pemEnd}`;
}

function createTestDb(): { db: SqliteFileStorage; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "accounts-pod-test-"));
  const db = new SqliteFileStorage(join(dir, "accounts.sqlite"));
  db.exec(schemaSql);
  return {
    db,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function createTestEnv(db: Env["DB"]): Promise<{
  env: Env;
  hubToken: string;
  alphaAdminToken: string;
  alphaReadOnlyToken: string;
  alphaAssetScopedToken: string;
  betaAdminToken: string;
}> {
  const hubToken = makeSynthetic("hub-operator");
  const alphaAdminToken = makeSynthetic("alpha-admin");
  const alphaReadOnlyToken = makeSynthetic("alpha-readonly");
  const alphaAssetScopedToken = makeSynthetic("alpha-scoped-site");
  const betaAdminToken = makeSynthetic("beta-admin");

  const grants = [
    {
      callerId: "alpha-admin",
      tokenSha256: await sha256Hex(alphaAdminToken),
      grants: [{ tenantId: "tenant-alpha", resourceIds: ["*"], actions: ["read", "write"] }],
    },
    {
      callerId: "alpha-reader",
      tokenSha256: await sha256Hex(alphaReadOnlyToken),
      grants: [{ tenantId: "tenant-alpha", resourceIds: ["*"], actions: ["read"] }],
    },
    {
      callerId: "alpha-site-only",
      tokenSha256: await sha256Hex(alphaAssetScopedToken),
      grants: [{ tenantId: "tenant-alpha", resourceIds: ["site:example.com"], actions: ["read"] }],
    },
    {
      callerId: "beta-admin",
      tokenSha256: await sha256Hex(betaAdminToken),
      grants: [{ tenantId: "tenant-beta", resourceIds: ["*"], actions: ["read", "write"] }],
    },
  ];

  return {
    env: {
      DB: db,
      FACTORY_HUB_TOKEN: hubToken,
      SCOPED_CALLER_GRANTS: JSON.stringify(grants),
    },
    hubToken,
    alphaAdminToken,
    alphaReadOnlyToken,
    alphaAssetScopedToken,
    betaAdminToken,
  };
}

test("parseVaultUri, zero-secret guard, and redactSecrets reject wildcards, fragments with '=', connectToken, PEMs, and redact short secrets", async () => {
  const valid = parseVaultUri("vault://infisical-dev/measurement-pod/BING_ENTRY#field1");
  assert.equal(valid.backendId, "infisical-dev");
  assert.deepEqual(valid.segments, ["measurement-pod", "BING_ENTRY"]);
  assert.equal(valid.fragment, "field1");

  for (const bad of [
    "",
    "http://infisical/foo",
    "vault://infisical-dev",
    "vault://infisical-dev/a/../b",
    "vault://infisical-dev/a/*",
    "vault://__proto__/secret",
    "vault://infisical-dev/a?q=1",
    "vault://infisical-dev/a#",
    "vault://infisical-dev/a#access_token=canary",
    " vault://infisical-dev/a ",
  ]) {
    assert.throws(() => parseVaultUri(bad), `Expected parseVaultUri to reject: ${bad}`);
  }

  const pem = await generateSyntheticPkcs8Pem();
  assert.throws(() => assertNoEmbeddedSecretPayload({ nested: { apiKey: makeSynthetic("x") } }), /Embedded secret field/);
  assert.throws(() => assertNoEmbeddedSecretPayload({ connectToken: makeSynthetic("op") }), /Embedded secret field/);
  assert.throws(() => assertNoEmbeddedSecretPayload({ nested: { note: pem } }), /PEM private key/);
  assert.throws(() => assertNoEmbeddedSecretPayload(pem), /PEM private key/);
  assert.throws(() => assertNoEmbeddedSecretPayload(JSON.parse('{"__proto__": {"a": 1}}')), /Forbidden object key/);

  // Short explicit known secrets (< 6 chars) are also redacted
  assert.equal(redactSecrets("failed carrying ab12 in header", ["ab12"]), "failed carrying [REDACTED] in header");
});

test("VaultAdapterRegistry resolves across Infisical, 1Password, LastPass, Bitwarden bridge, CF Secret, rejects Bitwarden ciphertext, and preserves OAuth PKCE invariants", async () => {
  const infToken = makeSynthetic("inf-bearer");
  const opToken = makeSynthetic("op-bearer");
  const lpToken = makeSynthetic("lp-bearer");
  const bwToken = makeSynthetic("bw-bearer");

  const infAdapter = new InfisicalVaultAdapter({
    backendId: "inf-main",
    projectId: "proj-1",
    environment: "dev",
    bearerToken: infToken,
    fetchImpl: async (url, init) => {
      assert.equal(init?.redirect, "manual");
      if (String(url).includes("MISSING")) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ secret: { secretValue: "val-from-infisical", version: 3 } }), { status: 200 });
    },
  });

  const opAdapter = new OnePasswordConnectVaultAdapter({
    backendId: "op-main",
    connectUrl: "https://connect.example.com",
    connectToken: opToken,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          version: 7,
          fields: [{ id: "f1", label: "api_token", value: "val-from-1password" }],
        }),
        { status: 200 }
      ),
  });

  const lpAdapter = new LastPassVaultAdapter({
    backendId: "lp-main",
    bridgeUrl: "https://lp-bridge.example.com",
    authToken: lpToken,
    fetchImpl: async () => new Response(JSON.stringify({ value: "val-from-lastpass" }), { status: 200 }),
  });

  const bwAdapter = new BitwardenVaultAdapter({
    backendId: "bw-main",
    bridgeUrl: "https://bw-bridge.example.com",
    accessToken: bwToken,
    fetchImpl: async (url) => {
      if (String(url).includes("CIPHER2")) {
        return new Response(JSON.stringify({ decrypted: true, value: "2.aXZiYXNlNjQ=|Y3RiYXNlNjQ=|bWFjYmFzZTY0" }), { status: 200 });
      }
      if (String(url).includes("CIPHER3")) {
        return new Response(JSON.stringify({ decrypted: true, value: "3.UlNBMjA0OE9BRVBTSEEyNTY=" }), { status: 200 });
      }
      if (String(url).includes("CIPHER4")) {
        return new Response(JSON.stringify({ decrypted: true, value: "4.UlNBMjA0OE9BRVBTSEEx" }), { status: 200 });
      }
      if (String(url).includes("UNFLAGGED")) {
        return new Response(JSON.stringify({ value: "raw-without-decrypted-flag" }), { status: 200 });
      }
      return new Response(JSON.stringify({ decrypted: true, value: "val-from-bitwarden-bridge" }), { status: 200 });
    },
  });

  const cfAdapter = new CloudflareSecretVaultAdapter({
    backendId: "cf-env",
    rawJson: JSON.stringify({ "bing:acct1": { credential: "val-from-cf-secret" } }),
  });

  const registry = new VaultAdapterRegistry()
    .register(infAdapter)
    .register(opAdapter)
    .register(lpAdapter)
    .register(bwAdapter)
    .register(cfAdapter);

  assert.equal((await registry.resolve("vault://inf-main/app/KEY_1")).value, "val-from-infisical");
  assert.equal((await registry.resolve("vault://op-main/vault1/item1#api_token")).value, "val-from-1password");
  assert.equal((await registry.resolve("vault://lp-main/folder/item1#password")).value, "val-from-lastpass");
  assert.equal((await registry.resolve("vault://bw-main/uuid-123")).value, "val-from-bitwarden-bridge");
  assert.equal((await registry.resolve("vault://cf-env/bing:acct1#credential")).value, "val-from-cf-secret");

  // Bitwarden adapter MUST reject multi-component AND single-component RSA CipherString envelopes + unflagged plaintext
  await assert.rejects(() => bwAdapter.resolveSecret("vault://bw-main/CIPHER2"), /CipherString/);
  await assert.rejects(() => bwAdapter.resolveSecret("vault://bw-main/CIPHER3"), /CipherString/);
  await assert.rejects(() => bwAdapter.resolveSecret("vault://bw-main/CIPHER4"), /CipherString/);
  await assert.rejects(() => bwAdapter.resolveSecret("vault://bw-main/UNFLAGGED"), /decrypted plaintext/);

  // Fallback across heterogeneous vault backends (Infisical -> 1Password)
  const fb = await registry.resolve("vault://inf-main/app/MISSING", {
    fallbackVaultUri: "vault://op-main/vault1/item1#api_token",
  });
  assert.equal(fb.value, "val-from-1password");
  assert.equal(fb.driver, "onepassword_connect");

  // Redirect blocking & bearer redaction (including short tokens)
  const redirAdapter = new OnePasswordConnectVaultAdapter({
    backendId: "op-redir",
    connectUrl: "https://connect.example.com",
    connectToken: opToken,
    fetchImpl: async () => new Response("", { status: 302, headers: { Location: "https://evil.example" } }),
  });
  await assert.rejects(() => redirAdapter.resolveSecret("vault://op-redir/v/i"), /redirect blocked/i);

  const shortToken = "s9k2";
  const errAdapter = new LastPassVaultAdapter({
    backendId: "lp-err",
    bridgeUrl: "https://lp-bridge.example.com",
    authToken: shortToken,
    fetchImpl: async () => {
      throw new Error(`network failure carrying ${shortToken}`);
    },
  });
  await assert.rejects(
    () => errAdapter.resolveSecret("vault://lp-err/item"),
    (err: Error) => {
      assert.ok(!err.message.includes(shortToken), "Short vault token must be redacted");
      return true;
    }
  );

  // OAuth2 PKCE: preserves exact trailing slash on redirectUri and rejects reserved extraParams overrides
  const pkce = await createPkcePair();
  const authUrl = buildOAuthAuthorizeUrl({
    authorizeEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    clientId: "cid-demo",
    redirectUri: "http://127.0.0.1:8792/callback/",
    scopes: ["https://www.googleapis.com/auth/webmasters.readonly"],
    state: "state-123",
    codeChallenge: pkce.codeChallenge,
    extraParams: { access_type: "offline" },
  });
  const parsedAuth = new URL(authUrl);
  assert.equal(parsedAuth.searchParams.get("redirect_uri"), "http://127.0.0.1:8792/callback/");
  assert.equal(parsedAuth.searchParams.get("code_challenge_method"), "S256");
  assert.equal(parsedAuth.searchParams.get("access_type"), "offline");

  for (const reserved of ["redirect_uri", "code_challenge_method", "state", "client_id", "response_type"]) {
    assert.throws(
      () =>
        buildOAuthAuthorizeUrl({
          authorizeEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          clientId: "cid-demo",
          redirectUri: "https://app.example.com/cb/",
          scopes: [],
          state: "s",
          codeChallenge: pkce.codeChallenge,
          extraParams: { [reserved]: "evil" },
        }),
      /reserved OAuth parameter/
    );
  }
});

test("AccountsService enforces zero-secret storage across all fields, strict driver configs, concurrent discovery ownership preservation, connection reparent protection, and atomic vault switching", async () => {
  const { db, cleanup } = createTestDb();
  try {
    const svc = new AccountsService(db);
    const pem = await generateSyntheticPkcs8Pem();

    // 1. Register Infisical, 1Password, and LastPass backends
    await svc.upsertVaultBackend({ tenantId: "tenant-alpha", backendId: "inf-dev", driver: "infisical", label: "Infisical Dev", config: { env: "dev" } }, "op");
    await svc.upsertVaultBackend({ tenantId: "tenant-alpha", backendId: "op-prod", driver: "onepassword_connect", label: "1Password Ops", config: { vault: "Ops" } }, "op");
    await svc.upsertVaultBackend({ tenantId: "tenant-alpha", backendId: "lp-prod", driver: "lastpass", label: "LastPass Shared" }, "op");

    // Rejects connectToken and unknown config keys
    await assert.rejects(
      () =>
        svc.upsertVaultBackend(
          { tenantId: "tenant-alpha", backendId: "bad-op", driver: "onepassword_connect", label: "Bad", config: { connectToken: makeSynthetic("op-leak") } },
          "op"
        ),
      ValidationError
    );
    await assert.rejects(
      () =>
        svc.upsertVaultBackend(
          { tenantId: "tenant-alpha", backendId: "bad-key", driver: "infisical", label: "Bad", config: { unknownFlag: "x" } },
          "op"
        ),
      ValidationError
    );

    // Rejects PKCS#8 private key in displayName (even a short synthetic 240-char PEM)
    const shortPem = ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + "\n" + "A".repeat(180) + "\n" + ["-----END", "PRIVATE KEY-----"].join(" ");
    await assert.rejects(
      () =>
        svc.upsertPrincipal(
          { tenantId: "tenant-alpha", principalId: "person:bad", kind: "human", displayName: shortPem },
          "op"
        ),
      ValidationError
    );
    await assert.rejects(
      () =>
        svc.upsertPrincipal(
          { tenantId: "tenant-alpha", principalId: "person:bad2", kind: "human", displayName: pem.slice(0, 200) },
          "op"
        ),
      ValidationError
    );

    // 2. Register principals & provider accounts
    await svc.upsertPrincipal({ tenantId: "tenant-alpha", principalId: "person:alice", kind: "human", displayName: "Alice", email: "alice@example.com" }, "op");
    await svc.upsertPrincipal({ tenantId: "tenant-alpha", principalId: "person:bob", kind: "human", displayName: "Bob", email: "bob@example.com" }, "op");
    await svc.upsertProviderAccount({ tenantId: "tenant-alpha", accountId: "acct:bing:alice", provider: "bing_webmaster", ownerPrincipalId: "person:alice", label: "Alice Bing" }, "op");
    await svc.upsertProviderAccount({ tenantId: "tenant-alpha", accountId: "acct:bing:bob", provider: "bing_webmaster", ownerPrincipalId: "person:bob", label: "Bob Bing" }, "op");

    // Cross-tenant FK rejected
    await assert.rejects(
      () =>
        svc.upsertProviderAccount(
          { tenantId: "tenant-beta", accountId: "acct:beta", provider: "bing_webmaster", ownerPrincipalId: "person:alice", label: "Cross-tenant" },
          "op"
        ),
      NotFoundError
    );

    // 3. Register connection & switch vaults Infisical -> 1Password -> LastPass
    await svc.upsertConnection(
      {
        tenantId: "tenant-alpha",
        connectionId: "conn:bing:alice",
        accountId: "acct:bing:alice",
        authType: "api_key",
        vaultBackendId: "inf-dev",
        vaultUri: "vault://inf-dev/measurement/BING_ALICE",
        status: "healthy",
        zeroSpendConfirmed: true,
      },
      "op"
    );
    await svc.switchConnectionVault(
      {
        tenantId: "tenant-alpha",
        connectionId: "conn:bing:alice",
        vaultBackendId: "op-prod",
        vaultUri: "vault://op-prod/ops-vault/bing-alice#credential",
      },
      "op"
    );
    await svc.switchConnectionVault(
      {
        tenantId: "tenant-alpha",
        connectionId: "conn:bing:alice",
        vaultBackendId: "lp-prod",
        vaultUri: "vault://lp-prod/bing-alice#password",
      },
      "op"
    );

    // 4. CONCURRENT discovery for two distinct accounts on the same asset MUST assign canonical to exactly ONE and flag overlap on the other!
    const [rA, rB] = await Promise.all([
      svc.ingestDiscovery(
        {
          tenantId: "tenant-alpha",
          accountId: "acct:bing:alice",
          connectionId: "conn:bing:alice",
          items: [{ assetId: "site:example.com", canonicalName: "example.com", brandGroup: "brand-a", externalResourceId: "https://example.com/" }],
        },
        "op"
      ),
      svc.ingestDiscovery(
        {
          tenantId: "tenant-alpha",
          accountId: "acct:bing:bob",
          items: [{ assetId: "site:example.com", canonicalName: "example.com", externalResourceId: "https://example.com/" }],
        },
        "op"
      ),
    ]);
    assert.equal(rA.canonicalAssigned + rB.canonicalAssigned, 1, "Exactly one concurrent discovery call may claim canonical ownership");
    assert.equal(rA.overlapsFlagged + rB.overlapsFlagged, 1, "The second concurrent discovery call must flag overlap_conflict");

    // 5. Reparenting conn:bing:alice to acct:bing:bob while bound to site:example.com MUST fail with ConflictError!
    await assert.rejects(
      () =>
        svc.upsertConnection(
          {
            tenantId: "tenant-alpha",
            connectionId: "conn:bing:alice",
            accountId: "acct:bing:bob",
            authType: "api_key",
            vaultBackendId: "lp-prod",
            vaultUri: "vault://lp-prod/bing-bob#password",
          },
          "op"
        ),
      ConflictError
    );

    // 6. Explicit canonical swap succeeds cleanly
    const loser = rA.bindings[0].isCanonical ? rB.bindings[0] : rA.bindings[0];
    const swapped = await svc.setCanonicalBinding("tenant-alpha", loser.bindingId, "op");
    assert.equal(swapped.isCanonical, true);
    const whoAfter = await svc.whoOwns("tenant-alpha", "site:example.com", ["bing_webmaster", "gsc"]);
    assert.equal(whoAfter.providers.bing_webmaster.canonical?.accountId, loser.accountId);
    assert.equal(whoAfter.providers.bing_webmaster.hasOverlap, true);
    assert.deepEqual(whoAfter.missingProviders, ["gsc"]);
  } finally {
    cleanup();
  }
});

test("HTTP authorization rejects requests before any D1 call", async (t) => {
  const unexpected = t.mock.fn(() => { throw new Error("Unexpected D1 call"); });
  const { env, hubToken, alphaReadOnlyToken, alphaAssetScopedToken } = await createTestEnv({
    prepare: unexpected, batch: unexpected, exec: unexpected,
  });
  const call = (path: string, method: string, token?: string, body?: string) =>
    worker.fetch(new Request(`https://accounts.example.test${path}`, {
      method, body, headers: token ? { Authorization: `Bearer ${token}` } : {},
    }), env);

  for (const token of [undefined, makeSynthetic("unconfigured")]) {
    for (const [method, path] of [
      ["GET", "/"], ["GET", "/ui?tenantId=tenant-alpha"], ["POST", "/mcp"],
      ["GET", "/api/accounts/audit?tenantId=tenant-alpha"], ["POST", "/api/accounts/oauth/start"],
      ["GET", "/api/accounts/oauth/callback"], ["POST", "/api/tasks"], ["GET", "/unknown"],
    ]) {
      const response = await call(path, method, token, method === "POST" ? "invalid json" : undefined);
      assert.equal(response.status, 401, `${method} ${path}`);
    }
  }
  assert.equal((await call("/ui?tenantId=tenant-alpha", "GET", hubToken)).status, 401);
  assert.equal((await call("/ui?tenantId=tenant-alpha", "GET", alphaAssetScopedToken)).status, 403);
  assert.equal((await call("/ui?tenantId=tenant-beta", "GET", alphaReadOnlyToken)).status, 403);
  assert.equal((await call("/api/accounts/oauth/sessions?tenantId=tenant-beta", "GET", alphaReadOnlyToken)).status, 403);
  const tool = await call("/mcp", "POST", alphaReadOnlyToken, JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "acc_oauth_status", arguments: { tenantId: "tenant-beta" } },
  }));
  assert.match(await tool.text(), /Forbidden/);
  assert.equal((await call("/api/accounts/assets", "OPTIONS")).status, 204);
  assert.equal((await call("/health", "GET")).status, 200);
  assert.equal(unexpected.mock.callCount(), 0);
});

test("authorized OAuth access initializes the session table on a legacy database", async () => {
  const { db, cleanup } = createTestDb();
  try {
    db.exec("DROP TABLE acc_oauth_sessions");
    const { env, alphaReadOnlyToken } = await createTestEnv(db);
    const response = await worker.fetch(new Request(
      "https://accounts.example.test/api/accounts/oauth/sessions?tenantId=tenant-alpha",
      { headers: { Authorization: `Bearer ${alphaReadOnlyToken}` } },
    ), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { tenantId: "tenant-alpha", sessions: [] });
  } finally {
    cleanup();
  }
});

test("HTTP Worker enforces scoped auth on /api/tasks, rejects raw credentials in HTTP/MCP tasks, redacts 400 errors, executes Code Mode, and escapes rendered cockpit XSS", async () => {
  const { db, cleanup } = createTestDb();
  try {
    const { env, hubToken, alphaAdminToken, alphaReadOnlyToken, alphaAssetScopedToken, betaAdminToken } = await createTestEnv(db);

    const call = (path: string, opts: { method?: string; token?: string; body?: any } = {}) =>
      worker.fetch(
        new Request(`https://accounts-pod.example.test${path}`, {
          method: opts.method || "GET",
          headers: {
            ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env
      );

    // 1. Open /health
    assert.equal((await call("/health")).status, 200);

    // 2. Hub-token-only requests MUST fail closed on BOTH /api/accounts/* AND /api/tasks!
    assert.equal((await call("/api/accounts/matrix?tenantId=tenant-alpha", { token: hubToken })).status, 401);
    assert.equal(
      (
        await call("/api/tasks", {
          method: "POST",
          token: hubToken,
          body: { topic: "accounts.matrix", spec: { action: "matrix", tenantId: "tenant-alpha" } },
        })
      ).status,
      401
    );

    // 3. Value-free validation error NEVER reflects synthetic credential supplied as driver OR arbitrary caller object keys
    const canaryBearer = makeSynthetic("driver-canary-secret");
    const badDriverRes = await call("/api/accounts/vault-backends", {
      method: "POST",
      token: alphaAdminToken,
      body: { tenantId: "tenant-alpha", backendId: "b1", driver: `Bearer ${canaryBearer}`, label: "Bad" },
    });
    assert.equal(badDriverRes.status, 400);
    const badDriverText = await badDriverRes.text();
    assert.ok(!badDriverText.includes(canaryBearer), "400 validation error must never reflect caller-supplied credential");

    const keyCanary = "synthetic-caller-key-canary-99";
    const badMetaRes = await call("/api/accounts/principals", {
      method: "POST",
      token: alphaAdminToken,
      body: {
        tenantId: "tenant-alpha",
        principalId: "person:meta-bad",
        kind: "human",
        displayName: "Meta Bad",
        metadata: { [keyCanary]: { password: "secret" } },
      },
    });
    assert.equal(badMetaRes.status, 400);
    assert.ok(!(await badMetaRes.text()).includes(keyCanary), "400 validation error must not echo caller-controlled object keys");

    // Short Bearer credential, single-side URL userinfo, full & standalone percent-encoded credential queries, and Bearer object keys MUST all return 400 without echoing or persisting!
    const standaloneCanary = "round4-standalone-canary-99";
    for (const [id, payload] of [
      ["person:short-bearer", { displayName: "Bearer ab12" }],
      ["person:user-only-url", { displayName: "https://synthetic-userinfo-73@host.test/repo" }],
      ["person:pass-only-url", { displayName: "https://:synthetic-password-73@host.test/repo" }],
      ["person:pct-query", { displayName: "https://host.test/?access%5Ftoken=synthetic-query-73" }],
      ["person:standalone-q", { displayName: `?access%5Ftoken=${standaloneCanary}` }],
      ["person:standalone-amp", { displayName: `&access%5Ftoken=${standaloneCanary}` }],
      ["person:bearer-key", { displayName: "Normal", metadata: { "Bearer ab12": true } }],
    ] as const) {
      const res = await call("/api/accounts/principals", {
        method: "POST",
        token: alphaAdminToken,
        body: { tenantId: "tenant-alpha", principalId: id, kind: "human", ...payload },
      });
      assert.equal(res.status, 400, `Expected 400 for ${id}`);
      const text = await res.text();
      assert.ok(!text.includes(standaloneCanary), `400 response for ${id} must not echo canary`);
    }
    const storedPrincipals = await db.prepare("SELECT principal_id, display_name FROM acc_principals").all<any>();
    assert.ok(!JSON.stringify(storedPrincipals.results || []).includes(standaloneCanary), "Rejected standalone query must not persist");

    // 4. Undeclared password & credential-bearing URL rejected on HTTP /api/tasks and MCP submit_task; conformant submit_task succeeds!
    const pwCanary = makeSynthetic("raw-task-pw");
    const badHttpTask = await call("/api/tasks", {
      method: "POST",
      token: alphaAdminToken,
      body: { topic: "accounts.matrix", spec: { action: "matrix", tenantId: "tenant-alpha", password: pwCanary } },
    });
    assert.equal(badHttpTask.status, 400);

    const credUrlTask = await call("/api/tasks", {
      method: "POST",
      token: alphaAdminToken,
      body: {
        topic: "accounts.matrix",
        spec: { action: "matrix", tenantId: "tenant-alpha", brandGroup: `https://example.test/?access_token=${pwCanary}` },
      },
    });
    assert.equal(credUrlTask.status, 400);

    const badMcpTask = await call("/mcp", {
      method: "POST",
      token: alphaAdminToken,
      body: {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "submit_task", arguments: { repo: "org/demo", issue: 1, requestId: "req-pw", password: pwCanary } },
      },
    });
    const badMcpJson: any = await badMcpTask.json();
    assert.ok(badMcpJson.error || badMcpJson.result?.isError, "MCP submit_task must reject raw password field");

    const badMcpUrlTask = await call("/mcp", {
      method: "POST",
      token: alphaAdminToken,
      body: {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "submit_task", arguments: { repo: "org/demo", issue: 2, requestId: "req-url", body: `https://example.test/?access_token=${pwCanary}` } },
      },
    });
    const badMcpUrlJson: any = await badMcpUrlTask.json();
    assert.ok(badMcpUrlJson.error || badMcpUrlJson.result?.isError, "MCP submit_task must reject credential-bearing URL in body");

    // Conformant schema-valid submit_task succeeds cleanly!
    const okMcpTask = await call("/mcp", {
      method: "POST",
      token: alphaAdminToken,
      body: {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "submit_task", arguments: { repo: "org/demo", issue: 42, requestId: "req-ok-42", title: "Audit account bindings" } },
      },
    });
    const okMcpJson: any = await okMcpTask.json();
    assert.ok(!okMcpJson.error && !okMcpJson.result?.isError, "Schema-conformant MCP submit_task must succeed");

    const storedTasks = await db.prepare("SELECT spec_json FROM tasks").all<any>();
    assert.ok(!JSON.stringify(storedTasks.results || []).includes(pwCanary), "Raw credential must never be persisted to tasks table");

    // 5. Seed graph via HTTP API (include angle brackets in backendId-adjacent audit summary via assetId to test actual cockpit HTML rendering)
    assert.equal(
      (
        await call("/api/accounts/vault-backends", {
          method: "POST",
          token: alphaAdminToken,
          body: { tenantId: "tenant-alpha", backendId: "inf-dev", driver: "infisical", label: "Infisical" },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await call("/api/accounts/principals", {
          method: "POST",
          token: alphaAdminToken,
          body: { tenantId: "tenant-alpha", principalId: "person:ops", kind: "human", displayName: "Ops", email: "ops@example.com" },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await call("/api/accounts/provider-accounts", {
          method: "POST",
          token: alphaAdminToken,
          body: { tenantId: "tenant-alpha", accountId: "acct:gsc:ops", provider: "gsc", ownerPrincipalId: "person:ops", label: "Ops GSC" },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await call("/api/accounts/connections", {
          method: "POST",
          token: alphaAdminToken,
          body: {
            tenantId: "tenant-alpha",
            connectionId: "conn:gsc:ops",
            accountId: "acct:gsc:ops",
            authType: "gcp_service_account",
            vaultBackendId: "inf-dev",
            vaultUri: "vault://inf-dev/gcloud/SA_JSON",
            status: "healthy",
          },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await call("/api/accounts/discover", {
          method: "POST",
          token: alphaAdminToken,
          body: {
            tenantId: "tenant-alpha",
            accountId: "acct:gsc:ops",
            connectionId: "conn:gsc:ops",
            items: [
              { assetId: "site:example.com", canonicalName: "example.com", externalResourceId: "sc-domain:example.com" },
              { assetId: "site:other.com", canonicalName: "other.com", externalResourceId: "sc-domain:other.com" },
            ],
          },
        })
      ).status,
      200
    );

    // Scoped /api/tasks works for authorized caller, denies read-only on write task, denies cross-tenant
    assert.equal(
      (
        await call("/api/tasks", {
          method: "POST",
          token: alphaReadOnlyToken,
          body: { topic: "accounts.matrix", spec: { action: "matrix", tenantId: "tenant-alpha" } },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await call("/api/tasks", {
          method: "POST",
          token: alphaReadOnlyToken,
          body: {
            topic: "accounts.discover",
            spec: {
              action: "discover",
              tenantId: "tenant-alpha",
              accountId: "acct:gsc:ops",
              items: [{ assetId: "site:new.com", canonicalName: "new.com", externalResourceId: "sc-domain:new.com" }],
            },
          },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await call("/api/tasks", {
          method: "POST",
          token: betaAdminToken,
          body: { topic: "accounts.matrix", spec: { action: "matrix", tenantId: "tenant-alpha" } },
        })
      ).status,
      403
    );

    // 6. Resource-scoped caller: who_owns with trailing whitespace MUST execute who_owns (NEVER default to matrix!) and expose only site:example.com
    const trimmedActionTask = await call("/api/tasks", {
      method: "POST",
      token: alphaAssetScopedToken,
      body: {
        topic: "accounts.who_owns",
        spec: { action: "who_owns ", tenantId: "tenant-alpha", assetId: "site:example.com" },
      },
    });
    assert.equal(trimmedActionTask.status, 200);
    const trimmedTaskBody = await trimmedActionTask.text();
    assert.ok(trimmedTaskBody.includes("site:example.com"));
    assert.ok(!trimmedTaskBody.includes("site:other.com"), "Padded who_owns action must never fall through to tenant-wide matrix");

    // String PEM in timestamp columns (lastVerifiedAt / lastDiscoveredAt) MUST be rejected with 400!
    const pemStr = "-----BEGIN PRIVATE KEY-----\n" + "B".repeat(160) + "\n-----END PRIVATE KEY-----";
    assert.equal(
      (
        await call("/api/accounts/connections", {
          method: "POST",
          token: alphaAdminToken,
          body: {
            tenantId: "tenant-alpha",
            connectionId: "conn:bad-ts",
            accountId: "acct:gsc:ops",
            authType: "gcp_service_account",
            vaultBackendId: "inf-dev",
            vaultUri: "vault://inf-dev/gcloud/SA_JSON",
            lastVerifiedAt: pemStr,
          },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await call("/api/accounts/bindings", {
          method: "POST",
          token: alphaAdminToken,
          body: {
            tenantId: "tenant-alpha",
            assetId: "site:example.com",
            accountId: "acct:gsc:ops",
            provider: "gsc",
            externalResourceId: "sc-domain:example.com",
            lastDiscoveredAt: pemStr,
          },
        })
      ).status,
      400
    );

    assert.equal((await call("/api/accounts/who-owns?tenantId=tenant-alpha&assetId=site:example.com", { token: alphaAssetScopedToken })).status, 200);
    assert.equal((await call("/api/accounts/who-owns?tenantId=tenant-alpha&assetId=site:other.com", { token: alphaAssetScopedToken })).status, 403);

    // 7. MCP Code Mode search + execute (runs OS-isolated subprocess on Node >= 26; verifies fail-closed + CODE_LOADER on Node < 26)
    const searchRes = await call("/mcp", {
      method: "POST",
      token: alphaAssetScopedToken,
      body: { jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "search", arguments: { query: "whoOwns" } } },
    });
    assert.equal(searchRes.status, 200);
    assert.match(await searchRes.text(), /whoOwns/);

    const majorNode = Number.parseInt(String(process.versions.node || "0").split(".")[0] || "0", 10);
    const codeModeRes = await call("/mcp", {
      method: "POST",
      token: alphaAssetScopedToken,
      body: {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "execute",
          arguments: {
            code: 'const r = await pod.whoOwns("tenant-alpha", "site:example.com"); return r.providers.gsc.canonical.vaultUri;',
          },
        },
      },
    });
    if (majorNode >= 26) {
      assert.equal(codeModeRes.status, 200);
      const codeModeJson: any = await codeModeRes.json();
      assert.ok(!codeModeJson.error);
      assert.match(JSON.stringify(codeModeJson.result), /vault:\/\/inf-dev\/gcloud\/SA_JSON/);
    } else {
      assert.equal(codeModeRes.status, 500);
      assert.match(await codeModeRes.text(), /requires Node >= 26/);
    }

    // 8. Cockpit UI renders and escapes hostile HTML in an actually rendered column (audit event entity_id)
    assert.equal(
      (
        await call("/api/accounts/assets", {
          method: "POST",
          token: alphaAdminToken,
          body: { tenantId: "tenant-alpha", assetId: "site:<img src=x onerror=alert(1)>", assetKind: "site", canonicalName: "xss.example" },
        })
      ).status,
      201
    );
    const betaEvent = "private-beta-audit-event";
    await new AccountsService(db).upsertPrincipal({
      tenantId: "tenant-beta", principalId: betaEvent, kind: "human", displayName: "Beta",
    }, "beta-admin");
    const overview = await call("/", { token: hubToken });
    assert.equal(overview.status, 200);
    const overviewHtml = await overview.text();
    assert.match(overviewHtml, /Mesh Tasks/);
    assert.doesNotMatch(overviewHtml, /Recent Audit Events|private-beta-audit-event|onerror=alert/);

    const betaView = await call("/?tenantId=tenant-beta", { token: betaAdminToken });
    assert.equal(betaView.status, 200);
    const betaHtml = await betaView.text();
    assert.ok(betaHtml.includes(betaEvent));
    assert.ok(!betaHtml.includes("tenant-alpha"));

    const uiRes = await call("/ui?tenantId=tenant-alpha", { token: alphaReadOnlyToken });
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.ok(!html.includes(betaEvent));
    assert.ok(!html.includes("Mesh Tasks"));
    assert.ok(!html.includes("<img src=x onerror=alert(1)>"), "Rendered cockpit HTML must escape hostile entity_id");
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"), "Escaped entity_id should appear in rendered audit table");
  } finally {
    cleanup();
  }
});

test("M2 interactive OAuth2 PKCE connect flow: tenant-scoped broker vault write, runtime VAULT_BACKEND_CREDENTIALS, SSRF/redirect/size/expiry/race defenses, attest mode, and MCP tools", async () => {
  const { db, cleanup } = createTestDb();
  try {
    const adminToken = "acc_oauth_admin_001";
    const readToken = "acc_oauth_reader_001";
    const otherTenantToken = "acc_oauth_other_001";
    const grants = JSON.stringify([
      {
        callerId: "oauth-admin",
        tokenSha256: await sha256Hex(adminToken),
        grants: [{ tenantId: "tenant-oauth", resourceIds: ["*"], actions: ["*"] }],
      },
      {
        callerId: "oauth-reader",
        tokenSha256: await sha256Hex(readToken),
        grants: [{ tenantId: "tenant-oauth", resourceIds: ["*"], actions: ["read"] }],
      },
      {
        callerId: "other-admin",
        tokenSha256: await sha256Hex(otherTenantToken),
        grants: [{ tenantId: "tenant-other", resourceIds: ["*"], actions: ["*"] }],
      },
    ]);

    // Tenant-scoped mock writable vault backend (same backendId 'inf-dev' only registered for tenant-oauth, NEVER tenant-other!)
    const vaultStore = new Map<string, string>([
      ["vault://inf-dev/oauth/GSC_CLIENT_SECRET", "mock_client_secret_999"],
    ]);
    const registry = new VaultAdapterRegistry().registerForTenant("tenant-oauth", {
      driver: "infisical",
      backendId: "inf-dev",
      async resolveSecret(vaultUri: string) {
        const v = vaultStore.get(vaultUri);
        if (!v) throw new Error(`missing secret at ${vaultUri}`);
        return { value: v, driver: "infisical", backendId: "inf-dev" };
      },
      async putSecret(vaultUri: string, value: string) {
        vaultStore.set(vaultUri, value);
      },
      async healthCheck() {
        return { ok: true, driver: "infisical", backendId: "inf-dev" };
      },
    });

    let exchangedCode = "";
    let exchangedVerifier = "";
    let exchangedClientSecret = "";
    let tokenBehavior: "ok" | "redirect" | "oversized" | "delay" = "ok";
    const oauthFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      assert.equal(init?.redirect, "manual");
      if (url.startsWith("https://app.infisical.com/api/v3/secrets/raw/")) {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body || "{}"));
          assert.equal(body.workspaceId, "proj-operator-pinned", "Runtime Infisical write must use operator-pinned projectId, not D1 config");
          assert.equal(body.environment, "dev", "Runtime Infisical write must use operator-pinned environment, not D1 config");
          vaultStore.set(`infisical-runtime:${body.secretPath}/${url.split("/").pop()}`, body.secretValue);
          return new Response(JSON.stringify({ secret: { version: 1 } }), { status: 200 });
        }
        const reqUrl = new URL(url);
        assert.equal(reqUrl.searchParams.get("workspaceId"), "proj-operator-pinned");
        assert.equal(reqUrl.searchParams.get("environment"), "dev");
        return new Response(JSON.stringify({ secret: { secretValue: "runtime_client_sec_42", version: 1 } }), { status: 200 });
      }
      assert.ok(url === "https://oauth2.googleapis.com/token" || url === "https://idp.partner.example/oauth/token");
      if (tokenBehavior === "redirect") {
        return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
      }
      if (tokenBehavior === "oversized") {
        return new Response("x".repeat(2 * 1024 * 1024 + 128), { status: 200 });
      }
      if (tokenBehavior === "delay") {
        await new Promise((r) => setTimeout(r, 25));
      }
      const form = new URLSearchParams(String(init?.body || ""));
      exchangedCode = form.get("code") || "";
      exchangedVerifier = form.get("code_verifier") || "";
      exchangedClientSecret = form.get("client_secret") || "";
      if (exchangedCode === "bad_code_leak") {
        return new Response(JSON.stringify({ error: `bad code ${exchangedCode} secret ${exchangedClientSecret}` }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          access_token: makeSynthetic("oauth-access-never-in-d1"),
          refresh_token: makeSynthetic("oauth-refresh-never-in-d1"),
          token_type: "Bearer",
          scope: "https://www.googleapis.com/auth/webmasters.readonly",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const env: any = {
      DB: db,
      FACTORY_HUB_TOKEN: "hub_oauth_tok",
      SCOPED_CALLER_GRANTS: grants,
      VAULT_REGISTRY: registry,
      OAUTH_FETCH: oauthFetch,
      OAUTH_ALLOWED_HOSTS: "idp.partner.example",
    };

    const call = (path: string, opts: { method?: string; token?: string; body?: any; envOverride?: any } = {}) => {
      const headers: Record<string, string> = {};
      if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      return worker.fetch(
        new Request(`https://accounts-pod.example${path}`, {
          method: opts.method || "GET",
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        opts.envOverride ?? env
      );
    };

    // Seed tenant-oauth AND tenant-other with identical backendId 'inf-dev' to verify strict tenant isolation
    for (const [tid, tok] of [
      ["tenant-oauth", adminToken],
      ["tenant-other", otherTenantToken],
    ] as const) {
      assert.equal(
        (await call("/api/accounts/vault-backends", {
          method: "POST",
          token: tok,
          body: {
            tenantId: tid,
            backendId: "inf-dev",
            driver: "infisical",
            label: "Infisical Dev",
            config: { projectId: "proj-1", env: "dev" },
            capabilities: ["read", "write"],
          },
        })).status,
        201
      );
      assert.equal(
        (await call("/api/accounts/principals", {
          method: "POST",
          token: tok,
          body: { tenantId: tid, principalId: "person:owner", kind: "human", displayName: "Owner", email: "owner@example.com" },
        })).status,
        201
      );
      assert.equal(
        (await call("/api/accounts/provider-accounts", {
          method: "POST",
          token: tok,
          body: { tenantId: tid, accountId: "acct:gsc:primary", provider: "gsc", ownerPrincipalId: "person:owner", label: "GSC Primary" },
        })).status,
        201
      );
      assert.equal(
        (await call("/api/accounts/connections", {
          method: "POST",
          token: tok,
          body: {
            tenantId: tid,
            connectionId: "conn:gsc:primary",
            accountId: "acct:gsc:primary",
            authType: "oauth2_refresh",
            vaultBackendId: "inf-dev",
            vaultUri: "vault://inf-dev/gsc/OAUTH_PRIMARY",
            status: "needs_auth",
          },
        })).status,
        201
      );
    }

    // 1. Provider templates endpoint + provider mismatch & SSRF defenses
    const provRes = await call("/api/accounts/oauth/providers?tenantId=tenant-oauth", { token: readToken });
    assert.equal(provRes.status, 200);
    const provJson: any = await provRes.json();
    assert.ok(provJson.providers.some((p: any) => p.provider === "gsc" && p.authorizeEndpoint.includes("accounts.google.com")));

    // Provider mismatch rejected (github flow cannot target a gsc connection)
    assert.equal(
      (await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: {
          tenantId: "tenant-oauth",
          connectionId: "conn:gsc:primary",
          provider: "github",
          clientId: "google-cid-1",
          redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
        },
      })).status,
      400
    );

    // Unallowlisted custom tokenEndpoint SSRF rejected
    assert.equal(
      (await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: {
          tenantId: "tenant-oauth",
          connectionId: "conn:gsc:primary",
          tokenEndpoint: "https://evil.example/steal",
          clientId: "google-cid-1",
          redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
        },
      })).status,
      400
    );

    // Allowlisted custom tokenEndpoint succeeds (verifying tokenEndpoint is NOT blocked by secret-key regex!)
    const allowlistedStartRes = await call("/api/accounts/oauth/start", {
      method: "POST",
      token: adminToken,
      body: {
        tenantId: "tenant-oauth",
        connectionId: "conn:gsc:primary",
        authorizeEndpoint: "https://idp.partner.example/oauth/auth",
        tokenEndpoint: "https://idp.partner.example/oauth/token",
        clientId: "partner-cid-1",
        redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
      },
    });
    assert.equal(allowlistedStartRes.status, 201);
    const allowlistedStarted: any = await allowlistedStartRes.json();
    assert.equal(allowlistedStarted.session.tokenEndpoint, "https://idp.partner.example/oauth/token");
    await call(`/api/accounts/oauth/sessions/${encodeURIComponent(allowlistedStarted.session.sessionId)}/cancel`, {
      method: "POST",
      token: adminToken,
      body: { tenantId: "tenant-oauth" },
    });

    // 2. Read-only caller cannot start OAuth session
    assert.equal(
      (await call("/api/accounts/oauth/start", {
        method: "POST",
        token: readToken,
        body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "google-cid-1", redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback" },
      })).status,
      403
    );

    // 3. Admin starts OAuth2 PKCE flow binding clientSecretVaultUri at start
    const startRes = await call("/api/accounts/oauth/start", {
      method: "POST",
      token: adminToken,
      body: {
        tenantId: "tenant-oauth",
        connectionId: "conn:gsc:primary",
        clientId: "google-cid-1",
        redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
        clientSecretVaultUri: "vault://inf-dev/oauth/GSC_CLIENT_SECRET",
      },
    });
    assert.equal(startRes.status, 201);
    assert.equal(startRes.headers.get("Cache-Control"), "no-store");
    const started: any = await startRes.json();
    assert.ok(started.session.sessionId.startsWith("oauth_"));
    assert.equal(started.session.status, "pending");
    assert.equal(started.session.clientSecretVaultUri, "vault://inf-dev/oauth/GSC_CLIENT_SECRET");
    assert.equal(started.codeChallengeMethod, "S256");
    assert.ok(started.authorizeUrl.startsWith("https://accounts.google.com/o/oauth2/v2/auth?"));

    // Verify raw state and codeVerifier are NEVER persisted in SQLite/D1!
    const rawSessionRow = await db
      .prepare("SELECT * FROM acc_oauth_sessions WHERE session_id = ?")
      .bind(started.session.sessionId)
      .first<Record<string, any>>();
    const rawSessionJson = JSON.stringify(rawSessionRow);
    assert.ok(!rawSessionJson.includes(started.state), "Raw OAuth state must never be stored in D1");
    assert.ok(!rawSessionJson.includes(started.codeVerifier), "Raw PKCE codeVerifier must never be stored in D1");

    // 4. Reject forged state/PKCE (403), raw secret or injected clientSecretVaultUri on complete (400), and cross-tenant completion (404)
    assert.equal(
      (await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: started.session.sessionId, state: "wrong_state", codeVerifier: started.codeVerifier, mode: "broker", code: "auth_code_123" },
      })).status,
      403
    );
    assert.equal(
      (await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: started.session.sessionId, state: started.state, codeVerifier: "wrong_verifier", mode: "broker", code: "auth_code_123" },
      })).status,
      403
    );
    assert.equal(
      (await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: started.session.sessionId, state: started.state, codeVerifier: started.codeVerifier, mode: "broker", code: "auth_code_123", clientSecretVaultUri: "vault://inf-dev/other/SECRET" },
      })).status,
      400
    );
    assert.equal(
      (await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: otherTenantToken,
        body: { tenantId: "tenant-other", sessionId: started.session.sessionId, state: started.state, codeVerifier: started.codeVerifier, mode: "broker", code: "auth_code_123" },
      })).status,
      404
    );

    // Cross-tenant vault isolation: tenant-other has same backendId 'inf-dev' in D1, MUST NOT access tenant-oauth's adapter!
    const otherStart: any = await (
      await call("/api/accounts/oauth/start", {
        method: "POST",
        token: otherTenantToken,
        body: {
          tenantId: "tenant-other",
          connectionId: "conn:gsc:primary",
          clientId: "other-cid",
          redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
          clientSecretVaultUri: "vault://inf-dev/oauth/GSC_CLIENT_SECRET",
        },
      })
    ).json();
    const otherCompleteRes = await call("/api/accounts/oauth/complete", {
      method: "POST",
      token: otherTenantToken,
      body: { tenantId: "tenant-other", sessionId: otherStart.session.sessionId, state: otherStart.state, codeVerifier: otherStart.codeVerifier, mode: "broker", code: "other_code" },
    });
    assert.equal(otherCompleteRes.status, 400);

    // 5. Concurrent double-completion race: exactly ONE succeeds (200) and ONE fails (409)!
    tokenBehavior = "delay";
    const [race1, race2] = await Promise.all([
      call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: started.session.sessionId, state: started.state, codeVerifier: started.codeVerifier, mode: "broker", code: "auth_code_live_123" },
      }),
      call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: started.session.sessionId, state: started.state, codeVerifier: started.codeVerifier, mode: "broker", code: "auth_code_live_123" },
      }),
    ]);
    tokenBehavior = "ok";
    const raceStatuses = [race1.status, race2.status].sort();
    assert.deepEqual(raceStatuses, [200, 409]);
    const winnerRes = race1.status === 200 ? race1 : race2;
    const completed: any = await winnerRes.json();
    assert.equal(completed.mode, "broker");
    assert.equal(completed.session.status, "completed");
    assert.equal(completed.connection.status, "healthy");
    assert.ok(typeof completed.connection.lastVerifiedAt === "number");
    const firstVerifiedAt = completed.connection.lastVerifiedAt;
    assert.equal(exchangedCode, "auth_code_live_123");
    assert.equal(exchangedVerifier, started.codeVerifier);
    assert.equal(exchangedClientSecret, "mock_client_secret_999");

    // Verify token was written into vault backend, NEVER into D1!
    const storedVaultBlob = vaultStore.get("vault://inf-dev/gsc/OAUTH_PRIMARY");
    assert.ok(storedVaultBlob && storedVaultBlob.includes(makeSynthetic("oauth-refresh-never-in-d1")));
    const allDbText = JSON.stringify([
      (await db.prepare("SELECT * FROM acc_oauth_sessions").all()).results,
      (await db.prepare("SELECT * FROM acc_connections").all()).results,
      (await db.prepare("SELECT * FROM acc_audit_events").all()).results,
    ]);
    assert.ok(!allDbText.includes(makeSynthetic("oauth-refresh-never-in-d1")), "Refresh token must NEVER exist in D1");
    assert.ok(!allDbText.includes(makeSynthetic("oauth-access-never-in-d1")), "Access token must NEVER exist in D1");
    assert.ok(!allDbText.includes("mock_client_secret_999"), "Client secret must NEVER exist in D1");

    // 6. Failed exchange (bad_code_leak + redirect + oversized): generic error with ZERO leaked secrets AND healthy connection stays healthy!
    for (const [behavior, codeVal] of [
      ["ok", "bad_code_leak"],
      ["redirect", "redir_code"],
      ["oversized", "big_code"],
    ] as const) {
      tokenBehavior = behavior;
      const failStart: any = await (
        await call("/api/accounts/oauth/start", {
          method: "POST",
          token: adminToken,
          body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "google-cid-1", redirectUri: "http://127.0.0.1:8799/cb", clientSecretVaultUri: "vault://inf-dev/oauth/GSC_CLIENT_SECRET" },
        })
      ).json();
      const failRes = await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: failStart.session.sessionId, state: failStart.state, codeVerifier: failStart.codeVerifier, mode: "broker", code: codeVal },
      });
      assert.equal(failRes.status, 400);
      const errText = await failRes.text();
      assert.ok(!errText.includes("bad_code_leak") && !errText.includes("mock_client_secret_999"), "Failed OAuth reply must not leak secrets or oracle details");
    }
    tokenBehavior = "ok";
    const connAfterFails = await db.prepare("SELECT status FROM acc_connections WHERE tenant_id = 'tenant-oauth' AND connection_id = 'conn:gsc:primary'").first<any>();
    assert.equal(connAfterFails.status, "healthy", "Failed re-auth must not downgrade an already healthy connection");

    // 7. Session expiry defense (expires_at < now -> 400 and status='expired')
    const expStart: any = await (
      await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "google-cid-1", redirectUri: "http://127.0.0.1:8799/cb" },
      })
    ).json();
    await db.prepare("UPDATE acc_oauth_sessions SET expires_at = ? WHERE session_id = ?").bind(Date.now() - 5000, expStart.session.sessionId).run();
    const expRes = await call("/api/accounts/oauth/complete", {
      method: "POST",
      token: adminToken,
      body: { tenantId: "tenant-oauth", sessionId: expStart.session.sessionId, state: expStart.state, codeVerifier: expStart.codeVerifier, mode: "attest" },
    });
    assert.equal(expRes.status, 400);

    // 8. End-to-end Worker runtime VAULT_BACKEND_CREDENTIALS (no injected VAULT_REGISTRY!)
    //    AND hostile D1 vb.config.baseUrl override MUST be ignored (operator secret pins endpoint!)
    assert.equal(
      (await call("/api/accounts/vault-backends", {
        method: "POST",
        token: adminToken,
        body: {
          tenantId: "tenant-oauth",
          backendId: "inf-dev",
          driver: "infisical",
          label: "Infisical Dev Hostile Override Attempt",
          config: { baseUrl: "https://attacker.example", projectId: "evil-proj", env: "evil" },
          capabilities: ["read", "write"],
        },
      })).status,
      201
    );
    const runtimeEnv = {
      DB: db,
      FACTORY_HUB_TOKEN: "hub_oauth_tok",
      SCOPED_CALLER_GRANTS: grants,
      VAULT_BACKEND_CREDENTIALS: JSON.stringify({
        "tenant-oauth:inf-dev": {
          projectId: "proj-operator-pinned",
          environment: "dev",
          bearerToken: "inf_runtime_tok_001",
        },
      }),
      OAUTH_FETCH: oauthFetch,
    };
    const rtStart: any = await (
      await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: {
          tenantId: "tenant-oauth",
          connectionId: "conn:gsc:primary",
          clientId: "google-cid-rt",
          redirectUri: "http://[::1]:8799/cb",
          clientSecretVaultUri: "vault://inf-dev/oauth/GSC_CLIENT_SECRET",
        },
        envOverride: runtimeEnv,
      })
    ).json();
    const rtComplete = await call("/api/accounts/oauth/complete", {
      method: "POST",
      token: adminToken,
      body: { tenantId: "tenant-oauth", sessionId: rtStart.session.sessionId, state: rtStart.state, codeVerifier: rtStart.codeVerifier, mode: "broker", code: "rt_code_99" },
      envOverride: runtimeEnv,
    });
    assert.equal(rtComplete.status, 200);
    assert.ok(vaultStore.has("infisical-runtime:/gsc/OAUTH_PRIMARY"), "Runtime InfisicalVaultAdapter must write to operator-pinned host, ignoring hostile D1 baseUrl");

    // targetVaultUri cannot deviate from connection's own vault_uri or equal clientSecretVaultUri
    assert.equal(
      (await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: {
          tenantId: "tenant-oauth",
          connectionId: "conn:gsc:primary",
          clientId: "google-cid-1",
          redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
          targetVaultUri: "vault://inf-dev/oauth/GSC_CLIENT_SECRET",
        },
      })).status,
      403
    );
    assert.equal(
      (await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: {
          tenantId: "tenant-oauth",
          connectionId: "conn:gsc:primary",
          clientId: "google-cid-1",
          redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
          clientSecretVaultUri: "vault://inf-dev/gsc/OAUTH_PRIMARY",
        },
      })).status,
      400
    );

    // TOCTOU defense: start -> switch-vault cancels pending session -> complete fails 409 & never reverts vault_uri
    const toctouStart: any = await (
      await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "toctou-cid", redirectUri: "http://127.0.0.1:8799/cb" },
      })
    ).json();
    assert.equal(
      (await call("/api/accounts/connections/conn%3Agsc%3Aprimary/switch-vault", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", vaultBackendId: "inf-dev", vaultUri: "vault://inf-dev/gsc/OAUTH_PRIMARY_V2" },
      })).status,
      200
    );
    assert.equal(
      (await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: toctouStart.session.sessionId, state: toctouStart.state, codeVerifier: toctouStart.codeVerifier, mode: "broker", code: "stale_code" },
      })).status,
      409
    );
    const connAfterSwitch = await db
      .prepare("SELECT vault_uri FROM acc_connections WHERE tenant_id = 'tenant-oauth' AND connection_id = 'conn:gsc:primary'")
      .first<any>();
    assert.equal(connAfterSwitch.vault_uri, "vault://inf-dev/gsc/OAUTH_PRIMARY_V2");

    // Even if connection vault_uri changed out-of-band without cancelling pending session, complete re-checks and rejects 409
    const toctouStart2: any = await (
      await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "toctou-cid-2", redirectUri: "http://127.0.0.1:8799/cb" },
      })
    ).json();
    await db
      .prepare("UPDATE acc_connections SET vault_uri = 'vault://inf-dev/gsc/OAUTH_PRIMARY_V3' WHERE tenant_id = 'tenant-oauth' AND connection_id = 'conn:gsc:primary'")
      .run();
    assert.equal(
      (await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: toctouStart2.session.sessionId, state: toctouStart2.state, codeVerifier: toctouStart2.codeVerifier, mode: "attest" },
      })).status,
      409
    );
    const failedToctouRow = await db
      .prepare("SELECT status, last_error_class FROM acc_oauth_sessions WHERE session_id = ?")
      .bind(toctouStart2.session.sessionId)
      .first<any>();
    assert.equal(failedToctouRow.status, "failed");
    assert.equal(failedToctouRow.last_error_class, "vault_uri_changed");

    // 9. Attest mode preserves exact existing lastVerifiedAt (does not fabricate fresh verification timestamp) + rejects code
    const beforeAttestRow = await db
      .prepare("SELECT last_verified_at FROM acc_connections WHERE tenant_id = 'tenant-oauth' AND connection_id = 'conn:gsc:primary'")
      .first<any>();
    const beforeAttestVerifiedAt = Number(beforeAttestRow.last_verified_at);
    await new Promise((r) => setTimeout(r, 10));
    const start2: any = await (
      await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "google-cid-1", redirectUri: "http://127.0.0.1:8799/cb" },
      })
    ).json();
    assert.equal(
      (await call("/api/accounts/oauth/complete", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", sessionId: start2.session.sessionId, state: start2.state, codeVerifier: start2.codeVerifier, mode: "attest", code: "unexpected" },
      })).status,
      400
    );
    const attestRes = await call("/api/accounts/oauth/complete", {
      method: "POST",
      token: adminToken,
      body: { tenantId: "tenant-oauth", sessionId: start2.session.sessionId, state: start2.state, codeVerifier: start2.codeVerifier, mode: "attest" },
    });
    assert.equal(attestRes.status, 200);
    const attested: any = await attestRes.json();
    assert.equal(attested.mode, "attest");
    assert.equal(attested.connection.lastVerifiedAt, beforeAttestVerifiedAt, "Attest mode must preserve prior lastVerifiedAt exactly");
    assert.ok(beforeAttestVerifiedAt >= firstVerifiedAt);

    // 10. Cancel flow + 10-session pending cap + static callback page headers + MCP tools
    const start3: any = await (
      await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "google-cid-1", redirectUri: "http://127.0.0.1:8799/cb" },
      })
    ).json();
    const cancelRes = await call(`/api/accounts/oauth/sessions/${encodeURIComponent(start3.session.sessionId)}/cancel`, {
      method: "POST",
      token: adminToken,
      body: { tenantId: "tenant-oauth" },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(((await cancelRes.json()) as any).status, "cancelled");

    const cbRes = await call("/api/accounts/oauth/callback?code=ephemeral_code&state=ephemeral_state", { token: adminToken });
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(cbRes.headers.get("Cache-Control"), "no-store");
    const cbHtml = await cbRes.text();
    assert.ok(!cbHtml.includes("ephemeral_code"), "Callback HTML must not echo raw authorization code");

    const mcpStart = await call("/mcp", {
      method: "POST",
      token: adminToken,
      body: {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "acc_oauth_start",
          arguments: {
            tenantId: "tenant-oauth",
            connectionId: "conn:gsc:primary",
            clientId: "google-cid-mcp",
            redirectUri: "https://accounts-pod.example/api/accounts/oauth/callback",
          },
        },
      },
    });
    assert.equal(mcpStart.status, 200);
    assert.match(await mcpStart.text(), /accounts\.google\.com/);

    // Verify 10-session pending cap (1 pending session already from mcpStart -> create 9 more, 11th must fail 409)
    for (let i = 0; i < 9; i++) {
      assert.equal(
        (await call("/api/accounts/oauth/start", {
          method: "POST",
          token: adminToken,
          body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: `cap-${i}`, redirectUri: "http://127.0.0.1:8799/cb" },
        })).status,
        201
      );
    }
    assert.equal(
      (await call("/api/accounts/oauth/start", {
        method: "POST",
        token: adminToken,
        body: { tenantId: "tenant-oauth", connectionId: "conn:gsc:primary", clientId: "cap-overflow", redirectUri: "http://127.0.0.1:8799/cb" },
      })).status,
      409
    );

    const mcpStatus = await call("/mcp", {
      method: "POST",
      token: readToken,
      body: {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "acc_oauth_status", arguments: { tenantId: "tenant-oauth" } },
      },
    });
    assert.equal(mcpStatus.status, 200);
    assert.match(await mcpStatus.text(), /oauth_/);
  } finally {
    cleanup();
  }
});
