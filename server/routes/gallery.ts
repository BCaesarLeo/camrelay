import type { FastifyInstance } from "fastify";
import { getActiveEvent } from "./events.js";
import { isOnline } from "../delivery/index.js";
import { GALLERY_SITE, currentRun, dayLabel, exportScript, galleryForm, startPublish } from "../gallery/publish.js";

// The Host page's "publish to gallery" (see ../gallery/publish.ts)
export async function galleryRoutes(app: FastifyInstance) {
  app.get("/api/gallery", async () => {
    const event = getActiveEvent();
    return {
      event: event ? { id: event.id, name: event.name } : null,
      day: event ? dayLabel(event.id) : null,
      form: event ? galleryForm(event) : null,
      online: isOnline(),
      ready: !!exportScript(),
      site: GALLERY_SITE,
      run: currentRun(),
    };
  });

  app.post<{ Body: { gallery?: string; tab?: string; skip?: string } }>("/api/gallery/publish", async (req, reply) => {
    const event = getActiveEvent();
    if (!event) return reply.status(400).send({ error: "There is no event to publish." });
    if (!isOnline()) return reply.status(400).send({ error: "The kiosk has no internet right now." });
    const started = startPublish(event, req.body ?? {});
    if (!started.ok) return reply.status(400).send({ error: started.error });
    return { run: started.run };
  });
}
