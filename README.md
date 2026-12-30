# tgsync web

**Shared notes in the browser, end-to-end encrypted, synced through a private Telegram group. No server of our own.**

Two people can edit one note at the same time, and both edits stay. The same vaults and invites work in the
[Obsidian plugin](https://github.com/f0x1en/tgsync).

**[Try the demo](https://f0x1en.github.io/tgsync-web/?demo)**: no account needed, nothing leaves your browser.

![A shared project plan open in the editor, dark theme](docs/note-dark.png)

| Version history: who changed what, and Restore | On a phone | Persian and English in one note |
|---|---|---|
| ![Version history with a change by bob](docs/history.png) | ![The first note on a phone](docs/phone-note.png) | ![A Persian note on a phone](docs/phone-persian.png) |

## See it work in 2 minutes

1. Open the [demo](https://f0x1en.github.io/tgsync-web/?demo) and press **Open a sample vault**.
2. Go to **Settings → Invite…** and copy the link.
3. Open the link in a second tab and press **Join**. This tab is now a second person.
4. Back in the first tab, let them in.
5. Open **Project plan** in both tabs and edit it in each. Both edits arrive in both tabs.
6. Open **Version history**: it shows who changed what, and can bring any version back.

## What it does

- **Editor:** Markdown styled while you type, pictures, tables, tasks, `[[links]]` that follow a rename, optional Vim keys
- **Sync:** a few seconds after you type; edits made at the same time merge
- **History:** every version of every file, deleted files, the whole vault as it was, one person's changes undone
- **People:** invites by link or QR code; owner, admin, editor and viewer roles
- **Languages and screens:** Persian and English, light and dark, computer and phone

## How it works

```mermaid
flowchart LR
  subgraph A[Your browser]
    UI[Editor and app<br>TypeScript, CodeMirror 6] <--> Core[Sync core<br>Rust, WebAssembly]
    UI <--> Files[(Notes<br>private browser storage)]
  end
  subgraph B[Another member]
    Other[Browser or Obsidian<br>same sync core]
  end
  Core <-->|encrypted, signed messages| TG[(Private Telegram group)]
  TG <--> Other
```

- The group is an append-only log. Each device reads the same messages in the same order and ends up with the same files.
- The Rust core encrypts, signs and merges. It does no input or output itself. It lives in
  [tgsync-core](https://github.com/f0x1en/tgsync-core), with the wire format in its `PROTOCOL.md`, and is shared with the plugin.
- Notes merge with a CRDT ([Loro](https://loro.dev)). Other files keep both versions.
- This repository is the browser app: a static site on GitHub Pages, with no backend.

| File | What it holds |
|---|---|
| `web/app.ts` | the app: vaults, files, sync |
| `web/history.ts`, `web/settings.ts` | the Version history and Settings windows |
| `web/markdown.ts` | the reading view, `[[links]]` |
| `web/dom.ts` | small helpers: dialogs, menus, messages |
| `web/editor.ts` | the live-preview editor |
| `web/platform.ts` | browser storage, tab lock, the demo's stand-in for Telegram |
| `web/e2e.mjs` | the end-to-end checks |

## Security, and its limits

- Telegram stores only ciphertext. Vault keys are wrapped for each member with age (X25519), content is sealed with AES-256-GCM,
  and records are signed with Ed25519.
- Removing a member changes the key. They keep what they already had, but cannot read what comes after.
- A member can read the whole vault. The history shows who wrote what.
- Keys and the Telegram login are in this browser's local storage: anyone who can use this browser profile can read them.
  Clearing site data removes them, so make a key backup first (Settings → Back up this device's keys).
- Telegram can delete or hold back messages. Gaps are reported, but lost messages cannot be brought back.
- Notes come from other people, so HTML in them is shown as text, and a strict Content-Security-Policy is set.
- Alpha software, with no outside security review. Keep a copy of anything important.

## Tests

| Command | What it checks |
|---|---|
| `npm run web-test` | storage and sync in headless Chromium |
| `npm run web-e2e` | two people in headless Firefox: joining, roles, edits at once, renames, history, key recovery; axe-core accessibility rules (WCAG 2.1 A and AA) on the main screens |

The end-to-end checks use the demo's stand-in group, not real Telegram.

## Develop

Needs Node 22, and Firefox and Chromium for the tests.

```sh
git clone https://github.com/f0x1en/tgsync-web && cd tgsync-web
npm ci
npm run web-dev           # serve and reload on save (open the printed address)
npm run web               # build into web/dist/ (any static host works)
node web/e2e.mjs readme   # take the pictures above again (after npm run web)
```

`package.json` pins the tgsync-core commit; the web app does not depend on plugin releases.
To use unreleased engine code, change the commit in `package.json`, run `npm install`, then commit.

Keys: Ctrl+S saves and syncs, Alt+N makes a note, Ctrl+O opens one by name, Ctrl+B bold, Ctrl+I italic (⌘ on a Mac).

License: AGPL-3.0-or-later.
