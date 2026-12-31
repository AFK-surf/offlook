# Mail

Minimal, local-first cross-platform email client for macOS and Windows built with **Pion + Invar**.

## Workspace Layout
- `packages/mail_core` — Pure Pion domain model, RFC 5322 threading, search query parser, logical-clock undo/undo-send state machine, and UI/Worker command protocol.
- `packages/mail_ui` — Invar + `invar-ui` (`desktop_ui`) interface layer with headless `ui::Tester` tests.
- `cmd/mail_app` — Desktop executable entry point (`Mail.app` on macOS, `mail.exe` on Windows).

## Local Checks & Builds
```sh
# Hygiene, formatting, pure + UI tests, and desktop check
python3 scripts/check-hygiene.py
pionc fmt --check
pionc test .
pionc check cmd/mail_app

# macOS bundle (out/Release/Mail & out/build/Mail.app)
bash scripts/build-mac.sh

# Windows MSVC executable (out/Release/mail.exe) + tests
pwsh -File scripts/build.ps1 -Test
```
