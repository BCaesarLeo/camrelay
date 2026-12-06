// The colour and the light of an AI-enhanced picture, laid over the photo's own pixels.
//
// The AI repaints every face it touches. At ANCC Brunch with Santa (2026-12-05) it took the braces
// off two children and evened out other people's teeth, and wording in the prompt did not stop it.
// So the AI picture is only a reference for how the photo should be graded and lit:
//   1. a tone curve per colour channel (the AI picture's contrast and colour), learned from the two
//      pictures' histograms, so it knows nothing about where anything is;
//   2. how much richer the colour is, as one saturation figure;
//   3. where the AI picture is lit differently (faces lifted, corners held back), as a smooth
//      brightness field that follows the photo's own edges.
// All three are applied to the full-size original. Teeth, braces, eyes, skin texture, people who are
// turned away and the background stay the camera's, pixel for pixel, at the camera's resolution.
//
// Optionally (4) the background is thrown a little out of focus where the AI picture did the same.
// It is the photo's own background that is blurred, and only outside Apple Vision's matte of the
// people in the photo, so a person is never touched: no matte, or nobody found, means no blur.
import { execFile } from "child_process";
import { mkdtemp, readFile, rm } from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import sharp from "sharp";

const run = promisify(execFile);

const SMALL = 480; // working width for everything that is learned from the pair
const CURVE_STRENGTH = 1; // 0 = the photo's own tones, 1 = the AI picture's
const MAX_CURVE_SHIFT = 70; // how far a tone may move, in levels of 255
const SAT_RANGE = [0.85, 1.4] as const;
const LIGHT_STRENGTH = 0.85;
const LIGHT_RADIUS = 20; // px at SMALL: about 4% of the frame
const LIGHT_EPS = 0.004; // where the photo is flatter than this the light field is simply smooth
const GAIN_RANGE = [0.6, 1.7] as const;
const MIN_MATCH = 0.75; // below this the AI picture is framed differently: tones only, no light field

// Background blur. Sizes in px are for a 6000 px wide photo and scale with the photo.
const BLUR_W = 1500; // working width for the blur map
const MATTE_W = 1536; // width of the copy the people matte is made from
const BLUR_STEPS: [radius: number, passes: number][] = [[1, 1], [1, 2], [2, 2], [3, 2], [4, 2]]; // box blurs tried on the photo, at BLUR_W
const BLUR_KEEP = 0.88; // where the AI picture kept this share of the photo's detail it did not blur
const BLUR_STRENGTH = 0.85; // 1 = as soft as the AI picture
const BLUR_MAX = 12; // px
const BLUR_LAYERS = [5, 12] as const; // px: the two blurred copies the result is mixed from
const BLUR_MIN_MEAN = 0.75; // px: less than this over the whole background is not worth doing
const DETAIL_FLOOR = 0.003; // detail below this is noise, it says nothing about focus
const DETAIL_WINDOW = 12; // px at BLUR_W: detail is compared over windows this far each way
const BLUR_SMOOTH = 36; // px at BLUR_W: the blur map changes no faster than this
const PEOPLE_MARGIN = 3; // px at BLUR_W the matte grows by, so hair and outlines stay sharp
const MIN_PEOPLE = 0.005; // a matte smaller than this share of the frame counts as nobody found

export interface LookOptions {
  /** Path of the people matte tool (native/PersonMask.swift, compiled). Given: the background is softened. */
  blurBackground?: string;
}

export interface LookResult {
  width: number;
  height: number;
  saturation: number;
  lightField: boolean; // false when the AI picture did not line up with the photo
  blur: number; // mean blur of the background in px, 0 when it was left as it is
  blurSkipped?: string; // why the background was left as it is, when a blur was asked for
}

const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

// Mean over a (2r+1) square, the window shrinking at the borders
function boxMean(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const rowSum = new Float64Array(w + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) rowSum[x + 1] = rowSum[x] + src[row + x];
    for (let x = 0; x < w; x++) {
      const a = Math.max(0, x - r), b = Math.min(w, x + r + 1);
      tmp[row + x] = (rowSum[b] - rowSum[a]) / (b - a);
    }
  }
  const colSum = new Float64Array(h + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) colSum[y + 1] = colSum[y] + tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      const a = Math.max(0, y - r), b = Math.min(h, y + r + 1);
      out[y * w + x] = (colSum[b] - colSum[a]) / (b - a);
    }
  }
  return out;
}

// The curve that gives channel `c` of picture `a` the histogram it has in picture `b` (levels 0..255)
function matchCurve(a: Buffer, b: Buffer, n: number, c: number): Float32Array {
  const ha = new Float64Array(256), hb = new Float64Array(256);
  for (let i = 0; i < n; i++) {
    ha[a[i * 3 + c]]++;
    hb[b[i * 3 + c]]++;
  }
  const ca = new Float64Array(257), cb = new Float64Array(257); // ca[v + 1] = share of pixels at or below v
  for (let v = 0; v < 256; v++) {
    ca[v + 1] = ca[v] + ha[v] / n;
    cb[v + 1] = cb[v] + hb[v] / n;
  }
  let curve = new Float32Array(256);
  let u = 0;
  for (let v = 0; v < 256; v++) {
    const q = (ca[v] + ca[v + 1]) / 2; // the middle of level v, as a share of the picture
    while (u < 255 && cb[u + 1] < q) u++;
    const span = cb[u + 1] - cb[u];
    curve[v] = clamp(u - 0.5 + (span > 0 ? (q - cb[u]) / span : 0.5), 0, 255);
  }
  // Smooth (levels with few pixels are noisy), keep it rising, and keep it within reach of the original
  for (let pass = 0; pass < 2; pass++) {
    const next = new Float32Array(256);
    for (let v = 0; v < 256; v++) {
      let sum = 0, count = 0;
      for (let k = Math.max(0, v - 8); k <= Math.min(255, v + 8); k++) {
        sum += curve[k];
        count++;
      }
      next[v] = sum / count;
    }
    curve = next;
  }
  for (let v = 0; v < 256; v++) {
    const moved = v + clamp(curve[v] - v, -MAX_CURVE_SHIFT, MAX_CURVE_SHIFT) * CURVE_STRENGTH;
    curve[v] = clamp(v > 0 ? Math.max(moved, curve[v - 1]) : moved, 0, 255);
  }
  return curve;
}

// The largest value within r px, each way
function grow(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = Math.max(0, x - r), end = Math.min(w - 1, x + r); k <= end; k++) if (src[row + k] > m) m = src[row + k];
      tmp[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const a = Math.max(0, y - r), b = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = a; k <= b; k++) if (tmp[k * w + x] > m) m = tmp[k * w + x];
      out[y * w + x] = m;
    }
  }
  return out;
}

// Where the people are (1) and are not (0), w x h, from Apple Vision. Null when it finds nobody.
async function peopleMatte(originalPath: string, tool: string, w: number, h: number): Promise<Float32Array | null> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cam-matte-"));
  try {
    const input = path.join(dir, "photo.jpg"), output = path.join(dir, "matte.raw");
    await sharp(originalPath).rotate().resize(MATTE_W, MATTE_W, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toFile(input);
    const { stdout } = await run(tool, [input, output], { timeout: 30_000 });
    const [mw, mh] = stdout.trim().split(/\s+/).map(Number);
    if (!(mw > 0 && mh > 0)) throw new Error(`the people matte tool answered "${stdout.trim().slice(0, 40)}"`);
    const sized = await sharp(await readFile(output), { raw: { width: mw, height: mh, channels: 1 } })
      .resize(w, h, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
    const stride = sized.info.channels;
    const matte = new Float32Array(w * h);
    let found = 0;
    for (let i = 0; i < matte.length; i++) {
      matte[i] = clamp((sized.data[i * stride] / 255 - 0.15) / 0.35, 0, 1); // half sure is sure enough to protect
      found += matte[i];
    }
    if (found / matte.length < MIN_PEOPLE) return null;
    await breathe();
    const grown = grow(matte, w, h, PEOPLE_MARGIN);
    await breathe();
    return boxMean(grown, w, h, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Two blurred copies of the finished photo `px` (W x H, RGB), each with the share it gets at every pixel,
 * ready to be laid over it: soft where the AI picture `ai` is softer than the photo, clear over the people.
 */
async function backgroundBlur(px: Buffer, W: number, H: number, ai: Buffer | string, originalPath: string, tool: string):
  Promise<{ layers: sharp.OverlayOptions[]; mean: number } | string> {
  const dw = Math.min(BLUR_W, W), dh = Math.max(2, Math.round((dw * H) / W));
  const n = dw * dh;
  const scale = W / dw; // one px of the map, in px of the photo
  const unit = W / 6000;

  const people = await peopleMatte(originalPath, tool, dw, dh);
  if (!people) return "nobody found in the photo";
  const bg = new Float32Array(n);
  for (let i = 0; i < n; i++) bg[i] = 1 - people[i];

  const grey = (input: sharp.Sharp) => input.resize(dw, dh, { fit: "fill" }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const [own, theirs] = await Promise.all([grey(sharp(px, { raw: { width: W, height: H, channels: 3 } })), grey(sharp(ai))]);
  const Lo = new Float32Array(n), La = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    Lo[i] = own.data[i * own.info.channels] / 255;
    La[i] = theirs.data[i * theirs.info.channels] / 255;
  }

  // Fine detail around each pixel, counting the background only
  const bgShare = boxMean(bg, dw, dh, DETAIL_WINDOW);
  const detail = async (L: Float32Array) => {
    const soft = boxMean(boxMean(L, dw, dh, 2), dw, dh, 2);
    await breathe();
    const d = new Float32Array(n);
    for (let i = 0; i < n; i++) d[i] = Math.abs(L[i] - soft[i]) * bg[i];
    const m = boxMean(d, dw, dh, DETAIL_WINDOW);
    for (let i = 0; i < n; i++) m[i] = bgShare[i] > 0.02 ? m[i] / bgShare[i] : 0;
    await breathe();
    return m;
  };
  const theirDetail = await detail(La);
  const steps: { sigma: number; detail: Float32Array }[] = [{ sigma: 0, detail: await detail(Lo) }];
  for (const [r, passes] of BLUR_STEPS) {
    let L: Float32Array = Lo;
    for (let k = 0; k < passes; k++) L = boxMean(L, dw, dh, r);
    await breathe();
    steps.push({ sigma: Math.sqrt((passes * ((2 * r + 1) ** 2 - 1)) / 12) * scale, detail: await detail(L) });
  }

  // The blur that takes the photo's detail down to the AI picture's, where there is detail to judge by
  const wanted = new Float32Array(n), sure = new Float32Array(n);
  const last = steps[steps.length - 1].sigma;
  for (let i = 0; i < n; i++) {
    const own0 = steps[0].detail[i];
    const confidence = clamp((own0 - DETAIL_FLOOR) / DETAIL_FLOOR, 0, 1) * bg[i];
    if (confidence <= 0) continue;
    sure[i] = confidence;
    const target = theirDetail[i];
    let above = own0 * BLUR_KEEP, sigmaAbove = 0;
    if (target >= above) continue;
    let s = last;
    for (let k = 1; k < steps.length; k++) {
      const below = Math.min(steps[k].detail[i], above);
      if (target >= below) {
        s = sigmaAbove + ((steps[k].sigma - sigmaAbove) * (above - target)) / Math.max(above - below, 1e-9);
        break;
      }
      above = below;
      sigmaAbove = steps[k].sigma;
    }
    wanted[i] = s * confidence;
  }
  await breathe();
  const smooth = async (v: Float32Array) => {
    const once = boxMean(v, dw, dh, BLUR_SMOOTH);
    await breathe();
    const twice = boxMean(once, dw, dh, BLUR_SMOOTH);
    await breathe();
    return twice;
  };
  const num = await smooth(wanted);
  const den = await smooth(sure);

  const [la, lb] = BLUR_LAYERS.map((v) => v * unit);
  const shareA = Buffer.alloc(n), shareB = Buffer.alloc(n), source = Buffer.alloc(n);
  let total = 0, area = 0;
  for (let i = 0; i < n; i++) {
    const s = den[i] > 1e-4 ? Math.min((num[i] / den[i]) * clamp(den[i] / 0.01, 0, 1) * BLUR_STRENGTH, BLUR_MAX * unit) * bg[i] : 0;
    total += s * bg[i];
    area += bg[i];
    const v = s * s; // blurs add up by their squares
    shareA[i] = Math.round(255 * clamp(v / (la * la), 0, 1));
    shareB[i] = Math.round(255 * clamp((v - la * la) / (lb * lb - la * la), 0, 1));
    source[i] = Math.round(255 * bg[i]); // people give nothing to the blurred background
  }
  const mean = area > 0 ? total / area : 0;
  if (mean < BLUR_MIN_MEAN * unit) return "the AI picture's background is as sharp as the photo's";

  const enlarge = (map: Buffer) =>
    sharp(map, { raw: { width: dw, height: dh, channels: 1 } }).resize(W, H, { fit: "fill", kernel: "cubic" }).raw().toBuffer({ resolveWithObject: true });
  const [fullA, fullB, fullSource] = await Promise.all([enlarge(shareA), enlarge(shareB), enlarge(source)]);

  // The photo with "is background" as its alpha: blurring that leaves the people out of the mix
  const rgba = Buffer.allocUnsafe(W * H * 4);
  const srcStride = fullSource.info.channels;
  for (let y = 0; y < H; y++) {
    let i = y * W, o = i * 4, p = i * 3;
    for (let x = 0; x < W; x++, i++, o += 4, p += 3) {
      rgba[o] = px[p];
      rgba[o + 1] = px[p + 1];
      rgba[o + 2] = px[p + 2];
      rgba[o + 3] = fullSource.data[i * srcStride];
    }
    if ((y & 63) === 63) await breathe();
  }
  const layerRaw = { raw: { width: W, height: H, channels: 4 as const } };
  const [blurA, blurB] = await Promise.all([la, lb].map((sigma) => sharp(rgba, layerRaw).blur(sigma).raw().toBuffer({ resolveWithObject: true })));
  if (blurA.info.channels !== 4 || blurB.info.channels !== 4) throw new Error("the blurred copies lost their alpha");
  const strideA = fullA.info.channels, strideB = fullB.info.channels;
  for (let y = 0; y < H; y++) {
    let i = y * W, o = i * 4 + 3;
    for (let x = 0; x < W; x++, i++, o += 4) {
      blurA.data[o] = fullA.data[i * strideA];
      blurB.data[o] = fullB.data[i * strideB];
    }
    if ((y & 63) === 63) await breathe();
  }
  return { layers: [{ input: blurA.data, ...layerRaw }, { input: blurB.data, ...layerRaw }], mean };
}

/**
 * Writes `outPath`: the photo at `originalPath`, graded and lit like the AI picture `ai`.
 * The pixel loops give the event loop a turn every few rows, so the kiosk keeps answering.
 */
export async function applyLook(originalPath: string, ai: Buffer | string, outPath: string, jpegQuality: number, options: LookOptions = {}): Promise<LookResult> {
  const upright = () => sharp(originalPath).rotate();
  const [full, guideFull] = await Promise.all([
    upright().removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true }),
    upright().greyscale().blur(2).raw().toBuffer({ resolveWithObject: true }),
  ]);
  const W = full.info.width, H = full.info.height;
  if (full.info.channels !== 3) throw new Error(`Unexpected pixel layout (${full.info.channels} channels)`);
  const gStride = guideFull.info.channels;
  const px = full.data, guide = guideFull.data;

  const sw = Math.min(SMALL, W), sh = Math.max(2, Math.round((sw * H) / W));
  const n = sw * sh;
  const raw = { raw: { width: sw, height: sh, channels: 3 as const } };
  const small = (input: Buffer | string, own: boolean) =>
    (own ? sharp(input).rotate() : sharp(input)).resize(sw, sh, { fit: "fill" }).removeAlpha().toColourspace("srgb").blur(1).raw().toBuffer();
  const [a, b, guideSmallBuf] = await Promise.all([
    small(originalPath, true),
    small(ai, false),
    upright().resize(sw, sh, { fit: "fill" }).greyscale().blur(1).raw().toBuffer({ resolveWithObject: true }),
  ]);

  // ---- 1. tone curves ----
  const curves = [0, 1, 2].map((c) => {
    const levels = matchCurve(a, b, n, c);
    const unit = new Float32Array(256);
    for (let v = 0; v < 256; v++) unit[v] = levels[v] / 255;
    return unit;
  });

  // ---- 2. saturation: mean distance from grey, AI picture against the curved original ----
  const graded = new Float32Array(n * 3);
  let chromaGraded = 0, chromaAi = 0;
  for (let i = 0; i < n; i++) {
    const r = curves[0][a[i * 3]], g = curves[1][a[i * 3 + 1]], bl = curves[2][a[i * 3 + 2]];
    const y = 0.299 * r + 0.587 * g + 0.114 * bl;
    graded[i * 3] = r;
    graded[i * 3 + 1] = g;
    graded[i * 3 + 2] = bl;
    chromaGraded += Math.hypot(r - y, g - y, bl - y);
    const r2 = b[i * 3] / 255, g2 = b[i * 3 + 1] / 255, b2 = b[i * 3 + 2] / 255;
    const y2 = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
    chromaAi += Math.hypot(r2 - y2, g2 - y2, b2 - y2);
  }
  const sat = clamp(chromaAi / Math.max(chromaGraded, 1e-6), SAT_RANGE[0], SAT_RANGE[1]);
  const gradedBytes = Buffer.allocUnsafe(n * 3);
  for (let i = 0; i < n; i++) {
    const y = 0.299 * graded[i * 3] + 0.587 * graded[i * 3 + 1] + 0.114 * graded[i * 3 + 2];
    for (let c = 0; c < 3; c++) gradedBytes[i * 3 + c] = Math.round(clamp(y + (graded[i * 3 + c] - y) * sat, 0, 1) * 255);
  }

  // ---- 3. light field: log of (AI brightness / graded brightness), smoothed along the photo's edges ----
  const [gBlur, aBlur] = await Promise.all([
    sharp(gradedBytes, raw).blur(2).raw().toBuffer(),
    sharp(b, raw).blur(2).raw().toBuffer(),
  ]);
  const lum = (buf: Buffer, i: number) => 0.2126 * toLin(buf[i * 3] / 255) + 0.7152 * toLin(buf[i * 3 + 1] / 255) + 0.0722 * toLin(buf[i * 3 + 2] / 255);
  const p = new Float32Array(n);
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    const lg = lum(gBlur, i), la = lum(aBlur, i);
    p[i] = Math.log((la + 0.02) / (lg + 0.02));
    const x = Math.sqrt(lg), y = Math.sqrt(la);
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
  }
  const match = (sxy - (sx * sy) / n) / Math.sqrt(Math.max(1e-9, (sxx - (sx * sx) / n) * (syy - (sy * sy) / n)));
  const lightField = match >= MIN_MATCH;

  let coefA: Float32Array = new Float32Array(0), coefB: Float32Array = new Float32Array(0);
  if (lightField) {
    const gs = guideSmallBuf.data, gsStride = guideSmallBuf.info.channels;
    const I = new Float32Array(n), Ip = new Float32Array(n), II = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      I[i] = gs[i * gsStride] / 255;
      Ip[i] = I[i] * p[i];
      II[i] = I[i] * I[i];
    }
    const mI = boxMean(I, sw, sh, LIGHT_RADIUS), mP = boxMean(p, sw, sh, LIGHT_RADIUS);
    const mIp = boxMean(Ip, sw, sh, LIGHT_RADIUS), mII = boxMean(II, sw, sh, LIGHT_RADIUS);
    const ka = new Float32Array(n), kb = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      ka[i] = clamp((mIp[i] - mI[i] * mP[i]) / (mII[i] - mI[i] * mI[i] + LIGHT_EPS), -2.5, 2.5);
      kb[i] = mP[i] - ka[i] * mI[i];
    }
    coefA = boxMean(ka, sw, sh, LIGHT_RADIUS);
    coefB = boxMean(kb, sw, sh, LIGHT_RADIUS);
  }

  // ---- apply to the full-size photo, in place ----
  const linLut = new Float32Array(1025);
  for (let i = 0; i <= 1024; i++) linLut[i] = toLin(i / 1024);
  const toSrgb = new Uint8Array(4097);
  for (let i = 0; i <= 4096; i++) {
    const c = i / 4096;
    toSrgb[i] = Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
  }
  const x0 = new Int32Array(W), wx = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const fx = clamp(((x + 0.5) * sw) / W - 0.5, 0, sw - 1);
    x0[x] = Math.min(sw - 2, Math.floor(fx));
    wx[x] = fx - x0[x];
  }
  const rowA = new Float32Array(sw), rowB = new Float32Array(sw);
  const logLo = Math.log(GAIN_RANGE[0]), logHi = Math.log(GAIN_RANGE[1]);
  const [cr, cg, cb] = curves;
  for (let y = 0; y < H; y++) {
    if (lightField) {
      const fy = clamp(((y + 0.5) * sh) / H - 0.5, 0, sh - 1);
      const y0 = Math.min(sh - 2, Math.floor(fy)), wy = fy - y0;
      const r0 = y0 * sw, r1 = r0 + sw;
      for (let x = 0; x < sw; x++) {
        rowA[x] = coefA[r0 + x] * (1 - wy) + coefA[r1 + x] * wy;
        rowB[x] = coefB[r0 + x] * (1 - wy) + coefB[r1 + x] * wy;
      }
    }
    let o = y * W * 3, gi = y * W * gStride;
    for (let x = 0; x < W; x++, o += 3, gi += gStride) {
      let gain = 1;
      if (lightField) {
        const k = x0[x], t = wx[x];
        const logGain = (rowA[k] * (1 - t) + rowA[k + 1] * t) * (guide[gi] / 255) + rowB[k] * (1 - t) + rowB[k + 1] * t;
        gain = Math.exp(clamp(logGain * LIGHT_STRENGTH, logLo, logHi));
      }
      const r = cr[px[o]], g = cg[px[o + 1]], bl = cb[px[o + 2]];
      const lumaY = 0.299 * r + 0.587 * g + 0.114 * bl;
      const r2 = clamp(lumaY + (r - lumaY) * sat, 0, 1), g2 = clamp(lumaY + (g - lumaY) * sat, 0, 1), b2 = clamp(lumaY + (bl - lumaY) * sat, 0, 1);
      const lr = linLut[(r2 * 1024) | 0] * gain, lg = linLut[(g2 * 1024) | 0] * gain, lb = linLut[(b2 * 1024) | 0] * gain;
      px[o] = toSrgb[lr >= 1 ? 4096 : (lr * 4096) | 0];
      px[o + 1] = toSrgb[lg >= 1 ? 4096 : (lg * 4096) | 0];
      px[o + 2] = toSrgb[lb >= 1 ? 4096 : (lb * 4096) | 0];
    }
    if ((y & 31) === 31) await breathe();
  }

  // ---- 4. background blur, when asked for and the AI picture lines up with the photo ----
  let finished = sharp(px, { raw: { width: W, height: H, channels: 3 } });
  let blur = 0;
  let blurSkipped: string | undefined;
  if (options.blurBackground) {
    if (!lightField) blurSkipped = "the AI picture did not line up";
    else {
      try {
        const soft = await backgroundBlur(px, W, H, ai, originalPath, options.blurBackground);
        if (typeof soft === "string") blurSkipped = soft;
        else {
          finished = finished.composite(soft.layers);
          blur = soft.mean;
        }
      } catch (err) {
        blurSkipped = err instanceof Error ? err.message : String(err); // the photo still gets its colour and light
      }
    }
  }

  await finished.jpeg({ quality: jpegQuality, progressive: true }).toFile(outPath);
  return { width: W, height: H, saturation: sat, lightField, blur, blurSkipped };
}
