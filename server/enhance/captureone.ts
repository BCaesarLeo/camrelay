// Capture One as the kiosk's editor. "Enhance" develops a photo in Capture One Pro with saved
// Styles (exposure and white balance evened by Smart Adjustments, the event's colour grade, light
// skin retouch) and exports a full-size JPEG. Nothing is redrawn: every pixel is the camera's.
//
// Where the photo is developed:
//   1. in the session it was shot into, when that session is open in Capture One. The Styles go on
//      the photo there, once, so the photographer sees the same look and can change it by hand;
//      "Try again" on the Host page then exports it as it looks in Capture One at that moment.
//   2. otherwise in the kiosk's own session (storage/captureone/StudioRelay Kiosk): a copy of the
//      file is put into it, developed and removed again.
//
// With the camera on RAW+JPEG the kiosk shows the JPEG, and the RAW of the same shot is what gets
// developed: one develop per shot, from the file with the most to give.
//
// Set-up on a new Mac: import capture-one/styles/*.costyle into Capture One (Adjustments › Styles ›
// Import Styles and Style Brushes) and allow the kiosk to control Capture One when macOS asks.
import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import fs from "fs";
import os from "os";
import path from "path";
import { config } from "../config.js";
import { isSupportedRaw } from "../pipeline/convert.js";

const run = promisify(execFile);

const SCRIPTS = path.resolve("capture-one");
const DEVELOP = path.join(SCRIPTS, "develop.applescript");
const SESSION = path.join(SCRIPTS, "session.applescript");
const STYLES_DIR = path.join(os.homedir(), "Library/Application Support/Capture One/Styles");
const RECIPE = "StudioRelay Kiosk";
const KIOSK_SESSION = "StudioRelay Kiosk";
const WORK_DIR = path.join(config.storagePath, "captureone");
const OUT_DIR = path.join(WORK_DIR, "out");

// Capture One leaves a camera JPEG unsharpened (the camera did it); a little more gives eyes and
// hair some bite. RAW files keep Capture One's own default. Tested 2026-12-05.
const JPEG_SHARPENING = 80;
// Capture One's JPEG is an in-between file: the kiosk writes the one guests get (enhance.ts), at
// its own quality, so this one is left as good as it comes.
const EXPORT_QUALITY = 100;
const RAW_TWIN_SETTLE_MS = 3000; // RAW+JPEG: the RAW lands a moment after the JPEG
const RAW_LISTED_WAIT_S = 4; // ...and Capture One lists it a moment after that
const PICKUP_WAIT_S = 45; // a file copied into the kiosk's session: usually listed within 2 s
const EXPORT_WAIT_MS = 90_000;

// The look. Skin retouch is the host's choice; "light" is what was picked after the 2026-12-05
// comparison. Blemish removal ("light", "moderate") can fade a small mole; "even" cannot.
export type Skin = "off" | "even" | "light" | "moderate";
export const SKIN_CHOICES: Skin[] = ["off", "even", "light", "moderate"];
const LOOK = ["SR 1 Smart exposure and white balance", "SR 2 Grade warm rose"];
const SKIN_STYLE: Record<Skin, string | null> = {
  off: null,
  even: "SR 3 Skin even only",
  light: "SR 3 Skin light",
  moderate: "SR 3 Skin moderate",
};
function stylesFor(skin: Skin): string[] {
  const s = SKIN_STYLE[skin];
  return s ? [...LOOK, s] : [...LOOK];
}

// ---- can it be used right now --------------------------------------------------------------------

export interface Availability {
  available: boolean;
  reason: string | null;
}
const no = (reason: string): Availability => ({ available: false, reason });

let checkedAt = 0;
let checkedFor = "";
let lastAnswer: Availability = no("Capture One has not been checked yet");
let notAllowedUntil = 0; // macOS refused the kiosk control of Capture One a moment ago

const NOT_ALLOWED =
  "macOS has not allowed the kiosk to control Capture One. Allow it in System Settings › Privacy & Security › Automation.";

function installedStyles(): Set<string> {
  const names = new Set<string>();
  try {
    for (const entry of fs.readdirSync(STYLES_DIR, { recursive: true }) as string[]) {
      if (entry.endsWith(".costyle")) names.add(path.basename(entry, ".costyle"));
    }
  } catch {
    // no Styles folder: nothing installed
  }
  return names;
}

function check(skin: Skin): Availability {
  if (process.platform !== "darwin") return no("Enhance needs Capture One, which runs on a Mac");
  if (!fs.existsSync(DEVELOP) || !fs.existsSync(SESSION)) return no("The kiosk's Capture One scripts are missing (capture-one/)");
  if (Date.now() < notAllowedUntil) return no(NOT_ALLOWED);
  const have = installedStyles();
  const missing = stylesFor(skin).find((s) => !have.has(s));
  if (missing) return no(`Capture One does not have the Style "${missing}". Import it from capture-one/styles.`);
  try {
    execFileSync("pgrep", ["-x", "Capture One"], { stdio: "ignore", timeout: 2000 });
  } catch {
    return no("Capture One is not open on this Mac");
  }
  return { available: true, reason: null };
}

// Asked on every Host page refresh, so the answer is kept for a few seconds
export function captureOneAvailability(skin: Skin): Availability {
  if (Date.now() - checkedAt < 4000 && checkedFor === skin) return lastAnswer;
  checkedAt = Date.now();
  checkedFor = skin;
  lastAnswer = check(skin);
  return lastAnswer;
}

// ---- developing one photo --------------------------------------------------------------------------

async function osa(script: string, args: string[], timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await run("osascript", [script, ...args], { timeout: timeoutMs });
    return stdout.trim();
  } catch (err: any) {
    const text = String(err?.stderr || err?.message || err);
    if (/-1743|not authori[sz]ed to send apple events/i.test(text)) {
      notAllowedUntil = Date.now() + 60_000;
      checkedAt = 0;
      throw new Error(NOT_ALLOWED);
    }
    if (err?.killed) throw new Error("Capture One did not answer in time");
    if (/\(-600\)|\(-609\)|isn.t running|connection is invalid/i.test(text)) {
      checkedAt = 0;
      throw new Error("Capture One is not open on this Mac");
    }
    const said = text.match(/execution error: ([\s\S]*)/)?.[1] ?? text;
    throw new Error(`Capture One: ${said.replace(/\s+/g, " ").trim().slice(0, 220)}`);
  }
}

// A job's export folder and the prefix of its copy. Job ids can begin with "-" or "_"; this cannot.
const tag = (jobId: string) => `job-${jobId}`;

function develop(file: string, jobId: string, waitSeconds: number, styles: string[]): Promise<string> {
  return osa(
    DEVELOP,
    [file, OUT_DIR, tag(jobId), RECIPE, String(EXPORT_QUALITY), String(JPEG_SHARPENING), String(waitSeconds), ...styles],
    (waitSeconds + 150) * 1000
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rawTwinOf(file: string): string | null {
  if (isSupportedRaw(file)) return null;
  const dir = path.dirname(file);
  const stem = path.basename(file, path.extname(file)).toLowerCase();
  try {
    for (const name of fs.readdirSync(dir)) {
      if (isSupportedRaw(name) && path.basename(name, path.extname(name)).toLowerCase() === stem) return path.join(dir, name);
    }
  } catch {
    // the folder is gone (drive unplugged): no twin to be had
  }
  return null;
}

// The exported JPEG: Capture One writes it a moment after the script returns
async function exportedFile(dir: string): Promise<string> {
  const until = Date.now() + EXPORT_WAIT_MS;
  let last = "";
  let lastSize = -1;
  while (Date.now() < until) {
    let names: string[] = [];
    try {
      names = (await fs.promises.readdir(dir)).filter((n) => /\.jpe?g$/i.test(n));
    } catch {
      // not made yet
    }
    if (names.length) {
      const file = path.join(dir, names[0]);
      const size = (await fs.promises.stat(file)).size;
      if (file === last && size === lastSize && size > 0) return file; // unchanged since the last look: finished
      last = file;
      lastSize = size;
    }
    await sleep(150);
  }
  throw new Error("Capture One did not finish the export in time");
}

// A copy the kiosk put into its own session: the file, and what Capture One keeps beside it
async function removeCopy(copy: string) {
  const dir = path.dirname(copy);
  const name = path.basename(copy);
  await fs.promises.rm(copy, { force: true });
  const side = path.join(dir, "CaptureOne");
  try {
    for (const entry of (await fs.promises.readdir(side, { recursive: true })) as string[]) {
      if (path.basename(entry).startsWith(name + ".")) await fs.promises.rm(path.join(side, entry), { force: true });
    }
  } catch {
    // nothing kept beside it
  }
}

export interface Developed {
  file: string; // the exported JPEG, in a folder of its own under storage/captureone/out
  session: string; // the Capture One session it was developed in
  from: string; // the file that was developed
  lookApplied: boolean; // false: it already had the look, exported as it stands in Capture One
  ownSession: boolean; // developed in the kiosk's session, not the one being shot into
  seconds: { waiting: number; look: number; exporting: number }; // for the log: where the time went
}

/**
 * cameraFile: the file the camera delivered (may be gone, e.g. the drive was unplugged).
 * kioskFile: the kiosk's own full-size copy of the photo as shot, which is always there.
 */
export async function developInCaptureOne(opts: { cameraFile: string | null; kioskFile: string; jobId: string; skin: Skin }): Promise<Developed> {
  const styles = stylesFor(opts.skin);
  await fs.promises.mkdir(OUT_DIR, { recursive: true });
  const t0 = Date.now();

  let camera = opts.cameraFile && fs.existsSync(opts.cameraFile) ? opts.cameraFile : null;
  let raw: string | null = null;
  if (camera) {
    raw = rawTwinOf(camera);
    if (!raw && !isSupportedRaw(camera)) {
      // A JPEG fresh off the camera: give its RAW twin a moment to land before settling for the JPEG
      const age = Date.now() - (await fs.promises.stat(camera)).mtimeMs;
      if (age < RAW_TWIN_SETTLE_MS) {
        await sleep(RAW_TWIN_SETTLE_MS - age);
        raw = rawTwinOf(camera);
      }
    }
  }

  const tAsked = Date.now();
  let copy: string | null = null;
  try {
    // 1. In the session being shot into: the RAW of the shot if there is one, else the camera file
    let from = "";
    let answer = "NOTFOUND";
    if (raw) {
      from = raw;
      answer = await develop(raw, opts.jobId, RAW_LISTED_WAIT_S, styles);
    }
    if (answer === "NOTFOUND" && camera) {
      from = camera;
      answer = await develop(camera, opts.jobId, 0, styles);
    }

    // 2. Not in an open session: through the kiosk's own
    if (answer === "NOTFOUND") {
      const opened = await osa(SESSION, [WORK_DIR, KIOSK_SESSION], 150_000);
      const [ok, captureFolder] = opened.split("\t");
      if (ok !== "OK" || !captureFolder) throw new Error("Capture One could not open the kiosk's session");
      from = raw ?? camera ?? opts.kioskFile;
      copy = path.join(captureFolder, `${tag(opts.jobId)}_${path.basename(from)}`);
      await fs.promises.copyFile(from, copy);
      answer = await develop(copy, opts.jobId, PICKUP_WAIT_S, styles);
      if (answer === "NOTFOUND") throw new Error("Capture One did not pick the photo up from the kiosk's session");
    }

    const [ok, session, styled] = answer.split("\t");
    if (ok !== "OK") throw new Error(`Capture One answered "${answer.slice(0, 80)}"`);
    const tLook = Date.now();
    const file = await exportedFile(path.join(OUT_DIR, tag(opts.jobId)));
    const secs = (ms: number) => Math.round(ms / 100) / 10;
    return {
      file,
      session: (session ?? "").replace(/\.cosessiondb$/, ""),
      from,
      lookApplied: styled === "applied",
      ownSession: copy !== null,
      seconds: { waiting: secs(tAsked - t0), look: secs(tLook - tAsked), exporting: secs(Date.now() - tLook) },
    };
  } catch (err) {
    await fs.promises.rm(path.join(OUT_DIR, tag(opts.jobId)), { recursive: true, force: true });
    throw err;
  } finally {
    if (copy) await removeCopy(copy).catch((err) => console.error("[enhance] Could not tidy the kiosk's Capture One session:", err));
  }
}

// The export folder of a finished job, once its file has been moved into place
export async function forgetExport(jobId: string) {
  await fs.promises.rm(path.join(OUT_DIR, tag(jobId)), { recursive: true, force: true });
}

// Start-up: exports left behind by jobs a restart cut off
export async function clearExports() {
  await fs.promises.rm(OUT_DIR, { recursive: true, force: true });
}
