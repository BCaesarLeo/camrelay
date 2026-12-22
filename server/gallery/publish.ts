// "Publish to gallery": the Host page's end-of-day button.
//
// It runs scripts/export-gallery.mjs for the active event, as a process of its own so a long upload
// never holds up the kiosk: photos no guest received are uploaded, thumbnails are made, and the day
// is added to a gallery that is already online (studiorelay.app/event/<gallery>). It uses the same
// AWS access the kiosk sends photos with. Safe to run again: what is online already is skipped.
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { config } from "../config.js";
import { db } from "../db.js";

export const GALLERY_SITE = "https://studiorelay.app";
const TZ = "America/New_York"; // as in the export script

const getSetting = db.prepare("SELECT value FROM settings WHERE key = ?");
const putSetting = db.prepare(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
);
const firstPhotoTime = db.prepare(
  "SELECT MIN(s.created_at) AS t FROM sessions s WHERE s.event_id = ? AND EXISTS (SELECT 1 FROM photos p WHERE p.session_id = s.id)"
);

function setting(key: string): string | null {
  return (getSetting.get(key) as { value: string } | undefined)?.value ?? null;
}

export interface GalleryRun {
  eventId: string;
  eventName: string;
  gallery: string;
  state: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  lines: string[]; // what the export said, newest last
  sessions: number | null;
  photos: number | null;
  error: string | null;
}

let run: GalleryRun | null = null;

export function currentRun(): GalleryRun | null {
  return run;
}

// The export script: beside the kiosk's code, whether it runs from source or from dist.
// GALLERY_EXPORT_SCRIPT points a test kiosk at a stand-in.
export function exportScript(): string | null {
  const here = import.meta.dirname;
  const candidates = [
    process.env.GALLERY_EXPORT_SCRIPT,
    path.join(process.cwd(), "scripts", "export-gallery.mjs"),
    path.join(here, "..", "..", "scripts", "export-gallery.mjs"),
    path.join(here, "..", "..", "..", "..", "scripts", "export-gallery.mjs"),
  ];
  return candidates.find((p): p is string => !!p && fs.existsSync(p)) ?? null;
}

/** "Sunday, Dec 20": the date of the event's first photos, or null when it has none yet. */
export function dayLabel(eventId: string): string | null {
  const first = (firstPhotoTime.get(eventId) as { t: string | null } | undefined)?.t;
  if (!first) return null;
  return new Date(first.replace(" ", "T") + "Z").toLocaleDateString("en-US", {
    timeZone: TZ,
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}

interface Saved {
  gallery: string;
  tab: string;
  skip: string;
  publishedAt: string;
  sessions: number | null;
  photos: number | null;
}

/** What the form starts with: this event's last publish, else what this kiosk used last. */
export function galleryForm(event: { id: string; name: string }) {
  let saved: Saved | null = null;
  try {
    saved = JSON.parse(setting(`gallery:${event.id}`) ?? "null");
  } catch {}
  return {
    gallery: saved?.gallery ?? setting("gallery_last") ?? process.env.GALLERY_SLUG ?? "",
    tab: saved?.tab ?? setting("gallery_last_tab") ?? event.name.replace(/\s+day\s*\d+\s*$/i, "").trim(),
    skip: saved?.skip ?? "",
    published: saved ? { at: saved.publishedAt, sessions: saved.sessions, photos: saved.photos, gallery: saved.gallery } : null,
  };
}

export function startPublish(
  event: { id: string; name: string },
  form: { gallery?: string; tab?: string; skip?: string }
): { ok: true; run: GalleryRun } | { ok: false; error: string } {
  if (run?.state === "running") return { ok: false, error: "A publish is already running." };
  const script = exportScript();
  if (!script) return { ok: false, error: "The export script is not on this computer (scripts/export-gallery.mjs)." };

  const gallery = (form.gallery ?? "").trim();
  if (!/^[A-Za-z0-9_-]{2,60}$/.test(gallery)) {
    return { ok: false, error: "The gallery name is the last part of its address: letters and numbers only, no spaces." };
  }
  // the tab's label; "," and "=" separate tabs in the script's --tabs
  const tab = (form.tab ?? "").replace(/[,=]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "All sessions";
  const skip = (form.skip ?? "").split(/[\s,]+/).filter((n) => /^\d+$/.test(n)).join(",");
  if (!dayLabel(event.id)) return { ok: false, error: "This event has no photos yet." };

  const args = [
    script,
    "--event", event.id,
    "--slug", gallery,
    "--db", path.join(config.storagePath, "cam.db"),
    "--publish", "--merge", "--must-exist",
    "--full-host", "cdn",
    "--day", "auto",
    "--prefix", "auto",
    "--tabs", `${tab}=24`,
    ...(skip ? ["--skip", skip] : []),
  ];

  const mine: GalleryRun = {
    eventId: event.id,
    eventName: event.name,
    gallery,
    state: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lines: [],
    sessions: null,
    photos: null,
    error: null,
  };
  run = mine;
  let online = false;
  let missing = 0;

  const note = (line: string) => {
    const text = line.trimEnd();
    if (!text.trim()) return;
    if (/missing local file/.test(text)) {
      missing++; // one per photo: counted, not listed
      return;
    }
    const wrote = text.match(/:\s*(\d+) sessions?, (\d+) photos?\s*$/);
    if (/^Wrote /.test(text) && wrote) {
      mine.sessions = Number(wrote[1]);
      mine.photos = Number(wrote[2]);
    }
    if (/^Online: /.test(text)) online = true;
    mine.lines.push(text.trim());
    if (mine.lines.length > 60) mine.lines.shift();
  };

  const finish = (error: string | null) => {
    if (mine.state !== "running") return;
    mine.finishedAt = new Date().toISOString();
    mine.state = error ? "failed" : "done";
    mine.error = error;
    if (missing) {
      mine.lines.push(
        `${missing} ${missing === 1 ? "photo" : "photos"} had no file on this computer and ${missing === 1 ? "is" : "are"} not in the gallery. Is the photo drive plugged in?`
      );
    }
    if (!error) {
      const saved: Saved = { gallery, tab, skip, publishedAt: mine.finishedAt, sessions: mine.sessions, photos: mine.photos };
      try {
        putSetting.run(`gallery:${event.id}`, JSON.stringify(saved));
        putSetting.run("gallery_last", gallery);
        putSetting.run("gallery_last_tab", tab);
      } catch (err) {
        console.error("[gallery] could not save the form:", err);
      }
    }
    console.log(
      `[gallery] "${event.name}" → ${gallery}: ${error ? `FAILED (${error})` : `online, ${mine.sessions ?? "?"} sessions, ${mine.photos ?? "?"} photos`}`
    );
    // A line per publish, for whoever looks after the kiosk
    try {
      const dir = path.join(config.storagePath, "gallery-data");
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(
        path.join(dir, "publish-log.jsonl"),
        JSON.stringify({ at: mine.finishedAt, event: event.id, name: event.name, gallery, ok: !error, sessions: mine.sessions, photos: mine.photos, missing, error }) + "\n"
      );
    } catch {}
  };

  try {
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(path.dirname(script)),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    console.log(`[gallery] publishing "${event.name}" to ${gallery} (process ${child.pid})`);
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        const parts = (rest + chunk).split("\n");
        rest = parts.pop() ?? "";
        parts.forEach(note);
      });
      stream.on("end", () => note(rest));
    }
    child.on("error", (err) => finish(`The export could not start: ${err.message}`));
    child.on("close", (code) => {
      if (code === 0 && online) return finish(null);
      const last = [...mine.lines].reverse().find((l) => !/^\s*\d+\/\d+$/.test(l));
      finish(last ? last.slice(0, 300) : `The export stopped (code ${code}).`);
    });
  } catch (err) {
    finish(`The export could not start: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { ok: true, run: mine };
}
