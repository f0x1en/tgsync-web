// The demo's sample vault ("Open a sample vault"): a small team project, so every screen has something real to show.
const DIAGRAM = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 170" font-family="system-ui, sans-serif" font-size="15" text-anchor="middle">
<rect width="640" height="170" rx="10" fill="#262626"/>
<g fill="#363636" stroke="#5c5c5c"><rect x="24" y="45" width="150" height="80" rx="8"/><rect x="466" y="45" width="150" height="80" rx="8"/></g>
<rect x="245" y="45" width="150" height="80" rx="8" fill="#8455f3"/>
<g fill="#dadada"><text x="99" y="82">Your browser</text><text x="541" y="82">A teammate</text></g>
<g fill="#b3b3b3" font-size="12"><text x="99" y="104">keys and notes</text><text x="541" y="104">keys and notes</text></g>
<g fill="#fff"><text x="320" y="82">Telegram group</text><text x="320" y="104" font-size="12">sees ciphertext only</text></g>
<path d="M182 85h55M403 85h55" stroke="#a68af9" stroke-width="2"/>
<path d="M188 80l-7 5 7 5M231 80l7 5-7 5M409 80l-7 5 7 5M452 80l7 5-7 5" fill="none" stroke="#a68af9" stroke-width="2"/>
</svg>`;

export const SAMPLE_START = "Start here.md";
export const SAMPLE: Record<string, string> = {
  [SAMPLE_START]: `This is a shared vault. Notes are encrypted in your browser, then synced through a private Telegram group.

![[how-it-syncs.svg|560]]

## See it sync

- [x] Open the sample vault
- [ ] Open **Settings → Invite…** and copy the link
- [ ] Open the link in a second tab, and press **Join**
- [ ] Come back here and let the second person in
- [ ] Edit [[Project plan]] in both tabs at once: both edits stay

This is the demo: the group lives in this browser, and nothing is sent to Telegram.

## Look around

- [[Project plan]]: a table and links
- [[Sprint 3]]: meeting notes
- [[یادداشت جلسه]]: Persian and English in one note
`,
  "Project plan.md": `A reading list app for the course library. Demo in week 12.

| Part | Who | State |
|---|---|---|
| Search | Sara | Done |
| Loans and returns | Omid | In review |
| Reminders | Lina | Started |

## Decisions

1. **SQLite, not a server database.** One library, one machine.
2. Reminders go out once a day, at 08:00.

> Open question: do we keep the loan history after a student leaves?

Next: [[Sprint 3]]. Loose thoughts go to [[Ideas]].
`,
  "Meetings/Sprint 3.md": `**Goal:** a student can borrow and return a book without help.

- [x] Loan form checks the student number
- [x] Return page lists overdue books first
- [ ] Reminder text reviewed by the library
- [ ] Test with five students

\`\`\`sql
SELECT title, due FROM loans
WHERE returned IS NULL AND due < date('now')
ORDER BY due;
\`\`\`

Back to [[Project plan]].
`,
  "Meetings/یادداشت جلسه.md": `## جلسه با کتابخانه

فرم امانت باید با **student number** کار کند، نه با نام.

- [x] نمایش کتاب‌های دیرکرد
- [ ] متن یادآوری

| کار | مسئول |
|---|---|
| جستجو | سارا |
| یادآوری | لینا |
`,
  "Ideas.md": `- Scan the barcode with the phone's camera
- A shelf map for each floor
- Export the loans of one term as CSV
`,
  "attachments/how-it-syncs.svg": DIAGRAM,
  ".obsidian/app.json": JSON.stringify({ attachmentFolderPath: "attachments" }),
};
