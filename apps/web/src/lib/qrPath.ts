import encodeQR from "qr";

/**
 * The dark modules of a QR code for `text` as one SVG path (one unit per module), plus the side length. The one place
 * the site encodes a QR (the hub wall, a member's referral link): drawn on the server, so no image service sees the
 * link. Medium error correction.
 */
export function qrPath(text: string): { size: number; d: string } {
  const grid = encodeQR(text, "raw", { ecc: "medium" });
  let d = "";
  grid.forEach((row, y) => row.forEach((on, x) => { if (on) d += `M${x} ${y}h1v1h-1z`; }));
  return { size: grid.length, d };
}
