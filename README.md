# tgsync web

The browser app of [tgsync](https://github.com/f0x1en/tgsync): sync a vault of notes, end-to-end encrypted,
through a private Telegram group, from any browser. Notes stay in the browser (OPFS); nothing goes to a server of ours.
Your keys and Telegram login stay in this browser's local storage, never in the vault: make a key backup (Settings → Back up this device's keys)
before clearing site data. The same vaults and invites work in the [Obsidian plugin](https://github.com/f0x1en/tgsync).

**Try it, no account needed:** <https://f0x1en.github.io/tgsync-web/?demo>

The engine (the Rust sync core as WebAssembly, the Telegram transport, setup) is the [tgsync-core](https://github.com/f0x1en/tgsync-core) package,
pinned to one commit in `package.json`.

Keys: Ctrl+S (⌘S) saves and syncs, Alt+N makes a new note, Ctrl+O opens one by name, Ctrl+B bold, Ctrl+I italic. Vim keys (Settings → Editor): `:w` saves and syncs.

## Develop

```sh
git clone https://github.com/f0x1en/tgsync-web
npm ci
npm run web        # build into web/dist/ (any static host works)
npm run web-dev    # serve web/dist/, reload on save (open the printed address + ?demo)
npm run web-test   # storage and sync tests in headless Chromium
npm run web-e2e    # two people in headless Firefox, with accessibility checks
```

Every hour, CI follows tgsync's latest release by itself: it pins the engine commit that release uses, tests, commits and publishes.
To use unreleased engine code: change the commit in `package.json`, `npm install`, then commit.

License: AGPL-3.0-or-later.
