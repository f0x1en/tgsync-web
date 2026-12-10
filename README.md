# tgsync web

The browser app of [tgsync](https://github.com/f0x1en/tgsync): sync a vault of notes, end-to-end encrypted,
through a private Telegram group, from any browser. Notes stay in the browser (OPFS); nothing goes to a server of ours.
Your keys and Telegram login stay in this browser's local storage, never in the vault: make a key backup (Settings → Key backup)
before clearing site data. The same vaults and invites work in the [Obsidian plugin](https://github.com/f0x1en/tgsync).

**Try it, no account needed:** <https://f0x1en.github.io/tgsync-web/?demo>

It lives apart from the Obsidian plugin so the plugin's repository holds only what runs inside Obsidian.
The shared code (the Rust sync core as WebAssembly, the Telegram transport, setup) comes from the plugin
repository as the `tgsync` git submodule.

## Develop

```sh
git clone --recursive https://github.com/f0x1en/tgsync-web
npm ci
npm run web        # build into web/dist/ (any static host works)
npm run web-dev    # serve web/dist/, reload on save (open the printed address + ?demo)
npm run web-test   # storage and sync tests in headless Chromium
npm run web-e2e    # two people in headless Firefox, with accessibility checks
```

Every hour, CI follows tgsync's latest release by itself: it moves the submodule, takes tgsync's versions of
the shared dependencies (`scripts/shared-deps.mjs`), tests, commits and publishes. To use unreleased tgsync code:
`git -C tgsync pull origin main && node scripts/shared-deps.mjs && npm install`, then commit.
tgsync's own CI tests this app against each of its changes.

License: AGPL-3.0-or-later.
