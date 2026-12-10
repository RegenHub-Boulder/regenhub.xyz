import qrcode from "qrcode-generator";

/** The dark modules of a QR code for `text` as one SVG path (one unit per module), plus the side length. */
export function qrPath(text: string): { size: number; d: string } {
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
  }
  return { size: n, d };
}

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
