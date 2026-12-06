// Host "Enhance": a developed version of a photo, made in Capture One with the event's look
// (captureone.ts): exposure and white balance evened, the colour grade, light skin retouch. Every
// pixel is the camera's; nothing is drawn. (Until 2026-12-05 this was an AI picture from Gemini;
// that method is kept at the git tag enhance-gemini-2026-12-05. Gemini now only draws the cards.)
//
// The host asks for one photo with the Enhance button, or switches "Auto" on and every new photo
// is developed as it comes in. The result goes to guests as soon as it is ready (the host's choice
// during the first event it was used at, 2026-12-05: "send enhanced by default if I enhance it"),
// and the photo's own copies are always kept, so "Revert to original" works:
//
//   request  → a background job develops the photo (a few seconds; one at a time)
//   applied  → as soon as it is ready: the photo row points at the enhanced files (kiosk screens,
//              downloads and delivery all follow the row); the photo's own copies are kept
//   ready    → after "Revert to original": guests get the photo as shot, the enhanced version is
//              kept and can be used again
import PQueue from "p-queue";
import sharp from "sharp";
import fs from "fs";
import path from "path";
import { nanoid } from "nanoid";
import { db } from "../db.js";
import { config } from "../config.js";
import { captureOneAvailability, clearExports, developInCaptureOne, forgetExport, SKIN_CHOICES, type Developed, type Skin } from "./captureone.js";

export type EnhanceStatus = "processing" | "ready" | "applied" | "error";

export interface EnhanceInfo {
  status: EnhanceStatus;
  fullUrl: string | null; // the enhanced version
  thumbUrl: string | null;
  originalFullUrl: string | null; // the photo as shot, while the enhanced version is in use
  error: string | null;
  startedAt: string;
}

interface Row {
  id: string;
  photo_id: string;
  status: EnhanceStatus;
  full_path: string | null;
  thumb_path: string | null;
  width: number | null;
  height: number | null;
  file_size: number | null;
  orig_full_path: string | null;
  orig_thumb_path: string | null;
  orig_width: number | null;
  orig_height: number | null;
  orig_file_size: number | null;
  error_message: string | null;
  created_at: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const fail = (status: number, error: string): Result<never> => ({ ok: false, status, error });

// Called whenever the files behind a photo change (enhanced version in or out), so the screens
// showing its session can swap the picture. routes/enhance.ts, which knows the sockets, sets it.
let photoChanged: (photoId: string) => void = () => {};
export function onPhotoChanged(listener: (photoId: string) => void) {
  photoChanged = listener;
}
function notifyChanged(photoId: string) {
  try {
    photoChanged(photoId);
  } catch (err) {
    console.error("[enhance] Could not tell the session's screens:", err);
  }
}

const getPhoto = db.prepare("SELECT * FROM photos WHERE id = ?");
const getRow = db.prepare("SELECT * FROM enhancements WHERE photo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1");
const getRowById = db.prepare("SELECT * FROM enhancements WHERE id = ?");
const rowsOfEvent = db.prepare(`
  SELECT e.* FROM enhancements e
  JOIN photos p ON p.id = e.photo_id JOIN sessions s ON s.id = p.session_id
  WHERE s.event_id = ?
`);
const insertRow = db.prepare("INSERT INTO enhancements (id, photo_id, status) VALUES (?, ?, 'processing')");
const deleteRowsOfPhoto = db.prepare("DELETE FROM enhancements WHERE photo_id = ?");
const allRowsOfPhoto = db.prepare("SELECT * FROM enhancements WHERE photo_id = ?");
const markReady = db.prepare(`
  UPDATE enhancements SET status = 'ready', full_path = ?, thumb_path = ?, width = ?, height = ?, file_size = ?,
    error_message = NULL, finished_at = datetime('now')
  WHERE id = ? AND status = 'processing'
`);
const markError = db.prepare(
  "UPDATE enhancements SET status = 'error', error_message = ?, finished_at = datetime('now') WHERE id = ? AND status = 'processing'"
);
const markApplied = db.prepare(`
  UPDATE enhancements SET status = 'applied', orig_full_path = ?, orig_thumb_path = ?, orig_width = ?, orig_height = ?, orig_file_size = ?
  WHERE id = ?
`);
const markReverted = db.prepare(`
  UPDATE enhancements SET status = 'ready', orig_full_path = NULL, orig_thumb_path = NULL, orig_width = NULL, orig_height = NULL, orig_file_size = NULL
  WHERE id = ?
`);
const pointPhotoAt = db.prepare("UPDATE photos SET full_path = ?, thumb_path = ?, width = ?, height = ?, file_size = ? WHERE id = ?");

// Host settings that survive a restart
const getSetting = db.prepare("SELECT value FROM settings WHERE key = ?");
const putSetting = db.prepare(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
);
// "auto": every new photo is developed as it comes in (pipeline/queue.ts asks for it)
const AUTO_KEY = "enhance_auto";
// How much skin retouch the look carries (captureone.ts). "light" was the host's pick on 2026-12-05.
const SKIN_KEY = "enhance_skin";
const DEFAULT_SKIN: Skin = "light";

export function autoEnhanceOn(): boolean {
  return (getSetting.get(AUTO_KEY) as { value: string } | undefined)?.value === "1";
}
function skinLevel(): Skin {
  const saved = (getSetting.get(SKIN_KEY) as { value: string } | undefined)?.value as Skin | undefined;
  return saved && SKIN_CHOICES.includes(saved) ? saved : DEFAULT_SKIN;
}
export function enhanceSettings() {
  return { auto: autoEnhanceOn(), skin: skinLevel(), skinChoices: SKIN_CHOICES, ...enhanceAvailability() };
}
export function updateEnhanceSettings(change: { auto?: unknown; skin?: unknown }) {
  if (typeof change.auto === "boolean") putSetting.run(AUTO_KEY, change.auto ? "1" : "0");
  if (typeof change.skin === "string" && SKIN_CHOICES.includes(change.skin as Skin)) putSetting.run(SKIN_KEY, change.skin);
  return enhanceSettings();
}

function toUrl(diskPath: string | null): string | null {
  if (!diskPath) return null;
  const i = diskPath.indexOf("/storage/");
  return i !== -1 ? diskPath.substring(i) : null;
}

function toInfo(row: Row): EnhanceInfo {
  return {
    status: row.status,
    fullUrl: toUrl(row.full_path),
    thumbUrl: toUrl(row.thumb_path),
    originalFullUrl: row.status === "applied" ? toUrl(row.orig_full_path) : null,
    error: row.status === "error" ? row.error_message : null,
    startedAt: row.created_at,
  };
}

// Only ever remove the kiosk's own copies, never anything outside its storage folder
function removeFiles(files: (string | null)[]) {
  const root = path.resolve(config.storagePath) + path.sep;
  for (const file of files) {
    if (typeof file !== "string" || !path.resolve(file).startsWith(root)) continue;
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  }
}

// ---- availability ------------------------------------------------------------------------------

// Can a photo be enhanced right now: Capture One open on this Mac, with the look's Styles in it
export function enhanceAvailability(): { available: boolean; reason: string | null } {
  return captureOneAvailability(skinLevel());
}

// ---- reading -----------------------------------------------------------------------------------

export function enhancementsOfEvent(eventId: string): Map<string, EnhanceInfo> {
  const map = new Map<string, EnhanceInfo>();
  for (const row of rowsOfEvent.all(eventId) as Row[]) map.set(row.photo_id, toInfo(row));
  return map;
}

// Is an enhanced version of any of these photos still on its way? Delivery waits for it (see
// delivery/cloud.ts), so a guest who submits quickly is not sent a photo as shot a few seconds
// before its enhanced version lands. In auto mode a photo is asked for the moment it is in, so a
// row is there from the start. A failed enhancement is not "on its way": that photo goes out as shot.
export function enhancementsOnTheWay(photoIds: string[]): boolean {
  if (!photoIds.length) return false;
  const marks = photoIds.map(() => "?").join(",");
  const developing = db
    .prepare(`SELECT COUNT(*) AS n FROM enhancements WHERE status = 'processing' AND photo_id IN (${marks})`)
    .get(...photoIds) as { n: number };
  return developing.n > 0;
}

// ---- the host's four actions ---------------------------------------------------------------------

// Capture One develops one photo at a time. A photo the host asks for goes ahead of the ones
// auto mode has lined up.
const queue = new PQueue({ concurrency: 1 });

export function requestEnhance(photoId: string, askedBy: "host" | "auto" = "host"): Result<EnhanceInfo> {
  let photo = getPhoto.get(photoId) as any;
  if (!photo) return fail(404, "Photo not found");
  if (photo.kind === "card") return fail(400, "Cards cannot be enhanced");
  if (photo.status !== "ready" || !photo.full_path) return fail(409, "That photo is still processing");

  let existing = getRow.get(photoId) as Row | undefined;
  if (existing?.status === "processing") return { ok: true, value: toInfo(existing) };

  const availability = enhanceAvailability();
  if (!availability.available) return fail(503, availability.reason ?? "Enhance is not available right now");

  // "Try again" on a photo whose enhanced version is in use: guests get the original while the
  // new one is made. In Capture One the photo keeps its look and whatever was changed by hand
  // there since, so the new one is the photo as Capture One shows it now.
  if (existing?.status === "applied") {
    const reverted = revertEnhance(photoId);
    if (!reverted.ok) return reverted;
    photo = getPhoto.get(photoId) as any;
    existing = getRow.get(photoId) as Row | undefined;
  }
  if (!fs.existsSync(photo.full_path)) return fail(409, "The photo's file is missing from the kiosk");

  // A second try replaces the first result
  if (existing) {
    deleteRowsOfPhoto.run(photoId);
    removeFiles([existing.full_path, existing.thumb_path]);
  }
  const id = nanoid(10);
  insertRow.run(id, photoId);
  queue
    .add(() => runJob(id, photoId, photo.original_path, photo.full_path), { priority: askedBy === "host" ? 1 : 0 })
    .catch((err) => console.error("[enhance] queue error:", err));
  console.log(`[enhance] Queued ${photo.original_filename} (${photoId}, ${askedBy}), ${queue.size + queue.pending} in the queue`);
  return { ok: true, value: toInfo(getRowById.get(id) as Row) };
}

// Guests now get the enhanced version. Returns the photo's session so its screens can be told.
export function applyEnhance(photoId: string): Result<{ sessionId: string }> {
  const photo = getPhoto.get(photoId) as any;
  const row = getRow.get(photoId) as Row | undefined;
  if (!photo || !row) return fail(404, "Nothing to use for this photo");
  if (row.status === "applied") return { ok: true, value: { sessionId: photo.session_id } };
  if (row.status !== "ready" || !row.full_path || !row.thumb_path) return fail(409, "The enhanced version is not ready");
  if (!fs.existsSync(row.full_path) || !fs.existsSync(row.thumb_path)) return fail(409, "The enhanced file is missing. Enhance it again.");

  db.transaction(() => {
    markApplied.run(photo.full_path, photo.thumb_path, photo.width, photo.height, photo.file_size, row.id);
    pointPhotoAt.run(row.full_path, row.thumb_path, row.width, row.height, row.file_size, photoId);
  })();
  console.log(`[enhance] ${photo.original_filename} (${photoId}): guests now get the enhanced version`);
  notifyChanged(photoId);
  return { ok: true, value: { sessionId: photo.session_id } };
}

// Back to the photo as shot. The enhanced version stays available to use again.
export function revertEnhance(photoId: string): Result<{ sessionId: string }> {
  const photo = getPhoto.get(photoId) as any;
  const row = getRow.get(photoId) as Row | undefined;
  if (!photo || !row) return fail(404, "Nothing to revert for this photo");
  if (row.status !== "applied") return { ok: true, value: { sessionId: photo.session_id } };
  if (!row.orig_full_path || !fs.existsSync(row.orig_full_path)) return fail(409, "The original copy is no longer on the kiosk");

  db.transaction(() => {
    pointPhotoAt.run(row.orig_full_path, row.orig_thumb_path, row.orig_width, row.orig_height, row.orig_file_size, photoId);
    markReverted.run(row.id);
  })();
  console.log(`[enhance] ${photo.original_filename} (${photoId}): back to the original`);
  notifyChanged(photoId);
  return { ok: true, value: { sessionId: photo.session_id } };
}

// Throw the enhanced version away (not while guests are getting it: revert first)
export function discardEnhance(photoId: string): Result<null> {
  const row = getRow.get(photoId) as Row | undefined;
  if (!row) return { ok: true, value: null };
  if (row.status === "applied") return fail(409, "Guests are getting the enhanced version. Revert to the original first.");
  // A job still running finds its row gone and drops its result
  deleteRowsOfPhoto.run(photoId);
  removeFiles([row.full_path, row.thumb_path]);
  return { ok: true, value: null };
}

// The photo itself is being deleted from the kiosk: drop its enhancement and return every file it
// owned (enhanced copies, and the photo's own copies if the enhanced version was in use) so the
// caller can remove them together with the files the photo row points at.
export function forgetEnhancementsOf(photoId: string): string[] {
  const rows = allRowsOfPhoto.all(photoId) as Row[];
  if (!rows.length) return [];
  deleteRowsOfPhoto.run(photoId);
  const files: string[] = [];
  for (const row of rows) {
    for (const f of [row.full_path, row.thumb_path, row.orig_full_path, row.orig_thumb_path]) if (f) files.push(f);
  }
  return files;
}

// A job left 'processing' by a restart will never finish
export function failOrphanedEnhancements() {
  const info = db
    .prepare("UPDATE enhancements SET status = 'error', error_message = ?, finished_at = datetime('now') WHERE status = 'processing'")
    .run("The kiosk restarted while this photo was being enhanced. Try again.");
  if (info.changes) console.log(`[enhance] Marked ${info.changes} unfinished enhancement(s) from before the restart as failed`);
  clearExports().catch(() => {});
}

// ---- the job -----------------------------------------------------------------------------------

// cameraFile: what the camera delivered. asShot: the kiosk's own full-size copy of the photo.
// Resolves when Capture One is free for the next photo; writing the kiosk's files carries on
// beside it (finish), so a run of photos is held up by Capture One alone.
async function runJob(id: string, photoId: string, cameraFile: string | null, asShot: string) {
  const t0 = Date.now();
  const failed = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    markError.run(msg.slice(0, 300), id);
    console.error(`[enhance] ${photoId} failed after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${msg.slice(0, 200)}`);
  };
  try {
    const developed = await developInCaptureOne({ cameraFile, kioskFile: asShot, jobId: id, skin: skinLevel() });
    finish(id, photoId, asShot, developed, t0).catch(failed);
  } catch (err) {
    failed(err);
  }
}

async function finish(id: string, photoId: string, asShot: string, developed: Developed, t0: number) {
  try {
    // Discarded, or the photo deleted, while it was being developed
    if ((getRowById.get(id) as Row | undefined)?.status !== "processing") return;
    const tWrite = Date.now();
    const stored = await store(developed.file, id, photoId, asShot);
    const info = markReady.run(stored.fullPath, stored.thumbPath, stored.width, stored.height, stored.fileSize, id);
    if (!info.changes) return removeFiles([stored.fullPath, stored.thumbPath]);
    const s = developed.seconds;
    const how =
      `${path.basename(developed.from)} in "${developed.session}"` +
      (developed.ownSession ? " (the kiosk's own session)" : "") +
      (developed.lookApplied ? "" : ", as it stands in Capture One") +
      `; waiting ${s.waiting}s, look ${s.look}s, export ${s.exporting}s, kiosk files ${((Date.now() - tWrite) / 1000).toFixed(1)}s`;
    console.log(`[enhance] ${photoId} ready in ${((Date.now() - t0) / 1000).toFixed(1)}s (${stored.width}x${stored.height}, ${how})`);
    // Straight to guests; the host can compare and revert afterwards
    const used = applyEnhance(photoId);
    if (!used.ok) console.error(`[enhance] ${photoId} is ready but could not be switched on for guests: ${used.error}`);
  } finally {
    await forgetExport(id);
  }
}

// Enhanced files sit next to the photo's own, under a name that can never collide with them. The
// export is written the way the kiosk writes every photo (same quality, upright, about half the
// size of Capture One's own JPEG), so uploads and downloads take what they always took.
async function store(exported: string, id: string, photoId: string, asShot: string) {
  const fullDir = path.dirname(asShot);
  const thumbDir = path.join(path.dirname(fullDir), "thumb");
  await fs.promises.mkdir(thumbDir, { recursive: true });
  const name = `${photoId}.enh-${id}.jpg`;
  const fullPath = path.join(fullDir, name);
  const thumbPath = path.join(thumbDir, name);

  await sharp(exported).rotate().jpeg({ quality: config.jpegQuality, progressive: true, mozjpeg: true }).toFile(fullPath);
  await sharp(fullPath).resize(config.thumbWidth, null, { withoutEnlargement: true }).jpeg({ quality: 80, progressive: true }).toFile(thumbPath);
  const meta = await sharp(fullPath).metadata();
  const stat = await fs.promises.stat(fullPath);
  return { fullPath, thumbPath, width: meta.width ?? null, height: meta.height ?? null, fileSize: stat.size };
}
