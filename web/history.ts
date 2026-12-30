// SPDX-License-Identifier: AGPL-3.0-or-later
// The Version history window (as the plugin's).
import { Changes, EVERYONE, Picks, backQuestion, day, did, few, files, grouped, historyRows, isFile, mayUndo, nowAt, personLabel, putBackPlan, rowLabel, shown, undoPlan, type Row, type What } from "tgsync-core/host/src/historyview.ts";
import { Ellipsis, History } from "lucide";
import { h, icon, when, msg, toast, menu, row, modal, confirmBox, busy } from "./dom.ts";
import type { App } from "./app.ts";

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
  const picks = new Picks(o.key, o.many.can);
  const draw = (list: R[]) => {
    const keys = list.map(o.key).join("\n");
    if (keys === drawn) return;
    drawn = keys;
    if (!list.length) { el.replaceChildren(h("p", {}, o.empty)); return; }
    const left = h("div", { class: "versions" }), right = h("div", { class: "version" });
    const items: HTMLElement[] = [];
    /** Draw what is chosen: one row as itself, more as a list. */
    const open = () => {
      for (const [i, el] of items.entries()) {
        const on = picks.has(list[i]);
        el.classList.toggle("active", on);
        if (on) el.setAttribute("aria-current", "true"); else el.removeAttribute("aria-current");
      }
      const rs = picks.rows(), mine = ++asked;
      right.replaceChildren();
      if (rs.length === 1) o.open(rs[0], right, () => mine === asked); else if (rs.length) o.many.open(rs, right);
    };
    for (const [i, { row, heading }] of grouped(list, o.group, o.unit).entries()) {
      if (heading) left.append(h("div", { class: "day" }, heading));
      const item = h("button", { class: "file", dir: "auto", title: o.label(row), onclick: (e: MouseEvent) => { picks.pick(i, e); open(); } }, o.label(row));
      left.append(item);
      items.push(item);
    }
    el.replaceChildren(left, right);
    picks.show(list);
    open(); // what was chosen before, else the newest
  };
  draw(await rows(false));
  draw(await rows(true));
}

/** Files went back to older versions: show them, and share them (when paused: at Resume). */
async function putBack(app: App): Promise<void> {
  app.autoSync();
  await app.render();
}

/** Version history, as the plugin's: every change by day on the left (of a file or folder, of one person, all or only
 *  changes, or only deleted files), the chosen one on the right with what it changed and one button to put it back.
 *  One person picked: undo all they changed. "…": the folder back to that point. */
export async function historyDialog(app: App, path = ""): Promise<void> {
  await app.saveNow();
  await modal<void>("Version history", (body, close) => {
    const setup = app.setup, people = new Map<string, string>(); // id -> name, of everyone seen in a list
    const changes = new Changes(setup);
    let gen = 0, undoAsked = 0;
    const prefixIn = h("input", { value: path, placeholder: "File or folder", "aria-label": "File or folder", dir: "auto", onchange: () => void draw() });
    const whoIn = h("select", { "aria-label": "Whose changes", onchange: () => void draw() }, h("option", { value: "" }, "Everyone"));
    const whatIn = h("select", { "aria-label": "What", onchange: () => void draw() },
      ...[["all", "All changes"], ["changes", "Only changes"], ["deleted", "Deleted files"]].map(([v, t]) => h("option", { value: v }, t)));
    const undoBar = h("div"), list = h("div", { class: "panes" });
    const show0 = row("Show", "", prefixIn, whoIn, whatIn);
    show0.classList.add("filters");
    body.append(show0, undoBar, list);

    /** The list again, as the filters say now; a list still loading for older filters is dropped. */
    const draw = async (): Promise<void> => {
      const now = ++gen, prefix = prefixIn.value.trim(), by = whoIn.value, what = whatIn.value as What, only = what === "deleted";
      changes.clear(); // a new list may know more (a version now on this device)
      void drawUndo(by, prefix);
      await panes<Row>(list, async (fresh) => {
        const rows = await historyRows(setup, fresh, prefix, by, what);
        if (now !== gen) throw new Error("stale");
        changes.readAhead(rows);
        const n = people.size;
        for (const r of rows) if (!people.has(r.by)) people.set(r.by, r.who); // shortcut: lists people among the newest 200 changes; a full list needs the core's names
        if (people.size !== n) {
          whoIn.replaceChildren(h("option", { value: "" }, "Everyone"),
            ...[...people].map(([id, name]) => h("option", { value: id, selected: id === by }, personLabel(id, name))));
        }
        return rows;
      }, {
        key: (r) => r.rev, group: (r) => day(r.ts), unit: only ? "file" : "change",
        label: rowLabel,
        empty: only ? "No deleted files here." : by ? `No changes by ${people.get(by) ?? "them"} here.` : "No changes here yet.",
        open: (r, view, live) => show(r, prefix, view, live),
        many: { can: isFile, open: showMany },
      }).catch((e) => { if (now === gen) list.replaceChildren(h("p", {}, `Could not load the history: ${msg(e)}`)); });
    };

    /** Several changes chosen: which, and one button to put them all back. */
    const showMany = (rows: Row[], view: HTMLElement): void => {
      const plan = putBackPlan(setup, changes, rows, msg);
      view.append(h("div", { class: "row head" }, h("div", { class: "grow" }, `${rows.length} selected`),
        h("div", { class: "row" }, h("button", { class: plan.verb === "Bring back" ? "cta" : "", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => putBackMany(plan)) }, plan.verb))),
      ...rows.map((r) => h("div", { class: "hint", dir: "auto" }, nowAt(r))));
    };

    const putBackMany = async (plan: ReturnType<typeof putBackPlan>): Promise<void> => {
      if (!(await confirmBox(plan.title, plan.desc, plan.verb, true))) return;
      const { done, failed } = await plan.run();
      await putBack(app);
      toast([done && `${files(done)} ${plan.past}.`, failed.length && `Not ${plan.past}: ${few(failed)}`].filter(Boolean).join(" "), failed.length ? 15_000 : 5000);
      void draw();
    };

    /** One person picked, and you may undo their changes (owners: anyone; admins: editors and viewers): Undo all. */
    const drawUndo = async (by: string, prefix: string): Promise<void> => {
      const asked = ++undoAsked;
      undoBar.replaceChildren();
      if (!by) return;
      const m = await setup.members().catch(() => null);
      if (asked !== undoAsked || !m) return; // filters changed meanwhile: a later call draws it
      const name = mayUndo(m.members, by, people.get(by));
      if (name === null) return;
      undoBar.replaceChildren(row(`Undo all of ${name}'s changes${prefix ? ` in ${prefix}` : ""}`, "",
        h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => undoAll(by, name, prefix)) }, "Undo all")));
    };

    const undoAll = async (by: string, name: string, prefix: string): Promise<void> => {
      const plan = await undoPlan(setup, by, name, prefix);
      if (!plan) { toast(`Nothing of ${name}'s to undo${prefix ? ` in ${prefix}` : ""}.`); return; }
      if (!(await confirmBox(`Undo ${name}'s changes?`, plan.desc, "Undo", true))) return;
      const { done, failed } = await plan.run();
      for (const f of failed) toast(`Not undone: ${f}`, 15_000);
      await putBack(app);
      toast(`${name}'s changes are undone in ${files(done)}.`);
      close(null);
    };

    /** The right pane, at once: what the change was, its buttons and "…" (Go back to here); what it did fills in. */
    const show = (r: Row, prefix: string, view: HTMLElement, live: () => boolean): void => {
      const at = when(r.ts), out = h("div", { class: "diff", dir: "auto" }), buttons = h("div", { class: "row" });
      if (r.op === "put") buttons.append(h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
        if (!(await confirmBox("Restore this version?", EVERYONE, "Restore", true))) return;
        const to = nowAt(r); // renamed since: the note as it is called now
        await setup.restore(to, r.rev);
        await putBack(app);
        toast(`${to} is back as of ${at}.`);
        close(null);
      }) }, "Restore"));
      buttons.append(menu(icon(Ellipsis), "More", [h("button", { onclick: () => void busy(null, () => back(prefix, r.rev, at)) }, icon(History), "Go back to here")]));
      view.append(h("div", { class: "row head" }, h("div", { class: "grow" }, h("div", { dir: "auto" }, did(r)),
        h("div", { class: "hint" }, `${at}${r.copy ? ` · other version: ${r.copy}` : ""}`)), buttons), out);
      if (!isFile(r)) return;
      out.append(h("p", { class: "loading" }, "Loading…"));
      changes.get(r).then((c) => {
        if (!live()) return;
        out.replaceChildren();
        const prev = c.prev;
        if (r.op === "delete" && prev) buttons.prepend(h("button", { class: "cta", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          if (!(await confirmBox(`Bring back ${r.path}?`, EVERYONE, "Bring back", true))) return;
          await setup.restore(r.path, prev);
          await putBack(app);
          toast(`${r.path} is back.`);
          view.replaceChildren(h("p", {}, `${r.path} is back.`));
          void draw(); // the list without it
        }) }, "Bring back"));
        out.append(...shown(r, c).map(({ text, kind }) => h(kind === "say" ? "p" : "div", { class: kind === "say" || kind === "text" ? null : kind }, text)));
      }, (e) => { if (live()) out.replaceChildren(h("p", {}, `Could not load it: ${msg(e)}`)); });
    };

    /** `prefix` back as it was right after `rev`, once the person saw what changes. */
    const back = async (prefix: string, rev: string, at: string): Promise<void> => {
      const where = prefix || "the whole vault";
      toast("Checking what changes…");
      const desc = await backQuestion(setup, prefix, rev, at);
      if (!desc) { toast(`${where} is already as it was then.`); return; }
      if (!(await confirmBox("Go back?", desc, "Go back", true))) return;
      toast(`${where} goes back…`, 60_000);
      const done = await setup.restoreTo(prefix, rev, false);
      for (const f of done.failed) toast(`Not restored: ${f}`, 15_000);
      await putBack(app);
      toast(`${where} is back as of ${at}.`);
      close(null);
    };

    void draw();
  }, "history");
}
