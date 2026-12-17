// Copyright (c) 2026 DPSystems, LLC.
// The one-time photo upload page (SCR-WEB-003, architecture ADR-008). The link itself is
// the permission: it belongs to one draft, works once and expires.

import express, { type Response, type Router } from "express";
import { DraftError, type Drafts, type NewPhoto } from "../drafts/drafts.ts";
import {
  messageBody,
  sendPage,
  successBody,
  uploadBody,
} from "../pages/page.ts";
import { MAX_PHOTO_BYTES } from "../photos/receive.ts";

/** Twelve large phone photos; the whole request is held in memory. */
const MAX_REQUEST = "120mb";

export function createUploadRouter(drafts: Drafts, tokensCss: string): Router {
  const router = express.Router();
  // Only one upload is held in memory at a time, so large requests can't pile up.
  let receiving = false;

  const page = (
    res: Response,
    status: number,
    title: string,
    body: string,
  ): void => sendPage(res, { status, title, body, tokensCss });
  // One answer for unknown, used and expired links, so guessing learns nothing.
  const deadLink = (res: Response): void =>
    page(
      res,
      404,
      "Add photos",
      messageBody(
        "Add photos",
        "This link no longer works. Ask your assistant for a new one.",
      ),
    );

  router.get("/:token", (req, res) => {
    const draft = drafts.draftForUpload(req.params.token);
    if (draft === undefined) {
      deadLink(res);
      return;
    }
    page(
      res,
      200,
      "Add photos",
      uploadBody(`/upload/${req.params.token}`, draft.title),
    );
  });

  router.post(
    "/:token",
    // The link is checked before any of the body is read.
    (req, res, next) => {
      const draft = drafts.draftForUpload(req.params.token);
      if (draft === undefined) {
        deadLink(res);
      } else if (receiving) {
        page(
          res,
          503,
          "Add photos",
          uploadBody(
            `/upload/${req.params.token}`,
            draft.title,
            "Another upload is in progress. Wait a minute and send them again.",
          ),
        );
      } else {
        receiving = true;
        res.on("close", () => {
          receiving = false;
        });
        next();
      }
    },
    express.raw({ type: "multipart/form-data", limit: MAX_REQUEST }),
    async (req, res) => {
      const token = req.params.token;
      const draft = drafts.draftForUpload(token);
      if (draft === undefined) {
        deadLink(res);
        return;
      }
      try {
        const photos = await photosFrom(req.body, req.get("content-type"));
        drafts.addPhotos(draft.id, photos);
      } catch (error) {
        if (!(error instanceof DraftError)) {
          throw error;
        }
        page(
          res,
          400,
          "Add photos",
          uploadBody(`/upload/${token}`, draft.title, error.message),
        );
        return;
      }
      drafts.endUploadLink(draft.id);
      page(
        res,
        200,
        "Photos received",
        successBody("Photos received", "Go back to your chat."),
      );
    },
  );

  // Body-reading failures: too large, or the connection dropped part-way.
  router.use(
    (
      error: Error & { status?: number },
      _req: express.Request,
      res: Response,
      next: express.NextFunction,
    ) => {
      if (res.headersSent || error.status === undefined) {
        next(error);
        return;
      }
      page(
        res,
        error.status,
        "Add photos",
        messageBody(
          "Add photos",
          error.status === 413
            ? "Those photos are too large to send together. Go back and send fewer."
            : "The photos didn't arrive. Go back and try again.",
        ),
      );
    },
  );
  return router;
}

async function photosFrom(
  body: unknown,
  contentType: string | undefined,
): Promise<NewPhoto[]> {
  let form: FormData;
  try {
    if (!Buffer.isBuffer(body)) {
      throw new TypeError("not a multipart body");
    }
    form = await new globalThis.Response(new Uint8Array(body), {
      headers: { "Content-Type": contentType ?? "" },
    }).formData();
  } catch {
    throw new DraftError("The photos didn't arrive in full. Send them again.");
  }
  const photos: NewPhoto[] = [];
  for (const entry of form.getAll("photos")) {
    // A form sent with nothing chosen carries one empty, nameless file.
    if (typeof entry === "string" || entry.size === 0) {
      continue;
    }
    if (entry.size > MAX_PHOTO_BYTES) {
      throw new DraftError(`Photo ${photos.length + 1} is larger than 25 MB.`);
    }
    photos.push({
      bytes: Buffer.from(await entry.arrayBuffer()),
      // The page asks for the best photo first; the order is kept after that.
      role: photos.length === 0 ? "main" : "other",
    });
  }
  return photos;
}
