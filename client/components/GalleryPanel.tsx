import { useEffect, useRef, useState } from "react";

// End of day: put this event's photos in the online gallery. The kiosk does the whole job itself
// (uploads what no guest received, makes the thumbnails, adds the day to the gallery); this panel
// starts it and shows how it is going. It can be run again: what is online already is skipped.

interface GalleryRun {
  eventId: string;
  eventName: string;
  gallery: string;
  state: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  lines: string[];
  sessions: number | null;
  photos: number | null;
  error: string | null;
}

interface GalleryStatus {
  event: { id: string; name: string } | null;
  day: string | null;
  form: {
    gallery: string;
    tab: string;
    skip: string;
    published: { at: string; sessions: number | null; photos: number | null; gallery: string } | null;
  } | null;
  online: boolean;
  ready: boolean;
  site: string;
  run: GalleryRun | null;
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const many = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const counts = (sessions: number | null, photos: number | null) =>
  sessions === null || photos === null ? "" : `${many(sessions, "session")}, ${many(photos, "photo")}`;

export function GalleryPanel() {
  const [status, setStatus] = useState<GalleryStatus | null>(null);
  const [problem, setProblem] = useState<"old" | "down" | null>(null);
  // What the host typed; null = show what the kiosk suggests
  const [gallery, setGallery] = useState<string | null>(null);
  const [tab, setTab] = useState<string | null>(null);
  const [skip, setSkip] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState("");
  const running = status?.run?.state === "running";
  const runningRef = useRef(running);
  runningRef.current = running;

  const refresh = async () => {
    try {
      const res = await fetch("/api/gallery");
      const body = res.ok ? await res.json() : null;
      if (body && typeof body.site === "string") {
        setStatus(body);
        setProblem(null);
      } else {
        setProblem("old");
      }
    } catch {
      setProblem("down");
    }
  };

  // Every five seconds; every second and a half while a publish is running
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(tick, runningRef.current ? 1500 : 5000);
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  // A different event has its own gallery form
  const eventId = status?.event?.id ?? null;
  useEffect(() => {
    setGallery(null);
    setTab(null);
    setSkip(null);
    setConfirming(false);
    setRefused("");
  }, [eventId]);

  if (!status) {
    return (
      <p style={s.quiet}>
        {problem === "old" ? "Shown after the kiosk's next restart." : problem === "down" ? "The kiosk is not answering." : "Loading…"}
      </p>
    );
  }
  if (!status.event || !status.form) return <p style={s.quiet}>No event yet.</p>;

  const form = {
    gallery: gallery ?? status.form.gallery,
    tab: tab ?? status.form.tab,
    skip: skip ?? status.form.skip,
  };
  const run = status.run && status.run.eventId === status.event.id ? status.run : null;
  const published = status.form.published;

  const blocked = !status.ready
    ? "The export script is missing on this computer."
    : !status.day
      ? "This event has no photos yet."
      : !status.online
        ? "Needs the internet. The kiosk is offline right now."
        : !form.gallery.trim()
          ? "Type the gallery's name first."
          : "";

  const publish = async () => {
    setStarting(true);
    setRefused("");
    try {
      const res = await fetch("/api/gallery/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) setRefused(body.error ?? `The kiosk refused (${res.status}).`);
    } catch {
      setRefused("The kiosk is not answering.");
    }
    setConfirming(false);
    setStarting(false);
    runningRef.current = true;
    refresh();
  };

  const address = `${status.site.replace(/^https?:\/\//, "")}/event/${(run?.gallery ?? published?.gallery ?? form.gallery).trim()}`;
  const lastLine = run?.lines[run.lines.length - 1] ?? "";

  return (
    <>
      <p style={s.hint}>
        After the last guest, with the photo drive still plugged in: adds {status.day ?? "today"} to the online gallery. It can be
        run again; photos that are online already are skipped.
      </p>

      <label style={s.field}>
        <span style={s.fieldLabel}>Gallery</span>
        <input
          type="text"
          value={form.gallery}
          onChange={(e) => setGallery(e.target.value)}
          placeholder="Last part of the gallery's address"
          disabled={running}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          style={s.input}
        />
      </label>
      <div style={s.pair}>
        <label style={{ ...s.field, flex: 2 }}>
          <span style={s.fieldLabel}>Shown as</span>
          <input type="text" value={form.tab} onChange={(e) => setTab(e.target.value)} disabled={running} style={s.input} />
        </label>
        <label style={{ ...s.field, flex: 1 }}>
          <span style={s.fieldLabel}>Leave out sessions</span>
          <input
            type="text"
            inputMode="numeric"
            value={form.skip}
            onChange={(e) => setSkip(e.target.value)}
            placeholder="e.g. 1"
            disabled={running}
            style={s.input}
          />
        </label>
      </div>

      {running ? (
        <div style={s.working}>
          <span style={s.workingTitle}>Publishing to {run?.gallery}…</span>
          <span style={s.workingLine}>{lastLine || "Starting"}</span>
        </div>
      ) : confirming ? (
        <div style={s.confirmRow}>
          <button onClick={() => setConfirming(false)} disabled={starting} style={s.cancelBtn}>
            Cancel
          </button>
          <button onClick={publish} disabled={starting} style={s.confirmBtn}>
            {starting ? "Starting…" : `Yes, publish ${status.day} to ${form.gallery.trim()}`}
          </button>
        </div>
      ) : (
        <button
          onClick={() => setConfirming(true)}
          disabled={!!blocked}
          style={{ ...s.publishBtn, ...(blocked ? s.publishBtnOff : {}) }}
        >
          Publish to gallery
        </button>
      )}

      {!running && blocked && <p style={s.note}>{blocked}</p>}
      {refused && <p style={s.failed}>{refused}</p>}

      {run?.state === "failed" && (
        <>
          <p style={s.failed}>Not published: {run.error}</p>
          {run.lines.length > 1 && <pre style={s.log}>{run.lines.slice(-6).join("\n")}</pre>}
        </>
      )}
      {run?.state === "done" && run.finishedAt && (
        <>
          <p style={s.done}>
            Online since {clock(run.finishedAt)}
            {counts(run.sessions, run.photos) ? `: ${counts(run.sessions, run.photos)}` : ""}
          </p>
          {run.lines.filter((l) => /not in the gallery/.test(l)).map((l) => (
            <p key={l} style={s.failed}>
              {l}
            </p>
          ))}
        </>
      )}
      {!run && published && (
        <p style={s.note}>
          Last published {new Date(published.at).toLocaleDateString([], { month: "short", day: "numeric" })} at {clock(published.at)}
          {counts(published.sessions, published.photos) ? `: ${counts(published.sessions, published.photos)}` : ""}
        </p>
      )}
      {(run?.state === "done" || (!run && published)) && (
        <div style={s.row}>
          <span style={s.rowLabel}>Gallery address</span>
          <span style={s.rowValue}>{address}</span>
        </div>
      )}
    </>
  );
}

const s: Record<string, React.CSSProperties> = {
  quiet: { fontSize: 14, color: "#555", fontWeight: 300 },
  hint: { fontSize: 13, color: "#777", fontWeight: 300, lineHeight: 1.5, marginBottom: 12 },
  field: { display: "flex", flexDirection: "column", gap: 5, marginBottom: 10, minWidth: 0 },
  fieldLabel: { fontSize: 11, fontWeight: 300, letterSpacing: "0.08em", textTransform: "uppercase", color: "#777" },
  input: { width: "100%", padding: "11px 14px", background: "#111", border: "1px solid #222", color: "#f0f0f0", fontSize: 15, fontFamily: "inherit", fontWeight: 300, outline: "none", boxSizing: "border-box" },
  pair: { display: "flex", gap: 8 },
  publishBtn: { width: "100%", padding: "14px", fontSize: 13, fontWeight: 400, letterSpacing: "0.1em", textTransform: "uppercase", color: "#fff", background: "#4353FF", border: "none", fontFamily: "inherit", cursor: "pointer", marginTop: 2 },
  publishBtnOff: { background: "#1a1a1a", color: "#555", cursor: "default" },
  confirmRow: { display: "flex", gap: 8, marginTop: 2 },
  cancelBtn: { padding: "14px 18px", fontSize: 12, color: "#888", background: "transparent", border: "1px solid #333", fontFamily: "inherit", cursor: "pointer", letterSpacing: "0.06em", textTransform: "uppercase" },
  confirmBtn: { flex: 1, padding: "14px", fontSize: 13, fontWeight: 500, color: "#111", background: "#F3B562", border: "none", fontFamily: "inherit", cursor: "pointer" },
  working: { display: "flex", flexDirection: "column", gap: 4, padding: "13px 16px", background: "#1a1608", border: "1px solid #F3B562", marginTop: 2 },
  workingTitle: { fontSize: 14, color: "#F3B562" },
  workingLine: { fontSize: 12, color: "#999", fontWeight: 300, wordBreak: "break-word" },
  note: { fontSize: 13, color: "#777", fontWeight: 300, lineHeight: 1.5, margin: "10px 0 0" },
  done: { fontSize: 14, color: "#2dd4a8", margin: "12px 0 0" },
  failed: { fontSize: 13, color: "#F06060", fontWeight: 300, lineHeight: 1.5, margin: "10px 0 0" },
  log: { fontSize: 11, color: "#888", background: "#0e0e0e", border: "1px solid #1a1a1a", padding: "8px 10px", margin: "8px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
  row: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, padding: "9px 0 0" },
  rowLabel: { fontSize: 12, color: "#777", fontWeight: 300 },
  rowValue: { fontSize: 13, color: "#ccc", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", userSelect: "all", textAlign: "right", wordBreak: "break-all" },
};
