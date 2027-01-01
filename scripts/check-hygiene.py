#!/usr/bin/env python3
"""Static hygiene gate for AFK-surf/offlook.

Checks:
1. No internal station/machine hostnames or private infrastructure references.
2. No real email addresses (only fictional @example.{com,org,net} or GitHub noreply).
3. All GitHub Actions workflows enforce timeout-minutes <= 3 for normal CI jobs and
   emit a >60s duration warning.
"""

from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parent.parent

FORBIDDEN_SUBSTRINGS = (
    "pvg-office",
    "tokyo-mac-studio",
    "still.fail",
    "monoid.build",
    ".agents/skills/",
    ".agent/skills/",
    "Office-Host-",
    "afk-ap-pool",
)

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
ALLOWED_EMAIL_DOMAINS = (
    "example.com",
    "example.org",
    "example.net",
    "users.noreply.github.com",
)

SKIP_DIRS = {".git", "out", ".pion", "__pycache__"}
TEXT_SUFFIXES = {
    ".pion", ".toml", ".yml", ".yaml", ".py", ".sh", ".ps1", ".md", ".txt", ".json",
}


def iter_files():
    for path in sorted(ROOT.rglob("*")):
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        if not path.is_file():
            continue
        if path.name == "pion.lock" or path.suffix in TEXT_SUFFIXES or path.name == ".gitignore":
            yield path


def check_text_hygiene():
    errors = []
    self_path = Path(__file__).resolve()
    for path in iter_files():
        if path.resolve() == self_path:
            continue
        rel = path.relative_to(ROOT).as_posix()
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        for lineno, line in enumerate(text.splitlines(), 1):
            for bad in FORBIDDEN_SUBSTRINGS:
                if bad in line:
                    errors.append(f"{rel}:{lineno}: forbidden reference '{bad}'")
            for match in EMAIL_RE.findall(line):
                domain = match.rsplit("@", 1)[1].lower()
                if domain not in ALLOWED_EMAIL_DOMAINS:
                    errors.append(f"{rel}:{lineno}: non-example email '{match}'")
    return errors


def check_workflows():
    errors = []
    wf_dir = ROOT / ".github" / "workflows"
    if not wf_dir.is_dir():
        return ["missing .github/workflows directory"]
    workflows = sorted(wf_dir.glob("*.yml"))
    if not workflows:
        return ["no workflow files found under .github/workflows"]
    for wf in workflows:
        rel = wf.relative_to(ROOT).as_posix()
        text = wf.read_text(encoding="utf-8")
        timeouts = re.findall(r"^\s*timeout-minutes:\s*(.+?)\s*$", text, re.MULTILINE)
        if not timeouts:
            errors.append(f"{rel}: missing timeout-minutes")
        for raw in timeouts:
            if raw.isdigit():
                val = int(raw)
                if val > 3:
                    errors.append(f"{rel}: timeout-minutes {val} exceeds 3")
            elif "|| 3 }}" in raw and ("refs/tags/" in raw or "workflow_dispatch" in raw):
                continue
            else:
                errors.append(f"{rel}: unrecognized timeout-minutes expression '{raw}'")
        if "JOB_START_EPOCH" not in text:
            errors.append(f"{rel}: missing JOB_START_EPOCH recording")
        if "CI duration > 60s" not in text:
            errors.append(f"{rel}: missing >60s duration warning")
    return errors


def main():
    errors = []
    errors.extend(check_text_hygiene())
    errors.extend(check_workflows())
    if errors:
        for err in errors:
            print(f"HYGIENE FAIL: {err}", file=sys.stderr)
        return 1
    print("check-hygiene.py: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
