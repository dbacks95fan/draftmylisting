// Copyright (c) 2026 DPSystems, LLC.
// Walking-skeleton end-to-end test: starts the real app on a local port with a
// fresh data folder, signs in through the real OAuth flow and the household
// sign-in page, then calls check_photo with the official MCP client.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Store } from "../../src/store/db.ts";
import { connect, signIn, startApp, type RunningApp } from "./harness.ts";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

let app: RunningApp;
let base: URL;
let store: Store;

before(async () => {
  app = await startApp();
  ({ base, store } = app);
});

after(() => app.stop());

describe("walking skeleton", () => {
  it("refuses MCP calls without a sign-in", async () => {
    const response = await fetch(new URL("/mcp", base), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401);
    assert.match(
      response.headers.get("www-authenticate") ?? "",
      /resource_metadata/,
    );
  });

  it("answers 404 for paths it does not serve", async () => {
    assert.equal((await fetch(new URL("/admin", base))).status, 404);
  });

  it("signs in, then checks a photo through MCP and records it in the store", async () => {
    const { accessToken, signInPage } = await signIn(base);
    // The page is styled from tokens.json, not hand-copied values.
    assert.match(signInPage, /--color-primary: #1F5FBF;/);

    const client = await connect(base, accessToken);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((t) => t.name),
        [
          "suggest_category",
          "get_item_specifics",
          "search_items_for_sale",
          "save_draft",
          "confirm_condition",
          "set_prices",
          "get_photo_upload_link",
          "add_photos",
          "set_photo_order",
          "get_draft",
          "submit_draft",
          "check_photo",
        ],
      );
      const result = await client.callTool({
        name: "check_photo",
        arguments: { image_base64: PNG_1X1, mime_type: "image/png" },
      });
      assert.equal(result.isError, false);
      const text =
        (result.content as { type: string; text: string }[])[0]?.text ?? "";
      assert.match(text, /PNG photo by base64: 1 × 1 pixels/);
    } finally {
      await client.close();
    }
    // node:sqlite rows have no prototype; copy them into plain objects to compare.
    const probes = store
      .prepare("SELECT format, width, height FROM photo_probes")
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(probes, [{ format: "png", width: 1, height: 1 }]);
  });
});
