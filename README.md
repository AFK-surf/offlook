# Offlook

Minimal, local-first cross-platform email client for macOS (`Offlook.app`) and Windows (`offlook.exe`) built with **Pion + Invar**.

## Workspace Layout
- `packages/mail_core` — Pure Pion domain model, RFC 5322 threading, search query parser, logical-clock undo/undo-send state machine, and UI/Worker command protocol.
- `packages/mail_store` — Persistent SQLite WAL store, versioned schema migrations, CJK/English BM25 FTS, outbox/undo log, and path-safe `AttachmentCache`.
- `packages/mail_html` — Strict-CSP HTML email sanitizer, tracking-pixel stripper, quote folder, dark-mode theme builder, and RFC 5545 `.ics` invite/RSVP engine.
- `packages/mail_proto` — Gmail REST v1, Microsoft Graph v1.0, IMAP4rev1 + SMTP (TLS 1.3 + WebPKI), OAuth2 PKCE, and OS Keyring credential store.
- `packages/mail_ui` — Invar + `invar-ui` (`desktop_ui`) interface layer with 0-account onboarding, calm two-panel workspace, and headless `ui::Tester` + `desktop_audit` gates.
- `cmd/mail_app` — Production desktop application (`Offlook.app` / `offlook.exe`) with dual-thread `ui::Worker::pair`, `ui::NativeView::site` HTML sandbox, `hostapi::browser_login` OAuth, and native OS notifications (`surf.afk.offlook`).
- `cmd/mail_shots` — Offscreen Metal PNG renderer for visual verification.

## Local Checks & Builds
```sh
# Hygiene, formatting, pure + UI + E2E tests, and desktop check
python3 scripts/check-hygiene.py
pionc fmt --check
pionc test .
pionc check cmd/mail_app
pionc test cmd/mail_app

# macOS bundle (out/Release/Offlook, out/build/Offlook.app, out/build/Offlook-mac.zip)
bash scripts/build-mac.sh

# Windows MSVC executable (out/Release/offlook.exe, out/build/Offlook-win.zip) + tests
pwsh -File scripts/build.ps1 -Test
```
