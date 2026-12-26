# Rework plan: tgsync web matches the plugin (0.3.36)

Written 2026-12-27. Delete this file in the commit that finishes step 6; ROADMAP item 23 keeps the summary.

Decided by the user: same features, words and windows as the plugin. The web keeps its own file list, editor, start
page and colours. Source to match: `../tgsync/src/ui.ts` (windows, settings), `view.ts` (Sync activity), `main.ts` (sync).

## State now

All code below is written in the working tree, NOT committed (app.ts, style.css, e2e.mjs, README.md, ROADMAP.md).
Do not `git checkout`, `git stash` or `git reset` here before step 3.

- Type-check passes. `npm run web-test` passed before the last small edits.
- `npm run web-e2e`: the new code passed in full on 2026-12-27, no failed axe rule.
- Changed after the last e2e run started, so not tested: phone layout of settings rows and history filters (style.css), and
  a check for a switched vault in the `catch` of `syncOnce` (app.ts).

Written:

| Area | What changed |
|---|---|
| Renames | `movePath` uses `files.move` and tells the engine (`host.renamed`); an open note follows a rename from another device |
| Version history | one window (`historyDialog`) replaces Put things back and Versions: person, kind and folder filters, diff, Restore, Bring back, Undo all, Go back to here |
| Settings | plugin's order: Remote vault, status, waiting, Refused, Selective sync, Members, History, Telegram; then This browser |
| Folders | Synced and Excluded folders with a picker, a confirm with the file count, and undo |
| Sync activity | progress, speed, Pause, Speed up, filters, search; the log is kept in the vault's `.tgsync` folder |
| Sync | Pause kept over a reload; typed text saved before a download; a person's action goes before a running sync; problems told once |
| Join requests | the plugin's window with a role; opens by itself after 30 s without typing, else a message |
| Invite, key backup | shown in a window with Copy; invite has a QR code, backup has Download |

Different on purpose: a web vault starts with the whole vault synced ("."); no Vault configuration sync; Copy buttons;
"Open in another tab" state; old web settings are converted when read ("Sync by itself" off becomes Pause).

## Steps

1. Tests. `npm run web-test`, then `npm run web-e2e` (one after the other: both write `web/dist`).
   Done when: `ALL PASSED` and `E2E PASSED`, with no failed axe rule.
2. Look at `web/dist-shots/`, desktop and phone, light and dark: `10-settings`, `06-members`, `09-history`, `11-deleted`,
   `12-activity`, `14-file-history`, `08b-undo`, `07b-let-in`.
   Done when: on the phone shots the status line and the "File or folder" box are readable, and no button is cut off.
3. Commit locally: `git add README.md web/ROADMAP.md web/REWORK-PLAN.md web/app.ts web/e2e.mjs web/style.css`.
   Message: `feat: the web app matches the plugin: version history, settings, synced folders, sync activity, renames`.
4. Close the gaps in checks (add to e2e.mjs or test.ts, fix what fails):
   - settings from before the rework: `auto: false` becomes paused, `skipFolders` text becomes a list, folders stay "."
   - Restore a version, Bring back a deleted file, Go back to here
   - add a synced folder after removing "."; undo of a removed folder
   - Refuse a request, then let the person in from Refused
   - pause in the middle of an upload, then All vaults, then another vault: the second vault must sync
   - the open note is renamed by the other person while text is being typed
   Done when: each has a check that passes. Commit.
5. The user tests: `npm run web-dev`, open the printed address + `?demo` in two tabs; then one real vault with the plugin on
   the other side (rename, pause, history, let in).
   Done when: the user says it is good. Fix and commit what they find.
6. Publish. A push to main puts the site live, so only after step 5. CI also commits to main every hour:
   `git pull --rebase origin main` first, run step 1 again if it brought changes, delete this file, commit, push.
   Done when: the CI run is green and the live `?demo` page shows Version history in the vault menu.

## After this, only if the user wants it

- `npm audit` shows 5 high-severity issues (seen 2026-12-24, not looked into): check whether any reaches the built page.
- Start page and door pages still have explaining text; the plugin has none. Kept because the start page stays as it is.
- QR login: never scanned through to a finished login on the web.
