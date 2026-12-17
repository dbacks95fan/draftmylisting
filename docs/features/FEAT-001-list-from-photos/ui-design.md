# UI Design: FEAT-001 — List an item from photos

> Screens: SCR-CHAT-001, 003, 004 (chat), SCR-WEB-003 (web, pulled forward by design D-2)
> Strategy: code-native · Binding: docs/design.md, docs/tokens.json · Date: 2026-12-17

Chat screens are tool-result facts plus a `next_step` sentence; the assistant writes the words.

| Screen | Tool | Facts | `next_step` tells the assistant to |
|---|---|---|---|
| SCR-CHAT-001 | `save_draft` | `still_needed`, proposed condition, other allowed conditions, flaws | ask for everything in one numbered message and have the member confirm or pick the condition |
| SCR-CHAT-003 | `set_prices` | starting price, Buy It Now, count, range, up to 5 examples, basis | show the prices and evidence and carry on without waiting; say so plainly when based on asking prices |
| SCR-CHAT-004 | `submit_draft` | title, prices, fees, start, end, link, warnings | give times in the member's time zone, show the link and any warning |
| SCR-CHAT-004, dry run | `submit_draft` | the same without a link | say clearly that nothing was created on eBay |

SCR-WEB-003 uses `card`, `file-picker`, `button-primary` and `alert`:

- **Default:** heading "Add photos", the item's title if known, "Choose up to 12 photos. Pick the
  best overall photo first.", the picker, "Send photos".
- **Problem:** `alert` (danger) above the form, saying which photo and what to send instead; the link still works.
- **Done:** `alert` (success) "Photos received. Go back to your chat."
- **Link used, expired or unknown:** "This link no longer works. Ask your assistant for a new one."

The page runs no scripts (its security policy forbids them), so the browser's own file control
shows the chosen count, and "over 12" is reported after sending.
