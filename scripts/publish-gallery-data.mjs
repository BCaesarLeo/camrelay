#!/usr/bin/env node
// The gallery's event data lives online, not in the gallery repo:
//   s3://studiorelay-photos/gallery/<Slug>.json, read by the event page through CloudFront.
// It holds guests' names and contact details, so it belongs with the photos, not in git.
//
//   node scripts/publish-gallery-data.mjs <Slug> <file.json>           put a data file online
//   node scripts/publish-gallery-data.mjs <Slug> --fetch <file.json>   bring the online file down
//
// export-gallery.mjs --publish calls publishGalleryData() itself. Run with Node 20 from ~/dev/cam.
import fs from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";

const BUCKET = "studiorelay-photos";
const CDN = "https://d2kzchvzabp5a9.cloudfront.net";
const DISTRIBUTION = "E62FXWFWA30RW";
// Browsers and CloudFront keep the file five minutes at most, so a new export shows without a deploy
const CACHE = "public, max-age=300";

export const galleryDataKey = (slug) => `gallery/${slug}.json`;
export const galleryDataUrl = (slug) => `${CDN}/${galleryDataKey(slug)}`;

function check(slug) {
  if (!/^[A-Za-z0-9_-]+$/.test(slug ?? "")) throw new Error(`Not an event slug: ${slug}`);
}

/** Puts the data online and answers its address. `json` is the file's text. */
export async function publishGalleryData(slug, json, s3 = new S3Client({ region: "us-east-1" })) {
  check(slug);
  JSON.parse(json); // never publish a file the page cannot read
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: galleryDataKey(slug), Body: json, ContentType: "application/json", CacheControl: CACHE }));
  // CloudFront may still hold the earlier copy: ask it to let go (the aws command line; without it the
  // new file shows once the five minutes are up)
  try {
    await promisify(execFile)("aws", ["cloudfront", "create-invalidation", "--distribution-id", DISTRIBUTION, "--paths", `/${galleryDataKey(slug)}`], { timeout: 30_000 });
  } catch (err) {
    console.log(`  (CloudFront was not asked to refresh: ${String(err?.message ?? err).split("\n")[0].slice(0, 120)})`);
  }
  return galleryDataUrl(slug);
}

/** The data as it is online now (text), or null when the event has none yet. */
export async function fetchGalleryData(slug, s3 = new S3Client({ region: "us-east-1" })) {
  check(slug);
  try {
    return await (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: galleryDataKey(slug) }))).Body.transformToString();
  } catch (err) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [slug, a, b] = process.argv.slice(2);
  if (!slug || !a) {
    console.error("usage: publish-gallery-data.mjs <Slug> <file.json> | <Slug> --fetch <file.json>");
    process.exit(1);
  }
  if (a === "--fetch") {
    const text = await fetchGalleryData(slug);
    if (text === null) {
      console.error(`Nothing online for ${slug}`);
      process.exit(1);
    }
    fs.writeFileSync(b, text);
    console.log(`Fetched ${galleryDataKey(slug)} into ${b} (${text.length} bytes)`);
  } else {
    const url = await publishGalleryData(slug, fs.readFileSync(a, "utf8"));
    console.log(`Published ${a} as ${url}`);
  }
}
