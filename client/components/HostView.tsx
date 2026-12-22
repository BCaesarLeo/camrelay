import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import { useStore } from "../hooks/useStore";
import { GuestMatcher } from "./GuestMatcher";
import { DeliveryPanel } from "./DeliveryPanel";
import { NetworkPanel } from "./NetworkPanel";
import { GalleryPanel } from "./GalleryPanel";
import { HostPhotos, PanelBoundary, useWideLayout } from "./HostPhotos";
import type { Event } from "../../shared/types";

interface CardStats {
  enabled: boolean;
  configured: boolean;
  available: boolean;
  text: string;
  theme: "halloween" | "wizard";
  drawn: number;
  failed: number;
  today: number;
  dailyCap: number;
  pausedUntil: string | null;
  lastError: string | null;
  queued: number;
  owed: number;
}

interface FaceStats {
  enabled: boolean;
  configured: boolean;
  serviceUp: boolean;
  faces: number;
  pending: number;
  queued: number;
  lastError: string | null;
}

interface CaptureStatus {
  mode: "sony" | "nikon" | "watch";
  active: boolean;
  cameraDetected: boolean;
  cameraName: string | null;
  error: string | null;
  watchFolder: string | null;
}

export function HostView() {
  const sessions = useStore((s) => s.sessions);
  const loadSessions = useStore((s) => s.loadSessions);
  const createSession = useStore((s) => s.createSession);
  const loadConfig = useStore((s) => s.loadConfig);

  const [events, setEvents] = useState<Event[]>([]);
  const [activeEvent, setActiveEvent] = useState<Event | null>(null);
  const [showNewEvent, setShowNewEvent] = useState(false);
  const [newEventName, setNewEventName] = useState("");
  const [capture, setCapture] = useState<CaptureStatus | null>(null);
  const [switching, setSwitching] = useState(false);
  const [cards, setCards] = useState<CardStats | null>(null);
  const [faces, setFaces] = useState<FaceStats | null>(null);
  const [selectScreen, setSelectScreen] = useState<"new" | "classic" | null>(null);
  const [cardText, setCardText] = useState<string | null>(null);
  // Wide screens (the laptop): controls on the left, live photo panel filling the rest.
  // Narrow screens: the photo panel sits above the controls and the page scrolls.
  const wide = useWideLayout();
  // The session of the photo on screen in the photo panel, marked in the session list below
  const [previewSession, setPreviewSession] = useState<string | null>(null);
  const wideRef = useRef(wide);
  wideRef.current = wide;
  const onPreview = useCallback((sessionId: string | null, reveal: boolean) => {
    setPreviewSession(sessionId);
    // The host picked a photo: bring its session into view in the list (side-by-side layout only,
    // where the list scrolls on its own and the photo stays put)
    if (!reveal || !sessionId || !wideRef.current) return;
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-session-row="${CSS.escape(sessionId)}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }, []);
  useEffect(() => {
    loadConfig();
    loadSessions();
    refreshAll();
    const interval = setInterval(refreshAll, 3000);
    return () => clearInterval(interval);
  }, []);

  const refreshAll = async () => {
    try {
      const [evts, activeEvt, cap, cardStats, faceStats, sel] = await Promise.all([
        fetch("/api/events").then((r) => r.json()),
        fetch("/api/events/active").then((r) => r.ok ? r.json() : null),
        fetch("/api/capture/status").then((r) => r.json()),
        fetch("/api/settings/ai-cards").then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch("/api/settings/suggestions").then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch("/api/settings/select-screen").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      setEvents(evts);
      setActiveEvent(activeEvt);
      setCapture(cap);
      setCards(cardStats);
      setFaces(faceStats);
      if (sel) setSelectScreen(sel.selectScreen);
      loadSessions();
    } catch {}
  };

  const handleCreateEvent = async () => {
    if (!newEventName.trim()) return;
    await fetch("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newEventName.trim() }),
    });
    setNewEventName("");
    setShowNewEvent(false);
    await refreshAll();
    loadConfig();
  };

  const handleSwitchEvent = async (eventId: string) => {
    await fetch(`/api/events/${eventId}/activate`, { method: "POST" });
    await refreshAll();
    loadConfig();
  };

  const handleSwitchMode = async (mode: "sony" | "nikon" | "watch") => {
    setSwitching(true);
    try {
      const res = await fetch("/api/capture/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      setCapture(await res.json());
    } catch {}
    setSwitching(false);
  };

  const updateCards = async (body: { enabled?: boolean; text?: string; theme?: "halloween" | "wizard" }) => {
    try {
      const res = await fetch("/api/settings/ai-cards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) setCards(await res.json());
    } catch {}
  };

  const updateSelectScreen = async (v: "new" | "classic") => {
    try {
      const res = await fetch("/api/settings/select-screen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectScreen: v }),
      });
      if (res.ok) setSelectScreen((await res.json()).selectScreen);
    } catch {}
  };

  const updateFaces = async (enabled: boolean) => {
    try {
      const res = await fetch("/api/settings/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (res.ok) setFaces(await res.json());
    } catch {}
  };

  const activeSession = sessions.find((s) => s.status === "active");

  const formatTime = (dateStr: string) => {
    const d = new Date(dateStr + "Z");
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  };

  const photoPanel = (
    <div style={wide ? styles.photosWide : styles.photosNarrow}>
      <PanelBoundary>
        <HostPhotos onPreview={onPreview} />
      </PanelBoundary>
    </div>
  );

  return (
    <div style={wide ? styles.shellWide : styles.shellNarrow}>
    {!wide && photoPanel}
    <div style={wide ? { ...styles.container, ...styles.containerWide } : { ...styles.container, ...styles.containerNarrow }}>
      <div style={styles.header}>
        <span style={styles.brand}>StudioRelay</span>
        <span style={styles.label}>Host</span>
      </div>

      {/* Event Management */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Event</p>

        {activeEvent ? (
          <div style={styles.eventCard}>
            <div style={styles.eventCardMain}>
              <span style={styles.eventName}>{activeEvent.name}</span>
              <span style={styles.eventMeta}>
                {activeEvent.sessionCount} sessions
              </span>
            </div>
            <span style={styles.liveBadge}>Active</span>
          </div>
        ) : (
          <p style={styles.noActive}>No event — create one to start</p>
        )}

        {/* Event list / switcher */}
        {events.length > 1 && (
          <div style={styles.eventList}>
            {events
              .filter((e) => e.id !== activeEvent?.id)
              .map((e) => (
                <div key={e.id} style={styles.eventListItem}>
                  <div>
                    <span style={styles.eventListName}>{e.name}</span>
                    <span style={styles.eventListMeta}>
                      {e.sessionCount} sessions
                    </span>
                  </div>
                  <button
                    onClick={() => handleSwitchEvent(e.id)}
                    style={styles.switchBtn}
                  >
                    Switch
                  </button>
                </div>
              ))}
          </div>
        )}

        {showNewEvent ? (
          <div style={styles.newEventForm}>
            <input
              type="text"
              placeholder="Event name (e.g., Smith Wedding)"
              value={newEventName}
              onChange={(e) => setNewEventName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleCreateEvent()}
              style={styles.input}
              autoFocus
            />
            <div style={styles.formActions}>
              <button onClick={() => setShowNewEvent(false)} style={styles.cancelBtn}>
                Cancel
              </button>
              <button onClick={handleCreateEvent} style={styles.confirmBtn}>
                Create
              </button>
            </div>
          </div>
        ) : (
          <button onClick={() => setShowNewEvent(true)} style={styles.newEventBtn}>
            + New Event
          </button>
        )}
      </div>

      {/* Network: the address to open on an iPad */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Network</p>
        <NetworkPanel />
      </div>

      {/* Delivery Mode */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Delivery</p>
        <div style={styles.modeSelector}>
          <button
            onClick={() => {
              const { setDeliveryMode } = useStore.getState();
              setDeliveryMode("online");
            }}
            style={{
              ...styles.modeBtn,
              ...(useStore.getState().deliveryMode === "online" ? styles.modeBtnActive : {}),
            }}
          >
            <span style={styles.modeBtnTitle}>Online</span>
            <span style={styles.modeBtnDesc}>Email + MMS</span>
          </button>
          <button
            onClick={() => {
              const { setDeliveryMode } = useStore.getState();
              setDeliveryMode("local");
            }}
            style={{
              ...styles.modeBtn,
              ...(useStore.getState().deliveryMode === "local" ? styles.modeBtnActive : {}),
            }}
          >
            <span style={styles.modeBtnTitle}>Local</span>
            <span style={styles.modeBtnDesc}>QR code download</span>
          </button>
        </div>
      </div>

      {/* Selection screen */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Selection screen</p>
        <div style={styles.modeSelector}>
          <button
            onClick={() => updateSelectScreen("new")}
            style={{ ...styles.modeBtn, ...(selectScreen === "new" ? styles.modeBtnActive : {}) }}
          >
            <span style={styles.modeBtnTitle}>New</span>
            <span style={styles.modeBtnDesc}>Grid of whole photos · swipe to view large</span>
          </button>
          <button
            onClick={() => updateSelectScreen("classic")}
            style={{ ...styles.modeBtn, ...(selectScreen === "classic" ? styles.modeBtnActive : {}) }}
          >
            <span style={styles.modeBtnTitle}>Classic</span>
            <span style={styles.modeBtnDesc}>Big photo with arrows and filmstrip</span>
          </button>
        </div>
        <p style={styles.importHint}>Guests pick it up on their next session. Switch back here at any time if the new screen misbehaves on the iPads.</p>
      </div>

      {/* AI Halloween cards */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>AI cards</p>
        {cards ? (
          <>
            <div style={styles.modeSelector}>
              <button
                onClick={() => updateCards({ enabled: false })}
                style={{ ...styles.modeBtn, ...(!cards.enabled ? styles.modeBtnActive : {}) }}
              >
                <span style={styles.modeBtnTitle}>Off</span>
                <span style={styles.modeBtnDesc}>Kiosk as usual</span>
              </button>
              <button
                onClick={() => updateCards({ enabled: true })}
                disabled={!cards.configured}
                style={{ ...styles.modeBtn, ...(cards.enabled ? styles.modeBtnActive : {}), opacity: cards.configured ? 1 : 0.4 }}
              >
                <span style={styles.modeBtnTitle}>On</span>
                <span style={styles.modeBtnDesc}>Guests can tap for a card</span>
              </button>
            </div>
            <input
              type="text"
              value={cardText ?? cards.text}
              onChange={(e) => setCardText(e.target.value)}
              onBlur={() => {
                if (cardText !== null && cardText.trim() && cardText.trim() !== cards.text) updateCards({ text: cardText });
                setCardText(null);
              }}
              placeholder="Text on the card banner"
              style={styles.input}
            />
            <div style={{ ...styles.modeSelector, marginTop: 8 }}>
              <button
                onClick={() => updateCards({ theme: "halloween" })}
                style={{ ...styles.modeBtn, ...(cards.theme !== "wizard" ? styles.modeBtnActive : {}) }}
              >
                <span style={styles.modeBtnTitle}>Halloween</span>
                <span style={styles.modeBtnDesc}>Clubhouse lawn, mixed costumes</span>
              </button>
              <button
                onClick={() => updateCards({ theme: "wizard" })}
                style={{ ...styles.modeBtn, ...(cards.theme === "wizard" ? styles.modeBtnActive : {}) }}
              >
                <span style={styles.modeBtnTitle}>Wizard school</span>
                <span style={styles.modeBtnDesc}>Castle great hall, robes and house scarves; keeps costumes they wear</span>
              </button>
            </div>
            <div style={styles.statusRow}>
              <span style={styles.statusLabel}>Status</span>
              <span style={{ color: cards.enabled ? (cards.available ? "#2dd4a8" : "#F06060") : "#555", fontSize: 13 }}>
                {!cards.configured
                  ? "Not set up (missing GEMINI_API_KEY or crest)"
                  : !cards.enabled
                    ? "Off"
                    : cards.pausedUntil
                      ? `Paused after repeated failures until ${new Date(cards.pausedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
                      : cards.today >= cards.dailyCap
                        ? "Daily limit reached"
                        : "On"}
              </span>
            </div>
            <div style={styles.statusRow}>
              <span style={styles.statusLabel}>Today</span>
              <span style={{ color: "#888", fontSize: 13 }}>
                {cards.today} drawn · {cards.failed} failed · {cards.queued} in queue{cards.owed ? ` · ${cards.owed} to send later` : ""}
              </span>
            </div>
            {cards.lastError && (
              <p style={{ ...styles.importHint, color: "#a05050", marginTop: 4 }}>Last error: {cards.lastError}</p>
            )}
          </>
        ) : (
          <p style={styles.noActive}>Loading…</p>
        )}
      </div>

      {/* "Want these too?" face suggestions */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Want these too?</p>
        {faces ? (
          <>
            <div style={styles.modeSelector}>
              <button
                onClick={() => updateFaces(false)}
                style={{ ...styles.modeBtn, ...(!faces.enabled ? styles.modeBtnActive : {}) }}
              >
                <span style={styles.modeBtnTitle}>Off</span>
                <span style={styles.modeBtnDesc}>No suggestions</span>
              </button>
              <button
                onClick={() => updateFaces(true)}
                disabled={!faces.configured}
                style={{ ...styles.modeBtn, ...(faces.enabled ? styles.modeBtnActive : {}), opacity: faces.configured ? 1 : 0.4 }}
              >
                <span style={styles.modeBtnTitle}>On</span>
                <span style={styles.modeBtnDesc}>Offer photos of the same people from other sessions</span>
              </button>
            </div>
            <div style={styles.statusRow}>
              <span style={styles.statusLabel}>Face service</span>
              <span style={{ color: !faces.configured ? "#F06060" : faces.serviceUp ? "#2dd4a8" : "#F06060", fontSize: 13 }}>
                {!faces.configured ? "Not set up" : faces.serviceUp ? "Running" : "Down — suggestions paused"}
              </span>
            </div>
            <div style={styles.statusRow}>
              <span style={styles.statusLabel}>This event</span>
              <span style={{ color: "#888", fontSize: 13 }}>
                {faces.faces} faces indexed · {faces.pending} photos waiting
              </span>
            </div>
            {faces.lastError && (
              <p style={{ ...styles.importHint, color: "#a05050", marginTop: 4 }}>Last error: {faces.lastError}</p>
            )}
          </>
        ) : (
          <p style={styles.noActive}>Loading…</p>
        )}
      </div>

      {/* Delivery queue */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Sending</p>
        <DeliveryPanel />
      </div>

      {/* End of day: this event's photos into the online gallery */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Gallery</p>
        <GalleryPanel />
      </div>

      {/* Capture Mode */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Capture</p>
        <div style={styles.modeSelector}>
          <button
            onClick={() => handleSwitchMode("sony")}
            disabled={switching}
            style={{
              ...styles.modeBtn,
              ...(capture?.mode === "sony" ? styles.modeBtnActive : {}),
            }}
          >
            <span style={styles.modeBtnTitle}>Sony</span>
            <span style={styles.modeBtnDesc}>SDK tether</span>
          </button>
          <button
            onClick={() => handleSwitchMode("nikon")}
            disabled={switching}
            style={{
              ...styles.modeBtn,
              ...(capture?.mode === "nikon" ? styles.modeBtnActive : {}),
            }}
          >
            <span style={styles.modeBtnTitle}>Nikon</span>
            <span style={styles.modeBtnDesc}>gphoto2 tether</span>
          </button>
          <button
            onClick={() => handleSwitchMode("watch")}
            disabled={switching}
            style={{
              ...styles.modeBtn,
              ...(capture?.mode === "watch" ? styles.modeBtnActive : {}),
            }}
          >
            <span style={styles.modeBtnTitle}>Watch</span>
            <span style={styles.modeBtnDesc}>Folder monitor</span>
          </button>
        </div>
        {capture && (
          <div style={styles.statusRow}>
            <span style={styles.statusLabel}>Status</span>
            <span style={{ color: capture.active ? "#2dd4a8" : "#F06060", fontSize: 13 }}>
              {capture.active ? "Active" : "Stopped"}
              {capture.cameraName && ` — ${capture.cameraName}`}
            </span>
          </div>
        )}
      </div>

      {/* Session Controls */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Sessions</p>
        {activeSession && (
          <div style={{
            ...styles.activeSessionCard,
            borderLeftColor: activeSession.color,
          }}>
            <div style={{ ...styles.activeDot, background: activeSession.color }} />
            <span>Session {activeSession.sessionNumber}</span>
            <span style={styles.sessionMeta}>
              {activeSession.photoCount} photos
            </span>
          </div>
        )}
        <motion.button
          onClick={() => createSession()}
          style={styles.newSessionBtn}
          whileTap={{ scale: 0.97 }}
          disabled={!activeEvent}
        >
          + New Session
        </motion.button>

        {/* Session list */}
        <div style={styles.sessionList}>
          {sessions.map((s) => (
            <div
              key={s.id}
              data-session-row={s.id}
              style={{
                ...styles.sessionItem,
                borderLeftColor: s.color,
                ...(s.id === previewSession ? styles.sessionItemPreview : {}),
              }}
            >
              <span style={{ ...styles.sessionNum, color: s.color }}>
                {String(s.sessionNumber).padStart(2, "0")}
              </span>
              <span style={styles.sessionTime}>{formatTime(s.createdAt)}</span>
              <span style={styles.sessionPhotos}>{s.photoCount} photos</span>
              {s.id === previewSession && <span style={styles.sessionViewing}>On screen</span>}
              {s.status === "active" ? (
                <span style={styles.sessionLive}>Live</span>
              ) : (
                <button
                  onClick={async () => {
                    await fetch(`/api/sessions/${s.id}/reactivate`, { method: "POST" });
                    loadSessions();
                  }}
                  style={styles.reactivateBtn}
                >
                  Reactivate
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Find my photos */}
      <div style={styles.section}>
        <p style={styles.sectionLabel}>Find my photos</p>
        <p style={styles.importHint}>
          Guests who tapped &quot;Can&apos;t find your photos?&quot; on the kiosk. Pick out each guest&apos;s
          photos here and they are sent like any other.
        </p>
        <GuestMatcher />
      </div>
    </div>
    {wide && photoPanel}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  shellWide: { display: "flex", height: "100%", background: "#0a0a0a" },
  shellNarrow: { height: "100%", overflow: "auto", background: "#0a0a0a" },
  containerWide: { flex: "0 0 480px", width: 480, maxWidth: 480, margin: 0, padding: "24px 24px 60px" },
  containerNarrow: { height: "auto", overflow: "visible" },
  photosWide: { flex: 1, minWidth: 0, height: "100%", borderLeft: "1px solid #161616" },
  photosNarrow: { height: "62vh", minHeight: 340, borderBottom: "1px solid #161616" },
  container: {
    height: "100%",
    overflow: "auto",
    background: "#0a0a0a",
    color: "#f0f0f0",
    fontFamily: "Inter, -apple-system, system-ui, sans-serif",
    padding: "24px 32px 60px",
    maxWidth: 600,
    margin: "0 auto",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 36,
  },
  brand: { fontSize: 13, fontWeight: 300, letterSpacing: "0.2em", textTransform: "uppercase" as const, color: "#4a4a4a" },
  label: { fontSize: 11, fontWeight: 400, letterSpacing: "0.1em", textTransform: "uppercase" as const, color: "#F3B562", padding: "4px 10px", border: "1px solid rgba(243, 181, 98, 0.3)" },
  section: { marginBottom: 32 },
  sectionLabel: { fontSize: 11, fontWeight: 300, letterSpacing: "0.15em", textTransform: "uppercase" as const, color: "#444", marginBottom: 12 },
  // Event
  eventCard: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "16px 20px", background: "#111", border: "1px solid #1e1e1e", marginBottom: 8 },
  eventCardMain: { display: "flex", flexDirection: "column" as const, gap: 2 },
  eventName: { fontSize: 16, fontWeight: 500, color: "#f0f0f0" },
  eventMeta: { fontSize: 12, color: "#555", fontWeight: 300 },
  liveBadge: { fontSize: 10, fontWeight: 400, letterSpacing: "0.08em", textTransform: "uppercase" as const, color: "#2dd4a8", padding: "3px 8px", border: "1px solid rgba(45, 212, 168, 0.3)" },
  noActive: { fontSize: 14, color: "#333", fontWeight: 300 },
  eventList: { display: "flex", flexDirection: "column" as const, gap: 4, marginBottom: 12 },
  eventListItem: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", background: "#0e0e0e", border: "1px solid #1a1a1a" },
  eventListName: { fontSize: 14, fontWeight: 400, color: "#aaa", display: "block" },
  eventListMeta: { fontSize: 11, color: "#444", fontWeight: 300 },
  switchBtn: { fontSize: 11, fontWeight: 400, letterSpacing: "0.08em", textTransform: "uppercase" as const, color: "#888", background: "transparent", border: "1px solid #333", padding: "6px 14px", fontFamily: "inherit", cursor: "pointer" },
  newEventBtn: { width: "100%", padding: "14px", fontSize: 13, fontWeight: 400, letterSpacing: "0.1em", textTransform: "uppercase" as const, color: "#fff", background: "#4353FF", border: "none", fontFamily: "inherit", cursor: "pointer", marginTop: 8 },
  newEventForm: { marginTop: 8 },
  input: { width: "100%", padding: "14px 16px", background: "#111", border: "1px solid #222", color: "#f0f0f0", fontSize: 16, fontFamily: "inherit", fontWeight: 300, outline: "none", marginBottom: 10 },
  formActions: { display: "flex", gap: 8, justifyContent: "flex-end" },
  cancelBtn: { padding: "10px 20px", fontSize: 12, color: "#555", background: "transparent", border: "1px solid #222", fontFamily: "inherit", cursor: "pointer", letterSpacing: "0.06em" },
  confirmBtn: { padding: "10px 20px", fontSize: 12, color: "#fff", background: "#4353FF", border: "none", fontFamily: "inherit", cursor: "pointer", letterSpacing: "0.06em" },
  // Capture
  modeSelector: { display: "flex", gap: 4, marginBottom: 12 },
  modeBtn: { flex: 1, padding: "12px 16px", background: "#111", border: "1px solid #1e1e1e", cursor: "pointer", fontFamily: "inherit", textAlign: "left" as const, transition: "all 0.2s" },
  modeBtnActive: { borderColor: "#F3B562", background: "#1a1608" },
  modeBtnTitle: { display: "block", fontSize: 14, fontWeight: 400, color: "#e0e0e0", marginBottom: 2 },
  modeBtnDesc: { display: "block", fontSize: 11, color: "#555", fontWeight: 300 },
  statusRow: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0" },
  statusLabel: { fontSize: 12, color: "#555", fontWeight: 300 },
  // Sessions
  activeSessionCard: { display: "flex", alignItems: "center", gap: 10, padding: "12px 16px", background: "#111", borderLeft: "3px solid transparent", marginBottom: 8 },
  activeDot: { width: 8, height: 8, borderRadius: "50%", flexShrink: 0 },
  sessionMeta: { marginLeft: "auto", fontSize: 12, color: "#555", fontWeight: 300 },
  newSessionBtn: { width: "100%", padding: "14px", fontSize: 13, fontWeight: 400, letterSpacing: "0.1em", textTransform: "uppercase" as const, color: "#fff", background: "#5C4B51", border: "none", fontFamily: "inherit", cursor: "pointer", marginBottom: 12 },
  sessionList: { display: "flex", flexDirection: "column" as const, gap: 3 },
  sessionItemPreview: { background: "#1f1a10", boxShadow: "inset 0 0 0 1px rgba(243, 181, 98, 0.75)" },
  sessionViewing: { fontSize: 10, color: "#F3B562", letterSpacing: "0.08em", textTransform: "uppercase" as const, whiteSpace: "nowrap" as const },
  sessionItem: { display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", background: "#0e0e0e", borderLeft: "3px solid transparent", fontSize: 13 },
  sessionNum: { fontWeight: 600, fontFamily: "monospace", width: 28 },
  sessionTime: { fontSize: 12, color: "#555", fontWeight: 300 },
  sessionPhotos: { marginLeft: "auto", fontSize: 12, color: "#444", fontWeight: 300 },
  sessionLive: { fontSize: 10, color: "#2dd4a8", letterSpacing: "0.06em", textTransform: "uppercase" as const },
  // Find my photos
  importHint: { fontSize: 13, color: "#555", fontWeight: 300, lineHeight: 1.5, marginBottom: 12 },
  reactivateBtn: { fontSize: 10, color: "#888", letterSpacing: "0.06em", textTransform: "uppercase" as const, background: "none", border: "1px solid #333", padding: "3px 8px", fontFamily: "inherit", cursor: "pointer" },
};
