# Offlook

Minimal, local-first cross-platform email client for macOS (`Offlook.app`) and Windows (`offlook.exe`) built with **Pion + Invar**.

## Workspace Layout
- `packages/mail_core` — Pure Pion domain model, RFC 5322 threading, search query parser, logical-clock undo/undo-send state machine, and UI/Worker command protocol.
- `packages/mail_store` — Persistent SQLite WAL store, versioned schema migrations, CJK/English BM25 FTS, outbox/undo log, and path-safe `AttachmentCache`.
- `packages/mail_html` — Strict-CSP HTML email sanitizer, tracking-pixel stripper, quote folder, dark-mode theme builder, and RFC 5545 `.ics` invite/RSVP engine.
- `packages/mail_proto` — Gmail REST v1, Microsoft Graph v1.0, IMAP4rev1 + SMTP (TLS 1.3 + WebPKI), OAuth2 PKCE, and OS Keyring credential store.
- `packages/mail_ui` — Invar + `invar-comma` (Comma UI) interface layer with 0-account onboarding, Comma sidebar + rounded elevated workbench, O(1) windowed thread list, and headless `ui::Tester` gates.
- `cmd/mail_app` — Production desktop application (`Offlook.app` / `offlook.exe`) with dual-thread `ui::Worker::pair`, `ui::NativeView::site` HTML sandbox, `hostapi::browser_login` OAuth, and native OS notifications (`surf.afk.offlook`).
- `cmd/mail_shots` — Offscreen Metal PNG renderer for visual verification.
- `cmd/offlook_cli` — Local JSON CLI and stdio MCP server. Both use the same five operations and SQLite database.

## Agent access

Open **接入 Agent…** in the account menu to copy the command for Claude or Codex, or the JSON for another MCP client. The CLI is bundled at `Offlook.app/Contents/MacOS/offlook` on macOS and beside the desktop app as `offlook-cli.exe` on Windows. Use the full path or put its directory on PATH.

```sh
offlook status --json
offlook search "is:unread from:kai" --folder inbox --limit 10
offlook read THREAD_ID
offlook mark --read THREAD_ID --actor Claude
offlook draft --reply THREAD_ID --body-file reply.txt
offlook draft --account ACCOUNT_ID --to kai@example.com --subject Hello --body Hi
offlook mcp --actor Codex
```

Reading preserves unread flags. Search accepts `--account` and `--cursor` from the previous page. Mark accepts one of `--read`, `--unread`, `--star`, `--unstar` or `--archive`. The desktop app handles undo and remote sync. With the app closed, results reflect the last local sync. Timestamps are Unix milliseconds. Both entry points accept `--data-dir` and `--actor` (defaults from `OFFLOOK_DATA_DIR` and `OFFLOOK_ACTOR`).

Only connect trusted clients. They can read local mail. The CLI has no network or keyring dependency and cannot send mail. Review and confirm drafts in Offlook, with five seconds to undo. The desktop app signs queued mail with a local keyring secret and rejects unsigned or modified entries, including unsigned mail left over from earlier versions.

## Local Checks & Builds
```sh
# Hygiene, formatting, pure + UI + E2E tests, and desktop check
python3 scripts/check-hygiene.py
pionc fmt --check
pionc test .
pionc check cmd/mail_app
pionc test cmd/mail_app

# macOS bundle (out/Release/Offlook, out/build/Offlook.app, out/build/Offlook-mac.zip, out/build/Offlook-mac.dmg)
bash scripts/build-mac.sh

# Windows MSVC executable (out/Release/offlook.exe, out/build/Offlook-win-x64.zip) + tests
pwsh -File scripts/build.ps1 -Test
```
