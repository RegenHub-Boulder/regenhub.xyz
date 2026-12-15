import { qrPath } from "@/lib/qrPath";

/** A QR code drawn here, on the server, as an SVG: no image service sees the link. Ink on the page's paper. */
export function ReferralQr({ value, label }: { value: string; label: string }) {
  const { size, d } = qrPath(value);
  const quiet = 4;
  return (
    <svg
      viewBox={`${-quiet} ${-quiet} ${size + quiet * 2} ${size + quiet * 2}`}
      className="h-36 w-36 bg-background text-foreground"
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
      data-testid="referral-qr"
    >
      <path d={d} fill="currentColor" />
    </svg>
  );
}
