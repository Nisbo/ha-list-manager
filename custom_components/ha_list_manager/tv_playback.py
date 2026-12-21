"""TV destination settings and Home Assistant service requests."""
import re
from unicodedata import normalize
from urllib.parse import quote, urlsplit
from uuid import uuid4


POWER_DOMAINS = {"switch", "media_player", "remote", "input_boolean"}
ACTION_SERVICES = {
    "toggle": ({"light", "switch", "fan", "input_boolean"}, "toggle"),
    "script": ({"script"}, "turn_on"),
    "cover_open": ({"cover"}, "open_cover"),
    "cover_close": ({"cover"}, "close_cover"),
    "cover_stop": ({"cover"}, "stop_cover"),
}
MAX_ACTIONS = 12


def _text(record, key, limit, required=False):
    value = record.get(key, "")
    if not isinstance(value, str):
        raise ValueError(key)
    value = value.strip()
    if len(value) > limit or (required and not value) or any(ord(char) < 32 for char in value):
        raise ValueError(key)
    return value


def clean_target(record, mappings):
    target = {
        "name": _text(record, "name", 100, True),
        "entity": _text(record, "entity", 255, True),
        "mapping": _text(record, "mapping", 64),
    }
    if target["mapping"] and target["mapping"] not in mappings:
        raise ValueError("mapping")
    target.update(clean_controls(record))
    mode = record.get("mode")
    target["mode"] = mode
    if mode == "script" and re.fullmatch(r"script\.[a-z0-9_]+", target["entity"]):
        return target
    if mode != "url" or not re.fullmatch(r"media_player\.[a-z0-9_]+", target["entity"]):
        raise ValueError("entity")
    pattern = _text(record, "pattern", 2048, True)
    try:
        url = urlsplit(pattern)
        port = url.port
    except ValueError as error:
        raise ValueError("pattern") from error
    remainder = pattern.replace("{sender}", "", 1)
    if (pattern.count("{sender}") != 1 or "{" in remainder or "}" in remainder
            or url.scheme not in {"https", "http"} or not url.hostname or url.username is not None or port == 0
            or "{sender}" in url.netloc or any(char.isspace() or char == "\\" for char in pattern)):
        raise ValueError("pattern")
    return {**target, "pattern": pattern, "source": _text(record, "source", 255)}


def _entity(record, key, domains, required=True):
    value = _text(record, key, 255, required)
    if value and (not re.fullmatch(r"[a-z0-9_]+\.[a-z0-9_]+", value)
                  or value.partition(".")[0] not in domains):
        raise ValueError(key)
    return value


def clean_controls(record):
    result = {}
    power = record.get("power", {})
    if not isinstance(power, dict):
        raise ValueError("power")
    mode = power.get("mode", "")
    if mode == "entity":
        result["power"] = {"mode": mode, "entity": _entity(power, "entity", POWER_DOMAINS)}
        if status := _entity(power, "status", POWER_DOMAINS | {"binary_sensor", "light"}, False):
            result["power"]["status"] = status
    elif mode == "scripts":
        result["power"] = {
            "mode": mode, "on": _entity(power, "on", {"script"}), "off": _entity(power, "off", {"script"}),
            "status": _entity(power, "status", POWER_DOMAINS | {"binary_sensor", "light"}, False),
        }
    elif mode:
        raise ValueError("power")
    startup = power.get("startup", "none")
    delay = power.get("start_delay", 5)
    if startup not in ("none", "ask", "auto") or type(delay) is not int or not 0 <= delay <= 300:
        raise ValueError("power")
    if mode:
        if startup != "none" and not (result["power"].get("status") or result["power"].get("entity")):
            raise ValueError("power")
        if startup != "none" or delay != 5:
            result["power"].update(startup=startup, start_delay=delay)

    actions = record.get("actions", [])
    if not isinstance(actions, list) or len(actions) > MAX_ACTIONS:
        raise ValueError("actions")
    seen = set()
    entries = []
    for action in actions:
        if not isinstance(action, dict):
            raise ValueError("actions")
        kind = _text(action, "kind", 32, True)
        if kind not in ACTION_SERVICES:
            raise ValueError("kind")
        identifier = _text(action, "id", 32) or uuid4().hex
        if identifier in seen or not re.fullmatch(r"[a-f0-9]{32}", identifier):
            raise ValueError("id")
        seen.add(identifier)
        icon = _text(action, "icon", 100)
        if icon and not re.fullmatch(r"[a-z0-9_-]+:[a-z0-9_-]+", icon):
            raise ValueError("icon")
        name = _text(action, "name", 60, required=not icon)
        entries.append({
            "id": identifier, "kind": kind, "name": name, "icon": icon,
            "entity": _entity(action, "entity", ACTION_SERVICES[kind][0]),
        })
    if entries:
        result["actions"] = entries
    return result


def control_requests(target):
    """Resolve stored control IDs to a fixed set of service calls."""
    requests = {}
    power = target.get("power", {})
    if power:
        for command in ("on", "off"):
            entity = power["entity"] if power["mode"] == "entity" else power[command]
            service = f"turn_{command}" if power["mode"] == "entity" else "turn_on"
            requests[command] = (entity.partition(".")[0], service, {"entity_id": entity})
    for action in target.get("actions", ()):
        entity = action["entity"]
        service = ACTION_SERVICES[action["kind"]][1]
        requests[action["id"]] = (entity.partition(".")[0], service, {"entity_id": entity})
    return requests


def clean_mapping(record):
    name = _text(record, "name", 100, True)
    rows = record.get("rows")
    if not isinstance(rows, list) or len(rows) > 2000:
        raise ValueError("rows")
    seen = set()
    entries = []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("row")
        entry = {"feed": _text(row, "feed", 64), "station": _text(row, "station", 256), "source": _text(row, "source", 160),
                 "name": _text(row, "name", 160, True), "value": _text(row, "value", 512)}
        key = entry["feed"], entry["station"]
        if bool(key[0]) != bool(key[1]) or (key[0] and key in seen):
            raise ValueError("station")
        if key[0]:
            seen.add(key)
        if entry["value"]:
            entries.append(entry)
    return {"name": name, "rows": entries}


def station_key(name):
    return normalize("NFC", name.strip()).lower()


def station_resolver(settings, target):
    rows = settings["mappings"].get(target["mapping"], {}).get("rows", ())
    exact = {}
    names = {}
    for row in rows:
        exact[row["feed"], row["station"]] = row["value"]
        names.setdefault(station_key(row["name"]), set()).add(row["value"])
    shared = {key: next(iter(values)) for key, values in names.items() if len(values) == 1}

    def resolve(feed, station, name, alternatives=()):
        key = station_key(name)
        value = exact.get((feed, station)) or shared.get(key)
        if value:
            return value
        if key in names:
            return ""
        values = set().union(*(names.get(station_key(alias), ()) for alias in alternatives if alias))
        return next(iter(values)) if len(values) == 1 else ""

    return resolve


def station_value(settings, target, feed, station, name, alternatives=()):
    return station_resolver(settings, target)(feed, station, name, alternatives)


def service_request(target, value, variables):
    entity = target["entity"]
    if target["mode"] == "script":
        return "script", "turn_on", {"entity_id": entity, "variables": {**variables, "station_value": value}}
    if value:
        url = target["pattern"].replace("{sender}", quote(value, safe=""))
        return "media_player", "play_media", {"entity_id": entity, "media_content_type": "url", "media_content_id": url}
    if target["source"]:
        return "media_player", "select_source", {"entity_id": entity, "source": target["source"]}
    raise ValueError("value")
