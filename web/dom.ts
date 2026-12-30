// SPDX-License-Identifier: AGPL-3.0-or-later
// Small DOM helpers: elements, icons, times, messages, menus, dialogs.
import { ROLE_TEXT } from "tgsync-core/host/src/setup.ts";
import type { Role } from "tgsync-core/host/src/protocol.ts";
import { createElement as svg, ArrowLeft, X, type IconNode } from "lucide";

export type Kids = (Node | string | null | false | undefined)[];
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...kids: Kids): HTMLElementTagNameMap[K] {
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
export const icon = (node: IconNode) => svg(node, { class: "ic", "aria-hidden": "true", width: 16, height: 16 }) as unknown as Node;
export const $ = (id: string) => document.getElementById(id)!;
export const enc = new TextEncoder(), dec = new TextDecoder();
export const when = (s: number) => new Date(s * 1000).toLocaleString();
/** "just now", "5 min ago", "3 h ago", "yesterday", then the date. */
export function ago(s: number): string {
  const m = Math.round((Date.now() / 1000 - s) / 60);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
  if (m < 48 * 60) return "yesterday";
  return new Date(s * 1000).toLocaleDateString();
}
/** A time as "5 min ago", the full date and time on hover. */
export const time = (s: number) => h("time", { title: when(s), datetime: new Date(s * 1000).toISOString() }, ago(s));
export const msg = (e: unknown) => (e as Error)?.name === "QuotaExceededError"
  ? "This browser has no room left for tgsync's files. Free space on this device, or remove a vault you no longer use here (its Settings → Remove from this browser), then sync again."
  : (e as Error)?.message || String(e);

/** Long work in the status bar: "↻ Uploading 40 / 300 files". The next state replaces it. */
export function progress(text: string): void { $("status").textContent = `↻ ${text}`; $("status").dataset.state = "syncing"; }

/** One message line at a time; messages of the same moment ("1 uploaded", "1 downloaded") join into it. `act`: what a
 *  click does (such a message stays alone). */
export function toast(text: string, ms = 5000, act?: () => void): void {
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

/** A button that is only an icon. */
export const iconButton = (ic: IconNode, label: string, run: (e: Event) => unknown, extra: Record<string, unknown> = {}) =>
  h("button", { class: "icon", title: label, "aria-label": label, onclick: run, ...extra }, icon(ic));

/** A small pop-up menu; a choice closes it. "-" is a divider. */
export function menu(label: string | Node, title: string, items: (HTMLElement | "-")[]): HTMLElement {
  const d = h("details", { class: "menu" }, h("summary", { title, "aria-label": title }, label));
  d.append(h("div", { class: "menu-list" }, ...items.map((i) => i === "-" ? h("hr") : i)));
  d.addEventListener("click", (e) => { if ((e.target as HTMLElement).closest(".menu-list button")) d.open = false; });
  return d;
}
/** The same menu at the mouse (a right click). */
export function menuAt(e: MouseEvent, items: (HTMLElement | "-")[]): void {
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
export const row = (name: string | Node, desc = "", ...controls: Kids) => h("div", { class: "setting-item" },
  h("div", { class: "info" }, h("div", { class: "name", dir: "auto" }, name), desc ? h("div", { class: "hint", dir: "auto" }, desc) : null), h("div", { class: "control" }, ...controls));
/** Rows in a card, under a heading (`back`: a back button before it). */
export const group = (title: string, rows: Kids, back?: () => void) => h("section", { class: "group" },
  title || back ? h("h3", {}, back ? iconButton(ArrowLeft, "Back", back) : null, title) : null, h("div", { class: "card" }, ...rows));
/** An on/off switch. */
export const toggle = (name: string, on: boolean, set: (on: boolean) => void) =>
  h("input", { type: "checkbox", role: "switch", class: "toggle", "aria-label": name, checked: on, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) });

document.addEventListener("click", (e) => { // a click elsewhere closes open menus
  for (const m of document.querySelectorAll<HTMLDetailsElement>("details.menu[open]")) if (!m.contains(e.target as Node)) m.open = false;
});

/** A dialog; `build` fills it and gets `close(value)`. -> the value (null if dismissed). */
export function modal<T>(title: string, build: (body: HTMLElement, close: (v: T | null) => void) => void, size: "" | "history" | "settings" | "prompt" = ""): Promise<T | null> {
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

export function ask(title: string, label: string, opts: { type?: string; value?: string; hint?: string; ok?: string; placeholder?: string } = {}): Promise<string | null> {
  return modal<string>(title, (body, close) => {
    const input = h("input", { type: opts.type ?? "text", value: opts.value ?? "", autocomplete: "off", dir: "auto", placeholder: opts.placeholder ?? "" });
    const form = h("form", { onsubmit: (e: Event) => { e.preventDefault(); close(input.value.trim()); } },
      h("label", {}, label, input), opts.hint ? h("p", { class: "hint" }, opts.hint) : null,
      h("div", { class: "row end" }, h("button", { type: "submit", class: "cta" }, opts.ok ?? "Continue"), h("button", { type: "button", onclick: () => close(null) }, "Cancel")));
    body.append(form);
    window.setTimeout(() => input.focus(), 0);
  });
}

export async function confirmBox(title: string, text: string, ok: string, danger = false): Promise<boolean> {
  return !!(await modal<boolean>(title, (body, close) => {
    body.append(h("p", {}, text), h("div", { class: "row end" },
      h("button", { class: danger ? "danger" : "cta", onclick: () => close(true) }, ok),
      h("button", { onclick: () => close(false) }, "Cancel")));
  }));
}

/** Run `fn` with `b` disabled and a spinner on it; a problem becomes a toast. */
export async function busy(b: HTMLButtonElement | null, fn: () => Promise<unknown>): Promise<void> {
  const had = !!b && document.activeElement === b;
  if (b) { b.disabled = true; b.classList.add("busy"); }
  try { await fn(); } catch (e) { toast(msg(e), 10_000); } finally {
    if (b) { b.disabled = false; b.classList.remove("busy"); }
    if (had && b!.isConnected && document.activeElement === document.body) b!.focus(); // disabling it dropped focus
  }
}

/** A menu of roles. */
export const roleMenu = (can: Role[], value: Role, label: string) => h("select", { "aria-label": label }, ...can.map((r) => h("option", { value: r, selected: r === value }, ROLE_TEXT[r][0])));

/** Pick one of these by typing part of it, as Obsidian's switcher (null: none). */
export function suggest(all: string[], placeholder: string): Promise<string | null> {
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
