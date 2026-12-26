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
import { DEMO, VAULTS_DIR, vaultNames, webPlatform } from "./platform.ts";
import { attachFiles, createEditor, format, freshState, replaceText, savedState } from "./editor.ts";
import type { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { createElement as svg, Activity, Bold, ChevronsUpDown, CirclePlay, ImagePlus, Link, List, SquareCheck, Download, Ellipsis, Eye, File, FileText, FileUp, Folder, FolderInput, FolderOutput, FolderPlus, History, Image, Library, Pause, Pencil, Plus, RefreshCw, Search, Settings, TextCursorInput, Trash, Users, type IconNode } from "lucide";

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

/** Long work in the status pill: "Uploading 40 / 300 files". The next state replaces it. */
function progress(text: string): void { $("status").textContent = text; $("status").dataset.state = "syncing"; }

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

/** A small pop-up menu; a choice closes it. "-" is a divider. */
function menu(label: string | Node, title: string, items: (HTMLElement | "-")[]): HTMLElement {
  const d = h("details", { class: "menu" }, h("summary", { title, "aria-label": title }, label));
  d.append(h("div", { class: "menu-list" }, ...items.map((i) => i === "-" ? h("hr") : i)));
  d.addEventListener("click", (e) => { if ((e.target as HTMLElement).closest(".menu-list button")) d.open = false; });
  return d;
}
document.addEventListener("click", (e) => { // a click elsewhere closes open menus
  for (const m of document.querySelectorAll<HTMLDetailsElement>("details.menu[open]")) if (!m.contains(e.target as Node)) m.open = false;
});

/** A dialog; `build` fills it and gets `close(value)`. -> the value (null if dismissed). */
function modal<T>(title: string, build: (body: HTMLElement, close: (v: T | null) => void) => void, size: "" | "wide" | "history" = ""): Promise<T | null> {
  return new Promise((resolve) => {
    const d = h("dialog", { class: size });
    const body = h("div", { class: "body", tabindex: 0 }); // focusable: a long body scrolls with the keyboard too
    const close = (v: T | null) => {
      if (d.contains($("toasts"))) ([...document.querySelectorAll("dialog[open]")].filter((x) => x !== d).pop() ?? document.body).append($("toasts"));
      d.close(); d.remove(); resolve(v);
    };
    d.append(h("header", {}, h("h2", {}, title), h("button", { class: "ghost", "aria-label": "Close", onclick: () => close(null) }, "✕")), body);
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
      h("div", { class: "row end" }, h("button", { type: "button", class: "ghost", onclick: () => close(null) }, "Cancel"), h("button", { type: "submit" }, opts.ok ?? "OK")));
    body.append(form);
    window.setTimeout(() => input.focus(), 0);
  });
}

async function confirmBox(title: string, text: string, ok: string, danger = false): Promise<boolean> {
  return !!(await modal<boolean>(title, (body, close) => {
    body.append(h("p", {}, text), h("div", { class: "row end" },
      h("button", { class: "ghost", onclick: () => close(false) }, "Cancel"),
      h("button", { class: danger ? "danger" : "", onclick: () => close(true) }, ok)));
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
}): Promise<void> {
  el.replaceChildren(h("p", { class: "loading" }, "Loading…"));
  let drawn: string | null = null, chosen = "", asked = 0;
  const draw = (list: R[]) => {
    const keys = list.map(o.key).join("\n");
    if (keys === drawn) return;
    drawn = keys;
    if (!list.length) { el.replaceChildren(h("p", {}, o.empty)); return; }
    const left = h("div", { class: "versions" }), right = h("div", { class: "version" });
    let last: string | null = null, active: HTMLElement | null = null, first: HTMLElement | null = null;
    for (const r of list) {
      const g = o.group(r);
      if (g !== last) {
        last = g;
        const n = list.filter((x) => o.group(x) === g).length;
        left.append(h("div", { class: "day" }, `${g} · ${n} ${o.unit}${n === 1 ? "" : "s"}`));
      }
      const item = h("button", { class: "file", dir: "auto", title: o.label(r), onclick: () => {
        active?.classList.remove("active"); active?.removeAttribute("aria-current");
        item.classList.add("active"); item.setAttribute("aria-current", "true"); active = item; chosen = o.key(r);
        const mine = ++asked;
        right.replaceChildren();
        o.open(r, right, () => mine === asked);
      } }, o.label(r));
      left.append(item);
      if (o.key(r) === chosen) first = item; else first ??= item;
    }
    el.replaceChildren(left, right);
    first?.click(); // the one chosen before, else the newest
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
  checking: "Checking…", synced: "Synced", syncing: "Syncing…", offline: "Offline", paused: "Sync paused", "not set up": "Not set up",
  waiting: "Waiting to be let in", removed: "You were removed", error: "Sync problem", busy: "Open in another tab",
};
type Door = "host" | "join" | "backup";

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
  private filter = "";

  async start(): Promise<void> {
    applyTheme();
    void navigator.storage.persist?.(); // ask the browser not to clear the vault when space runs low
    $("status").addEventListener("click", (e) => this.clickStatus(e));
    $("menu").addEventListener("click", () => this.drawer(!document.body.classList.contains("drawer")));
    document.addEventListener("keydown", (e) => {
      this.typed = Date.now();
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyN" && this.host?.cfg()) { e.preventDefault(); void this.newNote(); return; } // Ctrl+N belongs to the browser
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
  /** The vaults in this browser and the 3 doors (start, join, key backup); with `door`, that door's page.
   *  `name`: a vault here that was never set up, filled in on the door pages. */
  async home(door: Door | null = null, name = "", link: { code: string; name: string } | null = null): Promise<void> {
    await this.closeVault();
    document.title = "tgsync web";
    $("vault-name").textContent = "tgsync web";
    document.getElementById("vault-menu")?.remove();
    $("actions").replaceChildren(h("button", { onclick: () => void this.settingsDialog() }, icon(Settings), "Settings"));
    $("status").textContent = "";
    $("side").replaceChildren();
    document.body.classList.add("no-side");
    this.drawer(false);
    if (door) { await this.doorPage(door, name, link); return; }
    const names = await vaultNames();
    const open = (d: Door, title: string, text: string) => h("button", { class: "door", onclick: () => void this.home(d, name) },
      h("span", { class: "door-title" }, title), h("span", { class: "door-text" }, text));
    $("view").replaceChildren(h("div", { class: "page home" },
      h("h1", {}, names.length ? "Your vaults" : "Notes you share through Telegram"),
      h("p", { class: "lead" }, "A vault is a folder of notes. It lives in this browser and syncs, end-to-end encrypted, through a private Telegram group with your friends."),
      DEMO ? h("p", { class: "note" }, "Demo mode: groups live in this browser, not on Telegram. To play a second person, open a second tab, pick a door and open “Use another account”.") : null,
      names.length ? h("ul", { class: "vaults" }, ...names.map((n) => {
        const seen = JSON.parse(localStorage.getItem(`tgsync-web/seen/${n}`) ?? "null") as { files: number; at: number } | null;
        return h("li", {}, h("button", { class: "cover", onclick: () => this.openVault(n) }, h("span", { class: "cover-name", dir: "auto" }, n),
          h("span", { class: "cover-facts" }, seen ? `${seen.files} ${seen.files === 1 ? "file" : "files"}` : "Not synced yet", seen ? h("span", {}, "synced ", time(seen.at)) : null)));
      })) : null,
      h("h2", { class: "start" }, name ? `Set up ${name}` : names.length ? "Another vault" : "Start here"),
      h("div", { class: "doors" },
        open("host", "Start a new vault", "You own it: it gets a private Telegram group, and you decide who joins."),
        open("join", "Join with an invite", "A member sent you an invite."),
        open("backup", "I have a key backup", "This browser lost your vaults, or this is a new device: the backup brings them back.")),
    ));
  }

  /** One door's page: what it needs, then one button that logs in (if needed) and starts, joins or restores. */
  private async doorPage(door: Door, preset: string, link: { code: string; name: string } | null = null): Promise<void> {
    const names = await vaultNames();
    let account = "";
    // who would log in, before any vault is made (no folder: nothing to read)
    const probe = () => new VaultSetup("", { cfg: () => null } as unknown as VaultHost, () => account);
    const free = (base: string) => { for (let i = 1; ; i++) { const n = i === 1 ? base : `${base} ${i}`; if (!names.includes(n)) return n; } };
    const nameIn = h("input", { value: preset, placeholder: "for example Team notes", maxlength: 60, dir: "auto", "aria-label": "Vault name" });
    const checkName = () => {
      const n = nameIn.value.trim();
      if (!n) { nameIn.focus(); throw new Error("Give the vault a name."); }
      if (!/^[^/\\:*?"<>|.][^/\\:*?"<>|]{0,59}$/.test(n)) throw new Error("Use a name without / \\ : * ? \" < > | and not starting with a dot.");
      if (n !== preset && names.includes(n)) throw new Error(`A vault named ${n} is already in this browser. Pick another name.`);
      return n;
    };
    const invite = h("textarea", { rows: 3, placeholder: "Paste the invite link here", spellcheck: false, "aria-label": "Invite" });
    const apiId = h("input", { inputmode: "numeric", placeholder: "api_id", "aria-label": "API id" });
    const apiHash = h("input", { placeholder: "api_hash", autocomplete: "off", "aria-label": "API hash" });
    const picked: File[] = [];
    const pickNote = h("span", { class: "hint" }, "Optional: an Obsidian vault, say. You can also bring notes in later.");
    const pick = h("button", { class: "quiet", onclick: () => {
      const i = h("input", { type: "file", multiple: true });
      i.webkitdirectory = true;
      i.addEventListener("change", () => { picked.splice(0, picked.length, ...(i.files ?? [])); pickNote.textContent = `${picked.length} files picked: the vault's first upload.`; });
      i.click();
    } }, "Import a folder");
    const backup = h("textarea", { rows: 3, placeholder: "-----BEGIN AGE ENCRYPTED FILE-----", spellcheck: false, "aria-label": "Key backup" });
    const backupFile = h("input", { type: "file", accept: ".txt,text/plain", "aria-label": "Key backup file", onchange: async () => {
      const f = backupFile.files?.[0];
      if (f) backup.value = await f.text();
    } });
    const pw = h("input", { type: "password", autocomplete: "current-password", placeholder: "Its password", "aria-label": "Backup password" });
    const keyBox = h("div", {});
    const login = h("div", { class: "row" });
    const verb = { host: "start", join: "join", backup: "restore" }[door];
    // joining: no name to invent; the vault's own (from the link), made unique in this browser
    const joinAs = (got: { name: string }) => preset || free(got.name.replace(/[/\\:*?"<>|]/g, " ").replace(/^[\s.]+/, "").trim().slice(0, 50) || "Shared vault");
    const go = h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => {
      const got = link ?? readInvite(invite.value);
      if (door === "join") nameIn.value = joinAs(got);
      return this.doorAction(door, {
      account, checkName, invite: door === "join" ? got.code : invite.value, apiId: apiId.value, apiHash: apiHash.value, picked, backup: backup.value, password: pw.value, hereAlready: names.length > 0,
    }); }) });
    const draw = () => { // the parts that depend on the account: logged in? an API key needed?
      const s = probe(), inNow = s.loggedIn();
      go.textContent = inNow ? verb[0].toUpperCase() + verb.slice(1) : `Log in and ${verb}`;
      keyBox.replaceChildren(...(door === "host" && !DEMO && s.needsApiKey() ? [
        h("label", {}, "Your Telegram API key", h("div", { class: "row" }, apiId, apiHash)),
        h("p", { class: "hint" }, "Needed once in this browser. Get it at my.telegram.org: API development tools, create an app (any name).")] : []));
      login.replaceChildren(...(DEMO || !inNow ? [] : [
        h("span", { class: "grow hint", dir: "auto" }, `Logged in as ${localStorage.getItem(meKey(s.profile())) ?? "your Telegram account"}`),
        h("button", { class: "quiet", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          if (!(await confirmBox("Log out", "Log out of Telegram in this browser? Syncing stops until you log in again.", "Log out"))) return;
          await this.logOut(s.profile());
          draw();
        }) }, "Log out")]));
    };
    const other = h("details", { class: "more" }, h("summary", {}, "Use another account"),
      h("label", {}, "Account name. Each name keeps its own Telegram login in this browser; empty is the usual one.",
        h("input", { placeholder: "for example work", onchange: (e: Event) => { account = (e.target as HTMLInputElement).value.trim(); draw(); } })));
    draw();
    const nameField = h("label", {}, "Name in this browser", nameIn);
    const page: Record<Door, [string, string, Node[]]> = {
      host: ["Start a new vault", "You become its owner: it gets its own private Telegram group, and you decide who joins.",
        [nameField, keyBox, h("div", { class: "tools-line" }, pick, pickNote)]],
      join: link ? [`Join ${joinAs(link)}`, "You were invited. Ask to join: one of the vault's admins then lets you in.",
        [h("p", { class: "hint" }, "Using the Obsidian app? ", h("a", { href: `obsidian://tgsync?${new URLSearchParams({ invite: link.code, name: link.name })}` }, "Open in Obsidian"), " instead.")]]
        : ["Join with an invite", "Paste the invite link a member sent you. One of the vault's admins then lets you in.",
        [h("label", {}, "Invite", invite)]],
      backup: ["I have a key backup", "Your vaults come back by name, with your old rights: no one has to let you in. Stop using the old device if you still have it.",
        [h("label", {}, "Key backup (the file, or its text)", backupFile, backup), h("label", {}, "Its password", pw)]],
    };
    const [title, intro, fields] = page[door];
    $("view").replaceChildren(h("div", { class: "page door-page" },
      h("button", { class: "quiet back", onclick: () => void this.home(null, preset) }, "Back"),
      h("h1", {}, title),
      h("p", { class: "hint" }, intro),
      h("div", { class: "panel" }, ...fields, login, h("div", { class: "row end" }, go), other)));
    (door === "backup" ? backupFile : door === "join" ? (link ? go : invite) : nameIn).focus();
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
      toast("Vault started. Invite people with the Invite button.");
      return;
    }
    if (door === "join") {
      const code = d.invite.trim();
      if (!code) throw new Error("Paste the invite your friend sent you.");
      try { decodeInvite(code); } catch { throw new Error("That is not a whole tgsync invite. Copy all of it from the message, and paste it again."); }
      await this.enter(d.checkName(), d.account, async () => { await logIn(code); await this.setup.join(code); });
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
    for (const [i, v] of todo.entries()) await this.enter(v.name, d.account, async () => { if (i === 0) await logIn(v.code); await this.setup.join(v.code); });
    if (todo.length > 1) await this.openVault(todo[0].name);
    toast(`Keys restored. ${todo.map((v) => v.name).join(", ")} is back.${skipped.length ? ` ${skipped.join(", ")} was already here: left as it is.` : ""}`, 15_000);
  }

  /** Run a door's action in vault `name` (made for it if new). If it fails before the vault is set up, a vault
   *  made for it goes again; if it works, the vault opens and syncs. */
  private async enter(name: string, account: string, fn: () => Promise<unknown>): Promise<void> {
    const fresh = !(await vaultNames()).includes(name);
    this.vault = name;
    this.settings = { ...loadSettings(name), account };
    this.host = new VaultHost(name);
    await this.host.load();
    this.setup = new VaultSetup(name, this.host, () => this.settings.account);
    try { await fn(); } catch (e) {
      const keep = !fresh || !!this.host.cfg() || this.setup.isWaiting();
      await this.closeVault();
      if (!keep) await (await (await navigator.storage.getDirectory()).getDirectoryHandle(VAULTS_DIR)).removeEntry(name, { recursive: true }).catch(() => {});
      throw e;
    }
    this.saveSettings();
    await this.openVault(name);
    if (this.host?.cfg()) await this.sync(true);
  }

  /** Phones: the files and the vault menu slide over the page. */
  drawer(open: boolean): void {
    document.body.classList.toggle("drawer", open);
    $("menu").setAttribute("aria-expanded", String(open));
    $("menu").textContent = open ? "✕" : "☰";
  }

  async openVault(name: string): Promise<void> {
    await this.closeVault();
    this.vault = name;
    localStorage.setItem(LAST, name);
    history.replaceState(null, "", `?${DEMO ? "demo&" : ""}vault=${encodeURIComponent(name)}`);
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
    $("vault-name").textContent = name;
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
    this.filter = ""; // a search belongs to the vault it was typed in
  }

  saveSettings(): void { if (this.vault) localStorage.setItem(settingsKey(this.vault), JSON.stringify(this.settings)); }

  /** Set up: the workspace. Not yet: join or start. */
  async render(): Promise<void> {
    if (!this.host) return;
    const inside = this.inside();
    document.body.classList.toggle("no-side", !inside);
    this.renderActions();
    if (!inside) { $("side").replaceChildren(); await this.renderSetup(); return; }
    await this.refreshTree();
    if (this.open) await this.openFile(this.open.path, this.open.mode);
    else this.welcome();
  }

  private renderActions(): void {
    const set = !!this.host?.cfg();
    const b = (ic: IconNode, text: string, fn: () => void, extra: Node | null = null) => h("button", { onclick: () => { this.drawer(false); fn(); } }, icon(ic), text, extra);
    const n = this.pending.length;
    const items = [set && b(RefreshCw, "Sync now", () => void this.sync(true)),
        set && (this.paused ? b(CirclePlay, "Resume", () => this.resume()) : b(Pause, "Pause", () => this.pause())),
        set && b(History, "Version history", () => void this.historyDialog()),
        set && b(Activity, "Sync activity", () => void this.activityDialog()),
        b(Settings, "Settings", () => void this.settingsDialog(), n ? h("span", { class: "badge" }, String(n)) : null),
        b(Library, "All vaults", () => void this.home())].filter((x): x is HTMLButtonElement => !!x);
    document.getElementById("vault-menu")?.remove();
    if (!set) { $("actions").replaceChildren(...items); return; }
    // a working vault: everything about the vault sits in one menu under its name, the files get the room;
    // inviting is the one thing kept in sight, and a request to join shows above the files
    $("actions").replaceChildren(h("button", { class: "invite", onclick: () => { this.drawer(false); void this.inviteDialog(); } }, icon(Users), "Invite"));
    this.renderAsks();
    const m = menu(h("span", { class: "vm" }, h("span", { class: "vm-name", dir: "auto" }, this.vault ?? ""), n ? h("span", { class: "badge" }, String(n)) : null, icon(ChevronsUpDown)),
      `${this.vault}${n ? ` ${n}` : ""}: vault menu`, [...items.slice(0, -1), "-", items[items.length - 1]]);
    m.id = "vault-menu";
    $("vault-name").after(m);
  }

  /** "bob (code) asks to join: Let in…", for admins, above the files. */
  private renderAsks(): void {
    const r = this.pending[0];
    if (!r || !this.host?.cfg()) { $("asks").replaceChildren(); return; }
    $("asks").replaceChildren(h("div", { class: "ask", role: "status" },
      h("p", { dir: "auto" }, h("strong", {}, r.fromMe ? `Your device (${r.code})` : named(r.name, r.code)), " asks to join.", this.pending.length > 1 ? ` ${this.pending.length - 1} more in Settings.` : ""),
      h("button", { onclick: () => { this.drawer(false); void this.askAccept(r); } }, "Let in…")));
  }

  /** The invite: a link, and a QR code for a phone's camera. */
  async inviteDialog(): Promise<void> {
    await this.showText("Invite", this.setup.invite().then((code) => inviteLink(code, this.vault ?? "", `${location.origin}${location.pathname}${DEMO ? "?demo" : ""}`)),
      { qr: true, hint: DEMO ? "Demo invite: it works only in this browser, in another tab." : "" });
  }

  // ---------------------------------------------------------------- setup: join or start
  private prompts(): LoginPrompts {
    const need = (v: string | null) => { if (v === null || v === "") throw new Error("Login cancelled."); return v; };
    return {
      phone: async () => need(await ask("Log in to Telegram", "Phone number, with country code", { hint: "Telegram sends a login code to this number.", placeholder: "+98 912 345 6789", type: "tel", ok: "Send code" })),
      code: async (where) => need(await ask("Log in to Telegram", "Login code", { hint: where, ok: "Log in" })),
      password: async () => need(await ask("Log in to Telegram", "Two-step verification password", { type: "password", ok: "Log in" })),
      // a touch screen is likely the phone itself, which cannot scan its own screen: the number there
      ...(matchMedia("(pointer: coarse)").matches ? {} : { qr: () => {
        let pick!: () => void, cancel!: (e: Error) => void, close!: (v: null) => void, done = false;
        const phone = new Promise<void>((ok, no) => { pick = ok; cancel = no; });
        const box = h("div", { class: "qr" }, "Getting a code from Telegram…");
        void modal<"phone">("Log in to Telegram", (body, c) => {
          close = c;
          body.append(h("p", {}, QR_HOW), box, h("div", { class: "row end" }, h("button", { class: "ghost", onclick: () => c("phone") }, "Use phone number instead")));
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
      $("view").replaceChildren(h("div", { class: "page" },
        h("h1", {}, "Waiting to be let in"),
        h("p", {}, "Your code:"),
        h("p", { class: "code" }, waiting.code),
        h("div", { class: "row" },
          h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => this.sync(true)) }, "Check now"),
          h("button", { class: "ghost", onclick: async () => { this.setup.cancelJoin(); await this.render(); } }, "Cancel")),
      ));
      return;
    }
    if (this.state === "removed") { this.removedPage(); return; }
    await this.home(null, this.vault!); // never set up (or stopped): the doors, its name filled in
  }

  /** Removed from this vault: ask to come back, or stop syncing it here (the files stay). */
  private removedPage(): void {
    const act = (text: string, cls: string, fn: () => Promise<unknown>) => h("button", { class: cls, onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, fn) }, text);
    $("view").replaceChildren(h("div", { class: "page" },
      h("h1", {}, "You were removed from this vault"),
      h("div", { class: "row" },
        act("Ask to join again", "", async () => { this.show((await this.setup.rejoin()) ? "waiting" : "checking"); await this.render(); this.autoSync(); }),
        act("Start over", "quiet", () => this.disconnect()))));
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

  /** Delete the open vault and its files from this browser, then go home. */
  private async forget(): Promise<void> {
    const name = this.vault!;
    await this.closeVault();
    const root = await navigator.storage.getDirectory();
    await (await root.getDirectoryHandle(VAULTS_DIR)).removeEntry(name, { recursive: true });
    localStorage.removeItem(settingsKey(name));
    localStorage.removeItem(LAST);
    history.replaceState(null, "", location.pathname + (DEMO ? "?demo" : ""));
    await this.home();
  }

  private async logIn(k: { invite: string; apiId: string; apiHash: string }): Promise<void> {
    const own = k.apiId.trim() && k.apiHash.trim();
    if (this.setup.needsApiKey() && !own) {
      let inv;
      try { inv = decodeInvite(k.invite.trim()); } catch {
        throw new Error("Logging in needs a Telegram API key. Starting a vault? Enter your API id and hash above. Joining? Use Join with an invite: the invite brings the key.");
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

  async refreshTree(): Promise<void> {
    if (!this.host?.cfg()) return;
    allPaths = await this.listFiles();
    const dirs = await this.listDirs();
    const search = h("input", { type: "search", placeholder: "Search", "aria-label": "Search file names; Enter searches inside notes", title: "Enter searches inside notes too", value: this.filter, dir: "auto",
      oninput: (e: Event) => { this.filter = (e.target as HTMLInputElement).value; void this.refreshTree().then(() => $("side").querySelector<HTMLInputElement>("input[type=search]")?.focus()); },
      onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") void this.searchContents(this.filter); } });
    const q = this.filter.trim().toLowerCase();
    const tree = h("nav", { class: "tree", title: "" });
    this.dropTarget(tree, "");
    if (q) {
      for (const p of allPaths.filter((p) => p.toLowerCase().includes(q))) tree.append(this.fileItem(p, p));
    } else {
      const nodes = new Map<string, HTMLElement>([["", tree]]);
      const holder = (d: string): HTMLElement => {
        const had = nodes.get(d);
        if (had) return had;
        const det = h("details", { open: localStorage.getItem(`tgsync-web/open/${this.vault}/${d}`) === "1" }, h("summary", { title: d, dir: "auto", draggable: true,
          ondragstart: (e: DragEvent) => { e.dataTransfer!.setData(DRAG, d); e.dataTransfer!.effectAllowed = "move"; } }, icon(Folder), baseName(d)));
        this.dropTarget(det, d);
        det.addEventListener("toggle", () => localStorage.setItem(`tgsync-web/open/${this.vault}/${d}`, det.open ? "1" : "0"));
        nodes.set(d, det);
        holder(dirOf(d)).append(det);
        return det;
      };
      for (const d of dirs) holder(d);
      for (const p of allPaths) holder(dirOf(p)).append(this.fileItem(p, baseName(p)));
    }
    if (!allPaths.length && !dirs.length && !q) tree.append(h("p", { class: "empty-tree" }, "No notes yet."));
    if (q && !tree.children.length) tree.append(h("p", { class: "empty-tree" }, "No file names match."));
    if (q) tree.append(h("button", { class: "file find-in", dir: "auto", onclick: () => { this.drawer(false); void this.searchContents(this.filter); } }, icon(Search), `Search inside notes for “${this.filter.trim()}”`));
    $("side").replaceChildren(h("label", { class: "find" }, icon(Search), search),
      h("div", { class: "side-tools" },
        h("button", { class: "new", onclick: () => void this.newNote() }, icon(Plus), "New note"),
        menu(icon(Ellipsis), "More: folders, import, export", [
          h("button", { onclick: () => void this.newFolder() }, icon(FolderPlus), "New folder"),
          "-",
          h("button", { title: "An Obsidian vault, say", onclick: () => this.pickFiles(true) }, icon(FolderInput), "Import a folder"),
          h("button", { title: "A .zip is unpacked", onclick: () => this.pickFiles(false) }, icon(FileUp), "Import files"),
          h("button", { onclick: () => void busy(null, () => this.exportZip()) }, icon(Download), "Download as zip"),
        ])),
      tree);
  }

  private fileItem(path: string, label: string): HTMLElement {
    const md = /\.md$/i.test(label);
    const dot = label.lastIndexOf(".");
    return h("button", { class: `file${this.open?.path === path ? " active" : ""}`, title: path, dir: "auto", draggable: true,
      ondragstart: (e: DragEvent) => { e.dataTransfer!.setData(DRAG, path); e.dataTransfer!.effectAllowed = "move"; },
      onclick: () => { this.drawer(false); void this.openFile(path); } },
      icon(md ? FileText : IMG_EXT.test(label) ? Image : File), md ? label.slice(0, -3) : dot > 0 ? label.slice(0, dot) : label, !md && dot > 0 ? h("span", { class: "ext" }, label.slice(dot)) : null);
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

  private async searchContents(query: string): Promise<void> {
    const q = query.trim().toLowerCase();
    if (!q) return;
    await this.saveNow();
    const hits: HTMLElement[] = [];
    for (const p of allPaths.filter(isText)) {
      const lines = dec.decode(await this.host!.files.read(p)).split("\n").filter((l) => l.toLowerCase().includes(q));
      if (lines.length || p.toLowerCase().includes(q)) {
        hits.push(h("li", {}, h("button", { class: "link", dir: "auto", onclick: () => void this.openFile(p) }, p),
          ...lines.slice(0, 3).map((l) => h("div", { class: "hint", dir: "auto" }, l.trim().slice(0, 160)))));
      }
    }
    this.open = null;
    this.editor = null;
    $("view").replaceChildren(h("div", { class: "page" }, h("h1", { dir: "auto" }, `Results for “${query.trim()}”`),
      hits.length ? h("ul", { class: "list" }, ...hits) : h("p", {}, "Nothing found.")));
  }

  private welcome(): void {
    $("view").replaceChildren(h("div", { class: "page" },
      h("h1", { dir: "auto" }, this.vault ?? ""),
      h("p", { class: "hint" }, allPaths.length ? `${allPaths.length} ${allPaths.length === 1 ? "file" : "files"}. Open one from the list, or start a new note.` : "The vault is empty. Write the first note, or bring in notes you already have."),
      h("div", { class: "tools-line" },
        h("button", { onclick: () => void this.newNote() }, "New note"),
        !allPaths.length && h("button", { class: "quiet", onclick: () => this.pickFiles(true) }, "Import a folder"),
        h("button", { class: "quiet", onclick: () => void this.inviteDialog() }, "Invite people"))));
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
      ...extra,
      menu(icon(Ellipsis), "File: version history, rename, delete", [
        h("button", { onclick: () => void this.historyDialog(path) }, icon(History), "Open version history"),
        h("button", { onclick: () => void this.rename(path) }, icon(TextCursorInput), "Rename"),
        h("button", { onclick: () => void this.moveDialog(path) }, icon(FolderOutput), "Move to folder"),
        "-",
        h("button", { class: "danger", onclick: () => void this.remove(path) }, icon(Trash), "Delete"),
      ]));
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
            document.querySelector(".filebar .meta")?.replaceChildren(`Editing version ${w.revs.length - w.i} of ${w.revs.length}`);
          }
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
    const tabs = h("div", { class: "seg" }, ...(["edit", "preview"] as const).map((m) => h("button", { class: m === mode ? "on" : "", "aria-pressed": String(m === mode), onclick: () => { localStorage.setItem("tgsync-web/mode", m); void this.saveNow().then(() => this.openFile(path, m)); } }, icon(m === "edit" ? Pencil : Eye), m === "edit" ? "Edit" : "Preview")));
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
    const meta = h("span", { class: "meta", dir: "auto" });
    const ro = this.readOnly && h("p", { class: "readonly", role: "note" }, "Read-only: you are a viewer in this vault. You get the others' changes; an owner or admin can let you write.");
    $("view").replaceChildren(bar([meta, tabs]), ...(ro ? [ro] : []), body, ...(this.editor && !this.readOnly ? [formatBar(this.editor)] : []));
    if (mode === "edit") this.editor?.focus();
    this.showMeta();
    void this.refreshTree();
  }

  /** The filebar's line: which older version is shown, or who changed the file last (from the log this
   *  device already has: nothing is fetched). */
  private showMeta(): void {
    const meta = document.querySelector(".filebar .meta"), o = this.open, w = this.walk;
    if (!meta || !o) return;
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

  async newNote(): Promise<void> {
    const name = (await ask("New note", "Name", { value: this.folderHere() ? `${this.folderHere()}/` : "", placeholder: "Meeting notes", hint: "A / puts it in a folder: Projects/Plan.", ok: "Create note" }))?.replace(/^\/+/, "");
    if (!name) return;
    const path = /\.\w+$/.test(name) ? name : `${name}.md`;
    if (await this.host!.files.stat(path)) { toast(`${path} already exists.`); return; }
    await this.host!.files.write(path, new Uint8Array(), Date.now());
    this.edited();
    await this.openFile(path, "edit");
  }

  async newFolder(): Promise<void> {
    const name = (await ask("New folder", "Name", { value: this.folderHere() ? `${this.folderHere()}/` : "", placeholder: "Projects", ok: "Create folder" }))?.replace(/^\/+|\/+$/g, "");
    if (!name) return;
    await this.host!.files.mkdir(name);
    localStorage.setItem(`tgsync-web/open/${this.vault}/${dirOf(name)}`, "1");
    this.edited();
    await this.refreshTree();
  }

  async rename(path: string): Promise<void> {
    const to = (await ask("Rename", "New name", { value: path, ok: "Rename" }))?.replace(/^\/+|\/+$/g, "");
    if (to && to !== path) await this.movePath(path, to);
  }

  /** Pick a folder for `path` (a file or a folder) and move it there. */
  async moveDialog(path: string): Promise<void> {
    const dirs = ["", ...await this.listDirs()].filter((d) => d !== dirOf(path) && d !== path && !d.startsWith(`${path}/`));
    const to = await modal<string>(`Move ${baseName(path)} to`, (body, close) => {
      body.append(h("div", { class: "tree" }, ...dirs.map((d) => h("button", { class: "file", dir: "auto", onclick: () => close(d) }, d || "Top of the vault"))));
    });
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

  /** The status pill: a request to join first, else the vault menu (pause, version history, sync activity, settings). */
  private clickStatus(e: Event): void {
    if (this.pending.length) { void this.askAccept(this.pending[0]); return; }
    if (this.failed()) toast(this.lastError, 10_000);
    const m = document.getElementById("vault-menu") as HTMLDetailsElement | null;
    if (m) { m.open = !m.open; e.stopPropagation(); } // else the click closes it again
    else if (this.host) void this.sync(true);
  }

  show(state: State): void {
    this.state = state;
    const n = this.pending.length, s = $("status"), first = this.pending[0]?.recipient ?? "";
    if ((n !== Number(s.dataset.pending ?? 0) || first !== (s.dataset.first ?? "")) && this.host) { s.dataset.pending = String(n); s.dataset.first = first; this.renderActions(); }
    s.textContent = STATUS_TEXT[state] + (this.readOnly && state === "synced" ? " · read-only" : "");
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

  /** Someone asks to join? Ask at once whether to let them in; the request then waits above the files. */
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
  /** Show a text to take elsewhere (an invite, a key backup). It fills in when ready; if it fails, the window closes. */
  private showText(title: string, text: Promise<string>, opts: { qr?: boolean; file?: string; hint?: string } = {}): Promise<void | null> {
    return modal<void>(title, (body, close) => {
      const box = h("textarea", { class: "loading", readOnly: true, rows: 4, spellcheck: false, placeholder: "Loading…", "aria-label": title, onfocus: () => box.select() });
      const code = h("div", { class: "qr" });
      const copy = h("button", { class: "quiet", disabled: true, onclick: async () => toast(await navigator.clipboard.writeText(box.value).then(() => true, () => false) ? "Copied." : "Select the text and copy it.") }, "Copy");
      const save = h("button", { class: "quiet", disabled: true, onclick: () => {
        const url = URL.createObjectURL(new Blob([box.value], { type: "text/plain" }));
        h("a", { href: url, download: opts.file ?? "" }).click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } }, "Download");
      body.append(...(opts.hint ? [h("p", { class: "hint" }, opts.hint)] : []), box, ...(opts.qr ? [code] : []),
        h("div", { class: "row end" }, copy, opts.file ? save : null, h("button", { onclick: () => close(null) }, "Done")));
      text.then((t) => {
        box.value = t;
        box.classList.remove("loading");
        copy.disabled = save.disabled = false;
        if (box.isConnected) { box.focus(); box.select(); }
        if (opts.qr) code.append(qrCanvas(h("canvas"), t, 4, "QR code of the invite link"));
      }, (e) => { close(null); toast(msg(e), 15_000); });
    });
  }

  /** Requests with a window open now: one window per request. */
  private asking = new Set<string>();

  /** "Someone asks to join": let in, or refuse (not asked again). Closed: it waits above the files and in Settings. */
  async askAccept(r: Ask): Promise<void> {
    if (this.asking.has(r.recipient)) return;
    this.asking.add(r.recipient);
    const who = named(r.name, r.code);
    await modal<void>(r.fromMe ? `Your device (${r.code}) asks to join this vault` : `${who} asks to join this vault`, (body, close) => {
      const role = roleMenu(letInRoles(r.myRole), firstRole(r), "Role");
      body.append(h("label", { class: "row" }, "Role", role), h("div", { class: "row end" },
        h("button", { class: "ghost", onclick: () => { this.refuse(r); close(null); } }, "Refuse"),
        h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          const as = role.value as Role;
          await this.setup.accept(r, as);
          this.decided(r);
          toast(`${who} is in, as ${ROLE_TEXT[as][0].toLowerCase()}. ${r.fromMe ? "That device" : "Their tgsync"} finishes joining by itself.`);
          this.settingsUi?.reloadTeam();
          close(null);
        }) }, "Let in")));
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
      body.append(h("div", { class: "row filters" }, h("div", { class: "grow" }, prefixIn), whoIn, whatIn), undoBar, list);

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
        }).catch((e) => { if (now === gen) list.replaceChildren(h("p", {}, `Could not load the history: ${msg(e)}`)); });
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
        undoBar.replaceChildren(h("div", { class: "row item" }, h("span", { class: "grow", dir: "auto" }, `Undo all of ${name}'s changes${prefix ? ` in ${prefix}` : ""}`),
          h("button", { class: "quiet", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => undoAll(by, name, prefix)) }, "Undo all")));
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
        if (r.op === "put") buttons.append(h("button", { class: "quiet", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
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
          if (r.op === "delete" && prev) buttons.prepend(h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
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

  /** Sync activity: what syncs now, how far it is, how fast, Pause / Speed up, and the log. */
  async activityDialog(): Promise<void> {
    let timer = 0;
    await modal<void>("Sync activity", (body) => {
      const head = h("h3"), said = h("div", { class: "sr", role: "status" }), status = h("div", { class: "hint" });
      const bar = h("progress", { "aria-label": "Sync progress" }), path = h("div", { class: "hint", dir: "auto" }), speed = h("p"), buttons = h("div", { class: "row" });
      let filter = "All", shape = "", logged = "";
      const filters = Object.keys(LOG_FILTERS).map((name) => h("button", { onclick: () => { filter = name; drawLog(); } }, name));
      const search = h("input", { type: "search", placeholder: "Search", "aria-label": "Search the log", oninput: () => drawLog() });
      const log = h("div", { class: "log" }), logBox = h("div", {}, h("div", { class: "seg" }, ...filters), search, log);
      const drawLog = () => {
        const all = this.activity, q = search.value.trim().toLowerCase(), key = [all.length, all.at(-1)?.[0], filter, q].join();
        if (key === logged) return;
        logged = key;
        logBox.hidden = !all.length;
        for (const b of filters) { b.classList.toggle("on", b.textContent === filter); b.setAttribute("aria-pressed", String(b.textContent === filter)); }
        log.replaceChildren(...[...all].reverse().filter(([, t]) => LOG_FILTERS[filter](t) && (!q || t.toLowerCase().includes(q)))
          .map(([t, text]) => h("div", { dir: "auto", class: text.startsWith("Problem") ? "problem" : "" }, h("span", { class: "hint" }, logTime(t)), ` ${text}`)));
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
          const b = (text: string, fn: () => void, main = false) => h("button", { class: main ? "" : "quiet", onclick: fn }, text);
          buttons.replaceChildren(...(this.paused ? [b("Resume", () => this.resume(), true)] : [b("Pause", () => this.pause()),
            ...(fast ? [b("Speed up", () => { this.pace().fast = true; this.drawActivity(); })] : []),
            ...(again ? [b(this.failed() ? "Try again" : "Sync now", () => void this.sync(true))] : [])]));
          if (had !== null) { const bs = [...buttons.querySelectorAll("button")]; (bs.find((x) => x.textContent === had) ?? bs[0])?.focus(); }
        }
        drawLog();
      };
      body.append(head, said, status, bar, path, speed, buttons, logBox);
      logBox.hidden = true;
      this.drawActivity();
      timer = window.setInterval(drawSpeed, 1000); // the Telegram wait counts down
    }, "wide");
    window.clearInterval(timer);
    this.drawActivity = () => {};
  }

  /** The open Settings window: redrawn when what it shows changes. */
  private settingsUi: { refresh: () => void; reloadTeam: () => void } | null = null;

  /** Settings, in the plugin's order: the remote vault, status and its action; what syncs, members, history, account and
   *  backup; then what only a browser has. */
  async settingsDialog(): Promise<void> {
    await modal<void>("Settings", (body, close) => {
      type Team = Awaited<ReturnType<VaultSetup["members"]>>;
      let team: Team | string | null = null, loading = false, shape = "", status: HTMLElement | null = null;
      const shapeNow = () => [this.state === "removed", this.failed(), this.paused, this.readOnly, ...this.pending.map((r) => r.recipient), "", ...this.refused.map((r) => r.recipient)].join();
      const line = () => STATUS_TEXT[this.state] + (this.failed() ? `: ${this.lastError}` : "") + (this.lastSync ? ` · last synced ${ago(this.lastSync / 1000)}` : "");
      const row = (name: string | Node, desc: string, ...controls: Kids) => h("div", { class: "row item" },
        h("div", { class: "grow" }, h("div", { dir: "auto" }, name), desc ? h("div", { class: "hint", dir: "auto" }, desc) : null), ...controls);
      const btn = (text: string, fn: () => unknown, cls = "quiet", label?: string) => h("button", { class: cls, "aria-label": label,
        onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => { await fn(); }) }, text);
      const group = (title: string, ...rows: Kids) => [h("h3", {}, title), ...rows];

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
          }, "ghost danger", `Remove… ${m.name}`));
        })];
      };

      const folderRow = (name: string, key: "folders" | "skipFolders") => {
        const list = this.settings[key];
        const set = (next: string[]) => { this.settings[key] = next; this.saveChoices(); draw(); };
        return row(name, "", ...list.map((f) => btn(`${f} ×`, () => {
          const at = this.settings[key].indexOf(f);
          set(this.settings[key].filter((x) => x !== f));
          toast(`${f} removed from ${name}. Click here to undo.`, 10_000, () => {
            const now = this.settings[key];
            if (!now.includes(f) && !now.includes(".")) set(f === "." ? ["."] : [...now.slice(0, at), f, ...now.slice(at)]);
          });
        }, "quiet small", `${f} ×: remove from ${name}`)), btn("Add…", async () => {
          if (key === "folders" && list.includes(".")) throw new Error("The whole vault syncs already: remove . first to pick folders.");
          const paths = (await this.setup.known().catch(() => null))?.paths ?? [];
          const all = [...(key === "folders" ? ["."] : []), ...await this.allFolders(paths)].filter((f) => !list.includes(f));
          if (!all.length) throw new Error("No other folders in this vault.");
          const f = await this.pickFolder(all);
          if (f === null) return;
          const next = f === "." ? ["."] : [...this.settings[key], f]; // the whole vault takes in every folder
          if (key === "folders" && !(await this.confirmFolder(f, next, paths))) return;
          set(next);
        }, "quiet small", `Add… ${name}`));
      };

      const synced = (): Kids => {
        const s = this.setup, inNow = s.loggedIn(), me = s.telegramAccount();
        status = h("span", {}, line());
        return [
          row("Remote vault", "", btn("Disconnect…", async () => {
            if (!(await confirmBox("Disconnect this vault?", "Your files stay here. Others are not affected.", "Disconnect", true))) return;
            await this.disconnect();
            close(null);
            toast("This vault no longer syncs on this device.");
          }, "ghost danger")),
          row(status, !inNow ? "" : this.readOnly ? "Viewer: your changes are not uploaded." : !this.settings.folders.length ? "Nothing syncs yet: add Synced folders." : "",
            ...(!inNow ? [btn("Log in", async () => { await this.logIn({ invite: "", apiId: "", apiHash: "" }); toast("Logged in."); draw(); this.autoSync(); }, "")] : [
              ...(this.paused ? [btn("Resume", () => this.resume())] : [btn("Pause", () => this.pause()), btn(this.failed() ? "Try again" : "Sync now", () => this.sync(true))]),
              h("button", { onclick: () => void this.inviteDialog() }, "Invite…")])),
          ...(this.pending.length ? group("Waiting to be let in", ...this.pending.map((r) => row(r.fromMe ? `Your device (${named(r.name, r.code)}) asks to join` : `${named(r.name, r.code)} asks to join`, "",
            h("button", { onclick: () => void this.askAccept(r) }, "Let in…")))) : []),
          ...(this.refused.length ? group("Refused", ...this.refused.map((r) => row(named(r.name, r.code), "", h("button", { class: "quiet", onclick: () => void this.askAccept(r) }, "Let in…")))) : []),
          ...group("Selective sync", folderRow("Synced folders", "folders"), folderRow("Excluded folders", "skipFolders"),
            ...Object.entries(KINDS).map(([k, c]) => h("label", { class: "row" }, h("input", { type: "checkbox", checked: !this.settings.skip.includes(k), onchange: (e: Event) => {
              const rest = this.settings.skip.filter((x) => x !== k);
              this.settings.skip = (e.target as HTMLInputElement).checked ? rest : [...rest, k];
              this.saveChoices();
            } }), c.name))),
          ...(inNow ? group("Members", ...members()) : []),
          ...group("History", row("Version history", "", h("button", { class: "quiet", "aria-label": "View Version history", onclick: () => void this.historyDialog() }, "View")),
            row("Sync activity", "", h("button", { class: "quiet", "aria-label": "View Sync activity", onclick: () => { close(null); void this.activityDialog(); } }, "View"))),
          ...group("Telegram", row("Telegram account", me ? `${me.name}${me.username ? ` (@${me.username})` : ""} · ID ${me.id}, logged in on this device.` : `${inNow ? "Logged in" : "Logged out"} on this device.`,
            inNow && !DEMO && btn("Log out…", async () => {
              if (!(await confirmBox("Log out of Telegram?", "Syncing stops here until you log in again. Your files stay.", "Log out", true))) return;
              await this.logOut();
              toast("Logged out of Telegram.");
              draw();
            })),
            row("Back up this device's keys", "", btn("Make a backup…", async () => {
              const pw = await ask("Key backup", "Password, at least 8 characters. It cannot be recovered.", { type: "password", ok: "Continue" });
              if (!pw) return;
              const same = await ask("Key backup", "Type the password again.", { type: "password", ok: "Continue" });
              if (same === null) return;
              if (same !== pw) throw new Error("The two passwords differ. Try again.");
              void this.showText("Key backup", this.setup.keyBackup(pw), { file: `tgsync-keys-${this.vault}.txt` });
            }))),
        ];
      };

      const theme = () => {
        const cur = localStorage.getItem("tgsync-web/theme") ?? "auto";
        return h("select", { onchange: (e: Event) => { localStorage.setItem("tgsync-web/theme", (e.target as HTMLSelectElement).value); applyTheme(); } },
          ...[["auto", "Match the system"], ["light", "Light"], ["dark", "Dark"]].map(([t, name]) => h("option", { value: t, selected: cur === t }, name)));
      };
      const vim = () => h("input", { type: "checkbox", checked: localStorage.getItem("tgsync-web/vim") === "1", onchange: (e: Event) => {
        localStorage.setItem("tgsync-web/vim", (e.target as HTMLInputElement).checked ? "1" : "0");
        if (this.open && this.editor) void this.saveNow().then(() => this.openFile(this.open!.path, "edit"));
      } });

      const draw = () => {
        shape = shapeNow();
        status = null;
        const name = (e: Element | null) => e?.getAttribute("aria-label") ?? e?.textContent, at = body.scrollTop;
        const had = body.contains(document.activeElement) ? name(document.activeElement) : null;
        body.replaceChildren(...(this.inside() ? synced() : []).filter((x): x is Node => x instanceof Node),
          ...group("This browser", h("label", { class: "row" }, "Theme", theme()), h("label", { class: "row" }, vim(), "Vim keys in the editor")) as Node[],
          ...(this.host ? [row("This vault's files", "", btn("Remove from this browser", async () => {
            if (!(await confirmBox("Remove vault", `Delete "${this.vault}" and its files from this browser? Synced files stay in the Telegram group and on other devices. This cannot be undone here.`, "Delete", true))) return;
            if (this.host?.cfg()) await this.setup.leave();
            close(null);
            await this.forget();
          }, "ghost danger"))] : []));
        body.scrollTop = at;
        if (had) [...body.querySelectorAll<HTMLElement>("button, select, input")].find((e) => name(e) === had)?.focus();
      };
      this.settingsUi = { reloadTeam, refresh: () => { if (shapeNow() !== shape) draw(); else if (status) status.textContent = line(); } };
      draw();
      if (this.inside() && this.setup.loggedIn()) {
        void this.setup.membersNow().then((now) => { if (team === null) { team = now; draw(); } }, () => {}); // this device's copy, at once
        void loadTeam();
      }
    }, "wide");
    this.settingsUi = null;
  }

  /** Every folder here and of these vault `paths`. */
  private async allFolders(paths: string[]): Promise<string[]> {
    const out = new Set(await this.listDirs());
    for (const p of paths) p.split("/").slice(0, -1).forEach((_, i, a) => out.add(a.slice(0, i + 1).join("/")));
    return [...out].filter((f) => f !== ".obsidian" && !f.startsWith(".obsidian/")).sort();
  }

  /** Pick one of these folders (null: none). */
  private pickFolder(all: string[]): Promise<string | null> {
    return modal<string>("Folder", (body, close) => {
      const list = h("div", { class: "tree" });
      const draw = () => list.replaceChildren(...all.filter((f) => f.toLowerCase().includes(q.value.trim().toLowerCase())).map((f) => h("button", { class: "file", title: f, dir: "auto", onclick: () => close(f) }, f)));
      const q = h("input", { type: "search", placeholder: "Folder", "aria-label": "Folder", dir: "auto", oninput: draw });
      body.append(q, list);
      draw();
    });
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
