"""Local, opt-in load diagnostics for shopping lists."""
import json
import re
from uuid import uuid4


PAGE_SIZE = 25
REASONS = {"open", "configuration", "ha_update", "items_changed", "list_changed", "reconnect", "bring_refresh", "card_action"}
REQUESTS = {"lists/list", "items/list", "categories/order/get", "labels/list", "chips/list", "dishes/list",
            "products/list", "notifications/assignments/list", "chips/important/list"}
COUNTS = ("products", "categories", "labels", "chips", "open_items", "completed_items")
UUID = re.compile(r"[a-f0-9]{32}")


def create_schema(connection):
    connection.execute("""CREATE TABLE shopping_debug_sessions (
        list_id TEXT PRIMARY KEY REFERENCES lists(id) ON DELETE CASCADE,
        token TEXT NOT NULL
    )""")
    connection.execute("""CREATE TABLE shopping_debug_entries (
        id TEXT PRIMARY KEY,
        list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        details TEXT NOT NULL
    )""")
    connection.execute("CREATE INDEX shopping_debug_history ON shopping_debug_entries(list_id, recorded_at DESC, id DESC)")


def token(connection, list_id):
    row = connection.execute("SELECT token FROM shopping_debug_sessions WHERE list_id = ?", (list_id,)).fetchone()
    return row[0] if row else None


def safe_number(value, maximum):
    return value if type(value) is int and 0 <= value <= maximum else None


def clean_details(details):
    if not isinstance(details, dict):
        raise ValueError("Invalid diagnostic entry")
    required = ("id", "device")
    if any(not isinstance(details.get(key), str) or not UUID.fullmatch(details[key]) for key in required):
        raise ValueError("Invalid diagnostic identifier")
    reason = details.get("reason")
    longest = details.get("slowest")
    outcome = details.get("outcome")
    result = {
        "id": details["id"],
        "device": details["device"],
        "reason": reason if isinstance(reason, str) and reason in REASONS else "card_action",
        "outcome": outcome if outcome in ("loaded", "failed", "interrupted") else "failed",
        "reconnected": details.get("reconnected") is True,
    }
    if isinstance(longest, str) and longest in REQUESTS:
        result["slowest"] = longest
    for key in ("duration_ms", "slowest_ms", "after_parallel_ms", "attempts", "card_width", "viewport_width",
                "viewport_height", "screen_width", "screen_height"):
        if (value := safe_number(details.get(key), 3_600_000)) is not None:
            result[key] = value
    if (started_at := safe_number(details.get("started_at_ms"), 8_640_000_000_000_000)) is not None:
        result["started_at_ms"] = started_at
    for key in ("browser", "os", "ha_version", "card_version"):
        value = details.get(key)
        if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9 .()+_-]{1,60}", value):
            result[key] = value
    requests = details.get("requests_ms")
    if isinstance(requests, dict):
        result["requests_ms"] = {
            key: requests[key] for key in sorted(REQUESTS) if safe_number(requests.get(key), 3_600_000) is not None
        }
    view = details.get("view")
    if isinstance(view, str) and UUID.fullmatch(view):
        result["view"] = view
    if (parallel := safe_number(details.get("parallel_cards"), 1000)) is not None:
        result["parallel_cards"] = parallel
    reasons = details.get("attempt_reasons")
    if isinstance(reasons, list):
        result["attempt_reasons"] = [reason for reason in reasons[:20] if isinstance(reason, str) and reason in REASONS]
    resources = details.get("resources")
    if isinstance(resources, list):
        result["resources"] = [
            {"name": resource["name"], "ms": resource["ms"]}
            for resource in resources[:20]
            if isinstance(resource, dict) and isinstance(resource.get("name"), str)
            and re.fullmatch(r"[a-zA-Z0-9._-]{1,90}\.(?:js|mjs|css)", resource["name"], re.IGNORECASE)
            and safe_number(resource.get("ms"), 3_600_000) is not None
        ]
    counts = details.get("counts")
    if isinstance(counts, dict):
        result["counts"] = {key: counts[key] for key in COUNTS if safe_number(counts.get(key), 10_000_000) is not None}
    return result


def record(connection, list_id, user_id, session, entry, recorded_at):
    entry = clean_details(entry)
    if not isinstance(session, str) or not UUID.fullmatch(session):
        raise ValueError("Invalid diagnostic session")
    cursor = connection.execute("""INSERT INTO shopping_debug_entries(id, list_id, user_id, recorded_at, details)
        SELECT ?, list_id, ?, ?, ? FROM shopping_debug_sessions WHERE list_id = ? AND token = ?
        ON CONFLICT(id) DO NOTHING""",
        (entry.pop("id"), user_id, recorded_at, json.dumps(entry), list_id, session))
    return cursor.rowcount == 1


def manage(connection, list_id, action, entry_id, offset, entry_ids=None):
    ids = list(dict.fromkeys(entry_ids or ([entry_id] if entry_id else [])))
    selection = ""
    if ids:
        selection = f" AND id IN ({','.join('?' for _ in ids)})"
    if action == "start":
        connection.execute("INSERT OR IGNORE INTO shopping_debug_sessions(list_id, token) VALUES (?, ?)", (list_id, uuid4().hex))
    elif action == "stop":
        connection.execute("DELETE FROM shopping_debug_sessions WHERE list_id = ?", (list_id,))
    elif action == "delete" and ids:
        connection.execute("DELETE FROM shopping_debug_entries WHERE list_id = ?" + selection, (list_id, *ids))
    elif action == "clear":
        connection.execute("DELETE FROM shopping_debug_entries WHERE list_id = ?", (list_id,))
        # In-flight reports from before the clear must not repopulate the history.
        connection.execute("UPDATE shopping_debug_sessions SET token = ? WHERE list_id = ?", (uuid4().hex, list_id))
    criteria = " WHERE list_id = ?"
    parameters = [list_id]
    if action == "export" and ids:
        criteria += selection
        parameters.extend(ids)
        offset = 0
    total = connection.execute("SELECT COUNT(*) FROM shopping_debug_entries" + criteria, parameters).fetchone()[0]
    offset = min(offset, max(0, (total - 1) // PAGE_SIZE * PAGE_SIZE))
    limit = len(ids) if action == "export" and ids else PAGE_SIZE
    rows = connection.execute("SELECT * FROM shopping_debug_entries" + criteria
                              + " ORDER BY recorded_at DESC, id DESC LIMIT ? OFFSET ?",
                              (*parameters, limit, offset)).fetchall()
    return {
        "token": token(connection, list_id),
        "more": offset + limit < total,
        "total": total,
        "offset": offset,
        "page_size": PAGE_SIZE,
        "entries": [{**json.loads(row["details"]), "id": row["id"], "user_id": row["user_id"],
                     "at": row["recorded_at"]} for row in rows],
    }


def anonymous_entries(entries, names=None, include_statistics=False):
    users, devices, views = {}, {}, {}
    result = []
    for entry in entries:
        row = dict(entry)
        user = row.pop("user_id")
        device = row.pop("device")
        row.pop("id", None)
        view = row.pop("view", None)
        if view:
            row["view"] = views.setdefault(view, f"View {len(views) + 1}")
        if not include_statistics:
            row.pop("counts", None)
        row["user"] = (names or {}).get(user) or users.setdefault(user, f"User {len(users) + 1}")
        row["device"] = devices.setdefault(device, f"Device {len(devices) + 1}")
        result.append(row)
    return result
