"""Read-only preflight for prepare-snapshot.sh. Never print credential values."""
import json
import os
import re
import stat
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(sys.argv[1])
USER = sys.argv[2]
HOMES = [Path(home) for home in sys.argv[3:]]
CREDENTIAL_HEADERS = {
    "auth", "authorization", "proxy-authorization", "api-key", "x-api-key", "x-auth-token",
    "cookie", "set-cookie", "x-goog-api-key",
}


def refuse(path, reason):
    sys.exit(f"REFUSED: {path} ({reason})")


def inspect(path, directory=False):
    """Only missing paths count as absent. Never follow a symlink out of an image."""
    parts = path.relative_to(ROOT).parts
    if ".." in parts:
        refuse(path, "outside selected root")
    current = ROOT
    for part in parts:
        current /= part
        try:
            info = current.lstat()
        except FileNotFoundError:
            return False
        if current != path or directory:
            if not stat.S_ISDIR(info.st_mode):
                refuse(current, "expected a physical directory")
            if not os.access(current, os.R_OK | os.X_OK):
                refuse(current, "cannot inspect directory")
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            refuse(current, "expected an unshared regular file")
    return True


def check_models(path):
    def check_reference(value):
        if isinstance(value, str) and re.fullmatch(
            r"(?:[A-Z_][A-Z_0-9]*_(?:KEY|TOKEN|SECRET)|\$[A-Z_][A-Z_0-9]*|\$\{[A-Z_][A-Z_0-9]*\})", value
        ):
            return
        refuse(path, "inline or unrecognized credential")

    def visit(item):
        if isinstance(item, list):
            for child in item:
                visit(child)
        elif isinstance(item, dict):
            for key, value in item.items():
                if key == "apiKey":
                    check_reference(value)
                if key == "baseUrl":
                    # Reject the URL components that pi-arms.mjs removes from plans.
                    url = urlsplit(value) if isinstance(value, str) else None
                    if (not url or url.scheme not in ("http", "https") or not url.hostname
                            or url.username is not None or url.query or url.fragment):
                        refuse(path, "provider URL may contain credentials")
                if key == "headers" and isinstance(value, dict):
                    for header, field in value.items():
                        if header.lower() in CREDENTIAL_HEADERS:
                            check_reference(field)
                visit(value)

    try:
        visit(json.loads(path.read_text()))
    except ValueError:
        refuse(path, "cannot parse models.json")


def check_clone_access():
    hook = ROOT / "etc/systemd/system/ssh.service.d/00-hostkeys.conf"
    lines = hook.read_text().splitlines() if inspect(hook) else []
    directives = [line.strip() for line in lines if line.strip() and not line.lstrip().startswith(("#", ";"))]
    if directives != ["[Service]", "ExecCondition=/usr/bin/ssh-keygen -A"]:
        refuse(hook, "install the host key generation hook with --post-boot before capture")
    keys = ROOT / "home" / USER / ".ssh/authorized_keys"
    if USER == "root" or not inspect(keys) or not any(
        line.strip() and not line.lstrip().startswith("#") for line in keys.read_text().splitlines()
    ):
        refuse(keys, "expected operator authorized_keys before capture")


def audit():
    for rel in ("etc/ssh", "var/lib/cloud", "var/lib/dbus", "home", "root", "run"):
        inspect(ROOT / rel, directory=True)
    inspect(ROOT / "etc/machine-id")
    shadow = ROOT / "etc/shadow"
    if inspect(shadow):
        for row in shadow.read_text().splitlines():
            name, password, *_ = row.split(":")
            if name in {"root", USER} and not password.startswith(("!", "*")):
                refuse(shadow, f"lock the {name} password before capture")
    for home in HOMES:
        if not inspect(home, directory=True):
            continue
        inspect(home / ".bash_history")
        for rel in (
            ".pi/agent/auth.json", ".pi/agent/web-search.json", ".claude/.credentials.json",
            ".codex/auth.json", ".config/gh/hosts.yml", ".netrc", ".git-credentials",
            ".cargo/credentials", ".cargo/credentials.toml", ".gradle/gradle.properties",
            ".hex/hex.config", ".npmrc", ".composer/auth.json", ".composer/config.json",
            ".config/composer/auth.json", ".config/composer/config.json",
            ".luarocks/upload_config.lua",
        ):
            if inspect(home / rel):
                refuse(home / rel, "file may contain credentials")
        agent = home / ".pi/agent"
        if inspect(agent, directory=True):
            for entry in agent.iterdir():
                if entry.name.endswith("-key.txt"):
                    refuse(entry, "Pi key file")
            if inspect(agent / "models.json"):
                check_models(agent / "models.json")
        ssh = home / ".ssh"
        if inspect(ssh, directory=True):
            for entry in ssh.iterdir():
                if entry.name.startswith("id_") and not entry.name.endswith(".pub"):
                    refuse(entry, "possible SSH private key")
                if stat.S_ISREG(entry.lstat().st_mode) and inspect(entry):
                    with entry.open("rb") as key:
                        if re.search(rb"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----", key.read(8192)):
                            refuse(entry, "SSH private key")

try:
    audit()
    check_clone_access()
except (OSError, ValueError, RecursionError) as error:
    refuse(getattr(error, "filename", None) or ROOT, f"inspection failed ({type(error).__name__})")
