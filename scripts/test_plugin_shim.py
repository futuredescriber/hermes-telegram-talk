"""Tests for the Hermes plugin shim (__init__.py). Stdlib unittest, no Hermes needed.

Run: python3 scripts/test_plugin_shim.py
"""

import argparse
import importlib.util
import io
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def load_shim():
    spec = importlib.util.spec_from_file_location("telegram_talk_shim", ROOT / "__init__.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


shim = load_shim()


class FakeCtx:
    def __init__(self):
        self.commands = []
        self.skills = []

    def register_cli_command(self, name, help, setup_fn, handler_fn=None, description=""):
        self.commands.append({"name": name, "help": help, "setup_fn": setup_fn, "handler_fn": handler_fn})

    def register_skill(self, name, path):
        self.skills.append((name, Path(path)))


def parse(ctx, argv):
    parser = argparse.ArgumentParser(prog="hermes")
    sub = parser.add_subparsers(dest="command")
    entry = ctx.commands[0]
    entry["setup_fn"](sub.add_parser(entry["name"], help=entry["help"]))
    return parser.parse_args([entry["name"], *argv])


class ShimTests(unittest.TestCase):
    def test_register_adds_one_cli_command_and_the_skill(self):
        ctx = FakeCtx()
        shim.register(ctx)
        self.assertEqual([c["name"] for c in ctx.commands], ["telegram-talk"])
        self.assertTrue(callable(ctx.commands[0]["handler_fn"]))
        self.assertIn("telegram-talk", [name for name, _ in ctx.skills])

    def test_register_without_register_skill(self):
        class Minimal:
            def __init__(self):
                self.calls = 0

            def register_cli_command(self, *args, **kwargs):
                self.calls += 1

        ctx = Minimal()
        shim.register(ctx)
        self.assertEqual(ctx.calls, 1)

    def test_doctor_prints_names_never_values(self):
        sentinels = {
            "TALK_OWNER_ID": "987650001",
            "TELEGRAM_BOT_TOKEN": "sentinel-bot-token-value",
            "API_SERVER_KEY": "sentinel-api-server-value",
            "VOICE_TOOLS_OPENAI_KEY": "sentinel-openai-value",
            "TALK_PORT": "18791",
        }
        out = io.StringIO()
        with mock.patch.dict(os.environ, sentinels, clear=False), \
                mock.patch.object(shim, "find_node", return_value="node"), \
                mock.patch.object(shim, "node_major", return_value=24):
            shim.doctor(out)
        text = out.getvalue()
        for name, value in sentinels.items():
            self.assertIn(name, text)
            self.assertNotIn(value, text)

    def test_doctor_reports_missing(self):
        out = io.StringIO()
        names = ("TALK_OWNER_ID", "TELEGRAM_BOT_TOKEN", "API_SERVER_KEY", "VOICE_TOOLS_OPENAI_KEY", "OPENAI_API_KEY")
        env = {k: v for k, v in os.environ.items() if k not in names}
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(shim, "find_node", return_value=None):
            code = shim.doctor(out)
        self.assertEqual(code, 1)
        self.assertIn("TELEGRAM_BOT_TOKEN: MISSING", out.getvalue())
        self.assertIn("not ready", out.getvalue())

    def test_menu_status_argv(self):
        ctx = FakeCtx()
        shim.register(ctx)
        args = parse(ctx, ["menu", "--status"])
        with mock.patch.object(shim, "find_node", return_value="/opt/node/bin/node"), \
                mock.patch.object(shim.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0)
            code = ctx.commands[0]["handler_fn"](args)
        self.assertEqual(code, 0)
        argv = run.call_args.args[0]
        self.assertEqual(argv, ["/opt/node/bin/node", str(ROOT / "src" / "menu" / "cli.ts"), "menu", "--status"])
        self.assertNotIn("shell", run.call_args.kwargs)

    def test_menu_passthrough_flags(self):
        ctx = FakeCtx()
        shim.register(ctx)
        args = parse(ctx, ["menu", "--apply", "--config", "alt.toml", "--via-loopback", "http://127.0.0.1:18790"])
        argv = shim.menu_argv("node", args)
        self.assertEqual(argv[2:], ["menu", "--config", "alt.toml", "--apply",
                                    "--via-loopback", "http://127.0.0.1:18790"])

    def test_menu_modes_are_exclusive(self):
        ctx = FakeCtx()
        shim.register(ctx)
        with mock.patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit):
            parse(ctx, ["menu", "--status", "--apply"])

    def test_serve_argv(self):
        self.assertEqual(shim.serve_argv("node"), ["node", str(ROOT / "src" / "service" / "server.ts")])

    def test_missing_node_is_a_clean_error(self):
        ctx = FakeCtx()
        shim.register(ctx)
        args = parse(ctx, ["serve"])
        with mock.patch.object(shim, "find_node", return_value=None), \
                mock.patch.object(shim.subprocess, "run") as run, \
                mock.patch("sys.stderr", io.StringIO()):
            code = ctx.commands[0]["handler_fn"](args)
        self.assertEqual(code, 2)
        run.assert_not_called()

    def test_secret_scope_overrides_os_environ_and_scrubs_stale_keys(self):
        import types

        scoped = {
            "TALK_OWNER_ID": "987650001",
            "TELEGRAM_BOT_TOKEN": "scoped-bot-token",
            "API_SERVER_KEY": "scoped-api-key",
            "VOICE_TOOLS_OPENAI_KEY": "scoped-openai-key",
        }
        fake_agent = types.ModuleType("agent")
        fake_scope = types.ModuleType("agent.secret_scope")
        fake_scope.get_secret = lambda name, default=None: scoped.get(name, default)
        fake_agent.secret_scope = fake_scope

        fake_constants = types.ModuleType("hermes_constants")
        fake_constants.get_hermes_home = lambda: Path("/srv/hermes/profiles/work")

        parent_env = {
            "TALK_OWNER_ID": "111111111",
            "TELEGRAM_BOT_TOKEN": "stale-parent-bot-token",
            "OPENAI_API_KEY": "stale-parent-openai-key",
            "HERMES_HOME": "/stale/hermes-home",
            "AWS_SECRET_ACCESS_KEY": "unrelated-aws-secret",
            "UNRELATED_SECRET": "must-not-leak",
            "PATH": "/usr/local/bin:/usr/bin",
            "HOME": "/home/you",
            "LANG": "en_US.UTF-8",
            "LC_CTYPE": "UTF-8",
            "TZ": "UTC",
            "TMPDIR": "/tmp",
        }
        out = io.StringIO()
        with mock.patch.dict(
            sys.modules,
            {
                "agent": fake_agent,
                "agent.secret_scope": fake_scope,
                "hermes_constants": fake_constants,
            },
        ), \
                mock.patch.dict(os.environ, parent_env, clear=True), \
                mock.patch.object(shim, "find_node", return_value="/opt/node/bin/node"), \
                mock.patch.object(shim, "node_major", return_value=24), \
                mock.patch.object(shim.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0)
            shim.doctor(out)
            child = shim._child_env()
            shim._run(["/opt/node/bin/node", "-v"])

        text = out.getvalue()
        self.assertIn("env TELEGRAM_BOT_TOKEN: set", text)
        self.assertNotIn("scoped-bot-token", text)
        self.assertNotIn("stale-parent-bot-token", text)
        self.assertEqual(child["HERMES_HOME"], "/srv/hermes/profiles/work")
        self.assertEqual(child["TELEGRAM_BOT_TOKEN"], "scoped-bot-token")
        self.assertEqual(child["API_SERVER_KEY"], "scoped-api-key")
        self.assertEqual(child["VOICE_TOOLS_OPENAI_KEY"], "scoped-openai-key")
        self.assertEqual(child["PATH"], "/usr/local/bin:/usr/bin")
        self.assertEqual(child["HOME"], "/home/you")
        self.assertEqual(child["LANG"], "en_US.UTF-8")
        self.assertEqual(child["LC_CTYPE"], "UTF-8")
        self.assertEqual(child["TZ"], "UTC")
        self.assertEqual(child["TMPDIR"], "/tmp")
        self.assertNotIn("OPENAI_API_KEY", child)
        self.assertNotIn("AWS_SECRET_ACCESS_KEY", child)
        self.assertNotIn("UNRELATED_SECRET", child)
        self.assertEqual(run.call_args.kwargs["env"]["HERMES_HOME"], "/srv/hermes/profiles/work")
        self.assertEqual(run.call_args.kwargs["env"]["TELEGRAM_BOT_TOKEN"], "scoped-bot-token")
        self.assertNotIn("AWS_SECRET_ACCESS_KEY", run.call_args.kwargs["env"])
        self.assertNotIn("UNRELATED_SECRET", run.call_args.kwargs["env"])

    def test_hermes_home_falls_back_to_env_when_hermes_constants_absent(self):
        with mock.patch.dict(sys.modules, {"hermes_constants": None}), \
                mock.patch.dict(
                    os.environ,
                    {"HERMES_HOME": "/tmp/custom-hermes-home", "UNRELATED": "nope"},
                    clear=True,
                ):
            child = shim._child_env()
        self.assertEqual(child["HERMES_HOME"], "/tmp/custom-hermes-home")
        self.assertNotIn("UNRELATED", child)


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)
