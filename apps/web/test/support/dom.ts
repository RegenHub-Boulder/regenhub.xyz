// @ts-expect-error jsdom ships no types and the repo doesn't install @types/jsdom.
import { JSDOM } from "jsdom";

/** The document a browser makes of this HTML, without running it. */
export const parseHtml = (html: string): Document => new JSDOM(html).window.document;
