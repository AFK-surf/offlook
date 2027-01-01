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
import json

try:
    import tomllib
except ImportError:
    tomllib = None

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


def read_manifest(path):
    text = path.read_text(encoding="utf-8")
    if tomllib is not None:
        return tomllib.loads(text)

    # Apple's Python 3.9 lacks tomllib. Accept only the single-line inline
    # tables and string arrays used by the dependency sections in this repo.
    result = {}
    section = ""
    for lineno, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("["):
            section = line.strip("[] ")
            continue
        if section not in ("workspace.dependencies", "dependencies", "dev-dependencies", "native"):
            continue
        key, _, value = line.partition("=")
        value = re.sub(r'([{,])\s*([\w-]+)\s*=', r'\1"\2":', value)
        try:
            result.setdefault(section, {})[key.strip()] = json.loads(value)
        except ValueError as exc:
            raise ValueError(f"{path.relative_to(ROOT)}:{lineno}: unsupported manifest entry") from exc
    if "workspace.dependencies" in result:
        result["workspace"] = {"dependencies": result.pop("workspace.dependencies")}
    return result


def check_cli():
    """Follow all local workspace edges, allowing only known offline leaves."""
    workspace = read_manifest(ROOT / "pion.toml")["workspace"]["dependencies"]
    allowed_external = {"fs_ops", "strs", "sqlite", "fts", "html", "ical", "url", "base64"}
    pending = [ROOT / "cmd/offlook_cli/pion.toml"]
    visited = set()
    errors = []
    while pending:
        path = pending.pop()
        if path in visited:
            continue
        visited.add(path)
        rel = path.relative_to(ROOT)
        manifest = read_manifest(path)
        for group in ("dependencies", "dev-dependencies"):
            for name, src in manifest.get(group, {}).items():
                if src == {"std": True} and name in {"json", "os", "fs"}:
                    continue
                if src == {"workspace": True}:
                    target = workspace.get(name, {})
                    if "path" in target:
                        child = (ROOT / target["path"] / "pion.toml").resolve()
                        if child.is_relative_to(ROOT) and child.is_file():
                            pending.append(child)
                            continue
                    elif name in allowed_external and target.get("subdir") == "packages/" + name:
                        continue
                errors.append(f"{rel}: unexpected CLI dependency {name}")
        for name in manifest.get("native", {}).get("allow_deps", []):
            if name not in {"sqlite", "fs_ops"}:
                errors.append(f"{rel}: unexpected native CLI dependency {name}")
    return errors


def main():
    errors = []
    errors.extend(check_cli())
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
