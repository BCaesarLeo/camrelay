// Host page photo panel: every photo of the event in shooting order, a large view that zooms
// to actual pixels for checking focus, delete, and the session controls a photographer needs
// while shooting (start the next session, go back to an earlier one), and "Enhance": the photo on
// screen developed in Capture One with the event's look, or every new photo with "Auto" on. Guests
// get it as soon as it is ready; the host can compare it with the original and go back.
// Only the Host page uses it.
import { Component, useCallback, useEffect, useRef, useState } from "react";
import type {
  CSSProperties,
  ReactNode,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { useStore } from "../hooks/useStore";
import type { Photo } from "../../shared/types";

// The enhanced version of a photo, if there is one (server/enhance/enhance.ts)
interface EnhanceInfo {
  status: "processing" | "ready" | "applied" | "error";
  fullUrl: string | null; // the enhanced version
  thumbUrl: string | null;
  originalFullUrl: string | null; // the photo as shot, while guests are getting the enhanced one
  error: string | null;
  startedAt: string;
}

interface LatestPhoto extends Photo {
  sessionNumber: number;
  sessionColor: string;
  fileSize: number | null;
  enhance?: EnhanceInfo | null;
}

type EnhanceAction = "start" | "apply" | "revert" | "discard";

// scale 1 = the whole photo fitted in the panel; x/y = pan in screen pixels
interface View {
  scale: number;
  x: number;
  y: number;
}

const FIT: View = { scale: 1, x: 0, y: 0 };
const POLL_MS = 2000;
const LIMIT = 1000;
const MAX_OVER_ACTUAL = 3; // zoom stops at 300% of actual pixels
const CONFIRM_MS = 6000;
const NOTE_MS = 4000;

// The strip is windowed: every thumbnail has the same pitch, and only the ones near the visible
// part exist in the page, so an event of 1,000 photos costs the browser the same as one of 30.
const THUMB_W = 114;
const THUMB_H = 78;
const THUMB_GAP = 6;
const PITCH = THUMB_W + THUMB_GAP;
const STRIP_PAD = 16;
const OVERSCAN = 6;

const pad = (n: number) => String(n).padStart(2, "0");

// What the list looks like, so an unchanged poll does not re-render 1,000 thumbnails
const sigOf = (list: LatestPhoto[]) =>
  list.map((p) => `${p.id}:${p.sessionId}:${p.fullUrl}:${p.enhance?.status ?? ""}`).join(",");

const utc = (stamp: string) => new Date(stamp.includes("T") ? stamp : stamp.replace(" ", "T") + "Z").getTime();

export function useWideLayout(minWidth = 1100): boolean {
  const query = `(min-width: ${minWidth}px)`;
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setWide(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return wide;
}

// If the panel ever throws while rendering, the rest of the Host page must keep working
export class PanelBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(err: unknown) {
    console.error("[host photos] panel crashed:", err);
  }

  render() {
    if (this.state.failed) {
      return (
        <div style={styles.crashed}>
          The photo panel hit a problem. Reload the page to bring it back. Everything else on this page still works.
        </div>
      );
    }
    return this.props.children;
  }
}

function timeOf(createdAt: string): string {
  const d = new Date(createdAt.includes("T") ? createdAt : createdAt.replace(" ", "T") + "Z");
  return isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

interface Props {
  // Which session the photo on screen belongs to, so the Host page can mark it in its session
  // list. `reveal` is true when the host picked the photo (not when a new shot arrived).
  onPreview?: (sessionId: string | null, reveal: boolean) => void;
}

export function HostPhotos({ onPreview }: Props) {
  const sessions = useStore((s) => s.sessions);
  const loadSessions = useStore((s) => s.loadSessions);
  const createSession = useStore((s) => s.createSession);

  const [photos, setPhotos] = useState<LatestPhoto[]>([]); // oldest first, newest last
  const [total, setTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [follow, setFollow] = useState(true); // jump to each new photo as it arrives
  const [view, setView] = useState<View>(FIT);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [loadedUrls, setLoadedUrls] = useState<Record<string, true>>({}); // full-size images that have arrived
  // available: Capture One can take a photo right now. auto: every new photo is enhanced as it comes in.
  const [enhanceOk, setEnhanceOk] = useState<{ available: boolean; reason: string | null; auto?: boolean }>({ available: true, reason: null });
  const [autoBusy, setAutoBusy] = useState(false);
  const [enhanceBusy, setEnhanceBusy] = useState(false);
  const [showBefore, setShowBefore] = useState(false); // comparing: the photo as shot instead of the enhanced one
  const [, setTick] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [win, setWin] = useState({ first: 0, count: 12 }); // which thumbnails the strip shows

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null);
  const deleted = useRef(new Set<string>());
  const lastDims = useRef("");
  const listSig = useRef("");
  const newestSeen = useRef<string | null | undefined>(undefined);
  const userPick = useRef(false);
  const noteTimer = useRef<number | undefined>(undefined);
  const lastActive = useRef<string | null | undefined>(undefined);
  const enhanceSeen = useRef(new Map<string, string>());

  const followRef = useRef(follow);
  followRef.current = follow;
  const viewRef = useRef(view);
  viewRef.current = view;
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;
  const loadSessionsRef = useRef(loadSessions);
  loadSessionsRef.current = loadSessions;

  const active = sessions.find((s) => s.status === "active") ?? null;
  const activeId = active?.id ?? null;

  const flash = (message: string) => {
    setNote(message);
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(null), NOTE_MS);
  };
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);
  const flashRef = useRef(flash);
  flashRef.current = flash;

  // ---- data ------------------------------------------------------------------------------------

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/photos/latest?limit=${LIMIT}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        total: number;
        photos: LatestPhoto[];
        enhance?: { available: boolean; reason: string | null; auto?: boolean };
      };
      // A list fetched just before a delete can still carry the deleted photo
      const list = data.photos.filter((p) => !deleted.current.has(p.id)).reverse();
      const sig = sigOf(list);
      if (sig !== listSig.current) {
        listSig.current = sig;
        setPhotos(list);
      }
      if (data.enhance) {
        const e = data.enhance;
        setEnhanceOk((was) => (was.available === e.available && was.reason === e.reason && !!was.auto === !!e.auto ? was : e));
      }
      // An enhanced version finished while the host was looking at something else
      const seen = new Map<string, string>();
      for (const p of list) {
        if (!p.enhance) continue;
        seen.set(p.id, p.enhance.status);
        if (enhanceSeen.current.get(p.id) !== "processing") continue;
        if (p.enhance.status === "applied") flashRef.current(`Session ${pad(p.sessionNumber)}: enhanced. Guests now get the enhanced version.`);
        if (p.enhance.status === "ready") flashRef.current(`Session ${pad(p.sessionNumber)}: the enhanced version is ready but not in use.`);
        if (p.enhance.status === "error") flashRef.current(`Session ${pad(p.sessionNumber)}: enhance failed.`);
      }
      enhanceSeen.current = seen;
      setTotal(Math.max(list.length, data.total - (data.photos.length - list.length)));
      setLoaded(true);
      const newest = list[list.length - 1]?.id ?? null;
      const arrived = newest !== newestSeen.current;
      newestSeen.current = newest;
      if (arrived) loadSessionsRef.current().catch(() => {});
      setCurrentId((id) => {
        if (!id || !list.some((p) => p.id === id)) return newest;
        return followRef.current && arrived ? newest : id;
      });
    } catch {
      // kiosk restarting: keep what is on screen and try again on the next tick
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  // A different session went live (New session, or Reactivate here or in the list on the left):
  // show the next shot when it arrives, without leaving the photo that is on screen now.
  useEffect(() => {
    if (lastActive.current !== undefined && activeId && activeId !== lastActive.current) setFollow(true);
    lastActive.current = activeId;
  }, [activeId]);

  // ---- geometry --------------------------------------------------------------------------------

  const index = photos.findIndex((p) => p.id === currentId);
  const current = index >= 0 ? photos[index] : null;
  const newestId = photos[photos.length - 1]?.id ?? null;
  const natW = current?.width || 3;
  const natH = current?.height || 2;
  const fit = stage.w > 0 && stage.h > 0 ? Math.min(stage.w / natW, stage.h / natH) : 0;
  const dispW = natW * fit;
  const dispH = natH * fit;
  // "100%" = one photo pixel per physical screen pixel, as in Capture One. On a Retina display
  // that is half of one photo pixel per CSS pixel, which would show every pixel doubled and soft.
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const actual = fit > 0 ? 1 / (fit * dpr) : 1;
  const zoomTarget = actual > 1.15 ? actual : 2;
  const maxScale = Math.max(zoomTarget, actual * MAX_OVER_ACTUAL);

  const clampView = (v: View): View => {
    const scale = Math.min(maxScale, Math.max(1, v.scale));
    if (scale <= 1.001) return FIT;
    const maxX = Math.max(0, (dispW * scale - stage.w) / 2);
    const maxY = Math.max(0, (dispH * scale - stage.h) / 2);
    return { scale, x: Math.min(maxX, Math.max(-maxX, v.x)), y: Math.min(maxY, Math.max(-maxY, v.y)) };
  };
  const clampRef = useRef(clampView);
  clampRef.current = clampView;

  // Zoom so the point under the cursor stays under the cursor
  const zoomAt = (clientX: number, clientY: number, wanted: number) => {
    const el = stageRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const cx = clientX - (r.left + r.width / 2);
    const cy = clientY - (r.top + r.height / 2);
    const v = viewRef.current;
    const scale = Math.min(maxScale, Math.max(1, wanted));
    const px = (cx - v.x) / v.scale;
    const py = (cy - v.y) / v.scale;
    setView(clampRef.current({ scale, x: cx - scale * px, y: cy - scale * py }));
  };
  const zoomAtRef = useRef(zoomAt);
  zoomAtRef.current = zoomAt;

  const toggleZoomAtCentre = () => {
    const el = stageRef.current;
    if (!el || !current) return;
    if (viewRef.current.scale > 1.001) return setView(FIT);
    const r = el.getBoundingClientRect();
    zoomAt(r.left + r.width / 2, r.top + r.height / 2, zoomTarget);
  };

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setView((v) => clampRef.current(v));
  }, [stage.w, stage.h]);

  // A new photo of the same shape keeps the zoom and position, so the same spot (faces, usually)
  // can be compared from frame to frame; a different shape starts fitted again.
  useEffect(() => {
    const dims = current ? `${current.width}x${current.height}` : "";
    if (dims !== lastDims.current) setView(FIT);
    lastDims.current = dims;
    setConfirming(false);
    setError(null);
    setShowBefore(false);
  }, [currentId]);

  // Trackpad: pinch zooms, two-finger scroll pans when zoomed in. Needs a non-passive listener.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const v = viewRef.current;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoomAtRef.current(e.clientX, e.clientY, v.scale * Math.exp(-e.deltaY * 0.012));
      } else if (v.scale > 1) {
        e.preventDefault();
        setView(clampRef.current({ scale: v.scale, x: v.x - e.deltaX, y: v.y - e.deltaY }));
      }
    };
    // Safari reports a trackpad pinch as gesture events rather than ctrl+wheel
    let base = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      base = viewRef.current.scale;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as unknown as { clientX: number; clientY: number; scale: number };
      zoomAtRef.current(g.clientX, g.clientY, base * g.scale);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart, { passive: false });
    el.addEventListener("gesturechange", onGestureChange, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
    };
  }, []);

  // ---- pointer: click toggles zoom at that spot, drag pans when zoomed ---------------------------

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    const v = viewRef.current;
    if (v.scale > 1) setView(clampRef.current({ scale: v.scale, x: d.vx + dx, y: d.vy + dy }));
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (d.moved) return;
    if (viewRef.current.scale > 1.001) setView(FIT);
    else zoomAt(e.clientX, e.clientY, zoomTarget);
  };

  // ---- browsing --------------------------------------------------------------------------------

  const select = (id: string) => {
    userPick.current = true;
    setCurrentId(id);
    setFollow(id === newestId); // back on the newest = following again
  };

  // delta -1 = the photo before (earlier), +1 = the photo after (later)
  const go = (delta: number) => {
    if (!photos.length) return;
    const from = index < 0 ? photos.length - 1 : index;
    select(photos[Math.min(photos.length - 1, Math.max(0, from + delta))].id);
  };

  // Step over the rest of this session to the nearest photo of the session before / after
  const goSession = (dir: -1 | 1) => {
    if (index < 0) return;
    const sid = photos[index].sessionId;
    let i = index;
    while (i >= 0 && i < photos.length && photos[i].sessionId === sid) i += dir;
    if (i >= 0 && i < photos.length) select(photos[i].id);
  };

  const toggleFollow = () => {
    if (follow) return setFollow(false);
    setFollow(true);
    setCurrentId(newestId);
  };

  // Which thumbnails are near the visible part of the strip
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const first = Math.floor(Math.max(0, el.scrollLeft - STRIP_PAD) / PITCH);
      const count = Math.ceil(el.clientWidth / PITCH) + 1;
      setWin((w) => (w.first === first && w.count === count ? w : { first, count }));
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    el.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", schedule);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  // Keep the photo on screen in the middle of the strip, so the ones before and after it are
  // both one click away. Only when the photo changes: scrolling the strip by hand is left alone.
  useEffect(() => {
    const picked = userPick.current;
    userPick.current = false;
    const strip = stripRef.current;
    if (strip && index >= 0) {
      const left = Math.max(0, STRIP_PAD + index * PITCH + THUMB_W / 2 - strip.clientWidth / 2);
      strip.scrollTo({ left, behavior: picked ? "smooth" : "auto" });
    }
    if (picked && current) onPreviewRef.current?.(current.sessionId, true);
  }, [currentId]);

  const previewSessionId = current?.sessionId ?? null;
  useEffect(() => {
    onPreviewRef.current?.(previewSessionId, false);
  }, [previewSessionId]);

  // ---- sessions --------------------------------------------------------------------------------

  const newSession = async () => {
    if (sessionBusy) return;
    setSessionBusy(true);
    setError(null);
    try {
      // Easy to hit twice: a session with nothing in it yet is already "the next session"
      await loadSessions();
      const open = useStore.getState().sessions.find((s) => s.status === "active");
      if (open && open.photoCount === 0) {
        flash(`Session ${pad(open.sessionNumber)} is already open and empty. The next shot starts it.`);
        return;
      }
      await createSession();
      const made = useStore.getState().sessions.find((s) => s.status === "active");
      flash(made ? `Session ${pad(made.sessionNumber)} is open. The next shot starts it.` : "New session open.");
    } catch {
      setError("Could not start a new session");
    } finally {
      setSessionBusy(false);
    }
  };

  const reactivate = async (sessionId: string, sessionNumber: number) => {
    if (sessionBusy) return;
    setSessionBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/reactivate`, { method: "POST" });
      if (!res.ok) throw new Error(`Could not reactivate session ${pad(sessionNumber)} (${res.status})`);
      await loadSessions();
      flash(`Session ${pad(sessionNumber)} is live again. New shots go there.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reactivate the session");
    } finally {
      setSessionBusy(false);
    }
  };

  // ---- delete ----------------------------------------------------------------------------------

  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), CONFIRM_MS);
    return () => clearTimeout(t);
  }, [confirming, currentId]);

  const doDelete = async () => {
    if (!current || busy) return;
    const target = current;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/photos/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `Could not delete (${res.status})`);
      }
      deleted.current.add(target.id);
      const rest = photos.filter((p) => p.id !== target.id);
      const next = rest[Math.min(index, rest.length - 1)] ?? null; // the one after it, else the newest left
      listSig.current = sigOf(rest);
      setPhotos(rest);
      setTotal((t) => Math.max(rest.length, t - 1));
      setCurrentId(next?.id ?? null);
      setConfirming(false);
      refresh();
      loadSessions().catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete");
    } finally {
      setBusy(false);
    }
  };

  // ---- enhance --------------------------------------------------------------------------------
  // Guests get the enhanced version as soon as it is ready; "Revert to original" takes it back.

  const enh = current?.enhance ?? null;
  const hasAfter = !!enh && (enh.status === "ready" || enh.status === "applied") && !!enh.fullUrl;
  // While guests are getting the enhanced version, the photo's own URL *is* the enhanced one
  const beforeUrl = !current ? null : enh?.status === "applied" ? enh.originalFullUrl : current.fullUrl;
  const afterUrl = !current || !enh || !hasAfter ? null : enh.status === "applied" ? current.fullUrl : enh.fullUrl;
  const shownUrl = afterUrl && !showBefore ? afterUrl : beforeUrl;
  const canEnhance =
    !!current && current.kind !== "card" && !enhanceBusy && enhanceOk.available && (!enh || enh.status === "error");
  const enhancing = enh?.status === "processing";
  const elapsed = enh && enhancing ? Math.max(0, Math.round((Date.now() - utc(enh.startedAt)) / 1000)) : 0;

  useEffect(() => {
    if (!enhancing) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [enhancing, currentId]);

  const enhanceAction = async (photo: LatestPhoto, action: EnhanceAction) => {
    if (enhanceBusy) return;
    setEnhanceBusy(true);
    setError(null);
    try {
      const base = `/api/photos/${encodeURIComponent(photo.id)}/enhance`;
      const res =
        action === "start"
          ? await fetch(base, { method: "POST" })
          : action === "discard"
            ? await fetch(base, { method: "DELETE" })
            : await fetch(`${base}/${action}`, { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `That did not work (${res.status})`);
      }
      if (action === "start") {
        setShowBefore(false);
        flash("Enhancing this photo in Capture One. Guests get it as soon as it is ready, in a few seconds.");
      } else if (action === "apply") {
        setShowBefore(false);
        flash("Guests now get the enhanced version of this photo.");
      } else if (action === "revert") {
        flash("Back to the original. The enhanced version is kept in case you want it.");
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work");
    } finally {
      setEnhanceBusy(false);
    }
  };

  // "Auto": every new photo is enhanced as it comes in. Photos already taken are left as they are.
  const toggleAuto = async () => {
    if (autoBusy) return;
    setAutoBusy(true);
    setError(null);
    try {
      const want = !enhanceOk.auto;
      const res = await fetch("/api/settings/enhance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto: want }),
      });
      if (!res.ok) throw new Error(`That did not work (${res.status})`);
      const now = (await res.json()) as { auto: boolean; available: boolean; reason: string | null };
      setEnhanceOk({ available: now.available, reason: now.reason, auto: now.auto });
      flash(
        !now.auto
          ? "Auto-enhance is off. New photos go to guests as shot unless you press Enhance."
          : now.available
            ? "Auto-enhance is on. Every new photo is enhanced in Capture One as it comes in."
            : `Auto-enhance is on, but it cannot run yet: ${now.reason ?? "Capture One is not ready"}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work");
    } finally {
      setAutoBusy(false);
    }
  };

  // ---- keyboard (only while the panel has focus) ------------------------------------------------

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key) {
      case "ArrowLeft":
        e.preventDefault();
        if (e.shiftKey) goSession(-1);
        else go(-1);
        break;
      case "ArrowRight":
        e.preventDefault();
        if (e.shiftKey) goSession(1);
        else go(1);
        break;
      case "Delete":
      case "Backspace":
        e.preventDefault();
        if (current && !busy) setConfirming(true);
        break;
      case "Enter":
        if (confirming) {
          e.preventDefault();
          doDelete();
        } else if (current && enh?.status === "ready") {
          e.preventDefault();
          enhanceAction(current, "apply");
        }
        break;
      case "e":
      case "E":
        e.preventDefault();
        if (current && canEnhance) enhanceAction(current, "start");
        break;
      case "b":
      case "B":
        e.preventDefault();
        if (hasAfter) setShowBefore((v) => !v);
        break;
      case "Escape":
        e.preventDefault();
        if (confirming) setConfirming(false);
        else setView(FIT);
        break;
      case " ":
      case "z":
      case "Z":
        e.preventDefault();
        toggleZoomAtCentre();
        break;
      case "n":
      case "N":
        e.preventDefault();
        newSession();
        break;
    }
  };

  // Buttons act without taking focus, so the keys keep working on the panel
  const noFocus = (e: { preventDefault: () => void }) => e.preventDefault();

  const zoomed = view.scale > 1.001;
  const percent = fit > 0 ? Math.round(view.scale * fit * dpr * 100) : 0;
  const fullReady = !!shownUrl && !!loadedUrls[shownUrl];
  const markLoaded = (url: string) => setLoadedUrls((m) => (m[url] ? m : { ...m, [url]: true }));

  const from = Math.max(0, win.first - OVERSCAN);
  const to = Math.min(photos.length - 1, win.first + win.count + OVERSCAN);
  const thumbs: ReactNode[] = [];
  for (let i = from; i <= to; i++) {
    const p = photos[i];
    const startsSession = i === 0 || photos[i - 1].sessionId !== p.sessionId;
    const isCurrent = p.id === currentId;
    if (startsSession && i > 0) {
      thumbs.push(
        <div key={`mark-${p.id}`} style={{ ...styles.sessionMark, left: i * PITCH - THUMB_GAP / 2 - 1, background: p.sessionColor }} />
      );
    }
    thumbs.push(
      <button
        key={p.id}
        data-id={p.id}
        tabIndex={-1}
        onMouseDown={noFocus}
        onClick={() => select(p.id)}
        style={{
          ...styles.thumb,
          left: i * PITCH,
          borderBottomColor: p.sessionColor,
          outline: isCurrent ? "2px solid #F3B562" : "none",
          opacity: isCurrent ? 1 : 0.72,
        }}
        title={`Session ${p.sessionNumber} · ${p.originalFilename}${p.sessionId === activeId ? " · live session" : ""}`}
      >
        {p.thumbnailUrl && <img src={p.thumbnailUrl} alt="" decoding="async" draggable={false} style={styles.thumbImg} />}
        <span style={startsSession ? { ...styles.thumbTag, background: p.sessionColor, color: "#000", fontWeight: 700 } : styles.thumbTag}>
          {pad(p.sessionNumber)}
        </span>
        {p.sessionId === activeId && <span style={styles.thumbLive} />}
        {p.enhance && (
          <span
            style={{
              ...styles.thumbEnh,
              ...(p.enhance.status === "applied" ? styles.thumbEnhOn : p.enhance.status === "error" ? styles.thumbEnhErr : {}),
            }}
          >
            {p.enhance.status === "processing" ? "✦ …" : p.enhance.status === "ready" ? "✦ not used" : p.enhance.status === "applied" ? "✦" : "✦ failed"}
          </span>
        )}
      </button>
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      style={styles.root}
      onKeyDown={onKeyDown}
      onMouseDownCapture={() => rootRef.current?.focus({ preventScroll: true })}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <div style={styles.bar}>
        <button
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={newSession}
          disabled={sessionBusy}
          style={{ ...styles.btnNew, opacity: sessionBusy ? 0.6 : 1 }}
          title="Start the next session: new shots go into it (N)"
        >
          + New session
        </button>
        {active ? (
          <span style={styles.liveNow} title="New shots go into this session">
            <span style={styles.liveWord}>Live</span>
            <span style={{ ...styles.dot, background: active.color }} />
            <span style={styles.infoStrong}>Session {pad(active.sessionNumber)}</span>
            <span>
              {active.photoCount} {active.photoCount === 1 ? "photo" : "photos"}
            </span>
          </span>
        ) : (
          <span style={styles.liveNow}>No session open. The next shot starts one.</span>
        )}
        <span style={{ flex: 1 }} />
        <button
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={toggleFollow}
          style={{ ...styles.btn, ...(follow ? styles.btnOn : {}) }}
          title="Show each new photo as it arrives"
        >
          {follow ? "● Show new shots" : "Show new shots"}
        </button>
        <button
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={toggleZoomAtCentre}
          disabled={!current}
          style={{ ...styles.btn, opacity: current ? 1 : 0.4 }}
        >
          {zoomed ? "Fit" : "100%"}
        </button>
        <button
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => current && canEnhance && enhanceAction(current, "start")}
          disabled={!canEnhance}
          style={{ ...styles.btn, ...styles.btnEnhance, opacity: canEnhance || enhancing ? 1 : 0.4 }}
          title={
            !enhanceOk.available
              ? enhanceOk.reason ?? "Enhance is not available right now"
              : hasAfter
                ? "This photo already has an enhanced version: use the buttons under the photo"
                : "Develop this photo in Capture One with the event's look (E). Guests get it as soon as it is ready; you can compare and revert."
          }
        >
          {enhancing ? "Enhancing…" : "✦ Enhance"}
        </button>
        <button
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={toggleAuto}
          disabled={autoBusy}
          style={{ ...styles.btn, ...(enhanceOk.auto ? (enhanceOk.available ? styles.btnAutoOn : styles.btnAutoWaiting) : {}) }}
          title={
            !enhanceOk.auto
              ? "Enhance every new photo in Capture One as it comes in"
              : enhanceOk.available
                ? "Every new photo is enhanced in Capture One as it comes in. Click to switch it off."
                : `Auto-enhance is on but cannot run: ${enhanceOk.reason ?? "Capture One is not ready"}. New photos go out as shot.`
          }
        >
          {!enhanceOk.auto ? "Auto off" : enhanceOk.available ? "Auto on" : "Auto waiting"}
        </button>
        <button
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => current && !busy && setConfirming(true)}
          disabled={!current || busy}
          style={{ ...styles.btn, ...styles.btnDelete, opacity: current ? 1 : 0.4 }}
        >
          Delete
        </button>
      </div>

      <div
        ref={stageRef}
        style={{
          ...styles.stage,
          cursor: !current ? "default" : zoomed ? "grab" : "zoom-in",
          touchAction: zoomed ? "none" : "pan-y",
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        {current && fit > 0 && (
          // Zoom by real size and position, not a CSS transform: a transformed layer is drawn
          // once at the fitted size and then stretched, which is blurry when zoomed in.
          // Only this one photo is ever loaded at full size.
          <div
            style={{
              position: "absolute",
              left: (stage.w - dispW * view.scale) / 2 + view.x,
              top: (stage.h - dispH * view.scale) / 2 + view.y,
              width: dispW * view.scale,
              height: dispH * view.scale,
            }}
          >
            {current.thumbnailUrl && <img src={current.thumbnailUrl} alt="" draggable={false} style={styles.layer} />}
            {beforeUrl && (
              <img
                key={beforeUrl}
                src={beforeUrl}
                alt={current.originalFilename}
                draggable={false}
                onLoad={() => markLoaded(beforeUrl)}
                style={{ ...styles.layer, opacity: loadedUrls[beforeUrl] ? 1 : 0 }}
              />
            )}
            {afterUrl && (
              // On top of the original and switched without a fade, so before/after flips in place
              <img
                key={afterUrl}
                src={afterUrl}
                alt="Enhanced version"
                draggable={false}
                onLoad={() => markLoaded(afterUrl)}
                style={{ ...styles.layer, transition: "none", opacity: loadedUrls[afterUrl] && !showBefore ? 1 : 0 }}
              />
            )}
          </div>
        )}
        {!current && (
          <div style={styles.empty}>
            {loaded ? "No photos in this event yet. New shots appear here as they arrive." : "Loading…"}
          </div>
        )}
        {current && (zoomed || !fullReady) && (
          <div style={styles.zoomBadge}>
            {zoomed ? `${percent}%` : ""}
            {zoomed && !fullReady ? " · " : ""}
            {!fullReady ? "loading full size…" : ""}
          </div>
        )}
        {current && afterUrl && (
          <div style={{ ...styles.sideBadge, ...(showBefore ? {} : styles.sideBadgeAfter) }}>
            {showBefore ? "Before: as shot" : "After: enhanced"}
          </div>
        )}
        {note && <div style={styles.note}>{note}</div>}
      </div>

      {current && enh && (
        <div style={{ ...styles.enhRow, ...(enh.status === "error" ? styles.enhRowError : {}) }}>
          <span style={styles.enhMark}>✦</span>
          {enh.status === "processing" && (
            <>
              <span style={styles.enhText}>
                Enhancing this photo… {elapsed}s <span style={styles.enhDim}>usually a few seconds. Guests get it as soon as it is ready.</span>
              </span>
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => enhanceAction(current, "discard")} disabled={enhanceBusy} style={styles.btn}>
                Cancel
              </button>
            </>
          )}
          {enh.status === "ready" && (
            <>
              <span style={styles.enhText}>
                Guests get the original. <span style={styles.enhDim}>The enhanced version is kept in case you want it.</span>
              </span>
            </>
          )}
          {enh.status === "applied" && <span style={styles.enhText}>Guests get the enhanced version of this photo.</span>}
          {enh.status === "error" && <span style={styles.enhText}>Enhance failed: {enh.error || "no reason given"}</span>}
          {hasAfter && (
            <span style={styles.seg} title="Switch between the photo as shot and the enhanced version (B)">
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => setShowBefore(true)} style={{ ...styles.segBtn, ...(showBefore ? styles.segOn : {}) }}>
                Before
              </button>
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => setShowBefore(false)} style={{ ...styles.segBtn, ...(showBefore ? {} : styles.segOn) }}>
                After
              </button>
            </span>
          )}
          {enh.status === "ready" && (
            <>
              <button
                tabIndex={-1}
                onMouseDown={noFocus}
                onClick={() => enhanceAction(current, "apply")}
                disabled={enhanceBusy}
                style={{ ...styles.btn, ...styles.btnUse }}
                title="Guests get the enhanced version from now on (Enter). You can revert."
              >
                Use enhanced
              </button>
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => enhanceAction(current, "start")} disabled={enhanceBusy || !enhanceOk.available} style={styles.btn}>
                Try again
              </button>
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => enhanceAction(current, "discard")} disabled={enhanceBusy} style={styles.btn}>
                Discard
              </button>
            </>
          )}
          {enh.status === "applied" && (
            <>
              <button
                tabIndex={-1}
                onMouseDown={noFocus}
                onClick={() => enhanceAction(current, "start")}
                disabled={enhanceBusy || !enhanceOk.available}
                style={styles.btn}
                title="Make it again from the photo as it looks in Capture One now. Guests get the original until it is ready."
              >
                Try again
              </button>
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => enhanceAction(current, "revert")} disabled={enhanceBusy} style={styles.btn}>
                Revert to original
              </button>
            </>
          )}
          {enh.status === "error" && (
            <>
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => enhanceAction(current, "start")} disabled={enhanceBusy || !enhanceOk.available} style={styles.btn}>
                Try again
              </button>
              <button tabIndex={-1} onMouseDown={noFocus} onClick={() => enhanceAction(current, "discard")} disabled={enhanceBusy} style={styles.btn}>
                Dismiss
              </button>
            </>
          )}
        </div>
      )}

      {confirming && current ? (
        <div style={styles.confirm}>
          <span style={styles.confirmText}>
            Delete this photo from the kiosk? Guests will no longer see it. The original stays on the drive.
          </span>
          <button tabIndex={-1} onMouseDown={noFocus} onClick={doDelete} disabled={busy} style={{ ...styles.btn, ...styles.btnConfirm }}>
            {busy ? "Deleting…" : "Delete"}
          </button>
          <button tabIndex={-1} onMouseDown={noFocus} onClick={() => setConfirming(false)} style={styles.btn}>
            Cancel
          </button>
        </div>
      ) : (
        <div style={styles.info}>
          {current ? (
            <>
              <span style={{ ...styles.dot, background: current.sessionColor }} />
              <span style={styles.infoStrong}>Session {pad(current.sessionNumber)}</span>
              {current.sessionId === activeId ? (
                <span style={styles.liveWord}>Live</span>
              ) : (
                <button
                  tabIndex={-1}
                  onMouseDown={noFocus}
                  onClick={() => reactivate(current.sessionId, current.sessionNumber)}
                  disabled={sessionBusy}
                  style={{ ...styles.btn, ...styles.btnReactivate }}
                  title={`Go back to session ${pad(current.sessionNumber)}: new shots go into it`}
                >
                  Reactivate session {pad(current.sessionNumber)}
                </button>
              )}
              <span>{current.originalFilename}</span>
              {current.width && current.height ? (
                <span>
                  {current.width} × {current.height}
                </span>
              ) : null}
              <span>{timeOf(current.createdAt)}</span>
              <span style={{ flex: 1 }} />
              <span>
                {index + 1} of {photos.length}
                {total > photos.length ? ` (latest ${photos.length} of ${total})` : ""}
              </span>
            </>
          ) : (
            <span>&nbsp;</span>
          )}
        </div>
      )}
      {error && <div style={styles.error}>{error}</div>}

      <div ref={stripRef} style={styles.strip}>
        <div style={{ ...styles.stripInner, width: Math.max(0, photos.length * PITCH - THUMB_GAP) }}>{thumbs}</div>
      </div>

      <div style={{ ...styles.hint, color: focused ? "#666" : "#3a3a3a" }}>
        Click the photo to zoom to 100% · pinch to zoom, drag to move · ← → photo before / after · Shift ← → session
        before / after · N new session · E enhance, B before / after · Delete removes it from the kiosk
        {focused ? "" : " · click here to use the keys"}
      </div>
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  root: {
    height: "100%",
    display: "flex",
    flexDirection: "column",
    background: "#070707",
    color: "#f0f0f0",
    fontFamily: "Inter, -apple-system, system-ui, sans-serif",
    outline: "none",
    minWidth: 0,
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  bar: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    rowGap: 8,
    padding: "12px 16px 10px",
    flexShrink: 0,
  },
  btn: {
    fontSize: 11,
    fontWeight: 400,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    color: "#aaa",
    background: "transparent",
    border: "1px solid #333",
    padding: "6px 12px",
    fontFamily: "inherit",
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  btnNew: {
    fontSize: 12,
    fontWeight: 500,
    letterSpacing: "0.1em",
    textTransform: "uppercase",
    color: "#fff",
    background: "#4353FF",
    border: "1px solid #4353FF",
    padding: "9px 18px",
    fontFamily: "inherit",
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  btnOn: { color: "#2dd4a8", borderColor: "rgba(45, 212, 168, 0.4)" },
  btnDelete: { color: "#F06060", borderColor: "rgba(240, 96, 96, 0.35)" },
  btnConfirm: { color: "#fff", background: "#B83232", borderColor: "#B83232" },
  btnReactivate: { color: "#F3B562", borderColor: "rgba(243, 181, 98, 0.5)", padding: "4px 10px" },
  btnEnhance: { color: "#C9B8FF", borderColor: "rgba(201, 184, 255, 0.45)" },
  btnAutoOn: { color: "#1B1630", background: "#C9B8FF", borderColor: "#C9B8FF" },
  btnAutoWaiting: { color: "#FFD27A", borderColor: "rgba(255, 210, 122, 0.6)" },
  btnUse: { color: "#06140f", background: "#2dd4a8", borderColor: "#2dd4a8", fontWeight: 600 },
  enhRow: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    rowGap: 6,
    padding: "7px 16px",
    minHeight: 42,
    background: "#141022",
    borderTop: "1px solid #2a2440",
    flexShrink: 0,
  },
  enhRowError: { background: "#1a0c0c", borderTopColor: "#3a1c1c" },
  enhMark: { color: "#C9B8FF", fontSize: 14 },
  enhText: { flex: 1, minWidth: 180, fontSize: 13, color: "#e4defa", fontWeight: 300 },
  enhDim: { color: "#8d86a8" },
  seg: { display: "inline-flex", border: "1px solid #3a3358" },
  segBtn: {
    fontSize: 11,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    color: "#9a93b5",
    background: "transparent",
    border: "none",
    padding: "6px 12px",
    fontFamily: "inherit",
    cursor: "pointer",
  },
  segOn: { color: "#141022", background: "#C9B8FF", fontWeight: 600 },
  sideBadge: {
    position: "absolute",
    left: 10,
    bottom: 10,
    fontSize: 11,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    color: "#ddd",
    background: "rgba(0, 0, 0, 0.7)",
    padding: "4px 8px",
    pointerEvents: "none",
  },
  sideBadgeAfter: { color: "#141022", background: "rgba(201, 184, 255, 0.92)", fontWeight: 600 },
  liveNow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    marginLeft: 8,
    fontSize: 12,
    color: "#888",
    fontWeight: 300,
    whiteSpace: "nowrap",
  },
  liveWord: {
    fontSize: 10,
    letterSpacing: "0.12em",
    textTransform: "uppercase",
    color: "#2dd4a8",
    border: "1px solid rgba(45, 212, 168, 0.4)",
    padding: "2px 6px",
  },
  stage: { position: "relative", flex: 1, minHeight: 0, overflow: "hidden", background: "#000" },
  layer: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    display: "block",
    pointerEvents: "none",
    transition: "opacity 0.15s",
  },
  empty: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    textAlign: "center",
    fontSize: 14,
    color: "#444",
    fontWeight: 300,
  },
  zoomBadge: {
    position: "absolute",
    right: 10,
    top: 10,
    fontSize: 11,
    color: "#ddd",
    background: "rgba(0, 0, 0, 0.6)",
    padding: "3px 7px",
    pointerEvents: "none",
  },
  note: {
    position: "absolute",
    left: 10,
    top: 10,
    fontSize: 13,
    color: "#fff",
    background: "rgba(0, 0, 0, 0.78)",
    borderLeft: "3px solid #2dd4a8",
    padding: "7px 11px",
    pointerEvents: "none",
  },
  info: {
    display: "flex",
    alignItems: "center",
    gap: 12,
    padding: "8px 16px",
    fontSize: 12,
    color: "#777",
    fontWeight: 300,
    flexShrink: 0,
    minHeight: 40,
    whiteSpace: "nowrap",
    overflow: "hidden",
  },
  infoStrong: { color: "#ddd", fontWeight: 400 },
  dot: { width: 8, height: 8, borderRadius: "50%", flexShrink: 0 },
  confirm: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "6px 16px",
    minHeight: 40,
    background: "#1a0c0c",
    flexShrink: 0,
  },
  confirmText: { flex: 1, fontSize: 13, color: "#e8b4b4", fontWeight: 300 },
  error: { padding: "6px 16px", fontSize: 12, color: "#F06060", flexShrink: 0 },
  strip: {
    position: "relative",
    display: "flex",
    padding: `4px ${STRIP_PAD}px 10px`,
    overflowX: "auto",
    overflowY: "hidden",
    flexShrink: 0,
    minHeight: THUMB_H + 3 + 14,
  },
  stripInner: { position: "relative", flex: "0 0 auto", height: THUMB_H + 3 },
  sessionMark: { position: "absolute", top: 0, width: 2, height: THUMB_H + 3, opacity: 0.9 },
  thumb: {
    position: "absolute",
    top: 0,
    width: THUMB_W,
    height: THUMB_H + 3,
    padding: 0,
    background: "#111",
    border: "none",
    borderBottom: "3px solid transparent",
    cursor: "pointer",
    overflow: "hidden",
  },
  thumbImg: { width: "100%", height: "100%", objectFit: "cover", display: "block", pointerEvents: "none" },
  thumbTag: {
    position: "absolute",
    left: 4,
    top: 4,
    fontSize: 10,
    fontFamily: "monospace",
    color: "#fff",
    background: "rgba(0, 0, 0, 0.55)",
    padding: "1px 4px",
  },
  thumbLive: {
    position: "absolute",
    right: 5,
    top: 5,
    width: 7,
    height: 7,
    borderRadius: "50%",
    background: "#2dd4a8",
    boxShadow: "0 0 0 2px rgba(0, 0, 0, 0.55)",
  },
  thumbEnh: {
    position: "absolute",
    left: 4,
    bottom: 4,
    fontSize: 9,
    letterSpacing: "0.04em",
    color: "#141022",
    background: "rgba(201, 184, 255, 0.92)",
    padding: "1px 4px",
  },
  thumbEnhOn: { background: "#2dd4a8", color: "#06140f", fontWeight: 700 },
  thumbEnhErr: { background: "#B83232", color: "#fff" },
  hint: { padding: "0 16px 12px", fontSize: 11, fontWeight: 300, flexShrink: 0 },
  crashed: { padding: 24, fontSize: 13, color: "#a05050", fontWeight: 300, lineHeight: 1.5 },
};
