"use client";

import { useEffect, useRef, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, Loader2, Save, Eye, Users, Send, RotateCcw, Square } from "lucide-react";
import { markdownToEmailHtml } from "@/lib/newsletterMarkdown";
import { LumaCsvImport } from "@/components/admin/LumaCsvImport";

interface Draft {
  id: number | null;
  issue_key: string | null;
  subject: string;
  markdown_body: string | null;
  status: string;
  audience?: string;
}
interface Progress {
  total: number;
  sent: number;
  failed: number;
  pending: number;
  sending?: number;
  unknown?: number;
  skipped?: number;
  done: boolean;
  queueKey?: string;
}
interface ReviewRow {
  id: number;
  email: string;
  name: string | null;
  status: "needs_review" | "unknown" | "sending";
  last_error: string | null;
  attempts: number;
  claimed_at: string | null;
  first_attempt_at: string | null;
  stale: boolean;
}

/** A stale `sending` row that was dispatched may still be in flight: skip only (082 refuses to retry it). */
function canRetry(row: ReviewRow): boolean {
  return !(row.status === "sending" && row.first_attempt_at != null);
}

/** Recipients Send still has to get to: not the ones held for review. */
const waiting = (p: Progress) => p.pending - (p.unknown ?? 0);

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) { try { data = JSON.parse(text); } catch { /* keep null */ } }
  if (!res.ok) throw Object.assign(new Error((data as { error?: string })?.error ?? `HTTP ${res.status}`), { data });
  return data as T;
}

export function NewsletterStudio({
  initialDraft,
  onMutate,
}: {
  initialDraft: Draft | null;
  /** Called after a change that the parent list should reflect (save / prepare /
   *  send). The new issue id is passed on the first save of a brand-new draft. */
  onMutate?: (savedId?: number) => void;
}) {
  const [subject, setSubject] = useState(initialDraft?.subject ?? "");
  const [markdown, setMarkdown] = useState(initialDraft?.markdown_body ?? "");
  const [issueId, setIssueId] = useState<number | null>(initialDraft?.id ?? null);
  const [status, setStatus] = useState(initialDraft?.status ?? "draft");
  const [issueKey] = useState(initialDraft?.issue_key ?? null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [reviewRows, setReviewRows] = useState<ReviewRow[]>([]);
  const [confirmRetryKey, setConfirmRetryKey] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [audience, setAudience] = useState<"public" | "members">(initialDraft?.audience === "members" ? "members" : "public");
  const [audienceCount, setAudienceCount] = useState<number | null>(null);
  const members = audience === "members";

  const [busy, setBusy] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const stopRef = useRef(false);

  const sent = status === "sent";

  // On open, load the current send progress for an existing issue so a
  // partially-sent / reopened issue shows its real state (and Resume/Retry work)
  // without first having to click Prepare.
  useEffect(() => {
    if (initialDraft?.id) void refreshStatus(initialDraft.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function saveDraft(): Promise<number | null> {
    setBusy("save"); setErr(null); setMsg(null);
    try {
      const d = await api<{ draft: Draft }>("/api/admin/newsletter/draft", { subject, markdown, issue_key: issueKey, audience });
      setIssueId(d.draft.id); setStatus(d.draft.status); setMsg("Draft saved.");
      onMutate?.(d.draft.id ?? undefined);
      if (d.draft.id) await refreshStatus(d.draft.id);
      return d.draft.id;
    } catch (e) { setErr(errMessage(e)); return null; }
    finally { setBusy(null); }
  }

  async function preview() {
    setBusy("preview"); setErr(null); setMsg(null);
    try {
      const r = await api<{ ok: boolean; sent_to: string }>("/api/admin/newsletter/preview", { subject, markdown, issue_key: issueKey, audience });
      setMsg(r.ok ? `Preview sent to ${r.sent_to}.` : "Preview failed to send (check email config).");
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(null); }
  }

  async function refreshStatus(id: number) {
    try {
      const res = await fetch(`/api/admin/newsletter/status?issue_id=${id}`);
      const d = await res.json();
      if (d.progress) setProgress(d.progress);
      if (Array.isArray(d.review_rows)) setReviewRows(d.review_rows);
      if (d.issue?.status) setStatus(d.issue.status);
      setAudienceCount(typeof d.audience_count === "number" ? d.audience_count : null);
    } catch { /* ignore */ }
  }

  async function recover(action: "skip" | "retry", sendIds?: number[]) {
    if (!issueId) return;
    const key = `${action}:${sendIds ? sendIds.join(",") : "all"}`;
    setBusy(key); setErr(null); setMsg(null); setConfirmRetryKey(null);
    try {
      const r = await api<{
        ok: boolean;
        recovered: number;
        /** Retry only: sends that started and may still go through, left as they were. */
        not_retried?: number;
        issue_status: string;
        progress: Progress;
        review_rows: ReviewRow[];
      }>("/api/admin/newsletter/recover", {
        issue_id: issueId,
        action,
        ...(sendIds ? { send_ids: sendIds } : {}),
      });
      setProgress(r.progress);
      setReviewRows(r.review_rows);
      if (r.issue_status) setStatus(r.issue_status);
      const left = r.not_retried ?? 0;
      const leftNote = left === 0 ? "" : `${left} ${left === 1 ? "send" : "sends"} not retried: already started and may still go through. Skip ${left === 1 ? "it" : "them"}, or click Send to hold ${left === 1 ? "it" : "them"} for review.`;
      if (r.recovered === 0) {
        setMsg(leftNote || "No rows needed recovery.");
      } else if (action === "skip") {
        setMsg(
          r.issue_status === "sent"
            ? `Skipped ${r.recovered} recipient${r.recovered === 1 ? "" : "s"}. Issue marked sent.`
            : `Skipped ${r.recovered} recipient${r.recovered === 1 ? "" : "s"}.`,
        );
      } else {
        setMsg(`Queued ${r.recovered} recipient${r.recovered === 1 ? "" : "s"} to retry. Click Send to deliver.${leftNote ? ` ${leftNote}` : ""}`);
      }
      onMutate?.();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(null); }
  }

  async function prepare() {
    // Always save first, so the queue is built for the audience (and text) on screen, not the one last saved.
    const id = await saveDraft();
    if (!id) return;
    setBusy("prepare"); setErr(null); setMsg(null);
    try {
      const r = await api<{ total: number }>("/api/admin/newsletter/prepare", { issue_id: id });
      setMsg(`Audience ready: ${r.total} recipient${r.total === 1 ? "" : "s"}.`);
      await refreshStatus(id);
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(null); }
  }

  async function runSend(retry = false) {
    let id = issueId;
    if (!id) { id = await saveDraft(); if (!id) return; }
    if (!progress?.total) { setErr("Prepare the audience first."); return; }
    if (!retry) {
      // Only the not-yet-sent recipients actually go out (the ledger skips sent ones).
      // Rows held for review (needs_review/unknown) wait for the recovery panel; Send doesn't mail them.
      const toSend = waiting(progress) + progress.failed;
      const ok = window.confirm(`Send "${subject}" to ${toSend} ${members ? "member" : "recipient"}${toSend === 1 ? "" : "s"}${members ? " (members only)" : ""}? This goes to real inboxes (already-sent are skipped).`);
      if (!ok) return;
    }
    setErr(null); setMsg(null); setSending(true); stopRef.current = false;
    try {
      let first = true;
      let before = waiting(progress) + (retry ? progress.failed : 0);
      // Loop one batch at a time until the ledger is drained (or stopped).
      // Each batch self-paces (rate-limit back-off lives server-side).
      while (!stopRef.current) {
        // The first call names the list shown beside Send: the server sends to that list only.
        const r = await api<{ processed: number; quotaReached?: boolean; progress: Progress }>(
          "/api/admin/newsletter/send",
          { issue_id: id, retry_failed: first && retry, expected_queue: progress.queueKey, expected_audience: audience },
        );
        first = false;
        setProgress(r.progress);
        if (r.quotaReached) {
          setErr(`⏸ Daily email quota reached — ${r.progress.sent}/${r.progress.total} delivered. Already-sent are saved; come back and click Send to resume once the quota resets or your sending limit is increased.`);
          break;
        }
        if (r.progress.done) { setStatus("sent"); setMsg("All recipients processed. 🎉"); break; }
        // A batch can settle people without mailing them (bounced addresses skipped, unclear sends held for review):
        // carry on while the number still waiting falls.
        const left = waiting(r.progress);
        if (r.processed === 0 && left >= before) { setMsg("Nothing left to send."); break; }
        before = left;
      }
      if (stopRef.current) setMsg("Paused. Click Send to resume — already-sent recipients are skipped.");
    } catch (e) {
      // A list that changed since it was shown comes back with the new numbers: show them, send nothing.
      const fresh = (e as { data?: { progress?: Progress } }).data?.progress;
      if (fresh) setProgress(fresh);
      setErr(errMessage(e));
    }
    finally { setSending(false); await refreshStatus(id); onMutate?.(); }
  }

  const pct = progress && progress.total > 0
    ? Math.round(((progress.sent + progress.failed) / progress.total) * 100)
    : 0;

  return (
    <div className="space-y-5">
      {/* Compose */}
      <Card className="glass-panel border border-sage/20">
        <CardContent className="p-5 space-y-3">
          <h3 className="text-sm font-semibold">Compose {issueKey ? <span className="text-muted font-normal">· {issueKey}</span> : null}{sent ? <span className="text-ok font-normal"> · sent</span> : null}{members ? <span className="ml-2 rounded bg-sage/20 px-1.5 py-px text-[11px] font-medium text-sage">Members</span> : null}</h3>
          <div>
            <label className="text-xs text-muted">Subject</label>
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              disabled={sent}
              className="w-full mt-1 px-3 py-2 rounded-md bg-ink/10 border border-rule text-sm"
              placeholder="RegenHub dispatch — …"
            />
          </div>
          <div>
            <label className="text-xs text-muted">Body (Markdown)</label>
            <textarea
              value={markdown}
              onChange={(e) => setMarkdown(e.target.value)}
              disabled={sent}
              rows={16}
              className="w-full mt-1 px-3 py-2 rounded-md bg-ink/10 border border-rule text-sm font-mono leading-relaxed"
              placeholder="## News from the cooperative&#10;&#10;Hi friends, …"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!!busy || sent} onClick={saveDraft} className="btn-glass text-xs gap-1 h-7">
              {busy === "save" ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />} Save draft
            </Button>
            <Button size="sm" disabled={!!busy} onClick={() => setShowPreview((v) => !v)} className="btn-glass text-xs gap-1 h-7">
              <Eye className="w-3 h-3" /> {showPreview ? "Hide" : "Show"} preview
            </Button>
            <Button size="sm" disabled={!!busy || !markdown} onClick={preview} className="btn-glass text-xs gap-1 h-7">
              {busy === "preview" ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />} Email preview to me
            </Button>
          </div>
          {showPreview && (
            <div className="mt-2 rounded-md border border-rule bg-sheet p-5 max-h-[520px] overflow-auto">
              <div
                style={{
                  color: "#27231d",
                  fontFamily: "'EB Garamond', Garamond, 'Iowan Old Style', Palatino, Georgia, serif",
                  lineHeight: 1.55,
                }}
                dangerouslySetInnerHTML={{ __html: markdownToEmailHtml(markdown) }}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {/* Audience */}
      <Card className="glass-panel border border-sage/20">
        <CardContent className="p-5 space-y-3">
          <div className="flex items-center gap-2"><Users className="w-4 h-4 text-sage" /><h3 className="text-sm font-semibold">Audience</h3></div>
          <div role="radiogroup" aria-label="Audience" className="inline-flex rounded-md border border-rule p-0.5 text-xs">
            {(["public", "members"] as const).map((a) => (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={audience === a}
                disabled={sent || !!busy}
                onClick={() => { setAudience(a); setAudienceCount(null); setProgress(null); setMsg("Audience changed. Save the draft, then Prepare audience."); }}
                className={`rounded px-3 py-1 ${audience === a ? "bg-sage/30 text-foreground" : "text-muted hover:text-foreground"}`}
              >
                {a === "public" ? "Everyone" : "Members only"}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted">
            {members
              ? "Recipients = members in standing (hub friends, desk members, or a paid plan of $30+ a month) − unsubscribes and bounced addresses. The email says “For RegenHub members”, and the issue stays off the public archive."
              : "Recipients = members + the interests list (incl. imported Luma contacts) − unsubscribes and bounced addresses. To add Luma people, export a CSV from Luma (the calendar’s People, or an event’s Guests) and import it: you see what it would add before anything is written."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!!busy || sent} onClick={prepare} className="btn-glass text-xs gap-1 h-7">
              {busy === "prepare" ? <Loader2 className="w-3 h-3 animate-spin" /> : <Users className="w-3 h-3" />} Prepare audience
            </Button>
          </div>
          {!members && <LumaCsvImport disabled={!!busy} />}
        </CardContent>
      </Card>

      {/* Send */}
      <Card className="glass-panel border border-sage/20">
        <CardContent className="p-5 space-y-3">
          <div className="flex items-center gap-2"><Send className="w-4 h-4 text-sage" /><h3 className="text-sm font-semibold">Send</h3></div>

          {progress && (
            <div className="space-y-1.5">
              <div className="h-2 w-full rounded-full bg-tint overflow-hidden">
                <div className="h-full bg-ok transition-all" style={{ width: `${pct}%` }} />
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted">
                <span className="text-ok">✓ {progress.sent} sent</span>
                <span>{progress.pending - (progress.unknown ?? 0)} pending</span>
                {!!progress.unknown && <span className="text-warn">{progress.unknown} needs review</span>}
                {progress.failed > 0 && <span className="text-danger">{progress.failed} failed</span>}
                <span>of {progress.total}</span>
                {!!progress.skipped && <span title="Unsubscribed, bounced, or no longer in this audience">{progress.skipped} left out</span>}
                {sending && <span className="text-sage">· sending…</span>}
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            {!sending ? (
              <Button size="sm" disabled={!!busy || sent || !progress?.total} onClick={() => runSend(false)} className="btn-glass text-xs gap-1 h-7">
                <Send className="w-3 h-3" /> {members ? "Send to members" : "Send to all"}
              </Button>
            ) : (
              <Button size="sm" onClick={() => { stopRef.current = true; }} className="btn-glass text-xs gap-1 h-7">
                <Square className="w-3 h-3" /> Pause
              </Button>
            )}
            <span className="self-center text-xs text-muted" data-testid="send-audience">
              {members ? "Members only" : "Everyone"} · {progress?.total ? progress.total : audienceCount ?? "?"} recipient{(progress?.total ? progress.total : audienceCount) === 1 ? "" : "s"}
            </span>
            {progress && progress.failed > 0 && !sending && (
              <Button size="sm" disabled={!!busy} onClick={() => runSend(true)} className="btn-glass text-xs gap-1 h-7">
                <RotateCcw className="w-3 h-3" /> Retry {progress.failed} failed
              </Button>
            )}
          </div>
          {sent && <p className="text-xs text-ok">This issue is marked sent. Compose a new draft for the next one.</p>}
        </CardContent>
      </Card>

      {/* Delivery recovery for needs_review / unknown / stale-sending rows (T-660) */}
      {reviewRows.length > 0 && !sending && (
        <Card className="glass-panel border border-warn/40" data-testid="newsletter-recovery-panel">
          <CardContent className="p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-warn" />
                <h3 className="text-sm font-semibold">Delivery needs review</h3>
                <Badge className="text-warn">
                  {reviewRows.length} {reviewRows.length === 1 ? "recipient" : "recipients"}
                </Badge>
              </div>
              {reviewRows.length > 1 && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!busy}
                    onClick={() => recover("skip", reviewRows.map((r) => r.id))}
                    className="h-7 px-2 text-xs"
                  >
                    Skip all (mark done)
                  </Button>
                  {reviewRows.filter(canRetry).length === 0 ? null : confirmRetryKey === "all" ? (
                    <span className="inline-flex items-center gap-1 text-xs">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!busy}
                        onClick={() => recover("retry", reviewRows.filter(canRetry).map((r) => r.id))}
                        className="h-7 px-2 text-xs text-warn"
                      >
                        Yes, send again
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!busy}
                        onClick={() => setConfirmRetryKey(null)}
                        className="h-7 px-2 text-xs"
                      >
                        Cancel
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!!busy}
                      onClick={() => setConfirmRetryKey("all")}
                      className="h-7 px-2 text-xs text-warn"
                    >
                      <RotateCcw className="w-3 h-3 mr-1" /> Retry all
                    </Button>
                  )}
                </div>
              )}
            </div>
            <p className="text-xs text-muted">
              The mail service didn&rsquo;t confirm these sends, so they were held back. Some may have arrived: check
              Analytics first. Skip won&rsquo;t send again; Retry sends again, which can mean a second copy.
            </p>
            <ul className="divide-y divide-rule text-sm" data-testid="newsletter-recovery-list">
              {reviewRows.map((row) => {
                const rowKey = String(row.id);
                const statusLabel = row.stale ? "Stale send" : row.status === "unknown" ? "Unknown" : "Needs review";
                return (
                  <li key={row.id} className="py-2 flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-medium text-foreground">{row.name ? row.name : row.email}</span>
                        {row.name && <span className="text-xs text-muted">{row.email}</span>}
                        <Badge className="text-warn">{statusLabel}</Badge>
                      </div>
                      {row.last_error && <p className="text-xs text-muted">{row.last_error}</p>}
                      {!canRetry(row) && (
                        <p className="text-xs text-muted">This send started and may still go through. Skip it, or click Send later to hold it for review.</p>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!busy}
                        onClick={() => recover("skip", [row.id])}
                        className="h-7 px-2 text-xs"
                      >
                        Skip (mark done)
                      </Button>
                      {!canRetry(row) ? null : confirmRetryKey === rowKey ? (
                        <span className="inline-flex items-center gap-1 text-xs">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!busy}
                            onClick={() => recover("retry", [row.id])}
                            className="h-7 px-2 text-xs text-warn"
                          >
                            Yes, send again
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!busy}
                            onClick={() => setConfirmRetryKey(null)}
                            className="h-7 px-2 text-xs"
                          >
                            Cancel
                          </Button>
                        </span>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!!busy}
                          onClick={() => setConfirmRetryKey(rowKey)}
                          className="h-7 px-2 text-xs text-warn"
                        >
                          <RotateCcw className="w-3 h-3 mr-1" /> Retry send
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {msg && <p className="text-xs text-sage">{msg}</p>}
      {err && <p className="text-xs text-danger">{err}</p>}
    </div>
  );
}
