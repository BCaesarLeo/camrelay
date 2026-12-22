import type { FastifyInstance } from "fastify";
import QRCode from "qrcode";
import { config } from "../config.js";
import { networkStatus } from "../lanIp.js";
import { isOnline } from "../delivery/index.js";

// Where the kiosk can be reached, for the Host page: the address on this Mac and the one to
// open on an iPad. The iPad address is the same one download links and QR codes are built with.

// One QR picture per address; an event sees one or two addresses, so this never grows
const qrByUrl = new Map<string, string>();

async function qrFor(url: string): Promise<string | null> {
  const known = qrByUrl.get(url);
  if (known) return known;
  try {
    const picture = await QRCode.toDataURL(url, {
      width: 320,
      margin: 2,
      color: { dark: "#000000", light: "#ffffff" },
    });
    qrByUrl.set(url, picture);
    return picture;
  } catch {
    return null;
  }
}

export async function networkRoutes(app: FastifyInstance) {
  app.get("/api/network", async () => {
    const net = await networkStatus(config.port, config.host);
    return {
      ...net,
      online: isOnline(),
      ipadQr: net.ipadUrl ? await qrFor(net.ipadUrl) : null,
    };
  });
}
