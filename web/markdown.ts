// SPDX-License-Identifier: AGPL-3.0-or-later
// Markdown to safe DOM, [[links]] and vault paths.
import { Marked, type Tokens } from "marked";
import { h } from "./dom.ts";

const TEXT_EXT = /\.(md|markdown|txt|csv|json|css|js|ts|html|xml|yml|yaml|canvas)$/i;
export const IMG_EXT = /\.(png|jpe?g|gif|bmp|svg|webp|avif)$/i;
export const MIME: Record<string, string> = { pdf: "application/pdf", svg: "image/svg+xml", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
export const ext = (p: string) => p.slice(p.lastIndexOf(".") + 1).toLowerCase();
export const isText = (p: string) => TEXT_EXT.test(p);
/** Drag-and-drop type of a vault path being moved in the file list. */
export const DRAG = "application/x-tgsync-path";
export const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const dirOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));

const ALLOWED = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "A", "IMG", "CODE", "PRE", "BLOCKQUOTE", "EM", "STRONG", "DEL",
  "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "HR", "BR", "INPUT", "SPAN", "DIV"]);
const ATTRS = new Set(["href", "src", "alt", "title", "type", "checked", "disabled", "align", "start", "class", "dir"]);
const BLOCKS = new Set(["P", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "BLOCKQUOTE", "TD", "TH"]);

const md = new Marked({ gfm: true, breaks: true });
// Notes come from other members: raw HTML in them is shown as text, never run.
md.use({ renderer: { html: (t: Tokens.HTML | Tokens.Tag) => t.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") } });

/** Notes and files of the open vault, for [[links]]. */
export let allPaths: string[] = [];

/** A path in a Markdown link: also "(" and ")", which would end the link. */
const linkEnc = (p: string) => encodeURIComponent(p).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** "a/b/../c.png" -> "a/c.png" (null if it leaves the vault). */
export function joinPath(dir: string, rel: string): string | null {
  const out: string[] = [];
  for (const x of `${dir}/${rel}`.split("/")) {
    if (!x || x === ".") continue;
    if (x === "..") { if (!out.length) return null; out.pop(); } else out.push(x);
  }
  return out.join("/");
}

/** `[[name]]` -> the vault path it means (exact path, else the file with that name), or null. */
export function resolveLink(name: string, paths = allPaths): string | null {
  const n = name.trim();
  for (const c of [n, `${n}.md`]) if (paths.includes(c)) return c;
  const want = [n, `${n}.md`].map((x) => baseName(x).toLowerCase());
  return paths.find((p) => want.includes(baseName(p).toLowerCase())) ?? null;
}

/** The text of a note that was at `was` and is now at `now`, after files moved (`moved`: old path -> new path;
 *  `before`/`after`: the vault's files): each [[link]] and Markdown link that no longer finds its file points to
 *  where it went. [[links]] take the shortest form that finds it (as Obsidian does); #heading, |alias, |size stay.
 *  Links in code (``` or ~~~ blocks, `inline`) are text, not links: they stay as written, as in Obsidian. */
export function relink(text: string, was: string, now: string, moved: Map<string, string>, before: string[], after: string[]): string {
  const find = (raw: string, wiki: boolean, note: string, paths: string[]) => {
    const near = wiki ? null : joinPath(dirOf(note), raw); // a Markdown link: next to the note first
    return near && paths.includes(near) ? near : resolveLink(raw, paths);
  };
  const fix = (raw: string, wiki: boolean): string | null => { // -> the new target, or null: leave the link
    const old = find(raw, wiki, was, before);
    if (!old) return null;
    const to = moved.get(old) ?? old;
    if (find(raw, wiki, now, after) === to) return null;
    if (!wiki) return to;
    const short = to.replace(/\.md$/i, "");
    return resolveLink(baseName(short), after) === to ? baseName(short) : short;
  };
  const links = (part: string) => part
    .replace(/(!?)\[\[([^\]|#^\n]+)([#^][^\]|\n]*)?(\|[^\]\n]*)?\]\]/g, (all, bang: string, t: string, sub = "", alias = "") => {
      const to = fix(t, true);
      return to === null ? all : `${bang}[[${to}${sub}${alias}]]`;
    })
    .replace(/(!?\[[^\]\n]*\]\()(<[^>\n]+>|[^()\s]+)\)/g, (all, head: string, t: string) => {
      const angle = t.startsWith("<"), inner = angle ? t.slice(1, -1) : t;
      const hash = inner.indexOf("#"), path = hash < 0 ? inner : inner.slice(0, hash), tail = hash < 0 ? "" : inner.slice(hash);
      if (!path || /^[a-z]+:/i.test(path)) return all;
      let raw = path;
      try { raw = decodeURIComponent(path); } catch { /* as written */ }
      const to = fix(raw, false);
      if (to === null) return all;
      return `${head}${angle ? `<${to}${tail}>` : to.replace(/[ ()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`) + tail})`;
    });
  // split keeps the code pieces at odd places; an unclosed fence runs to the end, as Markdown reads it
  return text.split(/(^```[\s\S]*?(?:^```.*$|(?![\s\S]))|^~~~[\s\S]*?(?:^~~~.*$|(?![\s\S]))|`[^`\n]+`)/m)
    .map((part, i) => (i % 2 ? part : links(part))).join("");
}

/** Markdown -> safe DOM: only an allow-list of tags and attributes stays (CSP blocks scripts as well). */
export function renderMarkdown(text: string): HTMLElement {
  const pre = text
    // ![[pic.png]], ![[pic.png|200]] (200 px wide); ![[Some note]] is shown as a link to it
    .replace(/!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_, t: string, opt?: string) => {
      const p = resolveLink(t) ?? t;
      if (!IMG_EXT.test(p)) return `[${t}](tgsync:${linkEnc(p)})`;
      const w = /^\s*(\d+)(?:x\d+)?\s*$/.exec(opt ?? "")?.[1];
      return `![${t}](tgsync:${linkEnc(p)}${w ? `#${w}` : ""})`;
    })
    .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_, t: string, alias?: string) => `[${alias || t}](tgsync:${linkEnc(resolveLink(t) ?? t)})`)
    // Obsidian takes ![](my file.png) with plain spaces; Markdown needs it as ![](<my file.png>)
    .replace(/(!?\[[^\]\n]*\])\(([^()<>\n"]* [^()<>\n"]*)\)/g, "$1(<$2>)");
  // parsed into an inert document: nothing in it runs or loads until walk() has cleaned it
  const doc = new DOMParser().parseFromString(md.parse(pre, { async: false }), "text/html");
  const walk = (el: Element | DocumentFragment) => {
    for (const c of [...el.children]) {
      if (!ALLOWED.has(c.tagName)) { c.replaceWith(document.createTextNode(c.textContent ?? "")); continue; }
      for (const a of [...c.attributes]) if (!ATTRS.has(a.name)) c.removeAttribute(a.name);
      if (c.tagName === "A") {
        const href = c.getAttribute("href") ?? "";
        if (!/^(https?:|mailto:|tgsync:|#)/i.test(href)) c.removeAttribute("href");
        else if (/^https?:/i.test(href)) { c.setAttribute("target", "_blank"); c.setAttribute("rel", "noopener noreferrer"); }
      }
      if (c.tagName === "INPUT" && c.getAttribute("type") !== "checkbox") { c.remove(); continue; }
      if (c.tagName === "INPUT") c.setAttribute("aria-label", c.hasAttribute("checked") ? "Done" : "Not done");
      if (c.tagName === "IMG") { c.setAttribute("data-src", c.getAttribute("src") ?? ""); c.removeAttribute("src"); } // loaded only from the vault, below
      if (BLOCKS.has(c.tagName)) c.setAttribute("dir", "auto");
      // a table's cells (a list's items) carry their own dir, which dir="auto" on the table skips: take its first letter instead
      if (c.tagName === "TABLE" || c.tagName === "UL" || c.tagName === "OL") c.setAttribute("dir", /^[^A-Za-z\u0590-\u08ff]*[\u0590-\u08ff]/.test(c.textContent ?? "") ? "rtl" : "ltr");
      walk(c);
    }
  };
  walk(doc.body);
  const out = h("div", { class: "preview" });
  out.append(...doc.body.childNodes);
  return out;
}

/** The open vault's files changed. */
export function setPaths(paths: string[]): void { allPaths = paths; }
