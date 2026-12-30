// SPDX-License-Identifier: AGPL-3.0-or-later
// What this browser remembers of a vault, and the Settings window.
import { vaultIgnore } from "tgsync-core/host/src/paths.ts";
import { KINDS, DEFAULT_SKIP, deviceIgnore } from "tgsync-core/host/src/choices.ts";
import { VaultSetup, named, ROLE_TEXT, rolesFor, type Ask } from "tgsync-core/host/src/setup.ts";
import type { Role } from "tgsync-core/host/src/protocol.ts";
import { DEMO } from "./platform.ts";
import { ArrowLeft } from "lucide";
import { type Kids, h, dec, ago, msg, toast, iconButton, row, group, toggle, modal, ask, confirmBox, busy, roleMenu, suggest } from "./dom.ts";
import { historyDialog } from "./history.ts";
import type { App } from "./app.ts";

/** `folders`: what this device syncs (".": the whole vault; the start here, since a web vault is made for syncing). */
export interface Settings { paused: boolean; refused: string[]; asks: Ask[]; skip: string[]; folders: string[]; skipFolders: string[]; account: string }
export const DEFAULTS: Settings = { paused: false, refused: [], asks: [], skip: DEFAULT_SKIP, folders: ["."], skipFolders: [], account: "" };
export const settingsKey = (v: string) => `tgsync-web/${DEMO ? "demo-" : ""}vault/${v}`;
/** Where "Logged in as …" is remembered for an account. */
export const meKey = (profile: string) => `tgsync-web/me/${profile}`;
export const LAST = DEMO ? "tgsync-web/demo-last" : "tgsync-web/last";
export function loadSettings(v: string): Settings {
  const { auto, every: _, ...had } = JSON.parse(localStorage.getItem(settingsKey(v)) ?? "{}") as Partial<Settings> & { auto?: boolean; every?: number };
  const s: Settings = { ...DEFAULTS, ...had };
  if (auto === false) s.paused = true; // before 2026-12-27: "Sync by itself" off, and folders as text
  if (typeof s.skipFolders === "string") s.skipFolders = (s.skipFolders as string).split(/[\n,]/).map((f) => f.trim()).filter(Boolean);
  return s;
}

export function applyTheme(): void {
  const t = localStorage.getItem("tgsync-web/theme") ?? "auto";
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}

export type State = "checking" | "synced" | "syncing" | "offline" | "paused" | "not set up" | "waiting" | "removed" | "error" | "busy";
/** The sync state in a few words: the same in the pill, Settings and Sync activity. */
export const STATUS_TEXT: Record<State, string> = {
  checking: "↻ Checking…", synced: "✓ Synced", syncing: "↻ Syncing…", offline: "Offline", paused: "Sync paused", "not set up": "Not set up",
  waiting: "Waiting to be let in", removed: "You were removed", error: "⚠ Sync problem", busy: "Open in another tab",
};

/** Settings, as Obsidian's window: its tabs left (of Obsidian's own, what a browser has: Appearance, Editor), the plugin's tab
 *  open: the remote vault, status and its action; what syncs, members, history, account and backup. */
export async function settingsDialog(app: App): Promise<void> {
  await modal<void>("Settings", (box, close) => {
    let tab = "tgsync";
    const nav = h("nav", { class: "settings-nav", "aria-label": "Settings tabs" }), body = h("div", { class: "settings-pane", tabindex: 0 });
    box.append(nav, body);
    type Team = Awaited<ReturnType<VaultSetup["members"]>>;
    let team: Team | string | null = null, loading = false, shape = "", status: HTMLElement | null = null;
    const shapeNow = () => [app.state === "removed", app.failed(), app.paused, app.readOnly, ...app.pending.map((r) => r.recipient), "", ...app.refused.map((r) => r.recipient)].join();
    const line = () => STATUS_TEXT[app.state] + (app.failed() ? `: ${app.lastError}` : "") + (app.lastSync ? ` · last synced ${ago(app.lastSync / 1000)}` : "");
    const btn = (text: string, fn: () => unknown, cls = "", label?: string) => h("button", { class: cls, "aria-label": label,
      onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => { await fn(); }) }, text);

    const loadTeam = async () => {
      loading = true;
      try {
        const t = await app.setup.members();
        team = t;
        app.setPending(t.waiting); // fresher than the last sync's look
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
            await app.setup.setRole(m.id, sel.value as Role);
            toast(`${m.name}'s role is now ${ROLE_TEXT[sel.value as Role][0]}.`);
            reloadTeam();
          } catch (e) { toast(msg(e), 10_000); sel.value = m.role; sel.disabled = false; }
        });
        return row(m.name + (m.you ? " (you)" : ""), ROLE_TEXT[m.role][0], sel, !m.you && (me === "owner" || (me === "admin" && plain)) && btn("Remove…", async () => {
          if (!(await confirmBox(`Remove ${m.name}?`, "They keep what they have, but get nothing new.", "Remove", true))) return;
          await app.setup.remove(m.id);
          toast(`${m.name} was removed.`);
          reloadTeam();
        }, "danger", `Remove… ${m.name}`));
      })];
    };

    const folderRow = (name: string, key: "folders" | "skipFolders") => {
      const list = app.settings[key];
      const set = (next: string[]) => { app.settings[key] = next; app.saveChoices(); draw(); };
      const r = row(name, key === "folders" && list.includes(".") ? "The whole vault (.)" : "", ...list.map((f) => btn(`${f} ×`, () => {
        const at = app.settings[key].indexOf(f);
        set(app.settings[key].filter((x) => x !== f));
        toast(`${f} removed from ${name}. Click here to undo.`, 10_000, () => {
          const now = app.settings[key];
          if (!now.includes(f) && !now.includes(".")) set(f === "." ? ["."] : [...now.slice(0, at), f, ...now.slice(at)]);
        });
      }, "", `${f} ×: remove from ${name}`)), btn("Add…", async () => {
        if (key === "folders" && list.includes(".")) throw new Error("The whole vault syncs already: remove . first to pick folders.");
        const paths = (await app.setup.known().catch(() => null))?.paths ?? [];
        const all = [...(key === "folders" ? ["."] : []), ...await allFolders(app, paths)].filter((f) => !list.includes(f));
        if (!all.length) throw new Error("No other folders in this vault.");
        const f = await suggest(all, "Folder");
        if (f === null) return;
        const next = f === "." ? ["."] : [...app.settings[key], f]; // the whole vault takes in every folder
        if (key === "folders" && !(await confirmFolder(app, f, next, paths))) return;
        set(next);
      }, "", `Add… ${name}`));
      r.classList.add("wide");
      return r;
    };

    const synced = (): Kids => {
      const s = app.setup, inNow = s.loggedIn(), me = s.telegramAccount();
      status = h("span", {}, line());
      return [group("", [
        row("Remote vault", "", btn("Disconnect…", async () => {
          if (!(await confirmBox("Disconnect this vault?", "Your files stay here. Others are not affected.", "Disconnect", true))) return;
          await app.disconnect();
          close(null);
          toast("This vault no longer syncs on this device.");
        }, "danger")),
        row(status, !inNow ? "" : app.readOnly ? "Viewer: your changes are not uploaded." : !app.settings.folders.length ? "Nothing syncs yet: add Synced folders." : "",
          ...(!inNow ? [btn("Log in", async () => { await app.logIn({ invite: "", apiId: "", apiHash: "" }); toast("Logged in."); draw(); app.autoSync(); }, "cta")] : [
            ...(app.paused ? [btn("Resume", () => app.resume())] : [btn("Pause", () => app.pause()), btn(app.failed() ? "Try again" : "Sync now", () => app.sync(true))]),
            h("button", { class: "cta", onclick: () => void app.inviteDialog() }, "Invite…")]))]),
        app.pending.length > 0 && group("Waiting to be let in", app.pending.map((r) => row(r.fromMe ? `Your device (${named(r.name, r.code)}) asks to join` : `${named(r.name, r.code)} asks to join`, "",
          h("button", { class: "cta", onclick: () => void app.askAccept(r) }, "Let in…")))),
        app.refused.length > 0 && group("Refused", app.refused.map((r) => row(named(r.name, r.code), "", h("button", { onclick: () => void app.askAccept(r) }, "Let in…")))),
        group("Selective sync", [folderRow("Synced folders", "folders"), folderRow("Excluded folders", "skipFolders"),
          ...Object.entries(KINDS).map(([k, c]) => row(c.name, "", toggle(c.name, !app.settings.skip.includes(k), (on) => {
            const rest = app.settings.skip.filter((x) => x !== k);
            app.settings.skip = on ? rest : [...rest, k];
            app.saveChoices();
          })))]),
        inNow && group("Members", members()),
        group("History", [row("Version history", "", h("button", { "aria-label": "View Version history", onclick: () => void historyDialog(app) }, "View")),
          row("Sync activity", "", h("button", { "aria-label": "View Sync activity", onclick: () => { close(null); app.openActivity(); } }, "View"))]),
        group("Telegram", [row("Telegram account", me ? `${me.name}${me.username ? ` (@${me.username})` : ""} · ID ${me.id}, logged in on this device.` : `${inNow ? "Logged in" : "Logged out"} on this device.`,
          inNow && !DEMO && btn("Log out…", async () => {
            if (!(await confirmBox("Log out of Telegram?", "Syncing stops here until you log in again. Your files stay.", "Log out", true))) return;
            await app.logOut();
            toast("Logged out of Telegram.");
            draw();
          })),
          row("Back up this device's keys", "", btn("Make a backup…", async () => {
            const pw = await ask("Key backup", "Password, at least 8 characters. It cannot be recovered.", { type: "password" });
            if (!pw) return;
            const same = await ask("Key backup", "Type the password again.", { type: "password" });
            if (same === null) return;
            if (same !== pw) throw new Error("The two passwords differ. Try again.");
            void app.showText("Key backup", app.setup.keyBackup(pw));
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
      if (app.open && app.editor) void app.saveNow().then(() => app.openFile(app.open!.path, "edit"));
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
        : app.inside() ? synced() : [group("", [row(STATUS_TEXT[app.state])])];
      const back = iconButton(ArrowLeft, "All settings", () => box.classList.add("at-nav"));
      back.classList.add("to-nav"); // phones: the tabs are a page of their own
      body.replaceChildren(back, ...shown.filter((x): x is Node => x instanceof Node));
      body.scrollTop = at;
      if (had) [...body.querySelectorAll<HTMLElement>("button, select, input")].find((e) => name(e) === had)?.focus();
    };
    drawNav();
    app.settingsUi = { reloadTeam, refresh: () => { if (shapeNow() !== shape) draw(); else if (status) status.textContent = line(); } };
    draw();
    if (app.inside() && app.setup.loggedIn()) {
      void app.setup.membersNow().then((now) => { if (team === null) { team = now; draw(); } }, () => {}); // this device's copy, at once
      void loadTeam();
    }
  }, "settings");
  app.settingsUi = null;
}

/** Every folder here and of these vault `paths`. */
async function allFolders(app: App, paths: string[]): Promise<string[]> {
  const out = new Set(await app.listDirs());
  for (const p of paths) p.split("/").slice(0, -1).forEach((_, i, a) => out.add(a.slice(0, i + 1).join("/")));
  return [...out].filter((f) => f !== ".obsidian" && !f.startsWith(".obsidian/")).sort();
}

/** Before folder `f` syncs too: how many files come down, and that the ones here go up. */
async function confirmFolder(app: App, f: string, next: string[], paths: string[]): Promise<boolean> {
  const files = app.host!.files, s = app.settings, vault = await files.stat(".tgsyncignore") ? dec.decode(await files.read(".tgsyncignore")) : "";
  const ig = vaultIgnore(vault, deviceIgnore(next, s.skipFolders, s.skip, [], ".obsidian"));
  const inF = paths.filter((x) => (f === "." || x.startsWith(f + "/")) && !ig(x));
  const n = (await Promise.all(inF.map((x) => files.stat(x)))).filter((here) => !here).length; // only what this device lacks
  return confirmBox(`Sync ${f === "." ? "the whole vault" : f}?`, (n ? `${n === 1 ? "1 file" : `${n} files`} in the vault come${n === 1 ? "s" : ""} down. ` : "") +
    (app.readOnly ? "" : "Your files in it are uploaded for every member and stay in Telegram."), "Sync");
}
