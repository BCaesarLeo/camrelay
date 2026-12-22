import { useEffect, useState } from "react";

// Where this kiosk can be reached: the address on this Mac, and the one to open on an iPad.
// The iPad address is the one the kiosk itself builds QR codes and download links with, so
// what staff read here is what guests' devices are sent to.

interface NetworkAddress {
  iface: string;
  name: string;
  address: string;
  internet: boolean;
  selfAssigned: boolean;
}

interface NetworkStatus {
  port: number;
  localUrl: string;
  ipadAddress: string | null;
  ipadUrl: string | null;
  hostUrl: string | null;
  pinned: string | null;
  pinnedMissing: boolean;
  suggested: string | null;
  listening: string;
  reachableFromIpads: boolean;
  addresses: NetworkAddress[];
  online: boolean;
  ipadQr: string | null;
}

const portLabel = (a: NetworkAddress) => (a.name === a.iface ? a.iface : `${a.name} (${a.iface})`);

export function NetworkPanel() {
  const [net, setNet] = useState<NetworkStatus | null>(null);
  // "old" = this page is newer than the running kiosk, which has no network details to give yet
  const [problem, setProblem] = useState<"old" | "down" | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let stopped = false;
    const refresh = async () => {
      try {
        const res = await fetch("/api/network");
        const body = res.ok ? await res.json() : null;
        if (stopped) return;
        if (body && typeof body.localUrl === "string") {
          setNet(body);
          setProblem(null);
        } else {
          setProblem("old");
        }
      } catch {
        if (!stopped) setProblem("down");
      }
    };
    refresh();
    const interval = setInterval(refresh, 5000);
    return () => {
      stopped = true;
      clearInterval(interval);
    };
  }, []);

  if (!net) {
    return (
      <p style={s.quiet}>
        {problem === "old"
          ? "Shown after the kiosk's next restart."
          : problem === "down"
            ? "The kiosk is not answering."
            : "Loading…"}
      </p>
    );
  }

  const ipad = net.addresses.find((a) => a.address === net.ipadAddress) ?? null;
  const others = net.addresses.filter((a) => a.address !== net.ipadAddress);

  const warnings: string[] = [];
  if (!net.ipadAddress) {
    warnings.push("This Mac is not on a network. Plug in the network cable or join the Wi-Fi the iPads are on.");
  }
  if (net.pinnedMissing) {
    warnings.push(
      `The kiosk is set to give out ${net.pinned} (LAN_IP in .env), but this Mac does not have that address right now, ` +
        `so iPads cannot open the kiosk and download QR codes will not work. ` +
        (net.suggested ? `This Mac is at ${net.suggested}. ` : "") +
        `Join the network that address belongs to, or change LAN_IP and restart the kiosk.`
    );
  }
  if (net.ipadAddress && !net.reachableFromIpads) {
    warnings.push(
      `The kiosk only answers on this Mac (HOST is ${net.listening}). iPads cannot connect until HOST is 0.0.0.0 and the kiosk is restarted.`
    );
  }
  if (ipad?.selfAssigned) {
    warnings.push("That address is self-assigned: the network gave this Mac no address. Check the cable or the router.");
  }

  const usable = !!net.ipadUrl && !net.pinnedMissing && net.reachableFromIpads;

  const copy = async () => {
    if (!net.ipadUrl) return;
    try {
      await navigator.clipboard.writeText(net.ipadUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <>
      <div style={{ ...s.card, ...(usable ? {} : s.cardTrouble) }}>
        <div style={s.cardText}>
          <span style={s.cardLabel}>iPads connect to</span>
          <span style={{ ...s.address, ...(usable ? {} : s.addressTrouble) }}>{net.ipadUrl ?? "No address"}</span>
          <span style={s.cardMeta}>
            {ipad ? portLabel(ipad) : net.pinnedMissing ? "Not on this Mac right now" : net.ipadAddress ? "" : "No network"}
            {ipad?.internet ? " · internet" : ""}
          </span>
          {net.ipadUrl && typeof navigator !== "undefined" && navigator.clipboard && (
            <button onClick={copy} style={s.copyBtn}>
              {copied ? "Copied" : "Copy"}
            </button>
          )}
        </div>
        {usable && net.ipadQr && (
          <div style={s.qrBox}>
            <img src={net.ipadQr} alt="QR code of the iPad address" style={s.qr} />
            <span style={s.qrHint}>Scan with an iPad</span>
          </div>
        )}
      </div>

      {warnings.map((w) => (
        <p key={w} style={s.warning}>
          {w}
        </p>
      ))}

      <div style={s.row}>
        <span style={s.rowLabel}>On this Mac</span>
        <span style={s.rowValue}>{net.localUrl}</span>
      </div>
      {net.hostUrl && usable && (
        <div style={s.row}>
          <span style={s.rowLabel}>Host page elsewhere</span>
          <span style={s.rowValue}>{net.hostUrl}</span>
        </div>
      )}
      {others.map((a) => (
        <div key={a.iface + a.address} style={s.row}>
          <span style={s.rowLabel}>
            Also on {portLabel(a)}
            {a.internet ? " · internet" : ""}
          </span>
          <span style={s.rowValue}>
            http://{a.address}:{net.port}
          </span>
        </div>
      ))}
      <div style={s.row}>
        <span style={s.rowLabel}>iPad address chosen</span>
        <span style={s.rowNote}>{net.pinned ? "Fixed in .env (LAN_IP)" : "Automatically"}</span>
      </div>
      <div style={s.row}>
        <span style={s.rowLabel}>Internet</span>
        <span style={{ ...s.rowNote, color: net.online ? "#2dd4a8" : "#888" }}>{net.online ? "Online" : "Offline"}</span>
      </div>
    </>
  );
}

const s: Record<string, React.CSSProperties> = {
  quiet: { fontSize: 14, color: "#555", fontWeight: 300 },
  card: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, padding: "16px 20px", background: "#111", border: "1px solid #1e1e1e", marginBottom: 8 },
  cardTrouble: { borderColor: "rgba(240, 96, 96, 0.45)" },
  cardText: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 4, minWidth: 0 },
  cardLabel: { fontSize: 11, fontWeight: 300, letterSpacing: "0.1em", textTransform: "uppercase", color: "#777" },
  address: { fontSize: 16, fontWeight: 500, color: "#f0f0f0", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", userSelect: "all", wordBreak: "break-all" },
  addressTrouble: { color: "#F06060" },
  cardMeta: { fontSize: 12, color: "#777", fontWeight: 300, minHeight: 15 },
  copyBtn: { marginTop: 6, fontSize: 11, fontWeight: 400, letterSpacing: "0.08em", textTransform: "uppercase", color: "#aaa", background: "transparent", border: "1px solid #333", padding: "6px 14px", fontFamily: "inherit", cursor: "pointer" },
  qrBox: { display: "flex", flexDirection: "column", alignItems: "center", gap: 6, flexShrink: 0 },
  qr: { width: 100, height: 100, display: "block", background: "#fff" },
  qrHint: { fontSize: 10, color: "#777", letterSpacing: "0.06em", textTransform: "uppercase" },
  warning: { fontSize: 13, lineHeight: 1.5, color: "#F06060", fontWeight: 300, margin: "0 0 10px" },
  row: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, padding: "7px 0" },
  rowLabel: { fontSize: 12, color: "#777", fontWeight: 300 },
  rowValue: { fontSize: 13, color: "#ccc", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", userSelect: "all", textAlign: "right", wordBreak: "break-all" },
  rowNote: { fontSize: 13, color: "#888", textAlign: "right" },
};
