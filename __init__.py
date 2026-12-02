"""Hermes plugin shim for hermes-telegram-talk.

The service itself is TypeScript run by Node >= 24. This module only adds the
``hermes telegram-talk menu|serve|doctor`` CLI command and registers the
bundled skill. Stdlib only, no side effects at import, and it imports cleanly
without Hermes installed.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent
MIN_NODE_MAJOR = 24
REQUIRED_ENV = ("TALK_OWNER_ID", "TELEGRAM_BOT_TOKEN", "API_SERVER_KEY")
OPENAI_ENV = ("VOICE_TOOLS_OPENAI_KEY", "OPENAI_API_KEY")
SCOPED_OPTIONAL_ENV = ("TALK_PORT", "TALK_CONFIG")
OPTIONAL_ENV = (*SCOPED_OPTIONAL_ENV, "TALK_NODE")
_CHILD_PASSTHROUGH_EXACT = ("PATH", "HOME", "LANG", "TZ", "TMPDIR", "SYSTEMROOT")


def _get_env(name: str) -> str:
    """Resolve a declared variable via Hermes's active profile secret scope when available."""
    try:
        from agent.secret_scope import get_secret
    except ImportError:
        return os.environ.get(name, "").strip()
    value = get_secret(name)
    return value.strip() if isinstance(value, str) else ""


def _get_hermes_home() -> str:
    """Resolve the active Hermes profile home via hermes_constants when available."""
    try:
        from hermes_constants import get_hermes_home
    except ImportError:
        return os.environ.get("HERMES_HOME", "").strip()
    return str(get_hermes_home())


def _child_env() -> dict[str, str]:
    """Build a minimal Node child environment with active-profile HERMES_HOME and secrets."""
    env: dict[str, str] = {}
    for name in _CHILD_PASSTHROUGH_EXACT:
        value = os.environ.get(name)
        if value:
            env[name] = value
    for name, value in os.environ.items():
        if name.startswith("LC_") and value:
            env[name] = value
    hermes_home = _get_hermes_home()
    if hermes_home:
        env["HERMES_HOME"] = hermes_home
    for name in (*REQUIRED_ENV, *OPENAI_ENV, *SCOPED_OPTIONAL_ENV):
        value = _get_env(name)
        if value:
            env[name] = value
    return env


def find_node():
    """Path of the node binary: ``TALK_NODE`` if set, else ``node`` on PATH."""
    override = os.environ.get("TALK_NODE", "").strip()
    if override:
        return shutil.which(override) or (override if Path(override).is_file() else None)
    return shutil.which("node")


def node_major(node):
    try:
        out = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=10).stdout
        return int(out.strip().lstrip("v").split(".")[0])
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def menu_argv(node, args):
    argv = [node, str(PLUGIN_ROOT / "src" / "menu" / "cli.ts"), "menu"]
    if getattr(args, "config", None):
        argv += ["--config", args.config]
    if getattr(args, "mode", None):
        argv.append("--" + args.mode)
    if getattr(args, "via_loopback", None):
        argv += ["--via-loopback", args.via_loopback]
    return argv


def serve_argv(node):
    return [node, str(PLUGIN_ROOT / "src" / "service" / "server.ts")]


def config_path():
    raw = _get_env("TALK_CONFIG") or "config.toml"
    path = Path(raw).expanduser()
    return path if path.is_absolute() else PLUGIN_ROOT / path


def doctor(out=None):
    """Report readiness. Prints variable names and set/missing only, never values."""
    out = out or sys.stdout
    ok = True
    for name in REQUIRED_ENV:
        present = bool(_get_env(name))
        ok = ok and present
        print(f"env {name}: {'set' if present else 'MISSING'}", file=out)
    openai = [n for n in OPENAI_ENV if _get_env(n)]
    ok = ok and bool(openai)
    print(f"env {' or '.join(OPENAI_ENV)}: {'set (' + openai[0] + ')' if openai else 'MISSING'}", file=out)
    for name in OPTIONAL_ENV:
        present = bool(_get_env(name)) if name in SCOPED_OPTIONAL_ENV else bool(os.environ.get(name, "").strip())
        print(f"env {name}: {'set' if present else 'not set (default)'}", file=out)
    node = find_node()
    major = node_major(node) if node else None
    node_ok = major is not None and major >= MIN_NODE_MAJOR
    ok = ok and node_ok
    print(f"node: {node or 'not found'}" + (f" (v{major})" if major else "")
          + ("" if node_ok else f" -- need >= {MIN_NODE_MAJOR}"), file=out)
    cfg = config_path()
    ok = ok and cfg.is_file()
    print(f"config: {'present' if cfg.is_file() else 'MISSING (copy config.example.toml)'} ({cfg.name})", file=out)
    print("ready" if ok else "not ready", file=out)
    return 0 if ok else 1


def _run(argv):
    return subprocess.run(argv, cwd=str(PLUGIN_ROOT), env=_child_env(), check=False).returncode


def _setup(subparser):
    commands = subparser.add_subparsers(dest="talk_command")
    menu = commands.add_parser("menu", help="Show, install or remove the owner's Talk menu button")
    mode = menu.add_mutually_exclusive_group()
    for flag in ("status", "apply", "remove"):
        mode.add_argument("--" + flag, dest="mode", action="store_const", const=flag)
    menu.add_argument("--config", help="Path to config.toml")
    menu.add_argument("--via-loopback", dest="via_loopback", help="http://127.0.0.1[:port] health-check origin")
    commands.add_parser("serve", help="Run the loopback HTTP service in the foreground")
    commands.add_parser("doctor", help="Check env var names, Node version and config file")


def _handle(args):
    command = getattr(args, "talk_command", None)
    if command == "doctor":
        return doctor()
    if command not in ("menu", "serve"):
        print("usage: hermes telegram-talk {menu,serve,doctor}", file=sys.stderr)
        return 2
    node = find_node()
    if not node:
        print(f"node >= {MIN_NODE_MAJOR} not found (install it or set TALK_NODE)", file=sys.stderr)
        return 2
    return _run(menu_argv(node, args) if command == "menu" else serve_argv(node))


def register(ctx):
    """Hermes entry point."""
    ctx.register_cli_command(
        "telegram-talk",
        help="Owner-only Telegram Mini App voice surface",
        setup_fn=_setup,
        handler_fn=_handle,
        description="Manage the Telegram Talk menu button, run the service, or check setup.",
    )
    register_skill = getattr(ctx, "register_skill", None)
    skills = PLUGIN_ROOT / "skills"
    if callable(register_skill) and skills.is_dir():
        for child in sorted(skills.iterdir()):
            if (child / "SKILL.md").is_file():
                register_skill(child.name, child / "SKILL.md")
