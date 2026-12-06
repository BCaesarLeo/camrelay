import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { config } from "./config.js";

// Ensure storage directory exists before opening DB
fs.mkdirSync(config.storagePath, { recursive: true });

const dbPath = path.join(config.storagePath, "cam.db");

export const db = new Database(dbPath);

// Enable WAL mode for concurrent reads during photo serving
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("foreign_keys = ON");

// Auto-migrate on load so tables exist before prepared statements in other modules
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    session_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    short_code TEXT UNIQUE NOT NULL,
    name TEXT,
    session_number INTEGER NOT NULL DEFAULT 0,
    color TEXT NOT NULL DEFAULT '#4353FF',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT,
    photo_count INTEGER NOT NULL DEFAULT 0,
    selected_count INTEGER NOT NULL DEFAULT 0,
    split_from INTEGER
  );
  CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    original_filename TEXT NOT NULL,
    original_path TEXT NOT NULL,
    full_path TEXT,
    thumb_path TEXT,
    status TEXT NOT NULL DEFAULT 'processing',
    selected INTEGER NOT NULL DEFAULT 0,
    width INTEGER,
    height INTEGER,
    file_size INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    error_message TEXT
  );
  CREATE TABLE IF NOT EXISTS download_tokens (
    token TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    download_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    event_id TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    selected_photo_ids TEXT,
    download_token TEXT,
    local_download INTEGER NOT NULL DEFAULT 0,
    sms_sent INTEGER NOT NULL DEFAULT 0,
    sms_error TEXT,
    email_sent INTEGER NOT NULL DEFAULT 0,
    email_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS pending_guests (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT,
    selfie_full_path TEXT,
    selfie_thumb_path TEXT,
    status TEXT NOT NULL DEFAULT 'waiting',
    matched_session_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    imported_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_pending_guests_event ON pending_guests(event_id, status);
  CREATE INDEX IF NOT EXISTS idx_photos_session ON photos(session_id);
  CREATE INDEX IF NOT EXISTS idx_photos_session_selected ON photos(session_id, selected);
  CREATE INDEX IF NOT EXISTS idx_tokens_session ON download_tokens(session_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
  CREATE INDEX IF NOT EXISTS idx_sessions_event ON sessions(event_id);
  CREATE INDEX IF NOT EXISTS idx_contacts_session ON contacts(session_id);
  CREATE INDEX IF NOT EXISTS idx_contacts_event ON contacts(event_id);
  CREATE INDEX IF NOT EXISTS idx_contacts_synced ON contacts(synced);
`);

// Columns added after the first release — CREATE TABLE IF NOT EXISTS won't add them to an existing DB
const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
if (!sessionColumns.some((c) => c.name === "split_from")) {
  db.exec("ALTER TABLE sessions ADD COLUMN split_from INTEGER");
}

const photoColumns = db.prepare("PRAGMA table_info(photos)").all() as { name: string }[];
for (const [name, type] of [
  ["kind", "TEXT NOT NULL DEFAULT 'photo'"], // 'photo' from the camera, 'card' drawn by AI
  ["source_photo_id", "TEXT"],
  ["card_style", "TEXT"], // which costume/house the guest picked for a card
]) {
  if (!photoColumns.some((c) => c.name === name)) {
    db.exec(`ALTER TABLE photos ADD COLUMN ${name} ${type}`);
  }
}

// Faces found in each photo (YuNet + SFace, see face/server.py) for "Want these too?"
db.exec(`
  CREATE TABLE IF NOT EXISTS faces (
    id TEXT PRIMARY KEY,
    photo_id TEXT NOT NULL REFERENCES photos(id),
    session_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    box TEXT NOT NULL,
    score REAL NOT NULL,
    emb BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_faces_event ON faces(event_id);
  CREATE INDEX IF NOT EXISTS idx_faces_photo ON faces(photo_id);
`);
for (const [name, type] of [["face_status", "TEXT NOT NULL DEFAULT 'pending'"]]) {
  // pending → done | none (no faces) | failed
  if (!photoColumns.some((c) => c.name === name)) {
    db.exec(`ALTER TABLE photos ADD COLUMN ${name} ${type}`);
  }
}

// Small key/value store for host-page switches that must survive a restart
db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

// Capture files the host deleted from the kiosk (path without its extension, so a RAW twin
// counts too). The watcher's catch-up after a restart must not bring them back.
db.exec(
  "CREATE TABLE IF NOT EXISTS ignored_files (stem TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')))"
);

// Host "Enhance": a version of one photo developed in Capture One (see enhance/enhance.ts). At most
// one row per photo. While status is 'applied' the photo row points at the enhanced files and
// orig_* keeps the photo's own copies, so the host can always go back.
db.exec(`
  CREATE TABLE IF NOT EXISTS enhancements (
    id TEXT PRIMARY KEY,
    photo_id TEXT NOT NULL,
    status TEXT NOT NULL,
    full_path TEXT,
    thumb_path TEXT,
    width INTEGER,
    height INTEGER,
    file_size INTEGER,
    orig_full_path TEXT,
    orig_thumb_path TEXT,
    orig_width INTEGER,
    orig_height INTEGER,
    orig_file_size INTEGER,
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_enhancements_photo ON enhancements(photo_id);
`);

const contactColumns = db.prepare("PRAGMA table_info(contacts)").all() as { name: string }[];
for (const [name, type] of [
  ["attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["last_attempt_at", "TEXT"],
  ["delivery_error", "TEXT"],
  ["card_followup", "TEXT"], // 'pending' = photos went out without the AI card, send it when ready; 'sent'; 'failed'
  ["card_photo_id", "TEXT"],
]) {
  if (!contactColumns.some((c) => c.name === name)) {
    db.exec(`ALTER TABLE contacts ADD COLUMN ${name} ${type}`);
  }
}
