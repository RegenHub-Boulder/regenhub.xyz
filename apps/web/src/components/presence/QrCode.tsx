import { qrPath } from "@/lib/qrPath";

/**
 * A QR code as plain SVG, drawn on the server from lib/qrPath.ts's module path (no script, no inner HTML). Ink on
 * paper with the four-module quiet zone scanners need.
 */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const { size: n, d } = qrPath(value);
  return (
    <svg viewBox={`-4 -4 ${n + 8} ${n + 8}`} role="img" aria-label={label} className={className} shapeRendering="crispEdges">
      <rect x={-4} y={-4} width={n + 8} height={n + 8} className="fill-paper" />
      <path d={d} className="fill-ink" />
    </svg>
  );
}
