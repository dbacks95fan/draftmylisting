// Copyright (c) 2026 DPSystems, LLC.
// The walking skeleton's one tool, and the probe for risk check WS-3: it reports
// exactly what photo arrived (format, pixel size, bytes) so we can see whether an
// assistant passes chat photos at full quality. No image data is kept.

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { inspectImage } from "../photos/inspect.ts";
import { PhotoError, receivePhoto } from "../photos/receive.ts";
import type { Store } from "../store/db.ts";

export { MAX_PHOTO_BYTES } from "../photos/receive.ts";

export const CHECK_PHOTO_TOOL: Tool = {
  name: "check_photo",
  title: "Check a photo",
  description:
    "Test tool. When the member shares a photo and asks to check it, send that photo here at its " +
    "original quality. Send the image itself as image_base64 (with mime_type) if you can; " +
    "otherwise send a link to it as image_url. Report back what the tool says it received.",
  inputSchema: {
    type: "object",
    properties: {
      image_base64: {
        type: "string",
        description:
          "The photo's file contents, base64-encoded, unchanged from what the member sent.",
      },
      mime_type: {
        type: "string",
        description: "The photo's type, for example image/jpeg.",
      },
      image_url: {
        type: "string",
        description:
          "An https link to the photo, if you can't send its contents.",
      },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export interface ToolResult {
  text: string;
  isError: boolean;
}

export interface CheckPhotoDeps {
  store: Store;
  fetch?: typeof fetch;
  now?: () => Date;
}

export async function checkPhoto(
  args: Record<string, unknown> | undefined,
  deps: CheckPhotoDeps,
): Promise<ToolResult> {
  const mimeType =
    typeof args?.mime_type === "string" ? args.mime_type : undefined;
  let received;
  try {
    received = await receivePhoto(args, deps.fetch);
  } catch (error) {
    if (error instanceof PhotoError) {
      return { text: error.message, isError: true };
    }
    throw error;
  }
  const { bytes, source } = received;

  const info = inspectImage(bytes);
  deps.store
    .prepare(
      `INSERT INTO photo_probes (received_at, source, declared_mime_type, byte_size, format, width, height)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      (deps.now ?? (() => new Date()))().toISOString(),
      source,
      mimeType ?? null,
      bytes.length,
      info.format,
      info.width ?? null,
      info.height ?? null,
    );
  const size =
    info.width !== undefined && info.height !== undefined
      ? `${info.width} × ${info.height} pixels`
      : "pixel size not readable for this format";
  return {
    text: `Received a ${info.format.toUpperCase()} photo by ${source}: ${size}, ${bytes.length.toLocaleString("en-US")} bytes.`,
    isError: false,
  };
}
