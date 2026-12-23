import { cn } from "@/lib/utils"

/**
 * A status told by shape as well as hue (T-1514): ok, warn, danger and note all land near the same grey in
 * greyscale / e-ink, so each has its own shape. Danger a filled diamond, warn a filled triangle, ok a filled dot,
 * note a hollow ring. Decorative: pair it with words, or pass `label` for screen readers.
 */
export type StatusTone = "ok" | "warn" | "danger" | "note"

export const STATUS_SHAPE: Record<StatusTone, string> = {
  danger: "w-1.5 h-1.5 rotate-45 bg-danger",
  warn: "w-2 h-[7px] bg-warn [clip-path:polygon(50%_0,100%_100%,0_100%)]",
  ok: "w-1.5 h-1.5 rounded-full bg-ok",
  note: "w-2 h-2 rounded-full border-[1.5px] border-note",
}

export function StatusMark({ tone, label, title, className = "" }: { tone: StatusTone; label?: string; title?: string; className?: string }) {
  return (
    <>
      <span aria-hidden="true" data-tone={tone} title={title} className={cn("inline-block shrink-0 align-middle", STATUS_SHAPE[tone], className)} />
      {label && <span className="sr-only">{label}</span>}
    </>
  )
}
