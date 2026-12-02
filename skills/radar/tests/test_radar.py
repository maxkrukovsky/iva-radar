#!/usr/bin/env python3
"""Run from the plugin root: python3 skills/radar/tests/test_radar.py"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "skills" / "radar" / "scripts" / "radar.py"
DEMO = ROOT / "sh.iva" / "services" / "web" / "demo.json"


def run(*args, data):
    env = dict(os.environ, RADAR_DATA=str(data))
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=env)


def main():
    fails = 0
    with tempfile.TemporaryDirectory() as tmp:
        data = Path(tmp) / "radar"

        r = run("init", data=data)
        assert r.returncode == 0 and (data / "recipes.md").exists(), r.stdout
        print("ok init")

        r = run("validate", str(DEMO), data=data)
        assert r.returncode == 0, r.stdout
        print("ok demo.json is valid")

        draft = json.loads(DEMO.read_text())
        draft.pop("history", None)
        data.mkdir(parents=True, exist_ok=True)
        (data / "radar.draft.json").write_text(json.dumps(draft, ensure_ascii=False))
        r = run("commit", data=data)
        assert r.returncode == 0, r.stdout
        out = json.loads((data / "radar.json").read_text())
        assert "demo" not in out and out["history"]["news"] == [12], out["history"]
        print("ok commit writes radar.json with history")

        (data / "radar.draft.json").write_text(json.dumps(draft, ensure_ascii=False))
        run("commit", data=data)
        out = json.loads((data / "radar.json").read_text())
        assert out["history"]["news"] == [12], "same day must replace, not append"
        print("ok same-day commit replaces the point")

        bad = {"tiles": [{"id": "Плитка", "title": "", "tone": "red", "value": "4"}]}
        (data / "radar.draft.json").write_text(json.dumps(bad, ensure_ascii=False))
        r = run("commit", data=data)
        assert r.returncode == 1 and "tone" in r.stdout and "value" in r.stdout and ".id" in r.stdout, r.stdout
        print("ok bad draft rejected with reasons")

        r = run("url", data=data)
        assert r.returncode == 1
        (data / "url.txt").write_text("https://x.trycloudflare.com\n")
        r = run("url", data=data)
        assert r.returncode == 0 and "trycloudflare" in r.stdout
        print("ok url")
    print("all passed")
    return fails


if __name__ == "__main__":
    sys.exit(main())
