// The address iPads should use for the kiosk.
//
// At an event the Mac usually sits on two networks: a wired LAN with the iPads (no internet)
// and the venue's Wi‑Fi for the internet. The iPads need the wired address, so we prefer the
// interface that does NOT carry the default (internet) route. LAN_IP in .env pins it outright.
import os from "os";
import { execFile, execFileSync } from "child_process";

let defaultIface: string | null | undefined; // undefined = not looked up yet
let lastLookup = 0;

function internetInterface(): string | null {
  const now = Date.now();
  if (defaultIface !== undefined && now - lastLookup < 30_000) return defaultIface;
  lastLookup = now;
  try {
    const out = execFileSync("route", ["-n", "get", "default"], { encoding: "utf8", timeout: 2000 });
    const m = out.match(/interface:\s*(\S+)/);
    defaultIface = m ? m[1] : null;
  } catch {
    defaultIface = null;
  }
  return defaultIface;
}

export function lanAddresses(): { iface: string; address: string; internet: boolean }[] {
  const inet = internetInterface();
  const out: { iface: string; address: string; internet: boolean }[] = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    // en* only: VPN tunnels (utun), bridges, AirDrop (awdl/llw) and the like are never where iPads are
    if (!/^en\d+$/.test(iface)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      if (a.address.startsWith("100.")) continue; // carrier-grade NAT range used by Tailscale-style VPNs
      out.push({ iface, address: a.address, internet: iface === inet });
    }
  }
  return out;
}

// The address the kiosk picks by itself: the network without the internet route is where the
// iPads are; otherwise anything. null = this Mac is on no network.
function pickAddress(all: { address: string; internet: boolean }[]): string | null {
  const real = all.filter((a) => !a.address.startsWith("169.254.")); // self-assigned = no network there
  const pool = real.length ? real : all;
  const local = pool.find((a) => !a.internet);
  return (local ?? pool[0])?.address ?? null;
}

export function getLanIp(): string {
  if (process.env.LAN_IP) return process.env.LAN_IP;
  return pickAddress(lanAddresses()) ?? "localhost";
}

// "Wi-Fi", "USB 10/100/1000 LAN" … for en0, en9 …, as System Settings names them.
// Asked of macOS at most every 20 seconds, without holding up the server; no names is fine.
let portNames: Promise<Record<string, string>> | null = null;
let portNamesAt = 0;

function hardwarePortNames(): Promise<Record<string, string>> {
  const now = Date.now();
  if (!portNames || now - portNamesAt > 20_000) {
    portNamesAt = now;
    portNames = new Promise((resolve) => {
      try {
        execFile("networksetup", ["-listallhardwareports"], { encoding: "utf8", timeout: 3000 }, (err, out) => {
          const names: Record<string, string> = {};
          if (!err && out) {
            const re = /Hardware Port:\s*(.+)\r?\nDevice:\s*(\S+)/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(out))) names[m[2]] = m[1].trim();
          }
          resolve(names);
        });
      } catch {
        resolve({});
      }
    });
  }
  return portNames;
}

// Does this Mac hold that address right now, on any interface at all?
function holdsAddress(address: string): boolean {
  for (const addrs of Object.values(os.networkInterfaces())) {
    if ((addrs ?? []).some((a) => a.address === address)) return true;
  }
  return false;
}

export interface NetworkAddress {
  iface: string;
  name: string; // "Wi-Fi"; the interface name when macOS gives none
  address: string;
  internet: boolean; // this Mac's internet goes out through this network
  selfAssigned: boolean; // 169.254.x.x: the network handed out no address
}

export interface NetworkStatus {
  port: number;
  localUrl: string; // on this Mac
  ipadAddress: string | null; // what QR codes and download links are built with; null = no network
  ipadUrl: string | null;
  hostUrl: string | null;
  pinned: string | null; // LAN_IP from .env
  pinnedMissing: boolean; // pinned, but this Mac holds no such address now
  suggested: string | null; // what the kiosk would pick by itself
  listening: string; // HOST
  reachableFromIpads: boolean; // false when the server only answers on this Mac
  addresses: NetworkAddress[];
}

// Everything the Host page shows under "Network".
export async function networkStatus(port: number, host: string): Promise<NetworkStatus> {
  const names = await hardwarePortNames();
  const all = lanAddresses();
  const pinned = process.env.LAN_IP || null;
  const suggested = pickAddress(all);
  const address = pinned ?? suggested;
  const everywhere = host === "0.0.0.0" || host === "::";
  return {
    port,
    localUrl: `http://localhost:${port}`,
    ipadAddress: address,
    ipadUrl: address ? `http://${address}:${port}` : null,
    hostUrl: address ? `http://${address}:${port}/host` : null,
    pinned,
    pinnedMissing: !!pinned && !holdsAddress(pinned),
    suggested,
    listening: host,
    reachableFromIpads: everywhere || (!!address && host === address),
    addresses: all.map((a) => ({
      ...a,
      name: names[a.iface] ?? a.iface,
      selfAssigned: a.address.startsWith("169.254."),
    })),
  };
}
