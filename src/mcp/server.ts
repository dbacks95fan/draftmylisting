// Copyright (c) 2026 DPSystems, LLC.
// The MCP endpoint: a fresh stateless MCP server per request (as in the PoC),
// answering in plain JSON. Tools are registered here; features add theirs.

import type { Request, Response } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { EbayError } from "../ebay/gateway.ts";
import type { Logger } from "../log/logger.ts";
import type { Store } from "../store/db.ts";
import { CHECK_PHOTO_TOOL, checkPhoto } from "./check-photo.ts";
import {
  INSTRUCTIONS,
  LISTING_TOOLS,
  runListingTool,
  type ListingToolDeps,
  type ToolResult,
} from "./tools.ts";

export const SERVER_INFO = {
  name: "draftmylisting",
  version: "0.1.0",
} as const;

export interface McpDeps extends ListingToolDeps {
  store: Store;
  logger: Logger;
}

/** Runs one tool; every failure becomes an answer the assistant can pass on (FR-ERR-002, 004). */
async function runTool(
  name: string,
  args: Record<string, unknown> | undefined,
  deps: McpDeps,
): Promise<ToolResult> {
  try {
    if (name === CHECK_PHOTO_TOOL.name) {
      return await checkPhoto(args, { store: deps.store });
    }
    return (
      (await runListingTool(name, args, deps)) ?? {
        text: `Unknown tool: ${name}`,
        isError: true,
      }
    );
  } catch (error) {
    if (error instanceof EbayError) {
      deps.logger.log("error", "ebay_error", {
        tool: name,
        kind: error.kind,
        detail: error.detail,
      });
      return { text: error.message, isError: true };
    }
    deps.logger.log("error", "tool_failed", {
      tool: name,
      detail: error instanceof Error ? error.stack : String(error),
    });
    return {
      text: "Something went wrong in DraftMyListing. Drafts already saved are kept. Try again; if it keeps happening, tell the person who runs DraftMyListing.",
      isError: true,
    };
  }
}

export function createMcpHandler(deps: McpDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const server = new Server(SERVER_INFO, {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...LISTING_TOOLS, CHECK_PHOTO_TOOL],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const started = Date.now();
      const name = request.params.name;
      const result = await runTool(name, request.params.arguments, deps);
      deps.logger.log(result.isError ? "warn" : "info", "tool_call", {
        tool: name,
        ok: !result.isError,
        duration_ms: Date.now() - started,
        client: String(req.auth?.clientId ?? "unknown"),
      });
      return {
        content: [{ type: "text", text: result.text }],
        isError: result.isError,
      };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
