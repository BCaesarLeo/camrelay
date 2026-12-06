// Host page "Enhance": ask for a version of one photo developed in Capture One (guests get it as
// soon as it is ready), go back to the original, use it again, or throw it away; and the switch
// that does it for every new photo. See enhance/enhance.ts.
import type { FastifyInstance } from "fastify";
import { db } from "../db.js";
import { broadcast } from "../ws/index.js";
import { rowToPhoto } from "./photos.js";
import {
  requestEnhance,
  applyEnhance,
  revertEnhance,
  discardEnhance,
  enhanceAvailability,
  onPhotoChanged,
  enhanceSettings,
  updateEnhanceSettings,
} from "../enhance/enhance.js";

const getPhoto = db.prepare("SELECT * FROM photos WHERE id = ?");

// Screens showing that session swap the picture in place (same photo id, new files)
function tellSession(photoId: string) {
  const row = getPhoto.get(photoId) as any;
  if (row) broadcast(row.session_id, { type: "photo_added", photo: rowToPhoto(row) });
}

export async function enhanceRoutes(app: FastifyInstance) {
  type P = { Params: { photoId: string } };

  // Every swap, whether a job finishing in the background or the host's own click
  onPhotoChanged(tellSession);

  app.get("/api/enhance/status", async () => enhanceAvailability());

  // Host settings: { auto, skin }. "auto": every new photo is enhanced as it comes in.
  // "skin": how much skin retouch the look carries: off, even, light or moderate.
  app.get("/api/settings/enhance", async () => enhanceSettings());
  app.post<{ Body: { auto?: boolean; skin?: string } }>("/api/settings/enhance", async (req) => updateEnhanceSettings(req.body ?? {}));

  // Start developing. Returns at once; guests get the result when it is ready, and the Host page
  // sees it in /api/photos/latest.
  app.post<P>("/api/photos/:photoId/enhance", async (req, reply) => {
    const result = requestEnhance(req.params.photoId);
    if (!result.ok) return reply.status(result.status).send({ error: result.error });
    return { ok: true, enhance: result.value };
  });

  // After a revert: guests get the enhanced version again
  app.post<P>("/api/photos/:photoId/enhance/apply", async (req, reply) => {
    const result = applyEnhance(req.params.photoId);
    if (!result.ok) return reply.status(result.status).send({ error: result.error });
    return { ok: true };
  });

  // Guests get the photo as shot again
  app.post<P>("/api/photos/:photoId/enhance/revert", async (req, reply) => {
    const result = revertEnhance(req.params.photoId);
    if (!result.ok) return reply.status(result.status).send({ error: result.error });
    return { ok: true };
  });

  // Throw the enhanced version away
  app.delete<P>("/api/photos/:photoId/enhance", async (req, reply) => {
    const result = discardEnhance(req.params.photoId);
    if (!result.ok) return reply.status(result.status).send({ error: result.error });
    return { ok: true };
  });
}
