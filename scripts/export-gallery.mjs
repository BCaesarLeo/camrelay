#!/usr/bin/env node
// Export one event from the kiosk database to a StudioRelay Gallery data file. The gallery reads the
// file online (gallery/<Slug>.json in the photo bucket, see publish-gallery-data.mjs): it holds guests'
// names and contact details and is NOT kept in the gallery's repo. The working copy on this Mac is
// storage/gallery-data/<Slug>.json.
//
// Photos the kiosk already delivered live in S3 under delivery/<event>/<contact>/<photo>.jpg and
// are reused as they are. Photos no contact received (sessions without a contact) are uploaded to
// delivery/<event>/session-<NNN>/<photo>.jpg. Every photo gets a 600px thumbnail under thumbs/…
// unless one is there already, so the script is safe to run again after more sessions.
//
// Run with Node 20 from ~/dev/cam:
//   node scripts/export-gallery.mjs --event <eventId> --slug ANCCHalloween2026 --publish \
//     --tabs "11:00 – 1:00=13,1:00 – 3:00=15,3:00 – 6:00=24"
//
// --slug names the event in the gallery (studiorelay.app/event/<Slug>). --publish puts the finished file
// online, so the gallery shows it within moments and no deploy is needed; without it only the working
// copy is written. --out <file> writes the working copy somewhere else.
//
// --tabs groups sessions by LOCAL start hour: "<label>=<first hour that is NOT in this tab>".
// --full-host cdn|s3 picks where the gallery's full-size links point (default s3, which allows
// the in-browser zip download; CloudFront serves the thumbnails).
// --override <dir> holds retouched photos as <photoId>.jpg: where one exists it is the photo, for
// the upload and for the thumbnail (the delivered copies themselves are replaced separately).
// --as-shot: a photo no guest received goes up as shot, even when the kiosk holds an enhanced
// version of it.
// --extras <dir> holds additional edits as <photoId>-upscale.jpg (Upscale Edits): each is listed
// right after its photo as "<filename> · Upscale Edit". The copy in a guest's folder is used when there is
// one, otherwise the file goes up to the session folder.
// A thumbnail is made from what the full-size link serves: the override, else the delivered copy
// in S3 (which can differ from the kiosk's file after a re-send), else the uploaded file. Where the
// delivered copy is byte for byte the kiosk's file (S3's ETag is its MD5), the local file is read
// instead of downloading it.
//
// An event of several days is one data file with a group of tabs per day. Export each day's kiosk
// event into the same file:
//   --day "Saturday, Dec 5" --prefix d1          first day (tab keys d1t1, d1t2, …)
//   --day "Sunday, Dec 6" --prefix d2 --merge    next day: the other days in the file are kept
// With --merge and no working copy on this Mac, the file that is online is the starting point.
// --skip 1,2 leaves sessions out by number (set-up and test frames shot before the doors open).
//
// What the kiosk's "publish to gallery" button runs (server/gallery/publish.ts):
//   --day auto      the day's label from the date of the event's first photos ("Sunday, Dec 20")
//   --must-exist    stop unless the gallery is online already
//   --prefix auto   the tab keys this kiosk event already has in the gallery, else the next free d<N>.
//                   Each group carries its kiosk event's id for this, so two kiosks at one event on
//                   one day get a tab each under the same day and neither replaces the other.
// With --publish --merge the file that is ONLINE is the starting point, not this Mac's working copy:
// another kiosk may have added a day since that copy was written.
import Database from "better-sqlite3";
import sharp from "sharp";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { S3Client, ListObjectsV2Command, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { publishGalleryData, fetchGalleryData } from "./publish-gallery-data.mjs";

const BUCKET = "studiorelay-photos";
const CDN = "https://d2kzchvzabp5a9.cloudfront.net";
const S3_BASE = `https://${BUCKET}.s3.amazonaws.com`;
const TZ = "America/New_York";
const THUMB_WIDTH = 600;
const THUMB_QUALITY = 70;
const CONCURRENCY = 6;

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "true"]);
    return acc;
  }, [])
);
const EVENT_ID = args.event;
const SLUG = args.slug && args.slug !== "true" ? args.slug : null;
const PUBLISH = args.publish === "true";
const OUT = args.out && args.out !== "true" ? args.out : SLUG ? new URL(`../storage/gallery-data/${SLUG}.json`, import.meta.url).pathname : null;
const DB_PATH = args.db ?? new URL("../storage/cam.db", import.meta.url).pathname;
const FULL_BASE = args["full-host"] === "cdn" ? CDN : S3_BASE;
const OVERRIDE = args.override && args.override !== "true" ? args.override : null;
const AS_SHOT = args["as-shot"] === "true";
const EXTRAS = args.extras && args.extras !== "true" ? args.extras : null;
let DAY = args.day && args.day !== "true" ? args.day : null;
let PREFIX = args.prefix && args.prefix !== "true" ? args.prefix : "";
const MERGE = args.merge === "true";
const SKIP = new Set((args.skip && args.skip !== "true" ? args.skip : "").split(",").filter(Boolean).map(Number));
if (!EVENT_ID || !OUT || (PUBLISH && !SLUG)) {
  console.error("usage: export-gallery.mjs --event <eventId> --slug <Slug> [--publish] [--out <file.json>] [--tabs ...] [--full-host cdn|s3]");
  process.exit(1);
}
const db = new Database(DB_PATH, { readonly: true });
const s3 = new S3Client({ region: "us-east-1" });

const event = db.prepare("SELECT id, name FROM events WHERE id = ?").get(EVENT_ID);
if (!event) {
  console.error(`No event ${EVENT_ID}`);
  process.exit(1);
}
console.log(`Exporting "${event.name}"`);

// --day auto: the local date of the event's first photos
if (DAY === "auto") {
  const first = db
    .prepare("SELECT MIN(s.created_at) AS t FROM sessions s WHERE s.event_id = ? AND EXISTS (SELECT 1 FROM photos p WHERE p.session_id = s.id)")
    .get(EVENT_ID)?.t;
  if (!first) {
    console.error("This event has no photos yet");
    process.exit(1);
  }
  DAY = new Date(first.replace(" ", "T") + "Z").toLocaleDateString("en-US", { timeZone: TZ, weekday: "long", month: "short", day: "numeric" });
}

// --merge: the file whose other days are kept. When publishing, what is online is the truth (another
// kiosk may have added a day since this Mac's working copy was written); a failure to read it stops
// the export, so a stale copy never replaces it. Asked for again just before writing.
async function mergeBase() {
  if (!MERGE) return null;
  const working = () => (fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : null);
  if (SLUG && PUBLISH) return (await fetchGalleryData(SLUG, s3)) ?? working();
  return working() ?? (SLUG ? await fetchGalleryData(SLUG, s3) : null);
}

// --must-exist: only add to a gallery that is online already (the kiosk's button: a mistyped name
// would otherwise start a new data file that no gallery page shows)
if (args["must-exist"] === "true" && (await mergeBase()) === null) {
  console.error(`There is no gallery named "${SLUG}" online. Check the name.`);
  process.exit(1);
}

// --prefix auto: this kiosk event's own tab keys when it is in the gallery already, else the next free
if (PREFIX === "auto") {
  const groups = JSON.parse((await mergeBase()) ?? "{}");
  const prefixOf = (key) => key.match(/^(d\d+)t\d+$/)?.[1];
  const mine = Object.entries(groups).find(([key, group]) => group.event === EVENT_ID && prefixOf(key));
  const taken = Object.keys(groups).map(prefixOf).filter(Boolean).map((p) => Number(p.slice(1)));
  PREFIX = mine ? prefixOf(mine[0]) : `d${Math.max(0, ...taken) + 1}`;
  console.log(`${mine ? "Already in the gallery" : "New in the gallery"}: ${DAY ?? event.name} (tabs ${PREFIX}t…)`);
}

const TABS = (args.tabs ?? "All sessions=24").split(",").map((t, i) => {
  const [label, until] = t.split("=");
  return { key: `${PREFIX}t${i + 1}`, name: label.trim(), until: Number(until ?? 24) };
});

// ── What is in S3 already ───────────────────────────────────────────────────
const etagByKey = new Map();
async function listKeys(prefix) {
  const keys = [];
  let ContinuationToken;
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken }));
    for (const o of res.Contents ?? []) {
      keys.push(o.Key);
      etagByKey.set(o.Key, o.ETag?.replace(/"/g, ""));
    }
    ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return keys;
}

const fullKeyById = new Map(); // photo id -> delivery key
for (const key of await listKeys(`delivery/${EVENT_ID}/`)) {
  if (!key.endsWith(".jpg")) continue;
  const id = key.split("/").pop().replace(/\.jpg$/, "");
  if (!fullKeyById.has(id)) fullKeyById.set(id, key);
}
const thumbKeys = new Set(await listKeys(`thumbs/${EVENT_ID}/`));
console.log(`S3 has ${fullKeyById.size} photos and ${thumbKeys.size} thumbnails for this event`);

// ── Sessions, photos, contacts ──────────────────────────────────────────────
const sessions = db
  .prepare("SELECT id, session_number, color, created_at FROM sessions WHERE event_id = ? ORDER BY session_number")
  .all(EVENT_ID);
const photosFor = db.prepare(
  "SELECT id, original_filename, full_path, selected, kind FROM photos WHERE session_id = ? AND status = 'ready' ORDER BY created_at, original_filename"
);
const receivedFor = db.prepare("SELECT selected_photo_ids FROM contacts WHERE session_id = ? AND selected_photo_ids IS NOT NULL");
const asShotFor = db.prepare(
  "SELECT orig_full_path FROM enhancements WHERE photo_id = ? AND status = 'applied' ORDER BY created_at DESC LIMIT 1"
);
// The file that stands for a photo the gallery has to supply itself
function sourceOf(p) {
  const retouched = OVERRIDE && path.join(OVERRIDE, p.id + ".jpg");
  if (retouched && fs.existsSync(retouched)) return { file: retouched, from: "override" };
  if (AS_SHOT) {
    const shot = asShotFor.get(p.id)?.orig_full_path;
    if (shot && shot !== p.full_path && fs.existsSync(shot)) return { file: shot, from: "as shot" };
  }
  return { file: p.full_path, from: "kiosk" };
}
const contactsFor = db.prepare(
  "SELECT name, email, phone, email_sent, sms_sent, local_download FROM contacts WHERE session_id = ? ORDER BY created_at"
);

function localTime(utc) {
  // DB stores UTC "YYYY-MM-DD HH:MM:SS"; the gallery parses the string as local time
  return new Date(utc.replace(" ", "T") + "Z").toLocaleString("sv-SE", { timeZone: TZ, hour12: false });
}
function localHour(utc) {
  return Number(new Date(utc.replace(" ", "T") + "Z").toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hour12: false }));
}

const uploads = []; // { photo, key, file }
const thumbsToMake = []; // { photo, thumbKey, file | key }
const counts = { override: 0, "as shot": 0, kiosk: 0, delivered: 0 };
const out = Object.fromEntries(TABS.map((t) => [t.key, { name: t.name, ...(DAY ? { day: DAY } : {}), event: EVENT_ID, sessions: [] }]));
// true when the delivered copy in S3 is the kiosk's own file, so the thumbnail can be made without a download
function sameAsLocal(key, file) {
  const etag = etagByKey.get(key);
  return !!etag && crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex") === etag;
}
let photoTotal = 0;
const noLocal = { shown: 0, leftOut: 0 }; // photos whose file is not on this Mac right now

for (const s of sessions) {
  if (SKIP.has(s.session_number)) continue;
  const all = photosFor.all(s.id);
  if (!all.length) continue;
  // the photos picked on the kiosk, and any other photo a guest of this session received (a second
  // guest's pick replaces the first one's on the kiosk, but both got their photos)
  const received = new Set(receivedFor.all(s.id).flatMap((c) => { try { return JSON.parse(c.selected_photo_ids) ?? []; } catch { return []; } }));
  const selected = all.filter((p) => p.selected || received.has(p.id));
  const chosen = (selected.length ? selected : all).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "card" ? 1 : -1; // cards after the photos
    return a.original_filename.localeCompare(b.original_filename);
  });
  const contacts = contactsFor.all(s.id);
  const num = String(s.session_number).padStart(3, "0");
  const photos = [];
  for (const p of chosen) {
    const src = sourceOf(p);
    let key = fullKeyById.get(p.id);
    const delivered = !!key;
    // No file on this Mac (the event's drive is unplugged, say): a photo a guest received is still
    // shown, from the delivered copy; a photo nobody received has nothing to show and is left out.
    const haveLocal = fs.existsSync(p.full_path);
    if (!haveLocal) {
      if (delivered || src.from === "override") noLocal.shown++;
      else {
        noLocal.leftOut++;
        console.warn(`  missing local file for ${p.id} (session ${s.session_number}) — skipped`);
        continue;
      }
    }
    if (!key) {
      key = `delivery/${EVENT_ID}/session-${num}/${p.id}.jpg`;
      fullKeyById.set(p.id, key);
      uploads.push({ photo: p, key, file: src.file });
    }
    const showsLocal = !delivered || src.from === "override"; // else the link serves the delivered copy
    counts[showsLocal ? src.from : "delivered"]++;
    const thumbKey = key.replace(/^delivery\//, "thumbs/");
    if (!thumbKeys.has(thumbKey) || args["thumbs-again"] === "true") {
      thumbKeys.add(thumbKey);
      if (showsLocal) thumbsToMake.push({ photo: p, thumbKey, file: src.file });
      else thumbsToMake.push(haveLocal && sameAsLocal(key, p.full_path) ? { photo: p, thumbKey, file: p.full_path } : { photo: p, thumbKey, key });
    }
    photos.push({
      id: p.id,
      filename: p.kind === "card" ? "AI card" : p.original_filename,
      thumb: `${CDN}/${thumbKey}`,
      full: `${FULL_BASE}/${key}`,
    });
    const extraFile = EXTRAS && path.join(EXTRAS, p.id + "-upscale.jpg");
    if (extraFile && fs.existsSync(extraFile)) {
      let extraKey = fullKeyById.get(p.id + "-upscale");
      if (!extraKey) {
        extraKey = `delivery/${EVENT_ID}/session-${num}/${p.id}-upscale.jpg`;
        fullKeyById.set(p.id + "-upscale", extraKey);
        uploads.push({ photo: p, key: extraKey, file: extraFile });
      }
      const extraThumb = extraKey.replace(/^delivery\//, "thumbs/");
      if (!thumbKeys.has(extraThumb) || args["thumbs-again"] === "true") {
        thumbKeys.add(extraThumb);
        thumbsToMake.push({ photo: p, thumbKey: extraThumb, file: extraFile });
      }
      counts.extra = (counts.extra ?? 0) + 1;
      photos.push({ id: p.id + "-upscale", filename: `${p.original_filename} · Upscale Edit`, thumb: `${CDN}/${extraThumb}`, full: `${FULL_BASE}/${extraKey}` });
    }
  }
  if (!photos.length) continue;
  photoTotal += photos.length;
  const hour = localHour(s.created_at);
  const tab = TABS.find((t) => hour < t.until) ?? TABS[TABS.length - 1];
  out[tab.key].sessions.push({
    number: s.session_number,
    photoCount: photos.length,
    color: s.color,
    time: localTime(s.created_at),
    contacts: contacts.map((c) => ({
      name: c.name ?? "",
      email: c.email ?? "",
      phone: c.phone ?? "",
      emailSent: !!c.email_sent,
      smsSent: !!c.sms_sent,
      localDownload: !!c.local_download,
    })),
    photos,
  });
}

// ── Upload what is missing ──────────────────────────────────────────────────
async function pool(items, worker) {
  let i = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (i < items.length) {
        const item = items[i++];
        await worker(item);
        done++;
        if (done % 50 === 0 || done === items.length) console.log(`  ${done}/${items.length}`);
      }
    })
  );
}

if (noLocal.shown || noLocal.leftOut) {
  console.log(`${noLocal.shown + noLocal.leftOut} photos have no file on this Mac right now: ${noLocal.shown} are shown from the copy their guest received, ${noLocal.leftOut} are left out (run again with the event's drive plugged in to add them)`);
}
if (args.dry === "true") {
  console.log(`dry run: would upload ${uploads.length} full-size photos and make ${thumbsToMake.length} thumbnails (${thumbsToMake.filter((t) => t.key).length} from a download)`);
  console.log("What each photo in the gallery would show:", JSON.stringify(counts));
  console.log(Object.values(out).map((t) => `${t.name}: ${t.sessions.length} sessions`).join("; "));
  process.exit(0);
}
console.log(`Uploading ${uploads.length} full-size photos that were never delivered…`);
await pool(uploads, async ({ key, file }) => {
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: fs.readFileSync(file), ContentType: "image/jpeg" }));
});

console.log(`Making ${thumbsToMake.length} thumbnails…`);
const sizes = {}; // "<width>x<height>" of every picture a thumbnail was made from
await pool(thumbsToMake, async ({ thumbKey, file, key }) => {
  const input = file ?? Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))).Body.transformToByteArray());
  const meta = await sharp(input).metadata();
  const size = [meta.width, meta.height].sort((a, b) => b - a).join("x");
  sizes[size] = (sizes[size] ?? 0) + 1;
  const buf = await sharp(input).rotate().resize({ width: THUMB_WIDTH }).jpeg({ quality: THUMB_QUALITY }).toBuffer();
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: thumbKey, Body: buf, ContentType: "image/jpeg" }));
});
console.log("What each photo in the gallery shows:", JSON.stringify(counts));
if (thumbsToMake.length) console.log("Picture sizes behind the new thumbnails:", JSON.stringify(sizes));

// --merge: the groups of the other days already in the file stay, this day's are replaced
let result = out;
const beforeText = await mergeBase();
if (MERGE && beforeText !== null) {
  const before = JSON.parse(beforeText);
  const kept = Object.entries(before).filter(([k]) => !(k in out) && !(PREFIX && k.startsWith(PREFIX + "t")));
  result = Object.fromEntries([...kept, ...Object.entries(out)].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })));
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result));
const sessionTotal = Object.values(out).reduce((n, t) => n + t.sessions.length, 0);
console.log(`Wrote ${OUT}: ${sessionTotal} sessions, ${photoTotal} photos`);
for (const t of Object.values(out)) console.log(`  ${t.name}: ${t.sessions.length} sessions`);
if (PUBLISH) console.log(`Online: ${await publishGalleryData(SLUG, JSON.stringify(result), s3)}`);
else if (SLUG) console.log(`Not online yet: add --publish, or run  node scripts/publish-gallery-data.mjs ${SLUG} ${OUT}`);
