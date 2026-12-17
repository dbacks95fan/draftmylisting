// Copyright (c) 2026 DPSystems, LLC.
// Starts the real app on a local port with a fresh data folder and a stand-in eBay, and
// signs in through the real OAuth flow, for the end-to-end tests.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadServerSettings } from "../../src/config/settings.ts";
import { loadTokensCss } from "../../src/design/tokens-css.ts";
import { EbayGateway } from "../../src/ebay/gateway.ts";
import { createApp } from "../../src/http/app.ts";
import { createLogger } from "../../src/log/logger.ts";
import { openStore, setPostalCode, type Store } from "../../src/store/db.ts";
import { FAKE_EBAY_SETTINGS, FakeEbay } from "../fixtures/fake-ebay.ts";

const PASSWORD = "e2e-household-password";
const REDIRECT = "http://127.0.0.1/callback";

export interface RunningApp {
  base: URL;
  store: Store;
  ebay: FakeEbay;
  /** Every log line written so far. */
  log: string[];
  stop(): Promise<void>;
}

export async function startApp(
  extraSettings: Record<string, string> = {},
): Promise<RunningApp> {
  const dataDir = mkdtempSync(join(tmpdir(), "dml-e2e-"));
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = new URL(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  // Settings come from environment-style values, as in production.
  const settings = loadServerSettings({
    DRAFTMYLISTING_PUBLIC_URL: base.href,
    DRAFTMYLISTING_HOUSEHOLD_PASSWORD: PASSWORD,
    DRAFTMYLISTING_DATA_DIR: dataDir,
    ...extraSettings,
  });
  const store = openStore(settings.dataDir);
  setPostalCode(store, settings.postalCode);
  const ebay = new FakeEbay();
  const log: string[] = [];
  const app = createApp({
    publicUrl: settings.publicUrl,
    householdPassword: settings.householdPassword,
    store,
    logger: createLogger(undefined, undefined, (line) => log.push(line)),
    tokensCss: loadTokensCss(
      fileURLToPath(new URL("../../docs/tokens.json", import.meta.url)),
    ),
    ebay: new EbayGateway(FAKE_EBAY_SETTINGS, ebay.fetch),
    photosDir: join(settings.dataDir, "photos"),
    createListings: settings.createListings,
  });
  server.on("request", app);
  return {
    base,
    store,
    ebay,
    log,
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export async function connect(base: URL, accessToken: string): Promise<Client> {
  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    }),
  );
  return client;
}

export async function signIn(
  base: URL,
): Promise<{ accessToken: string; signInPage: string }> {
  const registration = await fetch(new URL("/register", base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "e2e test",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(registration.status, 201);
  const clientId = ((await registration.json()) as { client_id: string })
    .client_id;

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL("/authorize", base);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "e2e-state",
  }).toString();
  const page = await fetch(authorize);
  assert.equal(page.status, 200);
  const signInPage = await page.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(signInPage)?.[1];
  assert.ok(requestId, "sign-in page carries a request id");

  const wrong = await fetch(new URL("/sign-in", base), {
    method: "POST",
    body: new URLSearchParams({
      request_id: requestId,
      password: "not the password",
    }),
    redirect: "manual",
  });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /That password isn&#39;t right/);

  const right = await fetch(new URL("/sign-in", base), {
    method: "POST",
    body: new URLSearchParams({ request_id: requestId, password: PASSWORD }),
    redirect: "manual",
  });
  assert.equal(right.status, 302);
  const callback = new URL(right.headers.get("location") ?? "");
  assert.equal(callback.searchParams.get("state"), "e2e-state");
  const code = callback.searchParams.get("code") ?? "";

  const token = await fetch(new URL("/token", base), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    }),
  });
  assert.equal(token.status, 200);
  return {
    accessToken: ((await token.json()) as { access_token: string })
      .access_token,
    signInPage,
  };
}
