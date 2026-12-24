/**
 * Dependency-free Markdown → email-ready HTML for LLM-authored newsletters.
 *
 * Covers the subset our authored issues use: #/##/### headings, **bold**,
 * *italic*, [links](url), `![alt](https://…)` image lines, "- " bullet lists, "---" rules, blank-line
 * paragraphs, emoji passthrough. Every element gets INLINE styles because
 * email clients strip <style> blocks.
 *
 * The output goes into inboxes and into /news and /admin/mail as raw HTML, and a draft may hold pasted copy, so
 * nothing in it is trusted: every character of text and every attribute is escaped, and a link is a link only when
 * its URL is http(s) or mailto (safeHref). Anything else stays on the page as the text that was typed.
 */

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const SAFE_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

/** The URL as typed if it may be a link's href (http, https or mailto), else null. The caller still escapes it. */
export function safeHref(raw: string): string | null {
  // Quotes, angle brackets, whitespace and control characters: never in a real URL, always in a breakout.
  if (/[\u0000-\u0020\u007f-\u009f"'<>`]/.test(raw)) return null;
  // Spelled out, so what a browser resolves is what was checked ("https:x" would be relative to the page).
  if (!/^(?:https?:\/\/|mailto:)/i.test(raw)) return null;
  try {
    return SAFE_PROTOCOLS.has(new URL(raw).protocol) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * A line that is only `![alt](https://…)`. Only absolute https URLs with no
 * quotes, angle brackets or whitespace qualify; anything else stays literal text.
 */
const IMAGE_LINE = /^!\[([^\]]*)\]\((https:\/\/[^\s"'<>()]+)\)$/;

function imageHtml(alt: string, src: string): string {
  return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" width="100%" style="display:block;max-width:600px;width:100%;height:auto;border-radius:8px;margin:16px 0;">`;
}

/** Strip a leading YAML frontmatter block (--- ... ---) if present. */
export function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
}

function emphasis(escaped: string): string {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
}

/**
 * Bold, italic and links in one run of text. Links are lifted out first and put back last, so emphasis never touches
 * a URL. An image that isn't on its own line, or a URL safeHref refuses, is lifted out as the text that was typed.
 */
function inline(s: string): string {
  const lifted: string[] = [];
  const text = s.replace(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, (typed: string, bang: string, label: string, url: string) => {
    // An apostrophe is legal in a URL (/wiki/Hobson's_choice): encoded, it is the same address and can't end an attribute.
    const href = bang || !label ? null : safeHref(url.replace(/'/g, "%27"));
    lifted.push(href
      ? `<a href="${escapeHtml(href)}" style="color:#4b5a2c;text-decoration:underline;">${emphasis(escapeHtml(label))}</a>`
      : escapeHtml(typed));
    return `\u0001${lifted.length - 1}\u0001`; // stripped from the source, so this can't be typed
  });
  return emphasis(escapeHtml(text)).replace(/\u0001(\d+)\u0001/g, (_m, i: string) => lifted[Number(i)]);
}

/**
 * Convert the newsletter Markdown subset into inline-styled HTML (no wrapper).
 *
 * Consecutive non-blank lines are joined into one paragraph / list item (standard
 * Markdown soft-wrap) — so hard-wrapped source doesn't become a pile of tiny
 * <p>s. A blank line ends a block. A trailing backslash forces a hard line break
 * (handy for sign-offs / addresses). Inline spans (bold/italic/links) are applied
 * AFTER joining, so they may span a soft-wrapped line.
 */
export function markdownToEmailHtml(md: string): string {
  const lines = stripFrontmatter(md).replace(/[\u0000\u0001]/g, "").split(/\r?\n/);
  const out: string[] = [];
  const BR = "\u0000BR\u0000"; // hard-break sentinel (null bytes) — stripped from content above, survives HTML-escape, swapped for <br> after inline

  type Seg = { t: string; br: boolean };
  let para: Seg[] = [];
  let items: string[] | null = null;
  let cur: Seg[] | null = null;

  const render = (segs: Seg[]): string => {
    const joined = segs.map((s, i) => s.t + (i < segs.length - 1 ? (s.br ? BR : " ") : "")).join("");
    return inline(joined).split(BR).join("<br>");
  };
  const flushPara = () => { if (para.length) { out.push(`<p style="margin:12px 0;line-height:1.6;">${render(para)}</p>`); para = []; } };
  const flushList = () => {
    if (items) {
      if (cur) { items.push(render(cur)); cur = null; }
      out.push(`<ul style="margin:8px 0;padding-left:20px;line-height:1.6;">${items.map((c) => `<li style="margin:4px 0;">${c}</li>`).join("")}</ul>`);
      items = null;
    }
  };
  const flushAll = () => { flushPara(); flushList(); };

  for (const raw of lines) {
    let t = raw.trim();
    if (!t) { flushAll(); continue; }
    let m: RegExpMatchArray | null;

    if ((m = t.match(IMAGE_LINE)) && !items && !cur) {
      flushAll();
      out.push(imageHtml(m[1], m[2]));
      continue;
    }

    let br = false;
    if (t.endsWith("\\")) { br = true; t = t.replace(/\\+$/, "").trimEnd(); }

    if (/^---+$/.test(t)) { flushAll(); out.push(`<hr style="border:none;border-top:1px solid #ddd5c4;margin:24px 0;" />`); continue; }

    if ((m = t.match(/^(#{1,3})\s+(.*)$/))) {
      flushAll();
      const level = m[1].length;
      const style = level === 1 ? "margin:0 0 14px;font-size:24px;"
        : level === 2 ? "margin:26px 0 10px;font-size:20px;"
        : "margin:24px 0 8px;font-size:17px;";
      out.push(`<h${level} style="${style}">${inline(m[2])}</h${level}>`);
      continue;
    }

    if ((m = t.match(/^[-*]\s+(.*)$/))) {
      flushPara();
      if (!items) items = [];
      if (cur) items.push(render(cur));
      cur = [{ t: m[1], br }];
      continue;
    }

    // continuation line: belongs to the open list item, else the open paragraph
    if (cur) cur.push({ t, br });
    else { flushList(); para.push({ t, br }); }
  }
  flushAll();
  return out.join("\n");
}

/**
 * Render a draft's Markdown body into the RegenHub email shell + a per-recipient
 * unsubscribe footer, plus a plain-text alternative.
 */
export function renderDraftEmail(
  markdown: string,
  unsubscribeHref: string,
  archiveHref?: string,
  audience: "public" | "members" = "public",
): { html: string; text: string } {
  const members = audience === "members";
  const body = markdownToEmailHtml(markdown);
  const archiveAttr = archiveHref ? escapeHtml(archiveHref) : "";
  const archiveHtml = archiveHref
    ? `<a href="${archiveAttr}" style="color:#6b6152;">Read on the web</a> · `
    : "";
  const browserLink = archiveHref
    ? `<p style="text-align:right;font-size:11px;color:#6b6152;margin:0 0 10px;"><a href="${archiveAttr}" style="color:#6b6152;">View in browser&nbsp;→</a></p>`
    : "";
  const html = `
    <div style="font-family:'EB Garamond', Garamond, 'Iowan Old Style', Palatino, Georgia, serif;max-width:560px;margin:0 auto;padding:24px; background: #f4f0e6;color:#27231d;line-height:1.55;">
      ${browserLink}
      <p style="font-size:13px;font-style: italic;color:#4b5a2c;margin-bottom:${members ?"2px" : "12px"};">RegenHub dispatch</p>
      ${members ? `<p style="font-size:13px;color:#514939;margin:0 0 12px;">For RegenHub members</p>` : ""}
      ${body}
      <hr style="border:none;border-top:1px solid #ddd5c4;margin:24px 0 12px;" />
      <p style="font-size:11px;color:#6b6152;">
        ${archiveHtml}${members
          ? "You're receiving this because you're a RegenHub member."
          : `You're receiving this because you're part of the RegenHub community —
        maybe you've co-worked with us, joined us on Luma, or signed up at RegenHub.xyz.`}
        <a href="${escapeHtml(unsubscribeHref)}" style="color:#6b6152;">Unsubscribe</a> anytime.
      </p>
    </div>`;
  const text = `${members ? "For RegenHub members\n\n" : ""}${stripFrontmatter(markdown).trim()}\n\n—\n${archiveHref ? `Read on the web: ${archiveHref}\n` : ""}Unsubscribe: ${unsubscribeHref}`;
  return { html, text };
}
