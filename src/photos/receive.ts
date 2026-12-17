// Copyright (c) 2026 DPSystems, LLC.
// Takes in one photo an assistant sends to a tool, as file contents or as an https link.

/** 12 photos of a modern phone stay well under this; anything bigger is refused. */
export const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

export interface ReceivedPhoto {
  bytes: Buffer;
  source: "base64" | "url";
}

/** The message is written for the member. */
export class PhotoError extends Error {}

async function download(url: URL, fetchImpl: typeof fetch): Promise<Buffer> {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`the link answered HTTP ${response.status}`);
  }
  if (new URL(response.url).protocol !== "https:") {
    throw new Error("the link redirected away from https");
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_PHOTO_BYTES) {
    throw new Error("the photo is larger than 25 MB");
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > MAX_PHOTO_BYTES) {
    throw new Error("the photo is larger than 25 MB");
  }
  return body;
}

/** Returns the photo's bytes, or throws a PhotoError saying what to send instead. */
export async function receivePhoto(
  args: Record<string, unknown> | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<ReceivedPhoto> {
  const base64 =
    typeof args?.image_base64 === "string" ? args.image_base64 : undefined;
  const link = typeof args?.image_url === "string" ? args.image_url : undefined;
  if ((base64 === undefined) === (link === undefined)) {
    throw new PhotoError("Send exactly one of image_base64 or image_url.");
  }

  let bytes: Buffer;
  let source: "base64" | "url";
  if (base64 !== undefined) {
    source = "base64";
    // Data URLs ("data:image/jpeg;base64,...") are accepted too.
    bytes = Buffer.from(base64.replace(/^data:[^,]*,/, ""), "base64");
    if (bytes.length > MAX_PHOTO_BYTES) {
      throw new PhotoError("That photo is larger than 25 MB.");
    }
  } else {
    source = "url";
    let url: URL;
    try {
      url = new URL(link ?? "");
    } catch {
      throw new PhotoError("image_url is not a valid link.");
    }
    if (url.protocol !== "https:") {
      throw new PhotoError("image_url must be an https link.");
    }
    try {
      bytes = await download(url, fetchImpl);
    } catch (error) {
      throw new PhotoError(
        `Couldn't fetch the photo: ${(error as Error).message}.`,
      );
    }
  }
  if (bytes.length === 0) {
    throw new PhotoError("The photo arrived empty.");
  }
  return { bytes, source };
}
