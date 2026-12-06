// Stop-gap for the live event on 2026-12-05. The host asked, mid-event, for two things the kiosk
// cannot be rebuilt and restarted for while guests are being served:
//   1. an enhanced photo goes to guests as soon as it is ready ("send enhanced by default"), and
//   2. every new photo is enhanced without pressing the button ("yes lets do it but if it fails
//      we retain the original").
// This watches the kiosk from outside and uses its own Host-page API, exactly as the buttons do.
// A photo whose enhancement fails is left as shot: nothing is retried and nothing is replaced.
//
// It never touches: an enhanced version the host reverted, one that was waiting unused before
// this started, or photos shot before this started (their guests have gone).
//   stop it with:  kill $(cat /tmp/cam-auto-enhanced.pid)
const B = "http://localhost:3100";
const AUTO_REQUEST = process.env.AUTO_REQUEST !== "0";
const MAX_IN_FLIGHT = 3; // the kiosk draws two at a time; one more waiting keeps it busy and lets
//                          the newest session jump ahead of an older backlog
const STALE_MS = 6 * 60_000; // not started within six minutes of the shot: those guests have moved on
const MAX_REQUESTS = 5000; // not the brake any more: the kiosk's daily limit (set by the host) is
const PAUSE_AFTER_FAILS = 4;
const LOOKBACK_MS = Number(process.env.LOOKBACK_MS ?? 120_000); // 0 = only photos shot after this starts
const PAUSE_MS = 5 * 60_000;

const started = Date.now();
const last = new Map(); // photo id -> enhance state seen on the previous look
const asked = new Set(); // photo ids this helper has dealt with (asked for, or skipped)
let requested = 0;
let failsInARow = 0;
let pausedUntil = 0;
let lastReason = null;

const log = (m) => console.log(`${new Date().toLocaleTimeString()}  ${m}`);
const utc = (s) => new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z").getTime();
const label = (p) => `${p.originalFilename} (session ${p.sessionNumber})`;
const post = (path) => fetch(B + path, { method: "POST", signal: AbortSignal.timeout(5000) });

async function look() {
  let data;
  try {
    const res = await fetch(`${B}/api/photos/latest?limit=2000`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return;
    data = await res.json();
  } catch {
    return; // kiosk restarting: look again in a moment
  }
  const photos = data.photos ?? [];
  const now = Date.now();

  // ---- 1. an enhancement just finished: switch it on for guests -------------------------------
  for (const p of photos) {
    const state = p.enhance?.status ?? null;
    const before = last.get(p.id);
    last.set(p.id, state);
    if (before === "processing" && state === "error") {
      failsInARow++;
      log(`${label(p)}: enhance failed, guests keep the original (${p.enhance.error ?? "no reason given"})`);
      if (failsInARow >= PAUSE_AFTER_FAILS && now >= pausedUntil) {
        pausedUntil = now + PAUSE_MS;
        log(`${failsInARow} failures in a row: not asking for new ones for five minutes`);
      }
    }
    if (state !== "ready") continue;
    // Just finished = seen being drawn, or started in the last three minutes when first seen.
    // Anything else in this state was reverted by the host or was waiting before: leave it.
    const justFinished = before === "processing" || (before === undefined && utc(p.enhance.startedAt) >= started - 180_000);
    if (!justFinished) continue;
    try {
      const res = await post(`/api/photos/${encodeURIComponent(p.id)}/enhance/apply`);
      if (res.ok) {
        last.set(p.id, "applied");
        failsInARow = 0;
        log(`${label(p)}: guests now get the enhanced version`);
      } else {
        log(`${label(p)}: the kiosk would not switch it on, HTTP ${res.status}`);
      }
    } catch (err) {
      last.set(p.id, before); // try again on the next look
      log(`${label(p)}: could not reach the kiosk (${err?.message ?? err})`);
    }
  }

  // ---- 2. new photos: ask for an enhanced version ---------------------------------------------
  if (!AUTO_REQUEST || requested >= MAX_REQUESTS || now < pausedUntil) return;
  const reason = data.enhance?.available === false ? data.enhance.reason ?? "not available" : null;
  if (reason !== lastReason) {
    lastReason = reason;
    log(reason ? `not asking for new ones: ${reason}. Photos go out as shot.` : "enhance is available");
  }
  if (reason) return;

  const fresh = [];
  for (const p of photos) {
    if (p.kind === "card" || p.enhance || asked.has(p.id)) continue;
    const shot = utc(p.createdAt);
    if (shot < started - LOOKBACK_MS) continue; // from before this started
    if (now - shot > STALE_MS) {
      asked.add(p.id);
      log(`${label(p)}: skipped, the queue did not reach it within six minutes`);
      continue;
    }
    fresh.push(p);
  }
  // The newest session first (those guests are at the iPad now), in shooting order within it
  const newest = new Map();
  for (const p of fresh) newest.set(p.sessionId, Math.max(newest.get(p.sessionId) ?? 0, utc(p.createdAt)));
  fresh.sort((a, b) => newest.get(b.sessionId) - newest.get(a.sessionId) || utc(a.createdAt) - utc(b.createdAt));

  let room = MAX_IN_FLIGHT - photos.filter((p) => p.enhance?.status === "processing").length;
  for (const p of fresh) {
    if (room <= 0 || requested >= MAX_REQUESTS) break;
    try {
      const res = await post(`/api/photos/${encodeURIComponent(p.id)}/enhance`);
      if (res.status === 503) break; // not available right now: the next look reports why
      asked.add(p.id);
      if (res.ok) {
        requested++;
        room--;
        last.set(p.id, "processing");
        log(`${label(p)}: enhancing (${requested} asked for by this helper)`);
      } else {
        log(`${label(p)}: the kiosk would not enhance it, HTTP ${res.status}; left as shot`);
      }
    } catch {
      break;
    }
  }
  if (requested >= MAX_REQUESTS) log(`this helper's ceiling of ${MAX_REQUESTS} is reached: no more automatic ones`);
}

log(`watching the kiosk: switching finished ones on${AUTO_REQUEST ? ", and enhancing every new photo" : ""}`);
let busy = false;
setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await look();
  } catch (err) {
    log(`problem while looking: ${err?.message ?? err}`);
  } finally {
    busy = false;
  }
}, 2000);
