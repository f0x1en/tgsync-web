# tgsync web

The browser app of [tgsync](https://github.com/f0x1en/tgsync): sync a vault of notes, end-to-end encrypted,
through a private Telegram group, from any browser. Notes stay in the browser (OPFS); nothing goes to a server of ours.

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

After a change in tgsync: `git -C tgsync pull origin main`, then commit the new submodule commit.

License: AGPL-3.0-or-later.
