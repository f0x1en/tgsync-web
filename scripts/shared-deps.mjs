// SPDX-License-Identifier: AGPL-3.0-or-later
// Gives every dependency this app shares with tgsync the version tgsync uses (tgsync/package.json),
// so the web app runs the same code as the plugin. Then: npm install. Prints what changed.
import { readFileSync, writeFileSync } from "node:fs";

const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const web = read("package.json"), plugin = read("tgsync/package.json");
const theirs = { ...plugin.dependencies, ...plugin.devDependencies };
let changed = 0;
for (const group of ["dependencies", "devDependencies"]) {
  for (const [name, v] of Object.entries(web[group] ?? {})) {
    if (theirs[name] && theirs[name] !== v) { console.log(`${name}: ${v} -> ${theirs[name]}`); web[group][name] = theirs[name]; changed++; }
  }
}
if (web.version !== plugin.version) { console.log(`version: ${web.version} -> ${plugin.version}`); web.version = plugin.version; changed++; }
if (changed) writeFileSync("package.json", JSON.stringify(web, null, 2) + "\n");
console.log(changed ? `${changed} changed` : "shared dependencies already match tgsync");
