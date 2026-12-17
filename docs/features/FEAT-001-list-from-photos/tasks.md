# Tasks: FEAT-001 — List an item from photos

> Executes: technical-design.md · Last updated: 2026-12-17

- [ ] T1 — Migration 002, pricing and schedule rules (design §4, §5; AC-6, 9)
      Done when: the migration applies to a version 1 database; unit tests pass, including both daylight saving changes.
- [ ] T2 — Gateway: research reads, photo upload, listing request, validate and create (design §2, §5; AC-4, 8, 9)
      Done when: unit tests pass for the request shape, guards and each failure kind.
- [ ] T3 — Drafts and photos (design §5; AC-1..7, 10, 11)
      Done when: unit tests pass for the gate, missing list, prices, photo order, dry run, create, lost answer and repeat.
- [ ] T4 — MCP tools and the upload page, wired into the app (design §3; AC-2, 7)
      Done when: tool and page tests pass, including used, expired and unknown links.
- [ ] T5 — End-to-end: UC-01 through the MCP client, in dry run and with creation on (AC-12)
      Done when: the end-to-end test passes.
- [ ] T6 — Settings, installer, docs, then verify every acceptance criterion
      Done when: `npm run check` and the install script tests pass, and the container starts with the new settings.
