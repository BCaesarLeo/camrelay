// Host "Enhance": an AI-retouched version of one photo, made when the host asks for it on the
// Host page. Nothing here runs by itself: the host asks, one photo at a time. The result goes to
// guests as soon as it is drawn (the host's choice during the first event it was used at,
// 2026-12-05: "send enhanced by default if I enhance it"), and the photo's own copies are always
// kept, so "Revert to original" works:
//
//   request  → a background job draws the enhanced version (about half a minute)
//   applied  → as soon as it is drawn: the photo row points at the enhanced files (kiosk screens,
//              downloads and delivery all follow the row); the photo's own copies are kept
//   ready    → after "Revert to original": guests get the photo as shot, the enhanced version is
//              kept and can be used again
//
// The model repaints the whole picture, faces included, so the prompt below is mostly about
// what must NOT change. It was arrived at by testing on real event photos (2026-12-05): asking
// for the original colour temperature is what keeps eye colours, and mentioning things like
// "keep drawn-on marks" made the model add them, hence "do not add or remove".
import PQueue from "p-queue";
import sharp from "sharp";
import fs from "fs";
import path from "path";
import { nanoid } from "nanoid";
import { db } from "../db.js";
import { config } from "../config.js";
import { isOnline } from "../delivery/index.js";
import { applyLook } from "./look.js";

const MODEL = "gemini-3-pro-image";
const IMAGE_SIZE = "4K"; // 3392 x 5056 for a 2:3 photo
const INPUT_PX = 4000;
const REQUEST_TIMEOUT_MS = 120_000; // normally 25–36 s; a timeout is not retried
// Per day, every try counted: about $48 at $0.24 each, so a runaway loop stops here. The host can
// set another figure for a long event (POST /api/settings/enhance), up to MAX_DAILY_LIMIT.
const DEFAULT_DAILY_LIMIT = 200;
const MAX_DAILY_LIMIT = 2000;
const ENHANCE_GRACE_MINUTES = 3; // auto mode: how long a fresh photo is expected to wait before it is asked for
const RATIOS: [string, number][] = [
  ["1:1", 1], ["2:3", 2 / 3], ["3:2", 3 / 2], ["3:4", 3 / 4], ["4:3", 4 / 3],
  ["4:5", 4 / 5], ["5:4", 5 / 4], ["9:16", 9 / 16], ["16:9", 16 / 9], ["21:9", 21 / 9],
];

const PROMPT =
  "Retouch this event portrait. Retouch skin naturally and remove blemishes. Give it a polished, cinematic " +
  "professional photography look: soft, flattering studio lighting on the people, rich clean colour, luminous " +
  "highlights, deep natural shadows, and a shallow depth of field that lets the existing background fall softly " +
  "out of focus. Highly realistic.\n\n" +
  "COLOUR TEMPERATURE: match the original photo. Keep its white balance: whites and greys stay neutral, skin keeps " +
  "its real tone and every colour keeps its hue. Do not add a golden, amber, orange or sepia cast and do not warm " +
  "the picture.\n\n" +
  "KEEP THE PEOPLE EXACTLY: the same number of people, and for each person the same face, facial features, face " +
  "shape, age, expression (funny faces included), teeth, hair, pose, clothing and position. EYE COLOUR MUST NOT " +
  "CHANGE: look closely at each person's eyes in the original and keep exactly that colour. Blue stays blue, green " +
  "stays green, grey stays grey, hazel stays hazel, brown stays brown. Do not darken anyone's irises. Do not add " +
  "anything to a face or body that is not in the original: no make-up, lipstick, jewellery, scars, marks or " +
  "glasses. Do not remove face paint or costume make-up that is there. Do not make anyone look younger or " +
  "slimmer.\n\n" +
  "FACES THAT CANNOT BE SEEN: if a person is turned away from the camera, in profile, looking down or away, or " +
  "their face is hidden by a mask, helmet, hood, hair, hands or another person, leave them exactly like that. " +
  "Never turn a head toward the camera, never reveal, complete or invent a face, and never remove or open a mask, " +
  "helmet or hood. Retouch only the faces that are clearly visible in the original.\n\n" +
  "KEEP THE SCENE: the same backdrop, decorations, props, floor and framing. Do not add or remove anything.";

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

// The day's count lives in the settings table, not in the enhancements rows: a result that was
// discarded or tried again was still paid for, and its row is gone.
const getSetting = db.prepare("SELECT value FROM settings WHERE key = ?");
const putSetting = db.prepare(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
);
const COUNT_KEY = "enhance_calls";
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
function usedToday(): number {
  const saved = (getSetting.get(COUNT_KEY) as { value: string } | undefined)?.value ?? "";
  const [day, n] = saved.split("|");
  return day === today() ? Number(n) || 0 : 0;
}
function countOne() {
  putSetting.run(COUNT_KEY, `${today()}|${usedToday() + 1}`);
}

// Host settings that survive a restart: the day's limit, and "auto" = every new photo is being
// enhanced (today by a helper outside the kiosk), which delivery needs to know so it can wait for
// a photo that has not been asked for yet.
const LIMIT_KEY = "enhance_daily_limit";
const AUTO_KEY = "enhance_auto";
// What guests get from an enhancement:
//   "colour" (the default): the photo's own pixels with the AI picture's colour and light (look.ts).
//            Nobody's face, teeth or skin can change.
//   "full":  the AI picture itself, which also retouches skin and softens the background, and
//            which repaints faces (it removed braces on 2026-12-05).
const MODE_KEY = "enhance_mode";
export type EnhanceMode = "colour" | "full";
function enhanceMode(): EnhanceMode {
  return (getSetting.get(MODE_KEY) as { value: string } | undefined)?.value === "full" ? "full" : "colour";
}
// In "colour" mode: also throw the background a little out of focus where the AI picture did, on the
// photo's own pixels and never over a person (look.ts). Needs the people matte tool:
//   swiftc -O -o native/person-mask native/PersonMask.swift
const BLUR_KEY = "enhance_blur";
const PERSON_MASK_TOOL = path.resolve("native/person-mask");
function backgroundBlurOn(): boolean {
  return (getSetting.get(BLUR_KEY) as { value: string } | undefined)?.value === "1";
}
function dailyLimit(): number {
  const saved = (getSetting.get(LIMIT_KEY) as { value: string } | undefined)?.value;
  const n = saved === undefined ? NaN : Number(saved);
  return Number.isFinite(n) && n >= 0 ? Math.min(MAX_DAILY_LIMIT, Math.floor(n)) : DEFAULT_DAILY_LIMIT;
}
export function autoEnhanceOn(): boolean {
  return (getSetting.get(AUTO_KEY) as { value: string } | undefined)?.value === "1";
}
export function enhanceSettings() {
  return { auto: autoEnhanceOn(), mode: enhanceMode(), blur: backgroundBlurOn(), dailyLimit: dailyLimit(), usedToday: usedToday(), ...enhanceAvailability() };
}
export function updateEnhanceSettings(change: { auto?: unknown; dailyLimit?: unknown; mode?: unknown; blur?: unknown }) {
  if (typeof change.auto === "boolean") putSetting.run(AUTO_KEY, change.auto ? "1" : "0");
  if (typeof change.blur === "boolean") putSetting.run(BLUR_KEY, change.blur ? "1" : "0");
  if (change.mode === "colour" || change.mode === "full") putSetting.run(MODE_KEY, change.mode);
  if (typeof change.dailyLimit === "number" && Number.isFinite(change.dailyLimit) && change.dailyLimit >= 0) {
    putSetting.run(LIMIT_KEY, String(Math.min(MAX_DAILY_LIMIT, Math.floor(change.dailyLimit))));
  }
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

export function enhanceAvailability(): { available: boolean; reason: string | null } {
  if (!process.env.GEMINI_API_KEY) return { available: false, reason: "No AI key is set up on this kiosk" };
  if (!isOnline()) return { available: false, reason: "The kiosk is offline" };
  const limit = dailyLimit();
  if (usedToday() >= limit) return { available: false, reason: `Today's limit of ${limit} enhanced photos is reached` };
  return { available: true, reason: null };
}

// ---- reading -----------------------------------------------------------------------------------

export function enhancementsOfEvent(eventId: string): Map<string, EnhanceInfo> {
  const map = new Map<string, EnhanceInfo>();
  for (const row of rowsOfEvent.all(eventId) as Row[]) map.set(row.photo_id, toInfo(row));
  return map;
}

// Is an enhanced version of any of these photos still on its way? Delivery waits for it (see
// delivery/cloud.ts), so a guest who submits quickly is not sent a photo as shot a few seconds
// before its enhanced version lands. A failed enhancement is not "on its way": that photo goes
// out as shot.
export function enhancementsOnTheWay(photoIds: string[]): boolean {
  if (!photoIds.length) return false;
  const marks = photoIds.map(() => "?").join(",");
  const drawing = db
    .prepare(`SELECT COUNT(*) AS n FROM enhancements WHERE status = 'processing' AND photo_id IN (${marks})`)
    .get(...photoIds) as { n: number };
  if (drawing.n > 0) return true;
  // Auto mode: a photo shot moments ago may not have been asked for yet. Only while asking is
  // possible at all, or every guest would wait for nothing when the limit is reached or offline.
  if (!autoEnhanceOn() || !enhanceAvailability().available) return false;
  const unasked = db
    .prepare(
      `SELECT COUNT(*) AS n FROM photos p
       WHERE p.id IN (${marks}) AND p.kind != 'card' AND p.status = 'ready'
         AND p.created_at > datetime('now', '-${ENHANCE_GRACE_MINUTES} minutes')
         AND NOT EXISTS (SELECT 1 FROM enhancements e WHERE e.photo_id = p.id)`
    )
    .get(...photoIds) as { n: number };
  return unasked.n > 0;
}

// ---- the host's four actions ---------------------------------------------------------------------

const queue = new PQueue({ concurrency: 2 });

export function requestEnhance(photoId: string): Result<EnhanceInfo> {
  let photo = getPhoto.get(photoId) as any;
  if (!photo) return fail(404, "Photo not found");
  if (photo.kind === "card") return fail(400, "Cards cannot be enhanced");
  if (photo.status !== "ready" || !photo.full_path) return fail(409, "That photo is still processing");

  let existing = getRow.get(photoId) as Row | undefined;
  if (existing?.status === "processing") return { ok: true, value: toInfo(existing) };

  const availability = enhanceAvailability();
  if (!availability.available) return fail(503, availability.reason ?? "Enhance is not available right now");

  // "Try again" on a photo whose enhanced version is in use: guests get the original while the
  // new one is drawn, and the new one is drawn from the original, never from the enhanced copy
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
  countOne();
  queue.add(() => runJob(id, photoId, photo.full_path)).catch((err) => console.error("[enhance] queue error:", err));
  console.log(`[enhance] Queued ${photo.original_filename} (${photoId}), ${queue.size + queue.pending} in the queue`);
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
  // A job still drawing finds its row gone and drops its result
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
}

// ---- the job -----------------------------------------------------------------------------------

async function runJob(id: string, photoId: string, sourcePath: string) {
  const t0 = Date.now();
  try {
    const image = await draw(sourcePath);
    // Discarded, or the photo deleted, while it was being drawn
    if ((getRowById.get(id) as Row | undefined)?.status !== "processing") return;
    const stored = await store(image, id, photoId, sourcePath);
    const info = markReady.run(stored.fullPath, stored.thumbPath, stored.width, stored.height, stored.fileSize, id);
    if (!info.changes) return removeFiles([stored.fullPath, stored.thumbPath]);
    console.log(`[enhance] ${photoId} ready in ${((Date.now() - t0) / 1000).toFixed(1)}s (${stored.width}x${stored.height}, ${stored.how})`);
    // Straight to guests; the host can compare and revert afterwards
    const used = applyEnhance(photoId);
    if (!used.ok) console.error(`[enhance] ${photoId} is drawn but could not be switched on for guests: ${used.error}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markError.run(msg.slice(0, 300), id);
    console.error(`[enhance] ${photoId} failed after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${msg.slice(0, 200)}`);
  }
}

function nearestRatio(width: number, height: number): string {
  const r = width / height;
  let best = RATIOS[0];
  for (const cand of RATIOS) if (Math.abs(Math.log(cand[1] / r)) < Math.abs(Math.log(best[1] / r))) best = cand;
  return best[0];
}

async function draw(sourcePath: string): Promise<Buffer> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("No AI key is set up on this kiosk");

  const { data, info } = await sharp(sourcePath)
    .rotate()
    .resize(INPUT_PX, INPUT_PX, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer({ resolveWithObject: true });

  const body = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: PROMPT }, { inlineData: { mimeType: "image/jpeg", data: data.toString("base64") } }] }],
    generationConfig: {
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: nearestRatio(info.width, info.height), imageSize: IMAGE_SIZE },
    },
  });

  let last = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res: Response;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        // Asking again would mean minutes more of waiting, and possibly paying twice
        last = `The AI service did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds. Try again.`;
        break;
      }
      last = "Could not reach the AI service";
      continue;
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      last = res.status === 429 ? "The AI service is over its limit right now. Try again in a minute." : `AI service error ${res.status}: ${text}`;
      if (res.status < 500) break; // a 4xx will not get better by asking again
      continue;
    }
    const json: any = await res.json().catch(() => null);
    const part = (json?.candidates?.[0]?.content?.parts ?? []).find((p: any) => p.inlineData?.data);
    if (part) return Buffer.from(part.inlineData.data, "base64");
    const reason = json?.candidates?.[0]?.finishReason || json?.promptFeedback?.blockReason || "no image came back";
    last = `The AI service returned no image (${reason})`;
  }
  throw new Error(last || "Enhance failed");
}

// Enhanced files sit next to the photo's own, under a name that can never collide with them
async function store(image: Buffer, id: string, photoId: string, sourcePath: string) {
  const fullDir = path.dirname(sourcePath);
  const thumbDir = path.join(path.dirname(fullDir), "thumb");
  await fs.promises.mkdir(thumbDir, { recursive: true });
  const name = `${photoId}.enh-${id}.jpg`;
  const fullPath = path.join(fullDir, name);
  const thumbPath = path.join(thumbDir, name);

  let how: string;
  if (enhanceMode() === "colour") {
    // sourcePath is the photo as shot: its pixels, the AI picture's colour and light
    const wantBlur = backgroundBlurOn();
    const tool = wantBlur && fs.existsSync(PERSON_MASK_TOOL) ? PERSON_MASK_TOOL : undefined;
    const look = await applyLook(sourcePath, image, fullPath, config.jpegQuality, { blurBackground: tool });
    how = look.lightField ? "colour and light on the photo's own pixels" : "colour only, the AI picture did not line up";
    if (look.blur > 0) how += `, background softened by ${look.blur.toFixed(1)} px on average`;
    else if (look.blurSkipped) how += `, background left as shot (${look.blurSkipped})`;
    else if (wantBlur && !tool) how += ", background left as shot (native/person-mask is missing)";
  } else {
    await sharp(image).jpeg({ quality: config.jpegQuality, progressive: true }).toFile(fullPath);
    how = "the AI picture";
  }
  await sharp(fullPath).resize(config.thumbWidth, null, { withoutEnlargement: true }).jpeg({ quality: 80, progressive: true }).toFile(thumbPath);
  const meta = await sharp(fullPath).metadata();
  const stat = await fs.promises.stat(fullPath);
  return { fullPath, thumbPath, width: meta.width ?? null, height: meta.height ?? null, fileSize: stat.size, how };
}
