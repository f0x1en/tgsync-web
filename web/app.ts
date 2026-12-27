// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync web: a notes app in the browser whose vault syncs, end-to-end encrypted, through a private
// Telegram group. No server of its own: the page talks to Telegram over WebSocket, keeps the vault in
// the browser (OPFS) and uses the same engine and Rust core as the Obsidian plugin, so one vault can be
// used from both.
import { Marked, type Tokens } from "marked";
import { applyPatch, createPatch, diffLines } from "diff";
import { unzipSync, zipSync } from "fflate";
import { Stopped, VaultHost, Yielded } from "tgsync-core/host/src/node/host.ts";
import { connect, saveCreds, type LoginPrompts } from "tgsync-core/host/src/node/telegram.ts";
import { QR_HOW, qrCanvas } from "tgsync-core/host/src/qr.ts";
import { readBackup, restoreBackup } from "tgsync-core/host/src/node/backup.ts";
import { decodeInvite, inviteLink, readInvite } from "tgsync-core/host/src/protocol.ts";
import { isSandboxLink } from "tgsync-core/host/src/node/home.ts";
import { Pace } from "tgsync-core/host/src/node/pace.ts";
import { LockBusy, usePlatform } from "tgsync-core/host/src/platform.ts";
import { INTERNAL_DIR, TMP_SUFFIX, makeIgnore, setConfigDir, vaultIgnore } from "tgsync-core/host/src/paths.ts";
import { OfflineError } from "tgsync-core/host/src/transport.ts";
import { DEVICE_IGNORE_FILE, newReport, type Report } from "tgsync-core/host/src/vault.ts";
import { KINDS, DEFAULT_SKIP, deviceIgnore } from "tgsync-core/host/src/choices.ts";
import { LOG_FILE, VaultSetup, withCode, named, ROLE_TEXT, rolesFor, letInRoles, firstRole, type Advanced, type Ask } from "tgsync-core/host/src/setup.ts";
import type { Role } from "tgsync-core/host/src/protocol.ts";
import { SAMPLE, SAMPLE_START } from "./sample.ts";
import { DEMO, VAULTS_DIR, tabLock, vaultNames, webPlatform } from "./platform.ts";
import { attachFiles, createEditor, format, freshState, replaceText, savedState } from "./editor.ts";
import type { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { createElement as svg, Activity, ArrowLeft, Bold, BookOpen, ChevronsDownUp, ChevronsUpDown, CirclePlay, ImagePlus, Link, List, SquareCheck, SquarePen, Download, Ellipsis, EllipsisVertical, FileSearch, FileUp, Files, FolderInput, FolderOutput, FolderPlus, History, PanelLeft, PanelRight, Pause, Pencil, RefreshCw, Search, Settings, TextCursorInput, Trash, Vault, X, type IconNode } from "lucide";

usePlatform(webPlatform);
setConfigDir(".obsidian"); // the same built-in rules as Obsidian vaults: one vault works from both

// ------------------------------------------------------------------ small DOM helpers
type Kids = (Node | string | null | false | undefined)[];
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...kids: Kids): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k in el && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids) if (c !== null && c !== false && c !== undefined) el.append(c);
  return el;
}
/** A lucide icon; screen readers skip it, the text or label beside it says what it does. */
const icon = (node: IconNode) => svg(node, { class: "ic", "aria-hidden": "true", width: 16, height: 16 }) as unknown as Node;
const $ = (id: string) => document.getElementById(id)!;
const enc = new TextEncoder(), dec = new TextDecoder();
const when = (s: number) => new Date(s * 1000).toLocaleString();
/** "just now", "5 min ago", "3 h ago", "yesterday", then the date. */
function ago(s: number): string {
  const m = Math.round((Date.now() / 1000 - s) / 60);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
  if (m < 48 * 60) return "yesterday";
  return new Date(s * 1000).toLocaleDateString();
}
/** A time as "5 min ago", the full date and time on hover. */
const time = (s: number) => h("time", { title: when(s), datetime: new Date(s * 1000).toISOString() }, ago(s));
const msg = (e: unknown) => (e as Error)?.name === "QuotaExceededError"
  ? "This browser has no room left for tgsync's files. Free space on this device, or remove a vault you no longer use here (its Settings → Remove from this browser), then sync again."
  : (e as Error)?.message || String(e);

/** Long work in the status bar: "↻ Uploading 40 / 300 files". The next state replaces it. */
function progress(text: string): void { $("status").textContent = `↻ ${text}`; $("status").dataset.state = "syncing"; }

/** One message line at a time; messages of the same moment ("1 uploaded", "1 downloaded") join into it. `act`: what a
 *  click does (such a message stays alone). */
function toast(text: string, ms = 5000, act?: () => void): void {
  const box = $("toasts"), top = [...document.querySelectorAll("dialog[open]")].pop() ?? document.body;
  if (box.parentElement !== top) top.append(box); // over an open dialog: outside it, nothing can be read or clicked
  let t = box.firstElementChild as HTMLElement | null;
  if (t && !act && !t.dataset.act && Date.now() - Number(t.dataset.at) < 1500) t.textContent = `${t.textContent.replace(/[^.!?]$/, "$&.")} ${text}`;
  else { t?.remove(); const n = h("div", { class: "toast", role: "status", title: act ? "" : "Tap to close", onclick: () => { n.remove(); act?.(); } }, text); box.append(n); t = n; }
  if (act) t.dataset.act = "1";
  t.dataset.at = String(Date.now());
  window.clearTimeout(Number(t.dataset.timer));
  const el = t;
  t.dataset.timer = String(window.setTimeout(() => el.remove(), ms));
}

/** Formatting buttons under the editor (phones only, see style.css). They keep the focus in the text. */
function formatBar(view: EditorView): HTMLElement {
  const b = (ic: IconNode, label: string, run: () => void) => h("button", { type: "button", class: "icon", title: label, "aria-label": label, onpointerdown: (e: Event) => e.preventDefault(), onclick: run }, icon(ic));
  return h("div", { class: "fmt", role: "toolbar", "aria-label": "Formatting" },
    b(Bold, "Bold", () => format(view, "bold")), b(List, "List", () => format(view, "list")), b(SquareCheck, "Checkbox", () => format(view, "task")),
    b(Link, "Link to a note", () => format(view, "link")),
    b(ImagePlus, "Add a picture", () => { const i = h("input", { type: "file", accept: "image/*", multiple: true, onchange: () => void attachFiles(view, [...(i.files ?? [])]) }); i.click(); }));
}

/** A button that is only an icon. */
const iconButton = (ic: IconNode, label: string, run: (e: Event) => unknown, extra: Record<string, unknown> = {}) =>
  h("button", { class: "icon", title: label, "aria-label": label, onclick: run, ...extra }, icon(ic));

/** A small pop-up menu; a choice closes it. "-" is a divider. */
function menu(label: string | Node, title: string, items: (HTMLElement | "-")[]): HTMLElement {
  const d = h("details", { class: "menu" }, h("summary", { title, "aria-label": title }, label));
  d.append(h("div", { class: "menu-list" }, ...items.map((i) => i === "-" ? h("hr") : i)));
  d.addEventListener("click", (e) => { if ((e.target as HTMLElement).closest(".menu-list button")) d.open = false; });
  return d;
}
/** The same menu at the mouse (a right click). */
function menuAt(e: MouseEvent, items: (HTMLElement | "-")[]): void {
  e.preventDefault();
  e.stopPropagation();
  document.getElementById("context")?.remove();
  const m = menu("", "Menu", items) as HTMLDetailsElement;
  m.id = "context";
  m.open = true;
  document.body.append(m);
  const list = m.lastElementChild as HTMLElement;
  list.style.left = `${Math.min(e.clientX, innerWidth - list.offsetWidth - 8)}px`;
  list.style.top = `${Math.min(e.clientY, innerHeight - list.offsetHeight - 8)}px`;
  m.addEventListener("toggle", () => { if (!m.open) m.remove(); });
  list.querySelector("button")?.focus();
}

/** A settings row, as Obsidian draws one: name and description left, controls right. */
const row = (name: string | Node, desc = "", ...controls: Kids) => h("div", { class: "setting-item" },
  h("div", { class: "info" }, h("div", { class: "name", dir: "auto" }, name), desc ? h("div", { class: "hint", dir: "auto" }, desc) : null), h("div", { class: "control" }, ...controls));
/** Rows in a card, under a heading (`back`: a back button before it). */
const group = (title: string, rows: Kids, back?: () => void) => h("section", { class: "group" },
  title || back ? h("h3", {}, back ? iconButton(ArrowLeft, "Back", back) : null, title) : null, h("div", { class: "card" }, ...rows));
/** An on/off switch. */
const toggle = (name: string, on: boolean, set: (on: boolean) => void) =>
  h("input", { type: "checkbox", role: "switch", class: "toggle", "aria-label": name, checked: on, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) });

document.addEventListener("click", (e) => { // a click elsewhere closes open menus
  for (const m of document.querySelectorAll<HTMLDetailsElement>("details.menu[open]")) if (!m.contains(e.target as Node)) m.open = false;
});

/** A dialog; `build` fills it and gets `close(value)`. -> the value (null if dismissed). */
function modal<T>(title: string, build: (body: HTMLElement, close: (v: T | null) => void) => void, size: "" | "history" | "settings" | "prompt" = ""): Promise<T | null> {
  return new Promise((resolve) => {
    const d = h("dialog", { class: size });
    const body = h("div", { class: "body", tabindex: 0 }); // focusable: a long body scrolls with the keyboard too
    const close = (v: T | null) => {
      if (d.contains($("toasts"))) ([...document.querySelectorAll("dialog[open]")].filter((x) => x !== d).pop() ?? document.body).append($("toasts"));
      d.close(); d.remove(); resolve(v);
    };
    d.append(h("header", {}, h("h2", {}, title), iconButton(X, "Close", () => close(null))), body);
    if (size === "prompt") d.setAttribute("aria-label", title);
    d.addEventListener("click", (e) => { if (e.target === d) close(null); }); // the dark around it
    d.addEventListener("cancel", (e) => { e.preventDefault(); close(null); });
    document.body.append(d);
    build(body, close);
    d.showModal();
  });
}

function ask(title: string, label: string, opts: { type?: string; value?: string; hint?: string; ok?: string; placeholder?: string } = {}): Promise<string | null> {
  return modal<string>(title, (body, close) => {
    const input = h("input", { type: opts.type ?? "text", value: opts.value ?? "", autocomplete: "off", dir: "auto", placeholder: opts.placeholder ?? "" });
    const form = h("form", { onsubmit: (e: Event) => { e.preventDefault(); close(input.value.trim()); } },
      h("label", {}, label, input), opts.hint ? h("p", { class: "hint" }, opts.hint) : null,
      h("div", { class: "row end" }, h("button", { type: "submit", class: "cta" }, opts.ok ?? "Continue"), h("button", { type: "button", onclick: () => close(null) }, "Cancel")));
    body.append(form);
    window.setTimeout(() => input.focus(), 0);
  });
}

async function confirmBox(title: string, text: string, ok: string, danger = false): Promise<boolean> {
  return !!(await modal<boolean>(title, (body, close) => {
    body.append(h("p", {}, text), h("div", { class: "row end" },
      h("button", { class: danger ? "danger" : "cta", onclick: () => close(true) }, ok),
      h("button", { onclick: () => close(false) }, "Cancel")));
  }));
}

/** Run `fn` with `b` disabled and a spinner on it; a problem becomes a toast. */
async function busy(b: HTMLButtonElement | null, fn: () => Promise<unknown>): Promise<void> {
  const had = !!b && document.activeElement === b;
  if (b) { b.disabled = true; b.classList.add("busy"); }
  try { await fn(); } catch (e) { toast(msg(e), 10_000); } finally {
    if (b) { b.disabled = false; b.classList.remove("busy"); }
    if (had && b!.isConnected && document.activeElement === document.body) b!.focus(); // disabling it dropped focus
  }
}

// ------------------------------------------------------------------ markdown preview
const TEXT_EXT = /\.(md|markdown|txt|csv|json|css|js|ts|html|xml|yml|yaml|canvas)$/i;
const IMG_EXT = /\.(png|jpe?g|gif|bmp|svg|webp|avif)$/i;
const MIME: Record<string, string> = { pdf: "application/pdf", svg: "image/svg+xml", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
const ext = (p: string) => p.slice(p.lastIndexOf(".") + 1).toLowerCase();
const isText = (p: string) => TEXT_EXT.test(p);
/** Drag-and-drop type of a vault path being moved in the file list. */
const DRAG = "application/x-tgsync-path";
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));

const ALLOWED = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "A", "IMG", "CODE", "PRE", "BLOCKQUOTE", "EM", "STRONG", "DEL",
  "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "HR", "BR", "INPUT", "SPAN", "DIV"]);
const ATTRS = new Set(["href", "src", "alt", "title", "type", "checked", "disabled", "align", "start", "class", "dir"]);
const BLOCKS = new Set(["P", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "BLOCKQUOTE", "TD", "TH"]);

const md = new Marked({ gfm: true, breaks: true });
// Notes come from other members: raw HTML in them is shown as text, never run.
md.use({ renderer: { html: (t: Tokens.HTML | Tokens.Tag) => t.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") } });

/** Notes and files of the open vault, for [[links]]. */
let allPaths: string[] = [];

/** A path in a Markdown link: also "(" and ")", which would end the link. */
const linkEnc = (p: string) => encodeURIComponent(p).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** "a/b/../c.png" -> "a/c.png" (null if it leaves the vault). */
function joinPath(dir: string, rel: string): string | null {
  const out: string[] = [];
  for (const x of `${dir}/${rel}`.split("/")) {
    if (!x || x === ".") continue;
    if (x === "..") { if (!out.length) return null; out.pop(); } else out.push(x);
  }
  return out.join("/");
}

/** `[[name]]` -> the vault path it means (exact path, else the file with that name), or null. */
function resolveLink(name: string, paths = allPaths): string | null {
  const n = name.trim();
  for (const c of [n, `${n}.md`]) if (paths.includes(c)) return c;
  const want = [n, `${n}.md`].map((x) => baseName(x).toLowerCase());
  return paths.find((p) => want.includes(baseName(p).toLowerCase())) ?? null;
}

/** The text of a note that was at `was` and is now at `now`, after files moved (`moved`: old path -> new path;
 *  `before`/`after`: the vault's files): each [[link]] and Markdown link that no longer finds its file points to
 *  where it went. [[links]] take the shortest form that finds it (as Obsidian does); #heading, |alias, |size stay.
 *  Links in code (``` or ~~~ blocks, `inline`) are text, not links: they stay as written, as in Obsidian. */
function relink(text: string, was: string, now: string, moved: Map<string, string>, before: string[], after: string[]): string {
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
function renderMarkdown(text: string): HTMLElement {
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

/** A menu of roles. */
const roleMenu = (can: Role[], value: Role, label: string) => h("select", { "aria-label": label }, ...can.map((r) => h("option", { value: r, selected: r === value }, ROLE_TEXT[r][0])));

// ------------------------------------------------------------------ version history (as the plugin's)
type Row = { rev: string; first?: string; ts: number; who: string; by: string; op: string; path: string; copy: string | null; now?: string };
const VERB: Record<string, string> = { put: "changed", delete: "deleted", mkdir: "made folder", rmdir: "removed folder", conflict: "both changed", noop: "uploaded unchanged" };
/** What every recovery confirmation says it does to others. */
const EVERYONE = "Syncs to everyone. Can be undone from history.";
/** One person's uploads of one note, less than this apart (seconds), show as one change: a pause while typing is no new one. */
const ONE_CHANGE = 2 * 60;
const day = (ts: number) => new Date(ts * 1000).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const hour = (ts: number) => new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
/** Up to 10 paths, then "and N more". */
const few = (ps: string[]) => ps.slice(0, 10).join(", ") + (ps.length > 10 ? ` and ${ps.length - 10} more` : "");
/** `prefix` (a folder or file; "" = the whole vault) holds `p`. */
const inside = (prefix: string) => { const dir = prefix.replace(/\/+$/, ""); return (p: string) => !dir || p === dir || p.startsWith(dir + "/"); };

/** Two panes: rows by group on the left, the chosen one on the right. Drawn at once from what this device knows, then again
 *  only if Telegram has news (the choice stays). `open` draws the right pane; what it loads later goes in only while `live()`. */
async function panes<R>(el: HTMLElement, rows: (fresh: boolean) => Promise<R[]>, o: {
  key: (r: R) => string; group: (r: R) => string; unit: string; label: (r: R) => string; empty: string;
  open: (r: R, view: HTMLElement, live: () => boolean) => void;
  /** Several rows chosen, as in a file list: Ctrl or ⌘ adds or drops one, Shift takes all up to it (`can`: rows that may be). */
  many: { can: (r: R) => boolean; open: (rs: R[], view: HTMLElement) => void };
}): Promise<void> {
  el.replaceChildren(h("p", { class: "loading" }, "Loading…"));
  let drawn: string | null = null, asked = 0;
  const chosen = new Set<string>();
  // Shift goes from the row `from`, on top of `kept` (what was chosen by then). `auto`: the newest row opened by itself, nobody chose it.
  let from = "", kept: string[] = [], auto = false;
  const draw = (list: R[]) => {
    const keys = list.map(o.key).join("\n");
    if (keys === drawn) return;
    drawn = keys;
    if (!list.length) { el.replaceChildren(h("p", {}, o.empty)); return; }
    const left = h("div", { class: "versions" }), right = h("div", { class: "version" });
    const items: HTMLElement[] = [];
    let last: string | null = null;
    /** Draw what is chosen: one row as itself, more as a list. */
    const open = () => {
      for (const [i, el] of items.entries()) {
        const on = chosen.has(o.key(list[i]));
        el.classList.toggle("active", on);
        if (on) el.setAttribute("aria-current", "true"); else el.removeAttribute("aria-current");
      }
      const rs = list.filter((r) => chosen.has(o.key(r))), mine = ++asked;
      right.replaceChildren();
      if (rs.length === 1) o.open(rs[0], right, () => mine === asked); else if (rs.length) o.many.open(rs, right);
    };
    const pick = (i: number, e: MouseEvent) => {
      const k = o.key(list[i]), add = e.ctrlKey || e.metaKey, can = (key: string) => list.some((r) => o.key(r) === key && o.many.can(r));
      if (e.shiftKey) {
        const on = list.flatMap((r, j) => (kept.includes(o.key(r)) ? [j] : []));
        let a = list.findIndex((r) => o.key(r) === from);
        if (!kept.includes(from) && on.length) a = on.reduce((x, y) => (Math.abs(y - i) < Math.abs(x - i) ? y : x)); // Ctrl dropped it: from the nearest chosen row
        if (a < 0) a = i;
        chosen.clear();
        for (const key of [...kept, ...list.slice(Math.min(a, i), Math.max(a, i) + 1).map(o.key)]) if (can(key)) chosen.add(key);
      } else {
        if (add && !can(k)) return;
        if (!add || auto) chosen.clear();
        for (const key of [...chosen]) if (!can(key)) chosen.delete(key); // a folder's row was open
        if (!chosen.delete(k)) chosen.add(k);
        from = k; kept = [...chosen];
      }
      auto = false;
      open();
    };
    for (const [i, r] of list.entries()) {
      const g = o.group(r);
      if (g !== last) {
        last = g;
        const n = list.filter((x) => o.group(x) === g).length;
        left.append(h("div", { class: "day" }, `${g} · ${n} ${o.unit}${n === 1 ? "" : "s"}`));
      }
      const item = h("button", { class: "file", dir: "auto", title: o.label(r), onclick: (e: MouseEvent) => pick(i, e) }, o.label(r));
      left.append(item);
      items.push(item);
    }
    el.replaceChildren(left, right);
    for (const k of chosen) if (!list.some((r) => o.key(r) === k)) chosen.delete(k);
    kept = kept.filter((k) => list.some((r) => o.key(r) === k));
    if (!chosen.size) { from = o.key(list[0]); chosen.add(from); kept = [from]; auto = true; }
    open(); // what was chosen before, else the newest
  };
  draw(await rows(false));
  draw(await rows(true));
}

/** What changed between two texts, line by line, into `el`: removed lines red, added lines green. -> any change. */
function drawDiff(el: HTMLElement, before: string, after: string): boolean {
  const parts = diffLines(before, after);
  if (parts.every((p) => !p.added && !p.removed)) return false;
  for (const p of parts) {
    const [sign, cls] = p.added ? ["+ ", "added"] : p.removed ? ["- ", "removed"] : ["  ", "same"];
    el.append(h("div", { class: cls }, p.value.replace(/\n$/, "").split("\n").map((l) => sign + l).join("\n")));
  }
  return true;
}

// ------------------------------------------------------------------ sync activity
/** The log's filters: which lines each shows. */
const LOG_FILTERS: Record<string, (text: string) => boolean> = {
  All: () => true,
  Errors: (t) => t.startsWith("Problem"),
  Skipped: (t) => t.startsWith("Skipped"),
  Conflicts: (t) => t.startsWith("Changed on two devices"),
};
/** The time; with the date if not today. */
const logTime = (ms: number) => { const d = new Date(ms); return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString() : d.toLocaleString(); };

// ------------------------------------------------------------------ settings (this browser)
/** `folders`: what this device syncs (".": the whole vault; the start here, since a web vault is made for syncing). */
interface Settings { paused: boolean; refused: string[]; asks: Ask[]; skip: string[]; folders: string[]; skipFolders: string[]; account: string }
const DEFAULTS: Settings = { paused: false, refused: [], asks: [], skip: DEFAULT_SKIP, folders: ["."], skipFolders: [], account: "" };
const settingsKey = (v: string) => `tgsync-web/${DEMO ? "demo-" : ""}vault/${v}`;
/** Where "Logged in as …" is remembered for an account. */
const meKey = (profile: string) => `tgsync-web/me/${profile}`;
const LAST = DEMO ? "tgsync-web/demo-last" : "tgsync-web/last";
function loadSettings(v: string): Settings {
  const { auto, every: _, ...had } = JSON.parse(localStorage.getItem(settingsKey(v)) ?? "{}") as Partial<Settings> & { auto?: boolean; every?: number };
  const s: Settings = { ...DEFAULTS, ...had };
  if (auto === false) s.paused = true; // before 2026-12-27: "Sync by itself" off, and folders as text
  if (typeof s.skipFolders === "string") s.skipFolders = (s.skipFolders as string).split(/[\n,]/).map((f) => f.trim()).filter(Boolean);
  return s;
}

function applyTheme(): void {
  const t = localStorage.getItem("tgsync-web/theme") ?? "auto";
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}

type State = "checking" | "synced" | "syncing" | "offline" | "paused" | "not set up" | "waiting" | "removed" | "error" | "busy";
/** The sync state in a few words: the same in the pill, Settings and Sync activity. */
const STATUS_TEXT: Record<State, string> = {
  checking: "↻ Checking…", synced: "✓ Synced", syncing: "↻ Syncing…", offline: "Offline", paused: "Sync paused", "not set up": "Not set up",
  waiting: "Waiting to be let in", removed: "You were removed", error: "⚠ Sync problem", busy: "Open in another tab",
};
type Door = "host" | "join" | "backup";
/** Demo mode: who this tab plays (?demo=bob), kept in the address. */
const PERSON = DEMO ? new URLSearchParams(location.search).get("demo") ?? "" : "";
const DEMO_Q = DEMO ? `demo${PERSON && `=${encodeURIComponent(PERSON)}`}` : "";
/** Characters Obsidian does not take in a file name. */
const BAD_NAME = /[\\/:*?"<>|]/;

// ------------------------------------------------------------------ the app
class App {
  vault: string | null = null;
  host: VaultHost | null = null;
  setup!: VaultSetup;
  settings: Settings = { ...DEFAULTS };
  /** "synced" only right after a sync that worked; until the first one: "checking". */
  state: State = "checking";
  lastError = "";
  /** The last problem shown as a message (not shown again on every automatic sync). */
  private told = "";
  /** We are a viewer in the open vault (as of the last sync): nothing we change is uploaded. */
  readOnly = false;
  /** What sync did, newest last (Sync activity; kept in LOG_FILE): [ms, text]. */
  activity: [number, string][] = [];
  private logged = false; // a line not in LOG_FILE yet
  /** When the last sync finished without a problem (ms; 0: not yet since the page opened). */
  lastSync = 0;
  /** Paused by hand: a run holds before its next file, and no new one starts. */
  paused = false;
  private unpaused: Promise<void> | null = null;
  private letGo: (() => void) | null = null;
  /** The file an upload or download is at now (Sync activity). */
  private progressNow: { verb: string; done: number; total: number; path: string } | null = null;
  /** The open file: its text as last read from or written to the vault (`base`), and unsaved typing. */
  open: { path: string; base: string; dirty: boolean; mode: "edit" | "preview" } | null = null;
  editor: EditorView | null = null;
  /** Ctrl+Z past the start of this session: which uploaded version is shown (`i`: index in `revs`, newest
   *  first) and the editor as it was before (`top`), to come back to. Null: the current text. */
  private walk: { path: string; top: EditorState; revs: { rev: string; ts: number; who: string }[]; i: number; texts: Map<string, string | null> } | null = null;
  /** Each note's editor state with its undo history, for this session, when another note is opened. */
  private histories = new Map<string, { doc: string }>();
  private running: Promise<void> | null = null;
  private again = false;
  private editTimer = 0;
  private saveTimer = 0;
  private pollTimer = 0;
  private lastAsk = 0;
  /** A join message came, and no look for requests has worked since. */
  private asked = false;
  /** The last key press (ms). */
  private typed = 0;
  private lastJoinTry = 0;
  private blobs: string[] = [];
  /** The left sidebar's tab. */
  private sideTab: "files" | "search" = "files";
  private query = "";

  async start(): Promise<void> {
    applyTheme();
    void navigator.storage.persist?.(); // ask the browser not to clear the vault when space runs low
    $("status").addEventListener("click", (e) => this.clickStatus(e));
    $("menu").append(icon(PanelLeft));
    $("menu").addEventListener("click", () => this.drawer(!document.body.classList.contains("drawer")));
    $("right-toggle").append(icon(PanelRight));
    $("right-toggle").addEventListener("click", () => (this.closeActivity ? this.closeActivity() : this.openActivity()));
    $("tab-close").append(icon(X));
    $("tab-close").addEventListener("click", () => void this.saveNow().then(() => { this.open = null; this.editor = null; this.welcome(); void this.refreshTree(); }));
    document.body.classList.toggle("left-closed", localStorage.getItem("tgsync-web/left") === "0");
    document.addEventListener("keydown", (e) => {
      this.typed = Date.now();
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyN" && this.host?.cfg()) { e.preventDefault(); void this.newNote(); return; } // Ctrl+N belongs to the browser
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyO" && this.host?.cfg() && !document.querySelector("dialog[open]")) { e.preventDefault(); void this.quickSwitcher(); return; }
      if (e.key !== "Escape") return;
      const open = document.querySelector<HTMLDetailsElement>("details.menu[open]");
      if (open) { open.open = false; open.querySelector("summary")?.focus(); return; } // Esc closes a menu, back on its button
      if (document.body.classList.contains("drawer")) this.drawer(false);
    });
    window.addEventListener("focus", () => this.autoSync());
    // phones stop a page in the background: what was typed goes out now, not after the wait
    document.addEventListener("visibilitychange", () => { if (document.hidden && (this.open?.dirty || this.editTimer)) void this.saveNow().then(() => this.autoSync()); });
    window.addEventListener("beforeunload", (e) => { if (this.open?.dirty) { void this.saveNow(); e.preventDefault(); } });
    // Demo: only the vault in the link, so a second tab opened on ?demo gets the doors (to play another person).
    // an invite link (#invite=…): its join page, filled in; the invite leaves the address bar
    const opened = () => {
      if (!location.hash.startsWith("#invite=")) return null; // not #view (the skip link)
      const got = readInvite(location.hash);
      history.replaceState(null, "", location.pathname + location.search);
      return got;
    };
    window.addEventListener("hashchange", () => { const got = opened(); if (got) void this.home("join", "", got); });
    const link = opened();
    const want = new URLSearchParams(location.search).get("vault") ?? (DEMO ? null : localStorage.getItem(LAST));
    if (link) await this.home("join", "", link);
    else if (want && (await vaultNames()).includes(want)) await this.openVault(want);
    else await this.home();
  }

  // ---------------------------------------------------------------- vaults in this browser, and the 3 doors
  /** The vault chooser, as Obsidian's: the vaults left, "Set up syncing" (the plugin's rows) right; with `door`, that way's
   *  rows. `name`: a vault here that was never set up, filled in. */
  async home(door: Door | null = null, name = "", link: { code: string; name: string } | null = null): Promise<void> {
    await this.closeVault();
    document.title = "tgsync web";
    document.body.classList.add("no-vault");
    this.drawer(false);
    for (const id of ["ribbon", "side-tabs", "side", "profile", "sync-items"]) $(id).replaceChildren();
    $("status").textContent = "";
    const names = await vaultNames();
    const pane = h("div", { class: "vault-pane" });
    $("view").replaceChildren(h("div", { class: "starter" },
      names.length ? h("ul", { class: "vaults", "aria-label": "Vaults" }, ...names.map((n) => {
        const seen = JSON.parse(localStorage.getItem(`tgsync-web/seen/${n}`) ?? "null") as { files: number; at: number } | null;
        return h("li", {}, h("button", { class: "cover", onclick: () => this.openVault(n) }, h("span", { class: "cover-name", dir: "auto" }, n),
          h("span", { class: "hint" }, seen ? `${seen.files} ${seen.files === 1 ? "file" : "files"} · synced ` : "Not synced yet", seen ? time(seen.at) : null)),
          menu(icon(EllipsisVertical), `More options: ${n}`, [h("button", { class: "danger", onclick: () => void busy(null, () => this.forget(n)) }, icon(Trash), "Remove from this browser")]));
      })) : null, pane));
    if (door) { this.setUp(pane, door, name, link, names); return; }
    const way = (d: Door, title: string, button: string, cls = "") => row(title, "", h("button", { class: cls, onclick: () => void this.home(d, name) }, button));
    const site = (href: string, text: string) => h("a", { href }, text);
    pane.replaceChildren(h("h1", {}, "tgsync"),
      h("p", { class: "lead" }, "Shared notes, end-to-end encrypted, synced through a private Telegram group. No server of our own."),
      h("p", { class: "lead hint" }, DEMO ? "Demo: everything stays in this browser. " : site("?demo", "Try the demo, no account needed"), DEMO ? null : " · ", site("https://github.com/f0x1en/tgsync-web", "Source code")),
      DEMO && !name ? group("Try it", [row("A small project with notes, a diagram and tasks", "", h("button", { onclick: (e: Event) => void busy(e.currentTarget as HTMLButtonElement, () => this.openSample(names)) }, "Open a sample vault"))]) : "",
      group(name ? `Set up syncing: ${name}` : "Set up syncing", [
      way("join", "I have an invite", "Join a vault", "cta"), way("host", "Start a new vault", "Start a vault"), way("backup", "I have a key backup", "Restore keys")]));
  }

  /** Demo: a new vault with the sample notes, open at the first one. */
  private async openSample(names: string[]): Promise<void> {
    let name = "Library project";
    for (let i = 2; names.includes(name); i++) name = `Library project ${i}`;
    await this.enter(name, PERSON, async () => {
      await this.setup.create();
      for (const [p, text] of Object.entries(SAMPLE)) await this.host!.files.write(p, enc.encode(text), Date.now());
    });
    await this.openFile(SAMPLE_START);
  }

  /** One way to set up syncing, in the plugin's rows. Steps already done are not shown. */
  private setUp(pane: HTMLElement, door: Door, preset: string, link: { code: string; name: string } | null, names: string[]): void {
    const account = DEMO ? PERSON || (door === "join" ? "friend" : "") : ""; // demo: who joins in a second tab is someone else
    // who would log in, before any vault is made (no folder: nothing to read)
    const s = this.setup = new VaultSetup("", { cfg: () => null } as unknown as VaultHost, () => account);
    const free = (base: string) => { for (let i = 1; ; i++) { const n = i === 1 ? base : `${base} ${i}`; if (!names.includes(n)) return n; } };
    const nameIn = h("input", { value: preset, maxlength: 60, dir: "auto", "aria-label": "Vault name" });
    const checkName = () => {
      const n = nameIn.value.trim();
      if (!n) { nameIn.focus(); throw new Error("Give the vault a name."); }
      if (!/^[^/\\:*?"<>|.][^/\\:*?"<>|]{0,59}$/.test(n)) throw new Error("Use a name without / \\ : * ? \" < > | and not starting with a dot.");
      if (n !== preset && names.includes(n)) throw new Error(`A vault named ${n} is already in this browser. Pick another name.`);
      return n;
    };
    // joining: no name to invent; the vault's own (from the link), made unique in this browser
    const joinAs = (got: { name: string }) => preset || free(got.name.replace(/[/\\:*?"<>|]/g, " ").replace(/^[\s.]+/, "").trim().slice(0, 50) || "Shared vault");
    const invite = h("input", { value: link?.code ?? "", spellcheck: false, autocomplete: "off", "aria-label": "Invite link" });
    const apiId = h("input", { inputmode: "numeric", "aria-label": "Telegram API id" });
    const apiHash = h("input", { autocomplete: "off", "aria-label": "Telegram API hash" });
    const backup = h("textarea", { rows: 4, spellcheck: false, "aria-label": "Key backup" });
    const pw = h("input", { type: "password", autocomplete: "current-password", "aria-label": "Password" });
    const picked: File[] = [];
    const act = (text: string, cls: string, fn: () => Promise<unknown>, off = false) =>
      h("button", { class: cls, disabled: off, onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, fn) }, text);
    const go = () => {
      const got = link && invite.value.trim() === link.code ? link : readInvite(invite.value);
      if (door === "join") nameIn.value = joinAs(got);
      return this.doorAction(door, { account, checkName, invite: got.code, apiId: apiId.value, apiHash: apiHash.value, picked, backup: backup.value, password: pw.value, hereAlready: names.length > 0 });
    };
    const wide = (r: HTMLElement) => { r.classList.add("wide"); return r; };
    const draw = () => {
      const rows: Kids = [];
      if (door === "join") rows.push(wide(row("Invite link", "", invite, act("Join", "cta", go))),
        link && row("Open in Obsidian", "", h("a", { class: "button", href: `obsidian://tgsync?${new URLSearchParams({ invite: link.code, name: link.name })}` }, "Open")));
      else if (door === "backup") rows.push(wide(row("Key backup", "", backup)), wide(row("Password", "", pw, act("Restore", "cta", go))));
      else {
        rows.push(row("Vault name", "", nameIn), row("Open folder as vault", picked.length ? `${picked.length} files picked.` : "", h("button", { onclick: () => {
          const i = h("input", { type: "file", multiple: true });
          i.webkitdirectory = true;
          i.addEventListener("change", () => { picked.splice(0, picked.length, ...(i.files ?? [])); draw(); });
          i.click();
        } }, "Open")));
        let n = 0;
        if (!s.loggedIn()) {
          if (s.needsApiKey()) rows.push(row(`${++n}. Get a Telegram API key (once)`, "", h("button", { onclick: () => window.open("https://my.telegram.org/apps", "_blank", "noopener,noreferrer") }, "Open my.telegram.org")),
            row("Telegram API id", "", apiId), row("Telegram API hash", "", apiHash));
          rows.push(row(`${++n}. Log in to Telegram`, "", act("Log in", "cta", async () => { await this.logIn({ invite: "", apiId: apiId.value, apiHash: apiHash.value }); toast("Logged in."); draw(); })));
        }
        rows.push(row(n ? `${++n}. Start syncing` : "Start syncing", "", act("Start", s.loggedIn() ? "cta" : "", go, !s.loggedIn())));
      }
      const title = { host: "Start a new vault", join: "Join a vault", backup: "Restore keys from a backup" }[door];
      pane.replaceChildren(h("h1", {}, "tgsync"), group(title, rows, () => void this.home(null, preset)));
    };
    draw();
    (door === "backup" ? backup : door === "join" ? invite : nameIn).focus();
  }

  /** A door's button: log in if needed, then start, join or restore. The vault appears only if it works. */
  private async doorAction(door: Door, d: { account: string; checkName: () => string; invite: string; apiId: string; apiHash: string;
    picked: File[]; backup: string; password: string; hereAlready: boolean }): Promise<void> {
    const logIn = async (invite = "") => { if (!this.setup.loggedIn()) await this.logIn({ invite, apiId: d.apiId, apiHash: d.apiHash }); };
    if (door === "host") {
      await this.enter(d.checkName(), d.account, async () => {
        await logIn();
        await this.setup.create();
        if (d.picked.length) await this.importFiles(d.picked, true);
      });
      toast("Vault started.");
      return;
    }
    if (door === "join") {
      const code = d.invite.trim();
      if (!code) throw new Error("Paste the invite your friend sent you.");
      try { decodeInvite(code); } catch { throw new Error("That is not a whole tgsync invite. Copy all of it from the message, and paste it again."); }
      await this.enter(d.checkName(), d.account, async () => { await logIn(code); await this.setup.join(code); }, true);
      return;
    }
    const b = await readBackup(d.backup, d.password);
    const set = new Set<string>();
    for (const n of await vaultNames()) if (await new VaultHost(n).load()) set.add(n);
    const todo = b.vaults.filter((v) => !set.has(v.name)), skipped = b.vaults.filter((v) => set.has(v.name)).map((v) => v.name);
    await restoreBackup(new VaultSetup("", { cfg: () => null } as unknown as VaultHost, () => d.account).profile(), b, d.hereAlready);
    if (!todo.length) {
      toast(skipped.length ? `Keys restored. ${skipped.join(", ")} is already here and syncing.` : "Keys restored. Join your vault with its invite: you are in at once.", 15_000);
      if (!skipped.length) await this.home("join");
      return;
    }
    for (const [i, v] of todo.entries()) await this.enter(v.name, d.account, async () => { if (i === 0) await logIn(v.code); await this.setup.join(v.code); }, true);
    if (todo.length > 1) await this.openVault(todo[0].name);
    toast(`Keys restored. ${todo.map((v) => v.name).join(", ")} is back.${skipped.length ? ` ${skipped.join(", ")} was already here: left as it is.` : ""}`, 15_000);
  }

  /** Run a door's action in vault `name` (made for it if new). If it fails before the vault is set up, a vault
   *  made for it goes again; if it works, the vault opens and syncs. `joining`: say how the download goes. */
  private async enter(name: string, account: string, fn: () => Promise<unknown>, joining = false): Promise<void> {
    const fresh = !(await vaultNames()).includes(name);
    this.vault = name;
    this.settings = { ...loadSettings(name), account };
    this.host = new VaultHost(name);
    await this.host.load();
    this.setup = new VaultSetup(name, this.host, () => this.settings.account);
    const said = h("p", { class: "hint", role: "status" }, "Reading the vault from Telegram. This can take a few minutes: keep this tab open.");
    if (joining) document.querySelector(".vault-pane .group")?.append(said);
    const timer = joining ? window.setInterval(() => void this.listFiles().then((f) => { if (f.length) said.textContent = `${f.length} files downloaded so far. Keep this tab open.`; }).catch(() => {}), 2000) : 0;
    try { await fn(); } catch (e) {
      const keep = !fresh || !!this.host.cfg() || this.setup.isWaiting();
      await this.closeVault();
      if (!keep) await (await (await navigator.storage.getDirectory()).getDirectoryHandle(VAULTS_DIR)).removeEntry(name, { recursive: true }).catch(() => {});
      throw e;
    } finally { window.clearInterval(timer); said.remove(); }
    this.saveSettings();
    await this.openVault(name);
    if (this.host?.cfg()) await this.sync(true);
  }

  /** Phones: the files and the vault menu slide over the page. */
  drawer(open: boolean): void {
    document.body.classList.toggle("drawer", open);
    $("menu").setAttribute("aria-expanded", String(open));
  }

  async openVault(name: string): Promise<void> {
    await this.closeVault();
    this.vault = name;
    localStorage.setItem(LAST, name);
    history.replaceState(null, "", `?${DEMO ? `${DEMO_Q}&` : ""}vault=${encodeURIComponent(name)}`);
    this.settings = loadSettings(name);
    const host = this.host = new VaultHost(name);
    await host.load();
    host.onNews(() => this.autoSync());
    host.progress = (verb, done, total, path) => { if (host === this.host) this.showProgress(verb, done, total, path); };
    host.gate = () => this.unpaused ?? Promise.resolve();
    host.beforeWrite = async () => { if (host === this.host) await this.saveNow(); }; // what is typed first: the engine merges it
    // the open note follows its file at once: what is typed before the sync ends must not be saved under the old name
    const move = host.files.move.bind(host.files);
    host.files.move = async (from, to) => { await move(from, to); if (host === this.host && this.open?.path === from) this.open.path = to; };
    this.setup = new VaultSetup(name, this.host, () => this.settings.account);
    if (!this.host.cfg() && !this.setup.isWaiting()) { await this.home(null, name); return; } // never set up: the doors, its name filled in
    document.title = `${name} · tgsync web`;
    try { this.activity = JSON.parse(dec.decode(await host.files.read(LOG_FILE))) as [number, string][]; } catch { /* none yet */ }
    this.show("checking");
    await this.render();
    if (this.settings.paused && host.cfg()) this.pause(); else this.schedule();
    this.autoSync();
  }

  private async closeVault(): Promise<void> {
    await this.saveNow();
    this.stopTimers();
    this.host?.stop(true); // a run still going (or held by a pause) ends at its next file
    this.endPause();
    await this.host?.close();
    this.host = null;
    this.vault = null;
    this.open = null;
    this.editor = null;
    this.settings = { ...DEFAULTS };
    this.state = "checking";
    this.readOnly = false;
    this.activity = [];
    this.logged = this.asked = false;
    this.lastSync = this.lastAsk = this.lastJoinTry = 0;
    this.lastError = this.told = "";
    this.seen.clear();
    this.histories.clear();
    this.query = ""; // a search belongs to the vault it was typed in
    this.sideTab = "files";
    this.closeActivity?.();
    $("meta").replaceChildren();
    $("words").textContent = "";
  }

  saveSettings(): void { if (this.vault) localStorage.setItem(settingsKey(this.vault), JSON.stringify(this.settings)); }

  /** Set up: the workspace. Not yet: join or start. */
  async render(): Promise<void> {
    if (!this.host) return;
    await this.shell();
    if (!this.inside()) { $("side").replaceChildren(); this.tab("tgsync"); await this.renderSetup(); return; }
    await this.refreshTree();
    if (this.open) await this.openFile(this.open.path, this.open.mode);
    else this.welcome();
  }

  /** The window around the note, as Obsidian's: ribbon, sidebar tabs, the vault's name and Settings, the status bar's menu. */
  private async shell(): Promise<void> {
    document.body.classList.remove("no-vault");
    const names = await vaultNames(), set = this.inside();
    $("ribbon").replaceChildren(
      iconButton(PanelLeft, "Toggle left sidebar", () => localStorage.setItem("tgsync-web/left", document.body.classList.toggle("left-closed") ? "0" : "1")),
      ...(set ? [iconButton(FileSearch, "Open quick switcher", () => void this.quickSwitcher())] : []),
      iconButton(RefreshCw, "Sync now", () => { this.drawer(false); void this.sync(true); }));
    const side = (t: "files" | "search", ic: IconNode, label: string) => iconButton(ic, label, () => { this.sideTab = t; void this.shell().then(() => this.refreshTree(true)); }, { "aria-pressed": String(this.sideTab === t) });
    $("side-tabs").replaceChildren(...(set ? [side("files", Files, "Files"), side("search", Search, "Search")] : []));
    const m = menu(h("span", { class: "vm" }, icon(ChevronsUpDown), h("span", { id: "vault-name", dir: "auto" }, this.vault ?? "")), `${this.vault}: switch vault`, [
      ...names.filter((n) => n !== this.vault).map((n) => h("button", { dir: "auto", onclick: () => void this.openVault(n) }, icon(Vault), n)), "-",
      h("button", { onclick: () => void this.home() }, "Manage vaults…")]);
    m.id = "vault-menu";
    $("profile").replaceChildren(m, iconButton(Settings, "Settings", () => { this.drawer(false); void this.settingsDialog(); }));
    this.renderActions();
  }

  /** The status bar's menu, as the plugin's: pause, version history, sync activity, settings. */
  private renderActions(): void {
    const b = (ic: IconNode, text: string, fn: () => unknown) => h("button", { onclick: () => { ($("sync-menu") as HTMLDetailsElement).open = false; this.drawer(false); fn(); } }, icon(ic), text);
    $("sync-items").replaceChildren(...(this.inside() ? [this.paused ? b(CirclePlay, "Resume", () => this.resume()) : b(Pause, "Pause", () => this.pause()),
      b(History, "Version history", () => this.historyDialog(this.open?.path)), // no open file: the whole vault
      b(Activity, "Sync activity", () => this.openActivity())] : []), b(Settings, "Sync settings", () => this.settingsDialog()));
  }

  /** The tab's title. */
  private tab(name: string): void { $("tab-name").textContent = name; $("tab-close").hidden = !this.open; }

  /** The invite: a link, and a QR code for a phone's camera. */
  async inviteDialog(): Promise<void> {
    await this.showText("Invite", this.setup.invite().then((code) => inviteLink(code, this.vault ?? "", `${location.origin}${location.pathname}${DEMO ? "?demo" : ""}`)),
      true);
  }

  // ---------------------------------------------------------------- setup: join or start
  private prompts(): LoginPrompts {
    const need = (v: string | null) => { if (v === null || v === "") throw new Error("Login cancelled."); return v; };
    return {
      phone: async () => need(await ask("Log in to Telegram", "Phone number with country code, like +491701234567.", { type: "tel" })),
      code: async (where) => need(await ask("Log in to Telegram", `Login code. ${where}.`)),
      password: async () => need(await ask("Log in to Telegram", "Two-step verification password.", { type: "password" })),
      // a touch screen is likely the phone itself, which cannot scan its own screen: the number there
      ...(matchMedia("(pointer: coarse)").matches ? {} : { qr: () => {
        let pick!: () => void, cancel!: (e: Error) => void, close!: (v: null) => void, done = false;
        const phone = new Promise<void>((ok, no) => { pick = ok; cancel = no; });
        const box = h("div", { class: "qr" }, "Loading…");
        void modal<"phone">("Log in to Telegram", (body, c) => {
          close = c;
          body.append(h("p", {}, QR_HOW), box, h("div", { class: "row end" }, h("button", { onclick: () => c("phone") }, "Use phone number instead")));
        }).then((v) => (v === "phone" ? pick() : done ? undefined : cancel(new Error("Login cancelled."))));
        return { show: (url: string) => box.replaceChildren(qrCanvas(h("canvas"), url)), phone, close: () => { done = true; close(null); } };
      } }),
    };
  }

  private adv(apiId = "", apiHash = ""): Advanced { return { apiId, apiHash, proxy: "", account: this.settings.account }; }

  private async renderSetup(): Promise<void> {
    const waiting = await this.setup.waiting();
    if (waiting) {
      this.show("waiting");
      $("view").replaceChildren(h("div", { class: "setup" }, group("Waiting to be let in", [
        row(h("span", {}, "Your code: ", h("span", { class: "code" }, waiting.code)), "", h("button", { onclick: async () => { this.setup.cancelJoin(); await this.render(); } }, "Cancel"))])));
      return;
    }
    if (this.state === "removed") { this.removedPage(); return; }
    await this.home(null, this.vault!); // never set up (or stopped): the doors, its name filled in
  }

  /** Removed from this vault: ask to come back, or stop syncing it here (the files stay). */
  private removedPage(): void {
    const act = (text: string, cls: string, fn: () => Promise<unknown>) => h("button", { class: cls, onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, fn) }, text);
    $("view").replaceChildren(h("div", { class: "setup" }, group("You were removed from this vault", [row("", "",
      act("Ask to join again", "cta", async () => { this.show((await this.setup.rejoin()) ? "waiting" : "checking"); await this.render(); this.autoSync(); }),
      act("Start over", "", () => this.disconnect()))])));
  }

  /** This vault stops syncing here; its files stay. */
  private async disconnect(): Promise<void> {
    await this.setup.leave();
    this.endPause(); // the pause was this vault's
    Object.assign(this.settings, { paused: false, asks: [], refused: [] });
    this.saveSettings();
    this.activity = [];
    this.logged = false;
    this.open = null;
    this.editor = null;
    this.show("not set up");
    await this.render();
  }

  /** Delete vault `name` and its files from this browser. */
  private async forget(name: string): Promise<void> {
    if (!(await confirmBox("Remove vault", `Delete "${name}" and its files from this browser? Synced files stay in the Telegram group and on other devices. This cannot be undone here.`, "Delete", true))) return;
    (await tabLock(name))(); // open in another tab: not now
    const host = new VaultHost(name), setup = new VaultSetup(name, host);
    if (await host.load()) await setup.leave(); else setup.cancelJoin();
    await (await (await navigator.storage.getDirectory()).getDirectoryHandle(VAULTS_DIR)).removeEntry(name, { recursive: true });
    for (const k of [settingsKey(name), `tgsync-web/seen/${name}`]) localStorage.removeItem(k);
    if (localStorage.getItem(LAST) === name) localStorage.removeItem(LAST);
    history.replaceState(null, "", location.pathname + (DEMO ? `?${DEMO_Q}` : ""));
    await this.home();
  }

  private async logIn(k: { invite: string; apiId: string; apiHash: string }): Promise<void> {
    const own = k.apiId.trim() && k.apiHash.trim();
    if (this.setup.needsApiKey() && !own) {
      let inv;
      try { inv = decodeInvite(k.invite.trim()); } catch {
        throw new Error("Logging in needs a Telegram API key. Starting a vault? Enter your Telegram API id and hash. Joining? Use I have an invite: the invite brings the key.");
      }
      if (isSandboxLink(inv.link)) throw new Error("This is a demo invite: it works only in the browser that made it. Open it in another tab of that browser, with ?demo in the address.");
      if (!inv.api) throw new Error("This invite has no API key (made by an older tgsync). Ask the member for a new invite.");
      saveCreds(this.setup.profile(), { api_id: inv.api[0], api_hash: inv.api[1], proxy: null });
    }
    const me = await this.setup.login(this.adv(k.apiId, k.apiHash), this.prompts());
    localStorage.setItem(meKey(this.setup.profile()), me);
  }

  /** Forget the Telegram login in this browser (and end the session on Telegram's side when reachable). */
  private async logOut(profile = this.setup.profile()): Promise<void> {
    await this.host?.close();
    try {
      const tg = await connect(profile);
      await tg.logOut().catch(() => {});
      await tg.destroy().catch(() => {});
    } catch { /* offline or already logged out: forget it here anyway */ }
    localStorage.removeItem(`tgsync/${profile}/mtcute.session`);
    localStorage.removeItem(meKey(profile));
  }

  // ---------------------------------------------------------------- files
  /** All file paths in the vault (not tgsync's own; `hidden`: dot files too). */
  async listFiles(dir = "", hidden = false): Promise<string[]> {
    if (!this.host) return [];
    const out: string[] = [];
    const { files, dirs } = await this.host.files.list(dir);
    for (const n of files) if ((hidden || !n.startsWith(".")) && !n.endsWith(TMP_SUFFIX)) out.push(dir ? `${dir}/${n}` : n);
    for (const d of dirs) {
      if (d === INTERNAL_DIR || d.startsWith(".tgsync.was-") || (!hidden && d.startsWith("."))) continue;
      out.push(...await this.listFiles(dir ? `${dir}/${d}` : d, hidden));
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  private async listDirs(dir = ""): Promise<string[]> {
    const { dirs } = await this.host!.files.list(dir);
    const out: string[] = [];
    for (const d of dirs.filter((d) => !d.startsWith("."))) { const p = dir ? `${dir}/${d}` : d; out.push(p, ...await this.listDirs(p)); }
    return out;
  }

  /** The left sidebar: the files, or the search (which stays as it is unless `redraw`). */
  async refreshTree(redraw = false): Promise<void> {
    if (!this.host?.cfg() || !this.inside()) return;
    allPaths = await this.listFiles();
    if (this.sideTab === "search") { if (redraw) this.drawSearch(); return; }
    const dirs = await this.listDirs();
    const tree = h("nav", { class: "tree", "aria-label": "Files" });
    this.dropTarget(tree, "");
    const nodes = new Map<string, HTMLElement>([["", tree]]);
    const holder = (d: string): HTMLElement => {
      const had = nodes.get(d);
      if (had) return had;
      const det = h("details", { open: localStorage.getItem(`tgsync-web/open/${this.vault}/${d}`) === "1" }, h("summary", { title: d, dir: "auto", draggable: true,
        ondragstart: (e: DragEvent) => { e.dataTransfer!.setData(DRAG, d); e.dataTransfer!.effectAllowed = "move"; },
        oncontextmenu: (e: MouseEvent) => menuAt(e, [
          h("button", { onclick: () => void this.newNote(d) }, icon(SquarePen), "New note"),
          h("button", { onclick: () => void this.newFolder(d) }, icon(FolderPlus), "New folder"), "-",
          h("button", { onclick: () => void this.moveDialog(d) }, icon(FolderOutput), "Move folder to…"),
          h("button", { onclick: () => void this.rename(d) }, icon(TextCursorInput), "Rename…")]) }, baseName(d)));
      this.dropTarget(det, d);
      det.addEventListener("toggle", () => localStorage.setItem(`tgsync-web/open/${this.vault}/${d}`, det.open ? "1" : "0"));
      nodes.set(d, det);
      holder(dirOf(d)).append(det);
      return det;
    };
    for (const d of dirs) holder(d); // folders before files, as Obsidian lists them
    for (const p of allPaths) holder(dirOf(p)).append(this.fileItem(p));
    $("side").replaceChildren(h("div", { class: "side-tools" },
      iconButton(SquarePen, "New note", () => void this.newNote()),
      iconButton(FolderPlus, "New folder", () => void this.newFolder()),
      iconButton(ChevronsDownUp, "Collapse all", () => { for (const d of tree.querySelectorAll("details")) d.open = false; }),
      menu(icon(Ellipsis), "More options: import, download", [
        h("button", { onclick: () => this.pickFiles(true) }, icon(FolderInput), "Import a folder"),
        h("button", { onclick: () => this.pickFiles(false) }, icon(FileUp), "Import files"),
        h("button", { onclick: () => void busy(null, () => this.exportZip()) }, icon(Download), "Download as zip"),
      ])), tree);
  }

  private fileItem(path: string): HTMLElement {
    const label = baseName(path), md = /\.md$/i.test(label), dot = label.lastIndexOf(".");
    return h("button", { class: `file${this.open?.path === path ? " active" : ""}`, title: path, dir: "auto", draggable: true,
      ondragstart: (e: DragEvent) => { e.dataTransfer!.setData(DRAG, path); e.dataTransfer!.effectAllowed = "move"; },
      oncontextmenu: (e: MouseEvent) => menuAt(e, this.fileMenu(path)),
      onclick: () => { this.drawer(false); void this.openFile(path); } },
      h("span", { class: "label" }, dot > 0 ? label.slice(0, dot) : label), !md && dot > 0 ? h("span", { class: "ext" }, label.slice(dot + 1)) : null);
  }

  /** What one can do with a file: its "…" menu, and a right click in the list. */
  private fileMenu(path: string): (HTMLElement | "-")[] {
    return [h("button", { onclick: () => void this.rename(path) }, icon(TextCursorInput), "Rename…"),
      h("button", { onclick: () => void this.moveDialog(path) }, icon(FolderOutput), "Move file to…"), "-",
      h("button", { onclick: () => void this.historyDialog(path) }, icon(History), "Open version history"), "-",
      h("button", { class: "danger", onclick: () => void this.remove(path) }, icon(Trash), "Delete file")];
  }

  /** Open a file by name (Ctrl+O). */
  private async quickSwitcher(): Promise<void> {
    const p = await this.suggest(allPaths, "Find a note…");
    if (p !== null) await this.openFile(p);
  }

  /** Ask the browser for files, or a whole folder, and copy them into the vault. */
  private pickFiles(folder: boolean): void {
    const i = h("input", { type: "file", multiple: true });
    if (folder) i.webkitdirectory = true;
    i.addEventListener("change", () => void busy(null, () => this.importFiles([...(i.files ?? [])], folder)));
    i.click();
  }

  /** Copy files into the vault; a .zip is unpacked; a folder keeps its inner layout. */
  async importFiles(list: File[], folder: boolean, into = ""): Promise<void> {
    const f = this.host!.files;
    const ignored = makeIgnore(); // built-in rules: .git/, .trash/, editor swap files, Obsidian's cache: never synced, so not copied
    const bad = (p: string) => p.split("/").some((x) => x === INTERNAL_DIR || x === ".." || x === "") || ignored(p);
    let n = 0, seen = 0;
    for (const file of list) {
      if (list.length >= 20 && ++seen % 20 === 0) progress(`Importing ${seen} / ${list.length} files`);
      const rel = (into ? `${into}/` : "") + (folder ? file.webkitRelativePath.split("/").slice(1).join("/") : file.name);
      if (!rel || bad(rel)) continue;
      if (!folder && /\.zip$/i.test(file.name)) {
        for (const [p, data] of Object.entries(unzipSync(new Uint8Array(await file.arrayBuffer())))) {
          if (p.endsWith("/") || bad(p)) continue;
          await f.write(into ? `${into}/${p}` : p, data, Date.now()); n++;
        }
        continue;
      }
      await f.write(rel, new Uint8Array(await file.arrayBuffer()), Date.now()); n++;
    }
    toast(`Imported ${n} files.`);
    await this.render();
    this.edited();
  }

  async exportZip(): Promise<void> {
    await this.saveNow();
    const files: Record<string, Uint8Array> = {};
    for (const p of await this.listFiles("", true)) files[p] = await this.host!.files.read(p);
    const url = URL.createObjectURL(new Blob([zipSync(files)], { type: "application/zip" }));
    h("a", { href: url, download: `${this.vault}.zip` }).click();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  /** The search tab: file names and text, as one types. */
  private drawSearch(): void {
    const found = h("div", { class: "results", "aria-live": "polite" });
    let timer = 0, asked = 0;
    const run = async () => {
      const mine = ++asked, q = this.query.trim().toLowerCase(), host = this.host;
      if (!q || !host) { found.replaceChildren(); return; }
      await this.saveNow();
      const hits: HTMLElement[] = [];
      for (const p of allPaths) {
        const lines = isText(p) ? dec.decode(await host.files.read(p).catch(() => new Uint8Array())).split("\n").filter((l) => l.toLowerCase().includes(q)) : [];
        if (mine !== asked) return; // typed on
        if (!lines.length && !p.toLowerCase().includes(q)) continue;
        const open = () => { this.drawer(false); void this.openFile(p); };
        hits.push(h("div", { class: "result" }, h("button", { class: "file", title: p, dir: "auto", onclick: open }, h("span", { class: "label" }, p.replace(/\.md$/i, "")), h("span", { class: "count" }, String(lines.length))),
          ...lines.slice(0, 3).map((l) => h("button", { class: "match", dir: "auto", onclick: open }, l.trim().slice(0, 160)))));
      }
      found.replaceChildren(h("p", { class: "hint" }, hits.length ? `${hits.length} ${hits.length === 1 ? "result" : "results"}` : "No matches found."), ...hits);
    };
    const box = h("input", { type: "search", placeholder: "Search…", "aria-label": "Search", value: this.query, dir: "auto", oninput: () => {
      this.query = box.value;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void busy(null, run), 200);
    } });
    $("side").replaceChildren(h("label", { class: "find" }, icon(Search), box), found);
    box.focus();
    void busy(null, run);
  }

  /** No file open, as Obsidian's empty tab. */
  private welcome(): void {
    this.tab("New tab");
    $("meta").replaceChildren();
    $("words").textContent = "";
    $("view").replaceChildren(h("div", { class: "empty" },
      h("button", { class: "link", onclick: () => void this.newNote() }, "Create new note (Alt + N)"),
      allPaths.length ? h("button", { class: "link", onclick: () => void this.quickSwitcher() }, "Go to file (Ctrl + O)")
        : h("button", { class: "link", onclick: () => this.pickFiles(true) }, "Import a folder")));
  }

  private blobCache = new Map<string, Promise<string>>();
  private freeBlobs(): void { for (const u of this.blobs) URL.revokeObjectURL(u); this.blobs = []; this.blobCache.clear(); }

  /** A URL for a vault file, made once per file while the same note is open. */
  private blobUrl(path: string): Promise<string> {
    let u = this.blobCache.get(path);
    if (!u) { u = this.makeBlob(path); this.blobCache.set(path, u); }
    return u;
  }

  private async makeBlob(path: string): Promise<string> {
    const type = MIME[ext(path)] ?? (IMG_EXT.test(path) ? `image/${ext(path).replace("jpg", "jpeg")}` : "application/octet-stream");
    const u = URL.createObjectURL(new Blob([await this.host!.files.read(path) as Uint8Array<ArrayBuffer>], { type }));
    this.blobs.push(u);
    return u;
  }

  async openFile(path: string, mode: "edit" | "preview" = this.open?.mode ?? (localStorage.getItem("tgsync-web/mode") === "preview" ? "preview" : "edit")): Promise<void> {
    if (this.open?.path !== path) await this.saveNow();
    if (this.editor && this.open) this.histories.set(this.open.path, savedState(this.walk?.top ?? this.editor.state));
    this.walk = null;
    const st = await this.host!.files.stat(path);
    if (st?.type !== "file") { this.open = null; this.editor = null; this.welcome(); return; }
    this.freeBlobs();
    const bar = (extra: Kids) => h("div", { class: "filebar" },
      h("span", { class: "crumbs", dir: "auto", title: path }, dirOf(path) ? `${dirOf(path).replaceAll("/", " / ")} / ` : "", h("strong", {}, baseName(path).replace(/\.md$/i, ""))),
      ...extra, menu(icon(EllipsisVertical), "More options", this.fileMenu(path)));
    if (!isText(path)) {
      this.open = { path, base: "", dirty: false, mode };
      this.editor = null;
      const url = await this.blobUrl(path);
      const e = ext(path);
      const body = IMG_EXT.test(path) ? h("img", { src: url, alt: path, class: "media" })
        : e === "pdf" ? h("iframe", { src: url, class: "media pdf", title: path })
          : /^(mp3|wav|ogg|m4a)$/.test(e) ? h("audio", { src: url, controls: true })
            : /^(mp4|webm|mov)$/.test(e) ? h("video", { src: url, controls: true, class: "media" })
              : h("p", {}, "No preview for this kind of file.");
      $("view").replaceChildren(bar([]), h("div", { class: "page" }, body, h("p", {}, h("a", { href: url, download: baseName(path) }, "Download"))));
      this.tab(baseName(path));
      this.showMeta();
      void this.refreshTree();
      return;
    }
    const text = dec.decode(await this.host!.files.read(path));
    if (this.editor && this.open?.path === path && this.open.dirty) { await this.saveNow(); return this.openFile(path, mode); } // typed while it loaded
    this.open = { path, base: text, dirty: false, mode };
    this.editor?.destroy();
    this.editor = null;
    const ed = h("div", { class: "editor" });
    if (mode === "edit") {
      const view = createEditor(ed, text, {
        change: (now) => {
          if (this.walk) { // typing on an older version: it becomes the newest, as a restore does
            const w = this.walk;
            this.walk = null;
            $("meta").replaceChildren(`Editing version ${w.revs.length - w.i} of ${w.revs.length}`);
          }
          this.showWords(now);
          if (!this.open || now === this.open.base) return; // a sync put new text in: nothing typed
          this.open.dirty = true;
          window.clearTimeout(this.saveTimer);
          this.saveTimer = window.setTimeout(() => void this.saveNow().then(() => this.edited()), 800);
        },
        image: async (target, wiki) => {
          let raw = target;
          if (!wiki) try { raw = decodeURIComponent(target); } catch { /* as written */ }
          if (/^[a-z]+:/i.test(raw)) return null; // no outside pictures: loading them would tell their site who reads the note
          const near = wiki ? null : joinPath(dirOf(path), raw);
          const p = near && allPaths.includes(near) ? near : resolveLink(raw);
          return p ? this.blobUrl(p) : null;
        },
        open: (target) => void this.openOrMake(target),
        render: (md) => renderMarkdown(md),
        attach: (files) => this.attach(files, path),
        save: () => void this.saveNow().then(() => this.sync(true)),
        undo: () => { if (this.walk || !undo(view)) void this.stepVersion(1); return true; },
        redo: () => { if (this.walk) void this.stepVersion(-1); else redo(view); return true; },
      }, { vim: localStorage.getItem("tgsync-web/vim") === "1", saved: this.histories.get(path), readOnly: this.readOnly });
      (ed as unknown as { cmView: EditorView }).cmView = view; // for web/e2e.mjs
      this.editor = view;
    }
    const other = mode === "edit" ? "preview" : "edit";
    const flip = iconButton(mode === "edit" ? BookOpen : Pencil, mode === "edit" ? "Read" : "Edit", () => { localStorage.setItem("tgsync-web/mode", other); void this.saveNow().then(() => this.openFile(path, other)); });
    let body: HTMLElement = ed;
    if (mode === "preview") {
      body = renderMarkdown(text);
      body.addEventListener("click", (e) => {
        const a = (e.target as HTMLElement).closest("a");
        const href = a?.getAttribute("href") ?? "";
        if (href.startsWith("tgsync:")) { e.preventDefault(); void this.openOrMake(decodeURIComponent(href.slice(7))); }
      });
      for (const img of body.querySelectorAll("img")) {
        const [src, size] = (img.dataset.src ?? "").split("#");
        const w = /^\d+$/.test(size ?? "") ? size : /\|(\d+)(?:x\d+)?$/.exec(img.alt)?.[1]; // ![[a.png|200]], ![alt|200](a.png)
        if (w) img.width = Number(w);
        const raw = (() => { try { return decodeURIComponent(src); } catch { return src; } })();
        const near = joinPath(dirOf(path), raw); // a path next to the note first, as Obsidian does
        const p = src.startsWith("tgsync:") ? raw.slice(7) : /^[a-z]+:/i.test(src) ? null
          : near && allPaths.includes(near) ? near : resolveLink(raw) ?? raw;
        if (p && allPaths.includes(p)) void this.blobUrl(p).then((u) => { img.src = u; });
        else img.removeAttribute("src"); // no outside images: loading them would tell their site who reads the note
      }
    }
    const ro = this.readOnly && h("p", { class: "readonly", role: "note" }, "Read-only: you are a viewer in this vault. You get the others' changes; an owner or admin can let you write.");
    $("view").replaceChildren(bar([flip]), ...(ro ? [ro] : []), h("div", { class: "note" }, ...(/\.md$/i.test(path) ? [this.inlineTitle(path)] : []), body), ...(this.editor && !this.readOnly ? [formatBar(this.editor)] : []));
    if (mode === "edit") this.editor?.focus();
    this.tab(baseName(path).replace(/\.md$/i, ""));
    this.showMeta();
    this.showWords(text);
    void this.refreshTree();
  }

  /** The note's name over its text; typing there renames the file, as in Obsidian. */
  private inlineTitle(path: string): HTMLElement {
    const name = baseName(path).replace(/\.md$/i, "");
    const t = h("div", { class: "inline-title", dir: "auto", role: "textbox", "aria-label": "Note title", spellcheck: false, ...(this.readOnly ? { "aria-readonly": "true" } : { contenteditable: "true", tabindex: 0 }),
      onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === "ArrowDown") { e.preventDefault(); if (this.editor) this.editor.focus(); else t.blur(); } else if (e.key === "Escape") { t.textContent = name; t.blur(); } },
      onpaste: (e: ClipboardEvent) => { e.preventDefault(); document.execCommand("insertText", false, (e.clipboardData?.getData("text/plain") ?? "").replace(/\s+/g, " ")); },
      onblur: () => {
        const to = (t.textContent ?? "").replace(/\s+/g, " ").trim();
        if (to === name) return;
        const bad = !to || to.startsWith(".") || BAD_NAME.test(to);
        if (bad && to) toast('File name cannot start with a dot or contain any of these: * " \\ / < > : | ?');
        if (bad) { t.textContent = name; return; }
        const next = `${dirOf(path) ? `${dirOf(path)}/` : ""}${to}.md`;
        void busy(null, async () => { await this.movePath(path, next); if (this.host && await this.host.files.stat(path)) t.textContent = name; }); // the name was taken
      } }, name);
    return t;
  }

  /** "12 words 80 characters" in the status bar. */
  private showWords(text: string): void {
    const n = text.match(/[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
    $("words").textContent = `${n} ${n === 1 ? "word" : "words"} ${text.length} ${text.length === 1 ? "character" : "characters"}`;
  }

  /** In the status bar: which older version is shown, or who changed the file last (from the log this
   *  device already has: nothing is fetched). */
  private showMeta(): void {
    const meta = $("meta"), o = this.open, w = this.walk;
    if (!o) { meta.replaceChildren(); return; }
    if (w) { const r = w.revs[w.i]; meta.replaceChildren(`Version ${w.revs.length - w.i} of ${w.revs.length}, `, time(r.ts), ` by ${r.who}`); return; }
    meta.replaceChildren();
    void this.host!.peek((v) => v.versions(o.path, 1)).then(([r]) => { if (r && this.open === o && !this.walk) meta.replaceChildren("Changed ", time(r.ts), ` by ${r.who}`); }).catch(() => {});
  }

  /** Undo past this session (1) or back toward now (-1), one uploaded version at a time. Versions that read
   *  the same as the text on screen are skipped (the newest upload usually is that text). */
  private async stepVersion(dir: 1 | -1): Promise<void> {
    const view = this.editor, o = this.open;
    if (!view || !o || !this.host) return;
    if (!this.walk) {
      if (dir < 0) return;
      await this.saveNow(); // what is typed is on disk before older text shows: a late save must not write that
      const revs = await this.host.use((v) => v.versions(o.path, Infinity));
      this.walk = { path: o.path, top: view.state, revs, i: -1, texts: new Map() };
    }
    const w = this.walk, here = view.state.doc.toString();
    let i = w.i, text = "";
    for (;;) {
      i += dir;
      if (i < 0) break;
      if (i >= w.revs.length) { toast("This is the first version."); if (w.i < 0) this.walk = null; return; }
      const r = w.revs[i];
      // shortcut: a version that cannot be read (offline, not text) is skipped, not reported
      if (!w.texts.has(r.rev)) w.texts.set(r.rev, await this.host.use((v) => v.versionText(o.path, r.rev)).catch(() => null));
      const t = w.texts.get(r.rev);
      if (t != null && t !== here) { text = t; break; }
    }
    if (this.editor !== view || this.walk !== w) return; // another note, or typing, came first
    w.i = i;
    if (i < 0) { view.setState(w.top); this.walk = null; } else freshState(view, text);
    this.showMeta();
  }

  /** Where new attachments of a note in `noteDir` go: Obsidian's setting (.obsidian/app.json,
   *  attachmentFolderPath: "/" top, "./" the note's folder, "./sub" below it, "folder"), else the top. */
  private async attachmentFolder(noteDir: string): Promise<string> {
    let set = "/";
    try { set = (JSON.parse(dec.decode(await this.host!.files.read(".obsidian/app.json"))) as { attachmentFolderPath?: string }).attachmentFolderPath ?? "/"; } catch { /* no Obsidian settings */ }
    if (set === "/" || set === "") return "";
    if (set === "." || set.startsWith("./")) return joinPath(noteDir, set) ?? "";
    return set.replace(/^\/+|\/+$/g, "");
  }

  /** Store pasted or dropped files for the note `notePath` -> "![[name]]" lines for them. Names never repeat
   *  one already in the vault, so a short ![[name]] always finds this file. */
  private async attach(files: File[], notePath: string): Promise<string> {
    const f = this.host!.files;
    const folder = await this.attachmentFolder(dirOf(notePath));
    const taken = new Set(allPaths.map((p) => baseName(p).toLowerCase()));
    const links: string[] = [];
    for (const file of files) {
      const kind = file.type.split("/")[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") ?? "bin";
      const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14); // as Obsidian: Pasted image 20261202153000.png
      let name = file.name && !/^image\.\w+$/i.test(file.name) ? file.name : `Pasted image ${stamp}.${kind}`; // a screenshot comes as "image.png"
      const dot = name.lastIndexOf(".");
      const [stem, ext2] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
      for (let i = 1; taken.has(name.toLowerCase()); i++) name = `${stem} ${i}${ext2}`;
      taken.add(name.toLowerCase());
      const path = folder ? `${folder}/${name}` : name;
      await f.write(path, new Uint8Array(await file.arrayBuffer()), Date.now());
      allPaths.push(path);
      links.push(`![[${name}]]`);
    }
    this.edited();
    void this.refreshTree();
    return links.join("\n");
  }

  private async openOrMake(target: string): Promise<void> {
    const p = allPaths.includes(target) ? target : resolveLink(target);
    if (p) { await this.openFile(p); return; }
    const path = /\.\w+$/.test(target) ? target : `${target}.md`;
    if (await confirmBox("New note", `"${path}" does not exist yet. Make it?`, "Make it")) {
      await this.host!.files.write(path, new Uint8Array(), Date.now());
      this.edited();
      await this.openFile(path, "edit");
    }
  }

  /** Write what is typed in the open note to the vault. */
  async saveNow(): Promise<void> {
    window.clearTimeout(this.saveTimer);
    const o = this.open;
    if (!o?.dirty || !this.editor || !this.host) return;
    const text = this.editor.state.doc.toString();
    await this.host.files.write(o.path, enc.encode(text), Date.now());
    if (this.open === o) { o.base = text; o.dirty = this.editor?.state.doc.toString() !== text; }
  }

  /** After a sync: the open note may have changed underneath. Unsaved typing is kept on top of the new
   *  text (a 3-way patch); if that cannot apply, the typing goes to a copy next to it and nothing is lost. */
  private async reloadOpen(): Promise<void> {
    const o = this.open;
    if (!o || !this.editor || !isText(o.path) || !this.host) return;
    const st = await this.host.files.stat(o.path);
    if (!st) { toast(`${o.path} was deleted on another device.`); this.open = null; this.editor = null; await this.render(); return; }
    const theirs = dec.decode(await this.host.files.read(o.path));
    if (theirs === o.base) return;
    if (this.walk) { this.editor.setState(this.walk.top); this.walk = null; this.showMeta(); } // back to the current text first
    const mine = this.editor.state.doc.toString();
    const base = o.base;
    o.base = theirs; // before the text changes, so the editor does not take it for typing
    if (mine === base) {
      replaceText(this.editor, theirs);
    } else {
      const merged = applyPatch(theirs, createPatch(o.path, base, mine));
      if (merged !== false) { replaceText(this.editor, merged); o.dirty = true; } else {
        const stamp = new Date().toISOString().slice(0, 16).replace(":", "");
        const copy = /\.\w+$/.test(o.path) ? o.path.replace(/(\.\w+)$/, ` (unsaved ${stamp})$1`) : `${o.path} (unsaved ${stamp})`;
        await this.host.files.write(copy, enc.encode(mine), Date.now());
        replaceText(this.editor, theirs);
        o.dirty = false;
        toast(`${o.path} changed on another device while you typed. Your text is kept in "${copy}".`, 15_000);
        this.edited();
      }
    }
    if (o.dirty) void this.saveNow().then(() => this.edited());
  }

  private folderHere(): string { return this.open ? dirOf(this.open.path) : ""; }

  /** A new "Untitled" note, its title selected to type over, as in Obsidian. */
  async newNote(dir = this.folderHere()): Promise<void> {
    this.drawer(false);
    const at = dir ? `${dir}/` : "", f = this.host!.files;
    let path = `${at}Untitled.md`;
    for (let i = 1; await f.stat(path); i++) path = `${at}Untitled ${i}.md`;
    await f.write(path, new Uint8Array(), Date.now());
    if (dir) localStorage.setItem(`tgsync-web/open/${this.vault}/${dir}`, "1");
    this.edited();
    await this.openFile(path, "edit");
    const t = document.querySelector<HTMLElement>(".inline-title");
    if (t) { t.focus(); getSelection()?.selectAllChildren(t); }
  }

  async newFolder(dir = this.folderHere()): Promise<void> {
    const name = (await ask("New folder", "Folder name", { value: dir ? `${dir}/` : "", ok: "Create" }))?.replace(/^\/+|\/+$/g, "");
    if (!name) return;
    await this.host!.files.mkdir(name);
    localStorage.setItem(`tgsync-web/open/${this.vault}/${dirOf(name)}`, "1");
    this.edited();
    await this.refreshTree();
  }

  async rename(path: string): Promise<void> {
    const to = (await ask("Rename", "File name", { value: path, ok: "Save" }))?.replace(/^\/+|\/+$/g, "");
    if (to && to !== path) await this.movePath(path, to);
  }

  /** Pick a folder for `path` (a file or a folder) and move it there. */
  async moveDialog(path: string): Promise<void> {
    const dirs = ["", ...await this.listDirs()].filter((d) => d !== dirOf(path) && d !== path && !d.startsWith(`${path}/`));
    const to = (await this.suggest(dirs.map((d) => d || "/"), "Type a folder"))?.replace(/^\/$/, "") ?? null;
    if (to !== null) await this.movePath(path, to ? `${to}/${baseName(path)}` : baseName(path));
  }

  /** Told to the next upload, so the others rename their file too, instead of a delete and a new one. */
  private renamed(path: string, old: string): void {
    const m = this.host!.renamed, to = path.normalize("NFC"), was = old.normalize("NFC"), first = m.get(was) ?? was;
    m.delete(was);
    if (first !== to) m.set(to, first);
  }

  /** Move a file, or a folder with everything in it, to `to`. Other devices see it moved at the next sync. */
  async movePath(from: string, to: string): Promise<void> {
    const f = this.host!.files;
    if (to === from) return;
    if (to.startsWith(`${from}/`)) { toast("A folder cannot go inside itself."); return; }
    if (await f.stat(to)) { toast(`${to} already exists.`); return; }
    await this.saveNow();
    const st = await f.stat(from);
    if (!st) return;
    const before = await this.listFiles();
    const moved = new Map((st.type === "file" ? [from] : await this.listFiles(from, true)).map((p) => [p, to + p.slice(from.length)]));
    if (st.type === "file") {
      await f.move(from, to);
      this.renamed(to, from);
    } else {
      const dirs = await this.listDirs(from);
      await f.mkdir(to);
      for (const d of dirs) await f.mkdir(to + d.slice(from.length)); // empty folders come along too
      for (const p of await this.listFiles(from, true)) { await f.move(p, to + p.slice(from.length)); this.renamed(to + p.slice(from.length), p); }
      for (const d of dirs.reverse()) await f.rmdirIfEmpty(d);
      await f.rmdirIfEmpty(from);
    }
    const after = await this.listFiles(), back = new Map([...moved].map(([a, b]) => [b, a]));
    let n = 0;
    for (const p of after.filter((x) => /\.md$/i.test(x))) {
      const text = new TextDecoder().decode(await f.read(p));
      const out = relink(text, back.get(p) ?? p, p, moved, before, after);
      if (out !== text) { await f.write(p, new TextEncoder().encode(out), Date.now()); n++; }
    }
    if (n) toast(`Updated links in ${n} ${n === 1 ? "note" : "notes"}.`);
    if (dirOf(to)) localStorage.setItem(`tgsync-web/open/${this.vault}/${dirOf(to)}`, "1"); // show where it went
    if (this.open && (this.open.path === from || this.open.path.startsWith(`${from}/`))) this.open.path = to + this.open.path.slice(from.length);
    this.edited();
    await this.render();
  }

  /** `el` takes drops: a file or folder dragged in the list moves into `dir`; files from the computer are imported there. */
  private dropTarget(el: HTMLElement, dir: string): void {
    const ours = (e: DragEvent) => e.dataTransfer?.types.includes(DRAG) || e.dataTransfer?.types.includes("Files");
    el.addEventListener("dragover", (e) => { if (!ours(e)) return; e.preventDefault(); e.stopPropagation(); el.classList.add("drop"); });
    el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget as Node)) el.classList.remove("drop"); });
    el.addEventListener("drop", (e) => {
      if (!ours(e)) return;
      e.preventDefault(); e.stopPropagation(); el.classList.remove("drop");
      const from = e.dataTransfer!.getData(DRAG);
      if (from) { if (dirOf(from) !== dir) void busy(null, () => this.movePath(from, dir ? `${dir}/${baseName(from)}` : baseName(from))); return; }
      const files = [...e.dataTransfer!.files];
      if (files.length) void busy(null, () => this.importFiles(files, false, dir));
    });
  }

  async remove(path: string): Promise<void> {
    if (!(await confirmBox("Delete", `Delete ${path}? Version history can bring it back.`, "Delete", true))) return;
    window.clearTimeout(this.saveTimer);
    await this.host!.files.remove(path);
    this.open = null;
    this.editor = null;
    this.edited();
    await this.render();
  }

  // ---------------------------------------------------------------- sync (as the plugin's src/main.ts)
  pace(): Pace { return Pace.of(this.setup.profile()); }
  pollEvery(): number { return 30_000 * this.pace().now(); }
  /** Set up, let in and not removed: the files show and sync. */
  private inside(): boolean { return !!this.host?.cfg() && !this.setup.isWaiting() && this.state !== "removed"; }
  /** The last sync failed (offline or a problem): the action offered is Try again. */
  private failed(): boolean { return this.state === "offline" || this.state === "error"; }

  private stopTimers(): void {
    window.clearTimeout(this.pollTimer); window.clearTimeout(this.editTimer); window.clearTimeout(this.saveTimer);
    this.editTimer = 0;
  }

  /** (Re)start the look for others' changes (after a pause). */
  schedule(): void {
    window.clearTimeout(this.pollTimer);
    if (this.paused) { this.show("paused"); return; }
    const next = () => { this.pollTimer = window.setTimeout(() => { this.autoSync(); next(); }, this.pollEvery()); };
    next();
    if (this.state === "paused") this.show("checking"); // resuming proves nothing: the next sync says
  }

  edited(): void {
    window.clearTimeout(this.editTimer);
    this.editTimer = window.setTimeout(() => { this.editTimer = 0; this.autoSync(); }, 5000);
  }

  autoSync(): void { if (!this.paused && this.host) void this.sync(false); }

  /** Hold syncing: a run stops before its next file (the one being sent finishes), no new run starts. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.unpaused = new Promise((r) => { this.letGo = r; });
    this.settings.paused = true;
    this.saveSettings();
    this.schedule(); // stops the timer, shows "Sync paused"
    this.renderActions();
  }

  private endPause(): void {
    this.paused = false;
    this.letGo?.();
    this.unpaused = this.letGo = null;
  }

  resume(): void {
    if (!this.paused) return;
    this.endPause();
    this.settings.paused = false;
    this.saveSettings();
    this.schedule();
    if (this.running) this.show("syncing");
    this.renderActions();
    this.autoSync();
  }

  /** The status bar: a request to join first, else its menu (which opens by itself). */
  private clickStatus(e: Event): void {
    if (this.pending.length) { e.preventDefault(); void this.askAccept(this.pending[0]); return; }
    if (this.failed()) toast(this.lastError, 10_000);
  }

  show(state: State): void {
    this.state = state;
    const n = this.pending.length, s = $("status");
    s.textContent = STATUS_TEXT[state] + (this.readOnly && state === "synced" ? " · read-only" : "") + (n ? ` · ${n} waiting to join` : "");
    s.title = this.failed() ? this.lastError : this.readOnly ? "Read-only in this vault (you are a viewer): your changes stay on this device" : "";
    s.dataset.state = state;
    this.settingsUi?.refresh();
    this.drawActivity();
  }

  /** What an upload or download is at now; a big one ("Uploading 120 / 3400 files") shows in the pill too. */
  private showProgress(verb: string, done: number, total: number, path: string): void {
    this.progressNow = { verb, done, total, path };
    if (this.running && !this.paused && this.state !== "syncing") this.show("syncing"); // a file really moves
    this.drawActivity();
    if (total >= 20 && !this.paused) progress(`${verb} ${done} / ${total} files`);
  }

  /** Upload ours, then download others'. One at a time; a request during a run runs once more after it. */
  sync(loud: boolean): Promise<void> {
    if (this.paused && loud) this.resume(); // "Sync now" by hand ends a pause
    if (loud && this.inside()) this.show("syncing"); // on the click, not after the first step
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do { this.again = false; await this.syncOnce(loud); } while (this.again);
    })().finally(() => {
      this.running = this.progressNow = null;
      if (this.host) this.pace().fast = false;
      void this.saveLog();
      this.drawActivity();
    });
    this.drawActivity();
    return this.running;
  }

  private writeChoices(host: VaultHost): Promise<void> {
    const s = this.settings;
    return host.exclusive(() => host.files.write(DEVICE_IGNORE_FILE, enc.encode(deviceIgnore(s.folders, s.skipFolders, s.skip, [], ".obsidian")), Date.now()));
  }

  /** What syncs changed (Settings): save it, write this device's ignore file, sync with the new rules. */
  private saveChoices(): void {
    this.saveSettings();
    void this.writeChoices(this.host!).then(() => this.autoSync(), (e) => toast(msg(e), 10_000));
  }

  private async syncOnce(loud: boolean): Promise<void> {
    const host = this.host;
    if (!host) return;
    if (!(await host.files.stat(DEVICE_IGNORE_FILE))) await this.writeChoices(host); // before the first upload or download
    if (this.state === "removed" && !this.setup.isWaiting()) return; // nothing to sync until asked to join again
    if ((!host.cfg() || this.setup.isWaiting()) && !(await this.finishJoin(loud))) return;
    if (this.paused) this.show("paused");
    else if (loud) this.show("syncing");
    else if (this.state === "not set up" || this.state === "waiting" || this.state === "busy") this.show("checking"); // else as it was, until a file moves (showProgress)
    const pushed = newReport(), pulled = newReport(); // filled in as it goes: a sync cut off tells what it did too
    try {
      if (this.lastAsk) await this.lookForRequests(); // before the files: a request shows in seconds
      await this.saveNow();
      const readOnly = await host.use(async (v) => {
        try {
          await v.pushChanges(undefined, pushed);
          await v.pullChanges(pulled);
          this.setup.remember(v);
          return v.readOnly;
        } finally { this.asked ||= v.asks > 0; }
      });
      if (host !== this.host) return; // switched vaults meanwhile
      const { all, fresh } = this.problems(pushed, pulled, true);
      this.tell(pushed, pulled, loud ? all : fresh, loud);
      await this.record(host, pushed, pulled, fresh);
      await this.showPulled(pushed, pulled);
      if (readOnly !== this.readOnly) {
        this.readOnly = readOnly;
        if (this.open) await this.saveNow().then(() => this.openFile(this.open!.path, this.open!.mode)); // the editor and its banner follow
      }
      if (host !== this.host) return;
      this.lastSync = Date.now();
      this.show(this.paused ? "paused" : "synced"); // paused during the last file: still paused
      if (pushed.pushed || pushed.applied_remote || pulled.applied_remote) this.showMeta(); // who changed the open note last
      this.told = "";
      localStorage.setItem(`tgsync-web/seen/${this.vault}`, JSON.stringify({ files: allPaths.length, at: Math.floor(Date.now() / 1000) })); // for its cover on the home page
      await this.lookForRequests();
    } catch (e) {
      if (host !== this.host) return;
      pushed.skipped.length = pulled.skipped.length = 0; // the next sync finds these again
      const { fresh } = this.problems(pushed, pulled, false);
      this.tell(pushed, pulled, fresh, false);
      await this.record(host, pushed, pulled, fresh);
      await this.showPulled(pushed, pulled);
      if (host !== this.host) return;
      if (e instanceof LockBusy) { this.show("busy"); this.again = false; return; }
      if (e instanceof Stopped) { this.again = false; return; } // Disconnect: leave() takes it from here
      if (e instanceof Yielded) { this.again = true; this.progressNow = null; return; } // a person's action runs now; this sync goes on after it
      this.lastError = msg(e);
      if (/you were removed/.test(this.lastError)) { this.show("removed"); this.open = null; this.editor = null; await this.render(); return; }
      this.show(e instanceof OfflineError || /reach Telegram/i.test(this.lastError) ? "offline" : "error");
      this.note(`Problem: ${this.lastError}`);
      // say it once when sync stops working (the pill alone is easy to miss on a phone), and whenever asked
      if (loud || this.told !== this.lastError) toast(this.lastError, 10_000);
      this.told = this.lastError;
    }
  }

  /** What a sync changed here: the file list and the open note follow (a renamed note stays open under its new name). */
  private async showPulled(pushed: Report, pulled: Report): Promise<void> {
    if (![pulled.written, pulled.deleted, pulled.renamed, pushed.conflicts, pulled.conflicts].some((x) => x.length)) return;
    let moved = false;
    for (const [from, to] of pulled.renamed) {
      const h = this.histories.get(from);
      if (h) { this.histories.delete(from); this.histories.set(to, h); }
      if (this.open?.path === to) moved = true; // openVault's files.move told it
    }
    await this.refreshTree();
    await this.reloadOpen();
    if (moved && this.open) await this.saveNow().then(() => this.openFile(this.open!.path, this.open!.mode)); // its new name in the bar
  }

  private async finishJoin(loud: boolean): Promise<boolean> {
    if (!(await this.setup.waiting())) { this.show("not set up"); return false; }
    if (!loud && Date.now() - this.lastJoinTry < 3 * this.pollEvery()) return false;
    this.lastJoinTry = Date.now();
    this.show("syncing");
    try {
      if (await this.setup.join()) { this.show("waiting"); if (loud) toast("Not let in yet. The vault's owner is asked to let you in."); return false; }
    } catch (e) {
      if (e instanceof LockBusy) { this.show("busy"); return false; }
      this.lastError = msg(e);
      this.show(e instanceof OfflineError || /reach Telegram/i.test(this.lastError) ? "offline" : "error");
      if (loud) toast(this.lastError, 10_000);
      return false;
    }
    toast("You were let in.");
    await this.render();
    return true;
  }

  /** Admins: people asking to join, until let in or refused. */
  get pending(): Ask[] { return this.settings.asks.filter((r) => !this.settings.refused.includes(r.recipient)); }
  /** Admins: people refused whose request is still there: they can still be let in (Settings). */
  get refused(): Ask[] { return this.settings.asks.filter((r) => this.settings.refused.includes(r.recipient)); }

  /** Someone asks to join? Ask at once whether to let them in; the request then waits in the status bar. */
  private async lookForRequests(): Promise<void> {
    if (!this.asked && Date.now() - this.lastAsk < 10 * 60_000 * this.pace().now()) return;
    this.lastAsk = Date.now();
    const host = this.host!;
    let reqs: Ask[];
    try { reqs = await host.use(async (v) => (v.isAdmin ? (await v.pendingRequests()).map(withCode(v.role)) : [])); } catch { return; } // next time
    if (host !== this.host) return;
    this.asked = false;
    const known = new Set(this.pending.map((r) => r.recipient));
    this.setPending(reqs);
    for (const r of this.pending) if (!known.has(r.recipient)) {
      if (Date.now() - this.typed > 30_000 && !document.querySelector("dialog[open]")) void this.askAccept(r);
      else toast(`${named(r.name, r.code)} asks to join. Click here to answer.`, 15_000, () => void this.askAccept(r)); // a window would take the keys typed
    }
  }

  /** The requests in the group now, shown and kept for the next start. */
  private setPending(reqs: Ask[]): void {
    this.settings.asks = reqs;
    this.saveSettings();
    this.show(this.state);
  }

  /** Let in: no longer waiting, nor refused. */
  private decided(r: Ask): void {
    this.settings.refused = this.settings.refused.filter((k) => k !== r.recipient);
    this.setPending(this.settings.asks.filter((p) => p.recipient !== r.recipient));
  }

  private refuse(r: Ask): void {
    this.settings.refused = [...new Set([...this.settings.refused, r.recipient])];
    this.setPending(this.settings.asks);
  }

  /** The problem lines of the last finished sync: told once, not at every sync. */
  private seen = new Set<string>();

  /** What a sync skipped and its problems, each once (push and pull both find them); `fresh`: not told yet. */
  private problems(pushed: Report, pulled: Report, finished: boolean): { all: string[]; fresh: string[] } {
    const all = [...new Set([...[...pushed.skipped, ...pulled.skipped].map((s) => `Skipped: ${s}`), ...[...pushed.problems, ...pulled.problems].map((s) => `Problem: ${s}`)])];
    const fresh = all.filter((s) => !this.seen.has(s));
    this.seen = new Set(finished ? all : [...this.seen, ...all]); // gone, then back: told again
    return { all, fresh };
  }

  private note(text: string): void {
    const last = this.activity.at(-1);
    if (last?.[1] === text) last[0] = Date.now(); // offline for hours: one line, not one per try
    else this.activity.push([Date.now(), text]);
    if (this.activity.length > 500) this.activity.splice(0, this.activity.length - 500);
    this.logged = true;
  }

  private saving: Promise<void> = Promise.resolve();
  /** One write after the other: two at once would share a temp file and damage the log. */
  private saveLog(): Promise<void> {
    return this.saving = this.saving.then(async () => {
      const host = this.host;
      if (!this.logged || !host?.cfg()) return;
      this.logged = false;
      await host.files.write(LOG_FILE, enc.encode(JSON.stringify(this.activity)), Date.now()).catch(() => { this.logged = true; });
    });
  }

  /** One line per file a sync touched, for Sync activity. */
  private async record(host: VaultHost, pushed: Report, pulled: Report, problems: string[]): Promise<void> {
    const here = await Promise.all(pushed.pushed_paths.map((p) => host.files.stat(p)));
    if (host !== this.host) return;
    pushed.pushed_paths.forEach((p, i) => this.note(here[i] ? `Uploaded ${p}` : `Deleted ${p} (the others get the delete)`));
    for (const p of pulled.written) this.note(`Downloaded ${p}`);
    for (const [p, to] of pulled.renamed) this.note(`Renamed ${p} to ${to} (renamed on another device)`);
    for (const p of pulled.deleted) this.note(`Deleted ${p} (deleted on another device)`);
    for (const [p, copy] of [...pushed.conflicts, ...pulled.conflicts]) this.note(`Changed on two devices at once: ${p}; the other version is ${copy}`);
    for (const s of [...pushed.merged, ...pulled.merged, ...problems]) this.note(s);
  }

  /** Only what needs the person's attention; quiet otherwise. */
  private tell(pushed: Report, pulled: Report, problems: string[], loud: boolean): void {
    for (const [p, copy] of [...pushed.conflicts, ...pulled.conflicts]) toast(`${p} was changed on two devices at once. Both versions are kept: the other one is "${copy}".`, 15_000);
    for (const s of problems) toast(s.replace(/^\w+: /, ""), 15_000);
    if (loud) {
      const n = pushed.pushed_paths.length, m = pulled.written.length + pulled.deleted.length + pulled.renamed.length;
      toast(n || m ? [n && `${n} uploaded`, m && `${m} downloaded`].filter(Boolean).join(", ") : "Everything is up to date.");
    }
  }

  // ---------------------------------------------------------------- dialogs (the same windows and words as the plugin's src/ui.ts and src/view.ts)
  /** Show a text to take elsewhere (an invite, a key backup): selected, to copy. It fills in when ready; if it fails, the window closes. */
  private showText(title: string, text: Promise<string>, qr = false): Promise<void | null> {
    return modal<void>(title, (body, close) => {
      const box = h("textarea", { class: "loading", readOnly: true, rows: 4, spellcheck: false, placeholder: "Loading…", "aria-label": title, onfocus: () => box.select() });
      const code = h("div", { class: "qr" });
      body.append(box, ...(qr ? [code] : []), h("div", { class: "row end" }, h("button", { class: "cta", onclick: () => close(null) }, "Done")));
      text.then((t) => {
        box.value = t;
        box.classList.remove("loading");
        if (box.isConnected) { box.focus(); box.select(); }
        if (qr) code.append(qrCanvas(h("canvas"), t, 4, "QR code of the invite link"));
      }, (e) => { close(null); toast(msg(e), 15_000); });
    });
  }

  /** Requests with a window open now: one window per request. */
  private asking = new Set<string>();

  /** "Someone asks to join": let in, or refuse (not asked again). Closed: it waits in the status bar and in Settings. */
  async askAccept(r: Ask): Promise<void> {
    if (this.asking.has(r.recipient)) return;
    this.asking.add(r.recipient);
    const who = named(r.name, r.code);
    await modal<void>(r.fromMe ? `Your device (${r.code}) asks to join this vault` : `${who} asks to join this vault`, (body, close) => {
      const role = roleMenu(letInRoles(r.myRole), firstRole(r), "Role");
      body.append(row("Role", "", role), h("div", { class: "row end" },
        h("button", { class: "cta", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          const as = role.value as Role;
          await this.setup.accept(r, as);
          this.decided(r);
          toast(`${who} is in, as ${ROLE_TEXT[as][0].toLowerCase()}. ${r.fromMe ? "That device" : "Their tgsync"} finishes joining by itself.`);
          this.settingsUi?.reloadTeam();
          close(null);
        }) }, "Let in"),
        h("button", { onclick: () => { this.refuse(r); close(null); } }, "Refuse")));
    });
    this.asking.delete(r.recipient);
  }

  /** Files went back to older versions: show them, and share them (when paused: at Resume). */
  private async putBack(): Promise<void> {
    this.autoSync();
    await this.render();
  }

  /** Version history, as the plugin's: every change by day on the left (of a file or folder, of one person, all or only
   *  changes, or only deleted files), the chosen one on the right with what it changed and one button to put it back.
   *  One person picked: undo all they changed. "…": the folder back to that point. */
  async historyDialog(path = ""): Promise<void> {
    await this.saveNow();
    await modal<void>("Version history", (body, close) => {
      const setup = this.setup, people = new Map<string, string>(); // id -> name, of everyone seen in a list
      const changes = new Map<string, ReturnType<VaultSetup["change"]>>(); // what each change did, read once
      let gen = 0, undoAsked = 0;
      const prefixIn = h("input", { value: path, placeholder: "File or folder", "aria-label": "File or folder", dir: "auto", onchange: () => void draw() });
      const whoIn = h("select", { "aria-label": "Whose changes", onchange: () => void draw() }, h("option", { value: "" }, "Everyone"));
      const whatIn = h("select", { "aria-label": "What", onchange: () => void draw() },
        ...[["all", "All changes"], ["changes", "Only changes"], ["deleted", "Deleted files"]].map(([v, t]) => h("option", { value: v }, t)));
      const undoBar = h("div"), list = h("div", { class: "panes" });
      const show0 = row("Show", "", prefixIn, whoIn, whatIn);
      show0.classList.add("filters");
      body.append(show0, undoBar, list);

      const change = (r: Row) => {
        const k = `${r.path}\n${r.rev}`, had = changes.get(k);
        if (had) return had;
        const c = setup.change(r.path, r.rev, r.first);
        changes.set(k, c);
        const drop = () => { if (changes.get(k) === c) changes.delete(k); }; // a failed read is tried again at the next click
        c.then((x) => { if (x.later) drop(); }, drop);
        return c;
      };

      /** The list again, as the filters say now; a list still loading for older filters is dropped. */
      const draw = async (): Promise<void> => {
        const now = ++gen, prefix = prefixIn.value.trim(), by = whoIn.value, what = whatIn.value, only = what === "deleted";
        changes.clear(); // a new list may know more (a version now on this device)
        void drawUndo(by, prefix);
        await panes<Row>(list, async (fresh) => {
          const rows: Row[] = only // the filters apply before the newest 200 are taken
            ? (await setup.deleted(fresh, prefix, by)).map((d) => ({ rev: d.del, ts: d.ts, who: d.who, by: d.by, op: "delete", path: d.path, copy: null }))
            : await setup.history(prefix, fresh, what === "changes" ? ["delete", "rmdir", "mkdir"] : [], by, ONE_CHANGE);
          if (now !== gen) throw new Error("stale");
          for (const r of rows.filter((x) => x.op === "put" || x.op === "delete").slice(0, 3)) void change(r).catch(() => {}); // read ahead: the first clicks wait for nothing
          const n = people.size;
          for (const r of rows) if (!people.has(r.by)) people.set(r.by, r.who); // shortcut: lists people among the newest 200 changes; a full list needs the core's names
          if (people.size !== n) {
            whoIn.replaceChildren(h("option", { value: "" }, "Everyone"),
              ...[...people].map(([id, name]) => h("option", { value: id, selected: id === by }, `${name} · ${id.slice(0, 4)}-${id.slice(4, 8)}`)));
          }
          return rows;
        }, {
          key: (r) => r.rev, group: (r) => day(r.ts), unit: only ? "file" : "change",
          label: (r) => `${hour(r.ts)} · ${r.who} ${VERB[r.op] ?? r.op} ${r.path}`,
          empty: only ? "No deleted files here." : by ? `No changes by ${people.get(by) ?? "them"} here.` : "No changes here yet.",
          open: (r, view, live) => show(r, prefix, view, live),
          many: { can: (r) => r.op === "put" || r.op === "delete", open: showMany },
        }).catch((e) => { if (now === gen) list.replaceChildren(h("p", {}, `Could not load the history: ${msg(e)}`)); });
      };

      /** Several changes chosen: which, and one button to put them all back. */
      const showMany = (rows: Row[], view: HTMLElement): void => {
        const only = rows.every((r) => r.op === "delete");
        view.append(h("div", { class: "row head" }, h("div", { class: "grow" }, `${rows.length} selected`),
          h("div", { class: "row" }, h("button", { class: only ? "cta" : "", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => putBackMany(rows, only)) }, only ? "Bring back" : "Restore"))),
        ...rows.map((r) => h("div", { class: "hint", dir: "auto" }, r.now ?? r.path)));
      };

      const putBackMany = async (chosen: Row[], only: boolean): Promise<void> => {
        const to = (r: Row) => r.now ?? r.path; // renamed since: the note as it is called now
        // one file chosen twice: its newest chosen version (the list is newest first)
        const rows = chosen.filter((r, i) => chosen.findIndex((x) => to(x) === to(r)) === i), many = (n: number) => (n === 1 ? "1 file" : `${n} files`);
        if (!(await confirmBox(`${only ? "Bring back" : "Restore"} ${many(rows.length)}?`, [`${few(rows.map((r) => (r.op === "put" ? `${to(r)} (${when(r.ts)})` : to(r))))}.`,
          rows.length < chosen.length && "A file selected more than once: its newest selected version.", EVERYONE].filter(Boolean).join(" "), only ? "Bring back" : "Restore", true))) return;
        const failed: string[] = [];
        for (const r of rows) try {
          const rev = r.op === "put" ? r.rev : (await change(r)).prev;
          if (!rev) throw new Error("never uploaded");
          await setup.restore(to(r), rev);
        } catch (e) { failed.push(`${to(r)}: ${msg(e)}`); }
        await this.putBack();
        const done = rows.length - failed.length;
        toast([done && `${many(done)} ${only ? "brought back" : "restored"}.`, failed.length && `Not ${only ? "brought back" : "restored"}: ${few(failed)}`].filter(Boolean).join(" "), failed.length ? 15_000 : 5000);
        void draw();
      };

      /** One person picked, and you may undo their changes (owners: anyone; admins: editors and viewers): Undo all. */
      const drawUndo = async (by: string, prefix: string): Promise<void> => {
        const asked = ++undoAsked;
        undoBar.replaceChildren();
        if (!by) return;
        const m = await setup.members().catch(() => null);
        if (asked !== undoAsked || !m) return; // filters changed meanwhile: a later call draws it
        const me = m.members.find((x) => x.you), x = m.members.find((x) => x.id === by), name = people.get(by) ?? x?.name ?? "them";
        if (x?.you || !(me?.role === "owner" || (me?.role === "admin" && (!x || x.role === "editor" || x.role === "viewer")))) return;
        undoBar.replaceChildren(row(`Undo all of ${name}'s changes${prefix ? ` in ${prefix}` : ""}`, "",
          h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => undoAll(by, name, prefix)) }, "Undo all")));
      };

      const undoAll = async (by: string, name: string, prefix: string): Promise<void> => {
        const under = inside(prefix), plan = await setup.undoMember(by, 0, true);
        const paths = plan.files.map((f) => f.path).filter(under), kept = plan.kept.filter(under);
        const failed = plan.failed.filter((f) => under(f.slice(0, f.indexOf(": "))));
        if (!paths.length) { toast(`Nothing of ${name}'s to undo${prefix ? ` in ${prefix}` : ""}.`); return; }
        const desc = [`${paths.length === 1 ? "1 file goes" : `${paths.length} files go`} back to before ${name} changed ${paths.length === 1 ? "it" : "them"}: ${few(paths)}.`,
          kept.length && `Kept (others changed them later): ${few(kept)}.`, failed.length && `Cannot be undone: ${few(failed)}.`, EVERYONE].filter(Boolean).join(" ");
        if (!(await confirmBox(`Undo ${name}'s changes?`, desc, "Undo", true))) return;
        const done = await setup.undoMember(by, 0, false, paths);
        for (const f of done.failed) toast(`Not undone: ${f}`, 15_000);
        const n = done.restored.length + done.removed.length;
        await this.putBack();
        toast(`${name}'s changes are undone in ${n === 1 ? "1 file" : `${n} files`}.`);
        close(null);
      };

      /** The right pane, at once: what the change was, its buttons and "…" (Go back to here); what it did fills in. */
      const show = (r: Row, prefix: string, view: HTMLElement, live: () => boolean): void => {
        const at = when(r.ts), out = h("div", { class: "diff", dir: "auto" }), buttons = h("div", { class: "row" });
        const say = (text: string) => out.append(h("p", {}, text)), plain = (text: string) => out.append(h("div", {}, text));
        if (r.op === "put") buttons.append(h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          if (!(await confirmBox("Restore this version?", EVERYONE, "Restore", true))) return;
          const to = r.now ?? r.path; // renamed since: the note as it is called now
          await setup.restore(to, r.rev);
          await this.putBack();
          toast(`${to} is back as of ${at}.`);
          close(null);
        }) }, "Restore"));
        buttons.append(menu(icon(Ellipsis), "More", [h("button", { onclick: () => void busy(null, () => back(prefix, r.rev, at)) }, icon(History), "Go back to here")]));
        view.append(h("div", { class: "row head" }, h("div", { class: "grow" }, h("div", { dir: "auto" }, `${r.who} ${VERB[r.op] ?? r.op} ${r.path}`),
          h("div", { class: "hint" }, `${at}${r.copy ? ` · other version: ${r.copy}` : ""}`)), buttons), out);
        if (r.op !== "put" && r.op !== "delete") return;
        out.append(h("p", { class: "loading" }, "Loading…"));
        change(r).then((c) => {
          if (!live()) return;
          out.replaceChildren();
          const prev = c.prev;
          if (r.op === "delete" && prev) buttons.prepend(h("button", { class: "cta", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
            if (!(await confirmBox(`Bring back ${r.path}?`, EVERYONE, "Bring back", true))) return;
            await setup.restore(r.path, prev);
            await this.putBack();
            toast(`${r.path} is back.`);
            view.replaceChildren(h("p", {}, `${r.path} is back.`));
            void draw(); // the list without it
          }) }, "Bring back"));
          if (r.op === "delete") {
            if (!prev) say("Never uploaded: nothing to bring back.");
            else if (c.before === null) say("No preview.");
            else plain(c.before);
          } else if (c.after === null) say("No preview.");
          else if (c.before === null) plain(c.after);
          else if (!prev) { say("First version."); plain(c.after); } else if (!drawDiff(out, c.before, c.after)) say("No change.");
        }, (e) => { if (live()) out.replaceChildren(h("p", {}, `Could not load it: ${msg(e)}`)); });
      };

      /** `prefix` back as it was right after `rev`, once the person saw what changes. */
      const back = async (prefix: string, rev: string, at: string): Promise<void> => {
        const where = prefix || "the whole vault";
        toast("Checking what changes…");
        const plan = await setup.restoreTo(prefix, rev, true);
        if (!plan.restored.length && !plan.removed.length) { toast(`${where} is already as it was then.`); return; }
        const desc = [`${where} goes back to ${at}.`, plan.restored.length && `Older version: ${few(plan.restored)}.`,
          plan.removed.length && `Removed (made later): ${few(plan.removed)}.`, EVERYONE].filter(Boolean).join(" ");
        if (!(await confirmBox("Go back?", desc, "Go back", true))) return;
        toast(`${where} goes back…`, 60_000);
        const done = await setup.restoreTo(prefix, rev, false);
        for (const f of done.failed) toast(`Not restored: ${f}`, 15_000);
        await this.putBack();
        toast(`${where} is back as of ${at}.`);
        close(null);
      };

      void draw();
    }, "history");
  }

  /** Redraws the Sync activity window, while it is open. */
  private drawActivity: () => void = () => {};

  /** Closes the Sync activity pane; null: it is not open. */
  private closeActivity: (() => void) | null = null;

  /** Sync activity, in the right sidebar: what syncs now, how far it is, how fast, Pause / Speed up, and the log. */
  openActivity(): void {
    if (this.closeActivity) { $("right").focus(); return; }
    const head = h("h4"), said = h("div", { class: "sr", role: "status" }), status = h("div", { class: "hint" });
    const bar = h("progress", { "aria-label": "Sync progress" }), path = h("div", { class: "hint", dir: "auto" }), speed = h("p", { class: "speed" }), buttons = h("div", { class: "row" });
    let filter = "All", shape = "", logged = "";
    const filters = Object.keys(LOG_FILTERS).map((name) => h("button", { onclick: () => { filter = name; drawLog(); } }, name));
    const search = h("input", { type: "search", placeholder: "Search", "aria-label": "Search the log", oninput: () => drawLog() });
    const log = h("div", { class: "log" }), logBox = h("div", {}, h("div", { class: "row log-filters" }, ...filters), search, log);
    const drawLog = () => {
      const all = this.activity, q = search.value.trim().toLowerCase(), key = [all.length, all.at(-1)?.[0], filter, q].join();
      if (key === logged) return;
      logged = key;
      logBox.hidden = !all.length;
      for (const b of filters) { b.classList.toggle("on", b.textContent === filter); b.setAttribute("aria-pressed", String(b.textContent === filter)); }
      log.replaceChildren(...[...all].reverse().filter(([, t]) => LOG_FILTERS[filter](t) && (!q || t.toLowerCase().includes(q)))
        .map(([t, text]) => h("div", { dir: "auto", class: text.startsWith("Problem") ? "problem" : "" }, `${logTime(t)}  ${text}`)));
    };
    const drawSpeed = () => {
      const pace = this.pace(), f = pace.now(), wait = Math.ceil((pace.until - Date.now()) / 1000);
      speed.textContent = (this.paused ? "Paused." : pace.fast ? "Sped up until this sync ends."
        : f > 1 ? `${Math.round(f * 10) / 10}x slower: Telegram asked to slow down.` : "Normal speed.") + (wait > 0 ? ` Telegram wait: ${wait} s.` : "");
    };
    this.drawActivity = () => {
      const now = this.progressNow;
      head.textContent = now ? `${now.verb} ${now.done} / ${now.total} files` : STATUS_TEXT[this.state];
      if (said.textContent !== STATUS_TEXT[this.state]) said.textContent = STATUS_TEXT[this.state];
      status.textContent = [this.failed() && this.lastError, this.lastSync && `last synced ${ago(this.lastSync / 1000)}`].filter(Boolean).join(" · ");
      bar.hidden = path.hidden = !now;
      if (now) { bar.max = now.total; bar.value = now.done; path.textContent = now.path; }
      drawSpeed();
      const fast = !this.paused && !!this.running && !this.pace().fast, again = !this.paused && !this.running, next = [this.paused, fast, again, this.failed()].join();
      if (next !== shape) { // the same buttons stay (and keep focus)
        shape = next;
        const had = buttons.contains(document.activeElement) ? document.activeElement!.textContent : null;
        const b = (text: string, fn: () => void, cls = "") => h("button", { class: cls, onclick: fn }, text);
        buttons.replaceChildren(...(this.paused ? [b("Resume", () => this.resume(), "cta")] : [b("Pause", () => this.pause()),
          ...(fast ? [b("Speed up", () => { this.pace().fast = true; this.drawActivity(); })] : []),
          ...(again ? [b(this.failed() ? "Try again" : "Sync now", () => void this.sync(true))] : [])]));
        if (had !== null) { const bs = [...buttons.querySelectorAll("button")]; (bs.find((x) => x.textContent === had) ?? bs[0])?.focus(); }
      }
      drawLog();
    };
    logBox.hidden = true;
    const timer = window.setInterval(drawSpeed, 1000); // the Telegram wait counts down
    this.closeActivity = () => {
      window.clearInterval(timer);
      this.drawActivity = () => {};
      this.closeActivity = null;
      $("right").hidden = true;
      $("right").replaceChildren();
    };
    $("right").replaceChildren(h("header", {}, icon(RefreshCw), h("strong", {}, "Sync activity"), iconButton(X, "Close Sync activity", () => this.closeActivity?.())),
      h("div", { class: "pane", tabindex: 0 }, head, said, status, bar, path, speed, buttons, logBox));
    $("right").hidden = false;
    this.drawActivity();
  }

  /** The open Settings window: redrawn when what it shows changes. */
  private settingsUi: { refresh: () => void; reloadTeam: () => void } | null = null;

  /** Settings, as Obsidian's window: its tabs left (of Obsidian's own, what a browser has: Appearance, Editor), the plugin's tab
   *  open: the remote vault, status and its action; what syncs, members, history, account and backup. */
  async settingsDialog(): Promise<void> {
    await modal<void>("Settings", (box, close) => {
      let tab = "tgsync";
      const nav = h("nav", { class: "settings-nav", "aria-label": "Settings tabs" }), body = h("div", { class: "settings-pane", tabindex: 0 });
      box.append(nav, body);
      type Team = Awaited<ReturnType<VaultSetup["members"]>>;
      let team: Team | string | null = null, loading = false, shape = "", status: HTMLElement | null = null;
      const shapeNow = () => [this.state === "removed", this.failed(), this.paused, this.readOnly, ...this.pending.map((r) => r.recipient), "", ...this.refused.map((r) => r.recipient)].join();
      const line = () => STATUS_TEXT[this.state] + (this.failed() ? `: ${this.lastError}` : "") + (this.lastSync ? ` · last synced ${ago(this.lastSync / 1000)}` : "");
      const btn = (text: string, fn: () => unknown, cls = "", label?: string) => h("button", { class: cls, "aria-label": label,
        onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => { await fn(); }) }, text);

      const loadTeam = async () => {
        loading = true;
        try {
          const t = await this.setup.members();
          team = t;
          this.setPending(t.waiting); // fresher than the last sync's look
        } catch (e) { team = msg(e); }
        loading = false;
        if (body.isConnected) draw();
      };
      const reloadTeam = () => { void loadTeam(); draw(); };

      const members = (): Kids => {
        if (team === null) return [row("Members", "Loading…")];
        if (typeof team === "string") return [row("Could not load members", team, btn("Try again", reloadTeam))];
        const me: Role = team.members.find((m) => m.you)?.role ?? "editor";
        return [row(`${team.members.length} ${team.members.length === 1 ? "member" : "members"}`, loading ? "Checking…" : ""), ...team.members.map((m) => {
          const can = rolesFor(me, m), plain = m.role === "editor" || m.role === "viewer";
          const sel = can.length ? roleMenu(can, m.role, `Role of ${m.name}`) : null;
          sel?.addEventListener("change", async () => {
            sel.disabled = true;
            try {
              await this.setup.setRole(m.id, sel.value as Role);
              toast(`${m.name}'s role is now ${ROLE_TEXT[sel.value as Role][0]}.`);
              reloadTeam();
            } catch (e) { toast(msg(e), 10_000); sel.value = m.role; sel.disabled = false; }
          });
          return row(m.name + (m.you ? " (you)" : ""), ROLE_TEXT[m.role][0], sel, !m.you && (me === "owner" || (me === "admin" && plain)) && btn("Remove…", async () => {
            if (!(await confirmBox(`Remove ${m.name}?`, "They keep what they have, but get nothing new.", "Remove", true))) return;
            await this.setup.remove(m.id);
            toast(`${m.name} was removed.`);
            reloadTeam();
          }, "danger", `Remove… ${m.name}`));
        })];
      };

      const folderRow = (name: string, key: "folders" | "skipFolders") => {
        const list = this.settings[key];
        const set = (next: string[]) => { this.settings[key] = next; this.saveChoices(); draw(); };
        const r = row(name, key === "folders" && list.includes(".") ? "The whole vault (.)" : "", ...list.map((f) => btn(`${f} ×`, () => {
          const at = this.settings[key].indexOf(f);
          set(this.settings[key].filter((x) => x !== f));
          toast(`${f} removed from ${name}. Click here to undo.`, 10_000, () => {
            const now = this.settings[key];
            if (!now.includes(f) && !now.includes(".")) set(f === "." ? ["."] : [...now.slice(0, at), f, ...now.slice(at)]);
          });
        }, "", `${f} ×: remove from ${name}`)), btn("Add…", async () => {
          if (key === "folders" && list.includes(".")) throw new Error("The whole vault syncs already: remove . first to pick folders.");
          const paths = (await this.setup.known().catch(() => null))?.paths ?? [];
          const all = [...(key === "folders" ? ["."] : []), ...await this.allFolders(paths)].filter((f) => !list.includes(f));
          if (!all.length) throw new Error("No other folders in this vault.");
          const f = await this.suggest(all, "Folder");
          if (f === null) return;
          const next = f === "." ? ["."] : [...this.settings[key], f]; // the whole vault takes in every folder
          if (key === "folders" && !(await this.confirmFolder(f, next, paths))) return;
          set(next);
        }, "", `Add… ${name}`));
        r.classList.add("wide");
        return r;
      };

      const synced = (): Kids => {
        const s = this.setup, inNow = s.loggedIn(), me = s.telegramAccount();
        status = h("span", {}, line());
        return [group("", [
          row("Remote vault", "", btn("Disconnect…", async () => {
            if (!(await confirmBox("Disconnect this vault?", "Your files stay here. Others are not affected.", "Disconnect", true))) return;
            await this.disconnect();
            close(null);
            toast("This vault no longer syncs on this device.");
          }, "danger")),
          row(status, !inNow ? "" : this.readOnly ? "Viewer: your changes are not uploaded." : !this.settings.folders.length ? "Nothing syncs yet: add Synced folders." : "",
            ...(!inNow ? [btn("Log in", async () => { await this.logIn({ invite: "", apiId: "", apiHash: "" }); toast("Logged in."); draw(); this.autoSync(); }, "cta")] : [
              ...(this.paused ? [btn("Resume", () => this.resume())] : [btn("Pause", () => this.pause()), btn(this.failed() ? "Try again" : "Sync now", () => this.sync(true))]),
              h("button", { class: "cta", onclick: () => void this.inviteDialog() }, "Invite…")]))]),
          this.pending.length > 0 && group("Waiting to be let in", this.pending.map((r) => row(r.fromMe ? `Your device (${named(r.name, r.code)}) asks to join` : `${named(r.name, r.code)} asks to join`, "",
            h("button", { class: "cta", onclick: () => void this.askAccept(r) }, "Let in…")))),
          this.refused.length > 0 && group("Refused", this.refused.map((r) => row(named(r.name, r.code), "", h("button", { onclick: () => void this.askAccept(r) }, "Let in…")))),
          group("Selective sync", [folderRow("Synced folders", "folders"), folderRow("Excluded folders", "skipFolders"),
            ...Object.entries(KINDS).map(([k, c]) => row(c.name, "", toggle(c.name, !this.settings.skip.includes(k), (on) => {
              const rest = this.settings.skip.filter((x) => x !== k);
              this.settings.skip = on ? rest : [...rest, k];
              this.saveChoices();
            })))]),
          inNow && group("Members", members()),
          group("History", [row("Version history", "", h("button", { "aria-label": "View Version history", onclick: () => void this.historyDialog() }, "View")),
            row("Sync activity", "", h("button", { "aria-label": "View Sync activity", onclick: () => { close(null); this.openActivity(); } }, "View"))]),
          group("Telegram", [row("Telegram account", me ? `${me.name}${me.username ? ` (@${me.username})` : ""} · ID ${me.id}, logged in on this device.` : `${inNow ? "Logged in" : "Logged out"} on this device.`,
            inNow && !DEMO && btn("Log out…", async () => {
              if (!(await confirmBox("Log out of Telegram?", "Syncing stops here until you log in again. Your files stay.", "Log out", true))) return;
              await this.logOut();
              toast("Logged out of Telegram.");
              draw();
            })),
            row("Back up this device's keys", "", btn("Make a backup…", async () => {
              const pw = await ask("Key backup", "Password, at least 8 characters. It cannot be recovered.", { type: "password" });
              if (!pw) return;
              const same = await ask("Key backup", "Type the password again.", { type: "password" });
              if (same === null) return;
              if (same !== pw) throw new Error("The two passwords differ. Try again.");
              void this.showText("Key backup", this.setup.keyBackup(pw));
            }))]),
        ];
      };

      const theme = () => {
        const cur = localStorage.getItem("tgsync-web/theme") ?? "auto";
        return h("select", { "aria-label": "Base color scheme", onchange: (e: Event) => { localStorage.setItem("tgsync-web/theme", (e.target as HTMLSelectElement).value); applyTheme(); } },
          ...[["dark", "Dark"], ["light", "Light"], ["auto", "Adapt to system"]].map(([t, name]) => h("option", { value: t, selected: cur === t }, name)));
      };
      const vim = () => toggle("Vim key bindings", localStorage.getItem("tgsync-web/vim") === "1", (on) => {
        localStorage.setItem("tgsync-web/vim", on ? "1" : "0");
        if (this.open && this.editor) void this.saveNow().then(() => this.openFile(this.open!.path, "edit"));
      });

      const drawNav = () => {
        const item = (t: string, name: string) => h("button", { class: `file${tab === t ? " active" : ""}`, "aria-current": tab === t ? "page" : null, onclick: () => { tab = t; box.classList.remove("at-nav"); drawNav(); draw(); body.scrollTop = 0; } }, name);
        nav.replaceChildren(h("h3", {}, "Options"), item("editor", "Editor"), item("appearance", "Appearance"), h("h3", {}, "Community plugins"), item("tgsync", "tgsync"));
      };
      const draw = () => {
        shape = shapeNow();
        status = null;
        const name = (e: Element | null) => e?.getAttribute("aria-label") ?? e?.textContent, at = body.scrollTop;
        const had = body.contains(document.activeElement) ? name(document.activeElement) : null;
        const shown: Kids = tab === "appearance" ? [group("", [row("Base color scheme", "", theme())])] : tab === "editor" ? [group("", [row("Vim key bindings", "", vim())])]
          : this.inside() ? synced() : [group("", [row(STATUS_TEXT[this.state])])];
        const back = iconButton(ArrowLeft, "All settings", () => box.classList.add("at-nav"));
        back.classList.add("to-nav"); // phones: the tabs are a page of their own
        body.replaceChildren(back, ...shown.filter((x): x is Node => x instanceof Node));
        body.scrollTop = at;
        if (had) [...body.querySelectorAll<HTMLElement>("button, select, input")].find((e) => name(e) === had)?.focus();
      };
      drawNav();
      this.settingsUi = { reloadTeam, refresh: () => { if (shapeNow() !== shape) draw(); else if (status) status.textContent = line(); } };
      draw();
      if (this.inside() && this.setup.loggedIn()) {
        void this.setup.membersNow().then((now) => { if (team === null) { team = now; draw(); } }, () => {}); // this device's copy, at once
        void loadTeam();
      }
    }, "settings");
    this.settingsUi = null;
  }

  /** Every folder here and of these vault `paths`. */
  private async allFolders(paths: string[]): Promise<string[]> {
    const out = new Set(await this.listDirs());
    for (const p of paths) p.split("/").slice(0, -1).forEach((_, i, a) => out.add(a.slice(0, i + 1).join("/")));
    return [...out].filter((f) => f !== ".obsidian" && !f.startsWith(".obsidian/")).sort();
  }

  /** Pick one of these by typing part of it, as Obsidian's switcher (null: none). */
  private suggest(all: string[], placeholder: string): Promise<string | null> {
    return modal<string>(placeholder, (body, close) => {
      let at = 0, hits: string[] = [];
      const list = h("div", { class: "suggest" });
      const draw = () => {
        const q = box.value.trim().toLowerCase();
        hits = all.filter((f) => f.toLowerCase().includes(q)).slice(0, 100); // more: type on
        list.replaceChildren(...hits.map((f, i) => h("button", { class: `file${i === at ? " active" : ""}`, title: f, dir: "auto", tabindex: -1, onclick: () => close(f) }, f.replace(/\.md$/i, ""))),
          ...(hits.length ? [] : [h("p", { class: "hint" }, "No results found.")]));
        list.querySelector(".active")?.scrollIntoView({ block: "nearest" });
      };
      const box = h("input", { type: "text", placeholder, "aria-label": placeholder, dir: "auto", autocomplete: "off", oninput: () => { at = 0; draw(); }, onkeydown: (e: KeyboardEvent) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); at = (at + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % (hits.length || 1); draw(); }
        if (e.key === "Enter" && hits[at] !== undefined) { e.preventDefault(); close(hits[at]); }
      } });
      body.append(box, list);
      draw();
      window.setTimeout(() => box.focus(), 0);
    }, "prompt");
  }

  /** Before folder `f` syncs too: how many files come down, and that the ones here go up. */
  private async confirmFolder(f: string, next: string[], paths: string[]): Promise<boolean> {
    const files = this.host!.files, s = this.settings, vault = await files.stat(".tgsyncignore") ? dec.decode(await files.read(".tgsyncignore")) : "";
    const ig = vaultIgnore(vault, deviceIgnore(next, s.skipFolders, s.skip, [], ".obsidian"));
    const inF = paths.filter((x) => (f === "." || x.startsWith(f + "/")) && !ig(x));
    const n = (await Promise.all(inF.map((x) => files.stat(x)))).filter((here) => !here).length; // only what this device lacks
    return confirmBox(`Sync ${f === "." ? "the whole vault" : f}?`, (n ? `${n === 1 ? "1 file" : `${n} files`} in the vault come${n === 1 ? "s" : ""} down. ` : "") +
      (this.readOnly ? "" : "Your files in it are uploaded for every member and stay in Telegram."), "Sync");
  }
}

void new App().start().catch((e) => { $("view").replaceChildren(h("div", { class: "page" }, h("h1", {}, "Could not start"), h("p", {}, msg(e)))); });
