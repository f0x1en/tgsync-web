# Plan: tgsync web ready to show to a professor

Written 2026-12-27. Delete this file in the commit that finishes step 6.
Goal: someone who has never heard of tgsync opens one link, understands it in 10 seconds, and sees sync work in 2 minutes.

State: steps 1 to 5 are done (2026-12-27), committed locally, not pushed. Left: step 6.

- Step 3, kept on purpose: on phones a message still covers the title for a few seconds; anywhere else it would cover text.
  Found on the way and fixed: the status bar named the wrong person after someone else's edit arrived.
- Step 4: app.js stays at 6.6 MB (2.4 MB gzipped). 4.2 MB of it is the Rust core, 1.2 MB the Telegram library: nothing cheap to cut.
  `npm audit`: 5 high, all one chain (domutils, through @mtcute/node, the terminal app's Telegram client). It is not in the
  built page: no trace of it in web/dist/app.js. No fix is published.

## Steps

1. Start page says what this is. Now: the word "tgsync" and three rows, nothing else.
   Add one sentence (encrypted notes, synced through a private Telegram group, no server) and a link to the source.
   Done when: the sentence is readable on desktop and phone, light and dark; axe passes.
2. Sample vault in demo mode. Now: `?demo` opens empty, and the visitor must invent a vault.
   Add "Open a sample vault" (demo only): a few linked notes, a picture, a checklist, a table, one Persian note;
   the first note says how to open a second tab as another person and watch an edit arrive.
   Done when: a new e2e check opens it in one click, joins as bob and sees an edit cross over.
3. Visual faults seen in the screenshots:
   - phone settings: the close button lies on top of the switches while scrolling
   - Sync activity: the status bar covers the last log lines
   - messages cover the note's buttons (desktop) and title (phone)
   - "1. Start syncing" is numbered when it is the only step
   - synced folder "." means the whole vault, but does not say so
   Done when: each is gone in new screenshots, desktop and phone, light and dark.
4. First load: app.js is 6.6 MB (2.4 MB gzipped), with only "Loading…" on screen. Measure what is in it; cut only
   what is cheap to cut. Finish the `npm audit` check: does any advisory reach the built page?
   Done when: size before and after is written here, and each advisory has an answer.
5. README for a reader who grades it: screenshots, how it works (diagram: browser, Rust core as WebAssembly, Telegram),
   security model and its limits, how it is tested, a 2-minute demo script.
   Done when: every claim is checked against the code.
6. Publish, after the user's UI test: real vault with the plugin on the other side (needs the user's Telegram login),
   `git pull --rebase origin main`, tests again, delete this file and REWORK-PLAN.md, push, run e2e against the live site.
   Done when: CI is green and `E2E_URL=<live>/?demo node web/e2e.mjs` passes.

Not planned: new features (tabs, graph, backlinks, plugins). They add risk and do not help a first impression.
