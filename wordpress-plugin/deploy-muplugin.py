#!/usr/bin/env python3
"""
deploy-muplugin.py — Deploy the pb-auth-gate mu-plugin to Paisabot WP sites over SSH.

Usage:
    python3 deploy-muplugin.py --list            # only list each site's target folder
    python3 deploy-muplugin.py --dry-run qa      # show what would be sent, send nothing
    python3 deploy-muplugin.py qa                # deploy to qa only (recommended first)
    python3 deploy-muplugin.py qa hi ml tel      # specific sites
    python3 deploy-muplugin.py                   # all sites

CI reads the secrets HOSTING_SSH_KEY, HOSTING_SSH_HOST, HOSTING_SSH_PORT and
HOSTING_SSH_USER. On a Mac the key is ~/.ssh/paisabot_hosting_deploy.

Rollback:
    Delete wp-content/mu-plugins/pb-auth-gate.php in the site's folder. The site
    is open (ungated) again immediately — no theme change needed.

Adding a new language site:
    1. Add an entry to SITES below (copy an existing Indic site entry).
    2. Add the lang→subdomain mapping to PB_LANG_SUBDOMAIN in pb-auth-gate.php.
    3. Run: python3 deploy-muplugin.py <new-site-key>
    4. Verify the gate appears on qa equivalent first.
"""

import argparse
import atexit
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# ── Config ──────────────────────────────────────────────────────────────────

DEFAULT_HOST = "217.21.85.66"
DEFAULT_PORT = "65002"
DEFAULT_USER = "u928714162"

HERE         = Path(__file__).resolve().parent
KNOWN_HOSTS  = HERE / "deploy_known_hosts"
LOCAL_PLUGIN = HERE / "pb-auth-gate"
REMOTE_MU    = "wp-content/mu-plugins"

# WordPress only auto-loads .php files at the mu-plugins ROOT (not subdirs), so a
# one-line loader stub is required alongside the plugin directory.
LOADER_BODY = "<?php require_once __DIR__ . '/pb-auth-gate/pb-auth-gate.php';\n"

# Each site's WordPress folder, from the hosting account's home directory.
# hi/ml/tel/qa are separate sites; ta/mr/gu/kn/bn/or are folders inside paisabot.com.
SITES = {
    "qa":       {"label": "qa.paisabot.com",  "docroot": "domains/qa.paisabot.com/public_html"},
    "paisabot": {"label": "paisabot.com",     "docroot": "domains/paisabot.com/public_html"},
    "hi":       {"label": "hi.paisabot.com",  "docroot": "domains/hi.paisabot.com/public_html"},
    "ml":       {"label": "ml.paisabot.com",  "docroot": "domains/ml.paisabot.com/public_html"},
    "tel":      {"label": "tel.paisabot.com", "docroot": "domains/tel.paisabot.com/public_html"},
    "ta":       {"label": "ta.paisabot.com",  "docroot": "domains/paisabot.com/public_html/ta"},
    "mr":       {"label": "mr.paisabot.com",  "docroot": "domains/paisabot.com/public_html/mr"},
    "gu":       {"label": "gu.paisabot.com",  "docroot": "domains/paisabot.com/public_html/gu"},
    "kn":       {"label": "kn.paisabot.com",  "docroot": "domains/paisabot.com/public_html/kn"},
    "bn":       {"label": "bn.paisabot.com",  "docroot": "domains/paisabot.com/public_html/bn"},
    "or":       {"label": "or.paisabot.com",  "docroot": "domains/paisabot.com/public_html/or"},
}

EXCLUDE = (".DS_Store", ".gitignore", "__pycache__")

# ── Helpers ──────────────────────────────────────────────────────────────────

def connect_options():
    """ssh command + user@host. CI passes the private key itself in HOSTING_SSH_KEY;
    on a Mac the key file is used. The server's identity is pinned in
    deploy_known_hosts, so a changed or fake server is refused."""
    key = os.environ.get("HOSTING_SSH_KEY", "")
    if key:
        fd, path = tempfile.mkstemp(prefix="hosting-key-")      # created 0600
        with os.fdopen(fd, "w") as f:
            f.write(key.replace("\r\n", "\n").rstrip("\n") + "\n")
        atexit.register(lambda: os.path.exists(path) and os.remove(path))
    else:
        path = os.path.expanduser(os.environ.get("HOSTING_SSH_KEY_FILE") or "~/.ssh/paisabot_hosting_deploy")
        if os.environ.get("CI") or not os.path.exists(path):
            sys.exit("No SSH key: set the HOSTING_SSH_KEY secret (CI) or HOSTING_SSH_KEY_FILE (local).")
    host = os.environ.get("HOSTING_SSH_HOST") or DEFAULT_HOST
    port = os.environ.get("HOSTING_SSH_PORT") or DEFAULT_PORT
    user = os.environ.get("HOSTING_SSH_USER") or DEFAULT_USER
    ssh = ["ssh", "-i", path, "-p", port,
           "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=30", "-o", "ConnectionAttempts=3",
           "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={KNOWN_HOSTS}"]
    return ssh, f"{user}@{host}"


def remote(ssh, target, command):
    return subprocess.run([*ssh, target, command], capture_output=True, text=True, timeout=120)


def set_modes(folder):
    """755 for folders, 644 for files, as the web server expects (rsync copies these)."""
    folder.chmod(0o755)
    for f in folder.rglob("*"):
        f.chmod(0o755 if f.is_dir() else 0o644)


def rsync(ssh, target, src, dest, dry_run):
    """Copy the contents of src into dest. Only changed files are sent, each is
    swapped in whole, and nothing on the server is ever deleted."""
    cmd = ["rsync", "-rcz", "-p", "--itemize-changes",
           "-e", shlex.join(ssh)]
    if dry_run:
        cmd.append("--dry-run")
    out = subprocess.run([*cmd, f"{src}/", f"{target}:{dest}/"], capture_output=True, text=True, timeout=900)
    changed = [l for l in out.stdout.splitlines() if l[:2] in ("<f", ">f")]
    for line in changed:
        print(f"    {'would send' if dry_run else 'sent'} {line.split(maxsplit=1)[1]}")
    if out.returncode:
        raise RuntimeError(f"rsync failed ({out.returncode}): {out.stderr.strip()[-500:]}")
    return len(changed)


def list_site(ssh, target, cfg):
    root = cfg["docroot"]
    out = remote(ssh, target, f"cd {shlex.quote(root)} && test -f wp-config.php && pwd && ls -l {REMOTE_MU}")
    print(out.stdout.rstrip() or "    (nothing listed)")
    if out.returncode:
        raise RuntimeError(out.stderr.strip() or f"{root} is not a WordPress folder")


def deploy_site(ssh, target, cfg, plugin, loader, dry_run):
    root = cfg["docroot"]
    # Never create a site folder by mistake: WordPress must already be there.
    check = remote(ssh, target, f"test -f {shlex.quote(root)}/wp-config.php")
    if check.returncode:
        raise RuntimeError(check.stderr.strip() or f"{root} is not a WordPress folder")
    # Plugin first, loader last: the loader must never point at a missing file.
    n = rsync(ssh, target, plugin, f"{root}/{REMOTE_MU}/pb-auth-gate", dry_run)
    n += rsync(ssh, target, loader, f"{root}/{REMOTE_MU}", dry_run)
    print(f"  {n} file(s) {'would change' if dry_run else 'updated'}")


# ── Main ─────────────────────────────────────────────────────────────────────

def main():
    ap = argparse.ArgumentParser(description="Deploy the pb-auth-gate mu-plugin over SSH.")
    ap.add_argument("sites", nargs="*", help=f"any of: {', '.join(SITES)} (default: all)")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--list", action="store_true", help="only list the target folders")
    mode.add_argument("--dry-run", action="store_true", help="show what would be sent, send nothing")
    args = ap.parse_args()
    unknown = [s for s in args.sites if s not in SITES]
    if unknown:
        ap.error(f"unknown site(s): {', '.join(unknown)}")

    ssh, target = connect_options()
    failed = []
    with tempfile.TemporaryDirectory(prefix="gate-") as tmp:
        plugin, loader = Path(tmp) / "plugin", Path(tmp) / "loader"
        shutil.copytree(LOCAL_PLUGIN, plugin, ignore=shutil.ignore_patterns(*EXCLUDE))
        loader.mkdir()
        (loader / "pb-auth-gate.php").write_text(LOADER_BODY)
        set_modes(plugin)
        set_modes(loader)
        for key in args.sites or SITES:
            cfg = SITES[key]
            print(f"\n── {cfg['label']}", flush=True)
            try:
                if args.list:
                    list_site(ssh, target, cfg)
                else:
                    deploy_site(ssh, target, cfg, plugin, loader, args.dry_run)
            except Exception as e:                   # noqa: BLE001 — one site must not stop the rest
                print(f"  ❌ {e}")
                failed.append(cfg["label"])

    if failed:
        sys.exit(f"\nFailed: {', '.join(failed)}")
    print("\n✅ " + ("Folders listed; nothing was changed." if args.list
                    else "Dry run only; nothing was changed." if args.dry_run
                    else "All requested sites deployed. Check https://qa.paisabot.com in a new private window."))


if __name__ == "__main__":
    main()
