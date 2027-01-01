# AFK-surf/offlook — Repository Guidelines

## Architecture Layering
1. `packages/mail_core` — **100% pure Pion kernel** (zero `World`, zero C/FFI, zero UI dependencies).
   - Data model (`types.pion`), RFC 5322 threading (`thread.pion`), search query parser (`search.pion`),
     logical-clock undo & 5s undo-send state machine (`undo.pion`), and the UI <-> Worker protocol (`command.pion`).
   - All clocks are logical `Int64` milliseconds; no wall-clock calls or `sleep`.
2. `packages/mail_ui` — **Invar + `invar-ui` (`desktop_ui`) presentation layer**.
   - Renders `MailboxSnapshot`, emits `AppCommand`, and is verified headlessly via `ui::Tester`.
   - Zero blocking IO on the render thread.
3. `cmd/mail_app` — **Offlook desktop entry point** (macOS `Offlook.app` & Windows `offlook.exe`, bundle/app ID `surf.afk.offlook`).
   - Dual-thread `ui::Worker::pair` runtime wiring `mail_store`, `mail_html`, `mail_proto`, `mail_ui`, `NativeView::site`, `hostapi::browser_login`, and native notifications.
   - Kept outside `[workspace].members` so Linux CI runs pure + UI tests without compiling GTK4.

## Fast Local Verification (10–30s)
```sh
python3 scripts/check-hygiene.py
pionc fmt --check
pionc test packages/mail_core
pionc test packages/mail_ui
pionc check cmd/mail_app
```

## CI Redlines
- Every CI job (`ci.yml`, `macos.yml`, `windows.yml`) has a hard `timeout-minutes: 3` cap (only macOS tag/dispatch signing may relax the job timeout while keeping build steps <= 3m).
- Every CI job logs a `::warning title=CI duration > 60s::` notice if wall-clock duration exceeds 60 seconds.
- Never bypass the 3-minute cap by splitting jobs, adding matrix shards, or deleting tests.
- Only `main` pushes save `pion-cas` caches; PR runs restore from `main` without polluting cache quota.

## Commits & Hygiene
- Commit author and committer: `Peng Xiao <584378+pengx17@users.noreply.github.com>`.
- Do not add `Co-Authored-By` or bot trailers.
- Never commit real personal/customer email addresses, tokens, or internal machine names. Use fictional `@example.com` / `@example.org` addresses in tests and fixtures.
- Keep UI and code minimal: avoid redundant wrapper abstractions, boilerplate comments, or unrequested chrome.
