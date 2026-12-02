#!/usr/bin/env python3
"""Radar helper for Iva. Standard library only.

  radar.py init              create recipes.md from the defaults (if missing)
  radar.py commit [draft]    validate radar.draft.json, merge history, write radar.json atomically
  radar.py validate <file>   check a file against the schema, print problems
  radar.py url               print the current dashboard link
  radar.py status            data dir, last update, link, tiles

Data dir: data/plugin-data/radar, found from the script location
(data/custom/plugins/radar/skills/radar/scripts/radar.py) or $RADAR_DATA.
"""
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve()
SKILL_DIR = HERE.parent.parent
TONES = {"accent", "good", "warn", "danger", "neutral"}
SIZES = {"s", "m", "l", "wide"}
ICONS = {"chat", "mail", "check", "calendar", "news", "people", "ticket", "clock", "gift", "radar", "money", "star", "dot"}
HISTORY_DAYS = 30


def data_dir() -> Path:
    if os.environ.get("RADAR_DATA"):
        return Path(os.environ["RADAR_DATA"])
    parents = HERE.parents
    # data/custom/plugins/<plugin>/skills/radar/scripts/radar.py -> parents[6] == data
    if len(parents) > 6 and parents[5].name == "custom" and parents[4].name == "plugins":
        return parents[6] / "plugin-data" / "radar"
    if os.environ.get("ASSISTANT_DATA_DIR"):
        return Path(os.environ["ASSISTANT_DATA_DIR"]) / "plugin-data" / "radar"
    cwd_data = Path.cwd() / "data"
    if cwd_data.is_dir():
        return cwd_data / "plugin-data" / "radar"
    return Path.home() / "iva" / "data" / "plugin-data" / "radar"


def validate(doc) -> list:
    errs = []
    if not isinstance(doc, dict):
        return ["the file must be a JSON object"]
    tiles = doc.get("tiles")
    if not isinstance(tiles, list) or not tiles:
        errs.append("tiles: must be a non-empty list")
        tiles = []
    if "headline" in doc and not isinstance(doc["headline"], str):
        errs.append("headline: must be a string")
    seen = set()
    for i, t in enumerate(tiles):
        p = f"tiles[{i}]"
        if not isinstance(t, dict):
            errs.append(f"{p}: must be an object")
            continue
        tid = t.get("id")
        if not isinstance(tid, str) or not tid or not all(c.isalnum() or c == "_" for c in tid) or not tid.isascii():
            errs.append(f"{p}.id: latin letters, digits and _ only")
        elif tid in seen:
            errs.append(f"{p}.id: duplicate '{tid}'")
        else:
            seen.add(tid)
        if not isinstance(t.get("title"), str) or not t["title"].strip():
            errs.append(f"{p}.title: required string")
        v = t.get("value")
        if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float))):
            errs.append(f"{p}.value: number or null")
        if t.get("tone") is not None and t["tone"] not in TONES:
            errs.append(f"{p}.tone: one of {sorted(TONES)}")
        if t.get("size") is not None and t["size"] not in SIZES:
            errs.append(f"{p}.size: one of {sorted(SIZES)}")
        if t.get("icon") is not None and t["icon"] not in ICONS:
            errs.append(f"{p}.icon: one of {sorted(ICONS)}")
        for key in ("items", "chips", "stats"):
            if key in t and not isinstance(t[key], list):
                errs.append(f"{p}.{key}: must be a list")
        for j, it in enumerate(t.get("items") or []):
            if not isinstance(it, dict) or not isinstance(it.get("text"), str):
                errs.append(f"{p}.items[{j}]: object with text")
            elif it.get("url") and not str(it["url"]).startswith(("https://", "http://", "tg://")):
                errs.append(f"{p}.items[{j}].url: must start with https://")
        for j, st in enumerate(t.get("stats") or []):
            if not isinstance(st, dict) or not isinstance(st.get("label"), str) or isinstance(st.get("value"), bool) \
                    or not isinstance(st.get("value"), (int, float)):
                errs.append(f"{p}.stats[{j}]: object with label and numeric value")
    return errs


def atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".radar-", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def load(path: Path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def cmd_init() -> int:
    d = data_dir()
    d.mkdir(parents=True, exist_ok=True)
    target = d / "recipes.md"
    if target.exists():
        print(f"recipes exist: {target}")
        return 0
    target.write_text((SKILL_DIR / "recipes.default.md").read_text(encoding="utf-8"), encoding="utf-8")
    print(f"created {target}")
    return 0


def cmd_commit(draft_arg=None) -> int:
    d = data_dir()
    draft = Path(draft_arg) if draft_arg else d / "radar.draft.json"
    try:
        doc = load(draft)
    except FileNotFoundError:
        print(f"no draft at {draft}")
        return 2
    except json.JSONDecodeError as e:
        print(f"draft is not valid JSON: {e}")
        return 2
    errs = validate(doc)
    if errs:
        print("draft rejected:")
        print("\n".join(" - " + e for e in errs))
        return 1
    now = datetime.now(timezone.utc).astimezone()
    doc.setdefault("version", 1)
    doc.setdefault("updated_at", now.isoformat(timespec="seconds"))
    doc.pop("demo", None)

    prev = {}
    try:
        prev = load(d / "radar.json")
    except (FileNotFoundError, json.JSONDecodeError):
        pass
    history = prev.get("history") if isinstance(prev.get("history"), dict) else {}
    dates = prev.get("history_dates") if isinstance(prev.get("history_dates"), dict) else {}
    today = now.date().isoformat()
    for t in doc["tiles"]:
        v = t.get("value")
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            continue
        h = list(history.get(t["id"], []))
        if dates.get(t["id"]) == today and h:
            h[-1] = v  # same day: replace, so a midday refresh does not add a point
        else:
            h.append(v)
        history[t["id"]] = h[-HISTORY_DAYS:]
        dates[t["id"]] = today
    doc["history"] = history
    doc["history_dates"] = dates

    atomic_write(d / "radar.json", json.dumps(doc, ensure_ascii=False, indent=1))
    try:
        draft.unlink()
    except OSError:
        pass
    print(f"radar updated: {len(doc['tiles'])} tiles, {today}")
    url = d / "url.txt"
    print("link: " + (url.read_text().strip() if url.exists() else "not ready (service not running?)"))
    return 0


def cmd_validate(path) -> int:
    try:
        errs = validate(load(Path(path)))
    except (FileNotFoundError, json.JSONDecodeError) as e:
        print(f"cannot read: {e}")
        return 2
    print("ok" if not errs else "\n".join(" - " + e for e in errs))
    return 0 if not errs else 1


def cmd_url() -> int:
    url = data_dir() / "url.txt"
    if url.exists():
        print(url.read_text().strip())
        return 0
    print("no link yet: the radar service is not running (iva plugin list -> radar must be trusted)")
    return 1


def cmd_status() -> int:
    d = data_dir()
    print(f"data: {d}")
    print(f"recipes: {'yes' if (d / 'recipes.md').exists() else 'no (run init)'}")
    try:
        doc = load(d / "radar.json")
        print(f"updated: {doc.get('updated_at')} · tiles: {len(doc.get('tiles', []))}")
    except (FileNotFoundError, json.JSONDecodeError):
        print("radar.json: none yet")
    url = d / "url.txt"
    print("link: " + (url.read_text().strip() if url.exists() else "none"))
    return 0


def main(argv) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    cmd = argv[1]
    if cmd == "init":
        return cmd_init()
    if cmd == "commit":
        return cmd_commit(argv[2] if len(argv) > 2 else None)
    if cmd == "validate" and len(argv) > 2:
        return cmd_validate(argv[2])
    if cmd == "url":
        return cmd_url()
    if cmd == "status":
        return cmd_status()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
