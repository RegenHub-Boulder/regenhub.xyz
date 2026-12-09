import encodeQR from "qr";

/**
 * A QR code as plain SVG, drawn on the server from the `qr` library's module grid (no script, no inner HTML). Ink on
 * paper with the four-module quiet zone scanners need.
 */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const grid = encodeQR(value, "raw", { ecc: "medium" });
  const n = grid.length;
  let d = "";
  grid.forEach((row, y) => row.forEach((on, x) => { if (on) d += `M${x} ${y}h1v1h-1z`; }));
  return (
    <svg viewBox={`-4 -4 ${n + 8} ${n + 8}`} role="img" aria-label={label} className={className} shapeRendering="crispEdges">
      <rect x={-4} y={-4} width={n + 8} height={n + 8} className="fill-paper" />
      <path d={d} className="fill-ink" />
    </svg>
  );
}
