import { parseHtml } from "../../test/support/dom";
import { describe, expect, it } from "vitest";
import { markdownToEmailHtml, renderDraftEmail, safeHref } from "./newsletterMarkdown";

describe("newsletter image lines", () => {
  it("renders an absolute https image as an email-safe block", () => {
    const html = markdownToEmailHtml("Before\n\n![Lookout](https://regenhub.xyz/newsletter/a.jpg)\n\nAfter");
    expect(html).toContain(
      '<img src="https://regenhub.xyz/newsletter/a.jpg" alt="Lookout" width="100%" style="display:block;max-width:600px;width:100%;height:auto;border-radius:8px;margin:16px 0;">',
    );
    expect(html).toContain("<p");
  });

  it("ends the open paragraph when an image follows without a blank line", () => {
    const html = markdownToEmailHtml("Text\n![a](https://x.test/a.jpg)");
    expect(html).toBe(
      '<p style="margin:12px 0;line-height:1.6;">Text</p>\n<img src="https://x.test/a.jpg" alt="a" width="100%" style="display:block;max-width:600px;width:100%;height:auto;border-radius:8px;margin:16px 0;">',
    );
  });

  it.each([
    "![x](/newsletter/a.jpg)",
    "![x](http://x.test/a.jpg)",
    "![x](javascript:alert(1))",
    "![x](data:image/png;base64,AAAA)",
    "![x](//x.test/a.jpg)",
  ])("leaves %s as text, with no <img>", (line) => {
    expect(markdownToEmailHtml(line)).not.toContain("<img");
  });

  it("escapes alt text", () => {
    const html = markdownToEmailHtml('![a "q" <b>&](https://x.test/a.jpg)');
    expect(html).toContain('alt="a &quot;q&quot; &lt;b&gt;&amp;"');
    expect(html).not.toContain("<b>");
  });

  it("does not let a quote in the URL break out of src", () => {
    const html = markdownToEmailHtml('![a](https://x.test/a.jpg"onerror="x)');
    expect(html).not.toContain("<img");
  });
});

/** What a browser makes of the output: every element with its attributes. jsdom parses it as the page would. */
function elements(html: string) {
  const body = parseHtml(`<body>${html}</body>`).body;
  return [...body.querySelectorAll("*")].map((el) => ({
    tag: el.tagName.toLowerCase(), attrs: Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])),
  }));
}

describe("nothing pasted into a draft can run script on /news or /admin/mail", () => {
  it.each([
    "[x](javascript:alert`1`)",
    "[x](JaVaScRiPt:alert`1`)",
    "[x](data:text/html,<script>alert`1`</script>)",
    "[x](vbscript:msgbox)",
    "[x](//evil.example.test/a)",
    '[x](https://x.test/"onmouseover="alert`1`)',
    '[x](" onclick=alert`1` ")',
    '![a](https://x.test/a.jpg"onerror="x)',
    "![x](javascript:alert`1`)",
    "![x](http://x.test/a.jpg)",
    '<img src=x onerror="alert`1`">',
  ])("%s stays text", (line) => {
    const html = markdownToEmailHtml(`Hello ${line} there\n\n${line}\n\n- ${line}\n\n## ${line}`);
    for (const el of elements(html)) {
      expect(["p", "ul", "li", "h2"]).toContain(el.tag);
      expect(Object.keys(el.attrs)).toEqual(["style"]);
    }
    // …and it is the text that was typed.
    expect(parseHtml(`<body>${html}</body>`).querySelector("p")!.textContent).toBe(`Hello ${line} there`);
  });

  it("a quote in link text or alt text can't leave its attribute or element", () => {
    const html = markdownToEmailHtml('[a" onclick="x](https://x.test/)\n\n![b" onerror="x](https://x.test/b.jpg)');
    expect(elements(html).map((e) => [e.tag, Object.keys(e.attrs).sort()])).toEqual([
      ["p", ["style"]], ["a", ["href", "style"]], ["img", ["alt", "src", "style", "width"]]]);
  });

  it("a typed placeholder can't pull in someone else's link", () => {
    expect(markdownToEmailHtml("\u00010\u0001 [a](https://x.test/)").match(/<a /g)).toHaveLength(1);
    expect(markdownToEmailHtml("a\\\nL0\\\n0\\\nb")).toContain("a<br>L0<br>0<br>b");
  });

  it("an apostrophe in a URL still links, and can't end the attribute", () => {
    expect(elements(markdownToEmailHtml("[Hobson](https://x.test/Hobson's_choice)"))[1].attrs.href).toBe("https://x.test/Hobson%27s_choice");
    const [, a] = elements(markdownToEmailHtml("[x](https://x.test/'onmouseover='alert`1)"));
    expect(a).toBeUndefined();
    expect(Object.keys(elements(markdownToEmailHtml("[x](https://x.test/'onmouseover='alert)"))[1].attrs)).toEqual(["href", "style"]);
  });

  it("safeHref: http, https and mailto only", () => {
    for (const ok of ["https://x.test/a?b=1&c=2#d", "http://x.test", "mailto:hub@example.test?subject=Hi"]) expect(safeHref(ok)).toBe(ok);
    for (const bad of ["javascript:x", "java\tscript:x", "ftp://x.test", "/events", "https:x", "https://", "https://x.test/\u0001"]) {
      expect(safeHref(bad)).toBeNull();
    }
  });
});

describe("links and emphasis", () => {
  const link = (html: string) => elements(html).filter((e) => e.tag === "a").map((e) => e.attrs.href);

  it("a * inside a URL stays in the URL", () => {
    const html = markdownToEmailHtml("See [one](https://x.test/*a*/b) and **[two](https://x.test/**c**)** now");
    expect(link(html)).toEqual(["https://x.test/*a*/b", "https://x.test/**c**"]);
    expect(html).not.toContain("<em>");
    expect(html).toMatch(/<strong><a [^>]+>two<\/a><\/strong>/);
  });

  it("emphasis still works around and inside link text, and & is kept in the URL", () => {
    const html = markdownToEmailHtml("*hi* [**big** night](https://x.test/?a=1&b=2)");
    expect(html).toContain("<em>hi</em>");
    expect(html).toContain("<strong>big</strong> night</a>");
    expect(link(html)).toEqual(["https://x.test/?a=1&b=2"]);
  });
});

describe("renderDraftEmail", () => {
  it("drops frontmatter with Windows line endings from the HTML and the text", () => {
    const { html, text } = renderDraftEmail("---\r\ntitle: Secret\r\n---\r\nHello", "https://x.test/u");
    expect(html).not.toContain("Secret");
    expect(text.startsWith("Hello")).toBe(true);
  });

  it("escapes the archive and unsubscribe links, which still resolve to the same URL", () => {
    const unsub = 'https://x.test/u?email=a%40b.test&token="><script>x</script>';
    const hrefs = elements(renderDraftEmail("Hello", unsub, 'https://x.test/news/"><b>').html)
      .map((e) => (expect(["script", "b"]).not.toContain(e.tag), e.attrs.href)).filter(Boolean);
    expect(hrefs).toEqual(['https://x.test/news/"><b>', 'https://x.test/news/"><b>', unsub]);
  });
});
