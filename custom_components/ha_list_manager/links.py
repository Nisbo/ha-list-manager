"""Storage and validation for dashboard link lists."""

from __future__ import annotations

import asyncio
import codecs
import json
import re
import sqlite3
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit, urlunsplit
from uuid import uuid4

from .localization import text

SEARCH_PREFIX = "ha-search:"
SEARCH_PLACEHOLDER = "{suche}"


class LinkNotFoundError(Exception):
    """The selected list or link has been removed."""


class DuplicateLinkError(Exception):
    """The same destination already exists in this list."""

    def __init__(self, title: str, count: int):
        super().__init__(title)
        self.count = count


class LinkCertificateError(Exception):
    """The HTTPS endpoint requires certificate review."""


def create_legacy_schema(connection: sqlite3.Connection) -> None:
    """Describe standalone tables used by schema 21 backups."""
    connection.execute("""
        CREATE TABLE link_lists (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL UNIQUE
        )
    """)
    connection.execute("""
        CREATE TABLE link_entries (
            id TEXT PRIMARY KEY,
            list_id TEXT NOT NULL REFERENCES link_lists(id) ON DELETE CASCADE,
            url TEXT NOT NULL,
            url_key TEXT NOT NULL,
            title TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            category TEXT NOT NULL DEFAULT '',
            labels_json TEXT NOT NULL DEFAULT '[]',
            icon TEXT NOT NULL DEFAULT '',
            color TEXT NOT NULL DEFAULT '',
            pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
            position INTEGER NOT NULL,
            created_at TEXT NOT NULL
        )
    """)
    connection.execute("CREATE INDEX link_entries_order ON link_entries(list_id, pinned, position)")


def url_parts(value: str):
    """Accept an HTTP(S) destination without credentials or control characters."""
    if len(value) > 2048 or re.search(r"[\s\x00-\x1f\x7f\\]", value):
        raise ValueError
    parsed = urlsplit(value)
    parsed.port  # Detect an invalid or out-of-range explicit port.
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname
            or parsed.username is not None or parsed.password is not None):
        raise ValueError
    return parsed


def action_target(value: str) -> bool:
    return bool(re.fullmatch(r"ha-run:(?:automation|script)\.[a-z0-9_]+", value))


def search_target(value: str):
    """Validate a stored GET search template with one fixed HTTP(S) destination."""
    if not value.startswith(SEARCH_PREFIX) or len(value) > 2048:
        return None
    template = value.removeprefix(SEARCH_PREFIX)
    if template.count(SEARCH_PLACEHOLDER) != 1 or re.search(r"%(?![0-9a-fA-F]{2})", template):
        return None
    try:
        parsed = url_parts(template)
    except ValueError:
        return None
    if not re.match(r"https?://", template, re.IGNORECASE):
        return None
    values = (part.partition("=")[2] for part in parsed.query.split("&"))
    if SEARCH_PLACEHOLDER in parsed.path or any(SEARCH_PLACEHOLDER in part for part in values):
        return parsed
    return None


def internal_target(value: str) -> bool:
    if re.fullmatch(r"ha-entity:[a-z0-9_]+\.[a-z0-9_]+", value) or action_target(value):
        return len(value) <= 2048
    if len(value) > 2048 or re.search(r"[\s\\\x00-\x1f\x7f]|%(?![0-9a-fA-F]{2})", value):
        return False
    pathname = re.split(r"[?#]", value, maxsplit=1)[0].removesuffix("/")
    if not re.fullmatch(r"/[\w.%~/-]+", pathname):
        return False
    segments = [unquote(segment) for segment in pathname[1:].split("/")]
    return segments[0].lower() not in {"api", "auth"} and all(
        re.fullmatch(r"[\w.~ -]+", segment) and segment not in {".", ".."} for segment in segments
    )


def _clean(value: str, maximum: int) -> str:
    value = value.strip()
    if len(value) > maximum:
        raise ValueError(text("links.value_too_long", maximum=maximum))
    return value


def create_entry_metadata(connection):
    connection.execute("""
        CREATE TABLE IF NOT EXISTS link_item_details (
            item_id TEXT PRIMARY KEY REFERENCES list_items(id) ON DELETE CASCADE,
            url_key TEXT NOT NULL,
            icon TEXT NOT NULL DEFAULT '',
            color TEXT NOT NULL DEFAULT '',
            pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1))
        )
    """)


def upgrade_check_fields(connection):
    for table, field, definition in (
        ("lists", "link_check_enabled", "INTEGER NOT NULL DEFAULT 1 CHECK(link_check_enabled IN (0, 1))"),
        ("link_item_details", "check_mode", "TEXT NOT NULL DEFAULT 'default' CHECK(check_mode IN ('default', 'yes', 'no'))"),
        ("link_item_details", "check_result", "TEXT"),
    ):
        if not any(row[1] == field for row in connection.execute(f"PRAGMA table_info({table})")):
            connection.execute(f"ALTER TABLE {table} ADD COLUMN {field} {definition}")


def upgrade_search_suggestions(connection):
    if not any(row[1] == "search_suggestions_json" for row in connection.execute("PRAGMA table_info(link_item_details)")):
        connection.execute("ALTER TABLE link_item_details ADD COLUMN search_suggestions_json TEXT NOT NULL DEFAULT '[]'")


def upgrade_entity_value(connection):
    if not any(row[1] == "show_entity_value" for row in connection.execute("PRAGMA table_info(link_item_details)")):
        connection.execute("ALTER TABLE link_item_details ADD COLUMN show_entity_value INTEGER NOT NULL DEFAULT 0 CHECK(show_entity_value IN (0,1))")


def upgrade_check_policy(connection):
    if not any(row[1] == "link_check_disabled" for row in connection.execute("PRAGMA table_info(lists)")):
        connection.execute("ALTER TABLE lists ADD COLUMN link_check_disabled "
                           "INTEGER NOT NULL DEFAULT 0 CHECK(link_check_disabled IN (0, 1))")


def set_list_check_enabled(connection, list_id, enabled):
    connection.execute("UPDATE lists SET link_check_enabled=? WHERE id=?", (int(enabled), list_id))


def migrate(connection, import_legacy):
    """Expand native list scopes and import beta link lists without changing IDs."""
    for table in ("lists", "categories", "labels"):
        schema = connection.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)
        ).fetchone()[0]
        updated = schema.replace("('shopping', 'todo', 'inventory')", "('shopping', 'todo', 'inventory', 'links')")
        if updated == schema:
            continue
        definitions = connection.execute(
            "SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index', 'trigger') "
            "AND sql IS NOT NULL", (table,),
        ).fetchall()
        temporary = f"migrate_{table}"
        connection.execute(re.sub(r'^CREATE TABLE\s+(?:"[^"]+"|\w+)', f"CREATE TABLE {temporary}", updated, count=1))
        connection.execute(f"INSERT INTO {temporary} SELECT * FROM {table}")
        connection.execute(f"DROP TABLE {table}")
        connection.execute(f"ALTER TABLE {temporary} RENAME TO {table}")
        for definition in definitions:
            connection.execute(definition[0])
    create_entry_metadata(connection)
    if not import_legacy:
        return
    now = datetime.now(UTC).isoformat()
    for row in connection.execute("SELECT id, name FROM link_lists ORDER BY name_key, id"):
        name = row["name"]
        suffix = 2
        while connection.execute("SELECT 1 FROM lists WHERE name=?", (name,)).fetchone():
            ending = f" ({suffix})"
            name = row["name"][:100 - len(ending)] + ending
            suffix += 1
        connection.execute("""
            INSERT INTO lists (id, name, list_type, use_global_chips, use_type_chips, created_at, updated_at)
            VALUES (?, ?, 'links', 0, 0, ?, ?)
        """, (row["id"], name, now, now))
    scopes = {"categories": {}, "labels": {}}
    for row in connection.execute("SELECT * FROM link_entries ORDER BY position, id"):
        list_id = row["list_id"]
        stamp = row["created_at"]
        def scoped_id(table, name):
            key = (list_id, name.casefold())
            if key not in scopes[table]:
                scoped_record_id = str(uuid4())
                connection.execute(f"""
                    INSERT INTO {table} (id, name, scope, list_id, created_at, updated_at)
                    VALUES (?, ?, 'list', ?, ?, ?)
                """, (scoped_record_id, name, list_id, stamp, stamp))
                scopes[table][key] = scoped_record_id
            return scopes[table][key]

        category = row["category"] or None
        category_id = scoped_id("categories", category) if category else None
        connection.execute("""
            INSERT INTO list_items (id, list_id, name, description, url, category_id, category,
                                    position, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (row["id"], list_id, row["title"], row["note"], row["url"], category_id,
              category, row["position"], stamp, stamp))
        connection.execute("INSERT INTO link_item_details(item_id, url_key, icon, color, pinned) VALUES (?, ?, ?, ?, ?)",
                           (row["id"], row["url_key"], row["icon"], row["color"], row["pinned"]))
        connection.executemany("INSERT INTO list_item_labels (item_id, label_id) VALUES (?, ?)", [
            (row["id"], scoped_id("labels", name))
            for name in dict.fromkeys(json.loads(row["labels_json"]))
        ])
    connection.execute("DROP TABLE link_entries")
    connection.execute("DROP TABLE link_lists")


def reject_item_write(connection, list_id):
    if connection.execute("SELECT 1 FROM lists WHERE list_type='links' AND id=?", (list_id,)).fetchone():
        raise ValueError(text("links.editor_required"))


def _require_list(connection, list_id):
    row = connection.execute("SELECT id, name, enabled, link_check_enabled, link_check_disabled FROM lists WHERE list_type='links' AND id=?", (list_id,)).fetchone()
    if row is None:
        raise LinkNotFoundError
    return row


ENTRY_SELECT = """
    SELECT i.id, i.list_id, i.name AS title, i.description AS note, i.url,
           i.category_id, i.category AS stored_category, i.position, i.created_at, d.url_key, d.icon, d.color, d.pinned,
           d.check_mode, d.check_result, d.search_suggestions_json, d.show_entity_value
    FROM list_items i JOIN link_item_details d ON d.item_id = i.id
"""


def _require_entry(connection, list_id, entry_id):
    row = connection.execute(ENTRY_SELECT + " WHERE i.list_id=? AND i.id=?", (list_id, entry_id)).fetchone()
    if row is None:
        raise LinkNotFoundError
    return row


def library(connection, database, list_id):
    lists = [dict(row) for row in connection.execute(
        "SELECT id, name, icon, link_check_enabled, link_check_disabled FROM lists WHERE list_type='links' AND enabled=1 ORDER BY name, id"
    )]
    for record in lists:
        record["link_check_enabled"] = bool(record["link_check_enabled"])
        record["link_check_disabled"] = bool(record["link_check_disabled"])
    if not list_id or not any(row["id"] == list_id for row in lists):
        return {"lists": lists, "entries": [], "categories": [], "labels": []}
    categories = database._category_order_records(connection, list_id)
    labels = database._resolve_scoped_records(database._applicable_label_records(connection, list_id))
    # Resolve inherited appearances by name just as native list editors do.
    category_names = {row["id"]: row["name"].casefold() for row in connection.execute("SELECT id, name FROM categories")}
    categories_by_name = {category.name.casefold(): category for category in categories}
    entries = []
    for row in connection.execute(ENTRY_SELECT + " WHERE i.list_id=? ORDER BY d.pinned DESC, i.position, i.id", (list_id,)):
        entry = dict(row)
        entry.pop("url_key")
        entry["check_result"] = json.loads(row["check_result"]) if row["check_result"] else None
        entry["search_suggestions"] = json.loads(entry.pop("search_suggestions_json"))
        entry["show_entity_value"] = bool(entry["show_entity_value"])
        stored_name = entry.pop("stored_category") or ""
        category_id = entry["category_id"]
        category = categories_by_name.get(category_names.get(category_id) if category_id else stored_name.casefold())
        entry["category_id"] = category.id if category else None
        entry["category"] = category.name if category else "" if category_id else stored_name
        entry["labels"] = [label.as_dict() for label in database._labels_for(
            connection, "list_item_labels", "item_id", row["id"], list_id
        )]
        entry["pinned"] = bool(row["pinned"])
        entries.append(entry)
    return {"lists": lists, "entries": entries,
            "categories": [category.as_dict() for category in categories],
            "labels": [label.as_dict() for label in labels]}


def _destination_identity(url):
    is_search = url.startswith(SEARCH_PREFIX)
    if is_search:
        if search_target(url) is None:
            raise ValueError(text("links.invalid_search_template"))
        url = url.removeprefix(SEARCH_PREFIX)
    if internal_target(url):
        return url, url.removeprefix("ha-entity:").removeprefix("ha-run:"), True
    try:
        parsed = url_parts(url)
        hostname = parsed.hostname.encode("idna").decode("ascii")
    except (ValueError, UnicodeError):
        raise ValueError(text("links.invalid_url")) from None
    host = f"[{hostname}]" if ":" in hostname else hostname
    if parsed.port is not None and parsed.port != {"https": 443, "http": 80}[parsed.scheme]:
        host = f"{host}:{parsed.port}"
    key = urlunsplit((parsed.scheme, host, parsed.path or "/", parsed.query, parsed.fragment))
    return (SEARCH_PREFIX + key if is_search else key), parsed.hostname, is_search


def _matching_destination(connection, list_id, key, previous):
    if previous is not None and previous["url_key"] == key:
        return None
    return connection.execute("""
        SELECT i.name AS title, COUNT(*) OVER () AS count
        FROM list_items i JOIN link_item_details d ON d.item_id = i.id
        WHERE i.list_id=? AND d.url_key=?
        ORDER BY i.position, i.id LIMIT 1
    """, (list_id, key)).fetchone()


def duplicate_message(title, count):
    return text("links.duplicate_multiple", title=title, count=count) if count > 1 else text("links.duplicate", title=title)


def preview_duplicate(connection, database, list_id, entry_id, url, is_admin):
    _require_list(connection, list_id)
    previous = _require_entry(connection, list_id, entry_id) if entry_id else None
    url = url.strip()
    if not is_admin and (action_target(url) or (previous and action_target(previous["url"]))):
        raise PermissionError
    key, _, _ = _destination_identity(url)
    duplicate = _matching_destination(connection, list_id, key, previous)
    return {"message": duplicate_message(duplicate["title"], duplicate["count"]) if duplicate else ""}


def save_entry(connection, database, list_id, entry_id, draft, allow_duplicate, is_admin=False):
    _require_list(connection, list_id)
    previous = _require_entry(connection, list_id, entry_id) if entry_id else None
    url = draft["url"].strip()
    if not is_admin and (action_target(url) or (previous and action_target(previous["url"]))):
        raise PermissionError
    key, default_title, internal = _destination_identity(url)
    if not allow_duplicate and (duplicate := _matching_destination(connection, list_id, key, previous)):
        raise DuplicateLinkError(duplicate["title"], duplicate["count"])

    icon = _clean(draft["icon"], 80)
    color = _clean(draft["color"], 7)
    if icon and not re.fullmatch(r"[a-z0-9_-]+:[a-z0-9_-]+", icon, re.IGNORECASE):
        raise ValueError(text("links.invalid_icon"))
    if color and not re.fullmatch(r"#[a-fA-F0-9]{6}", color):
        raise ValueError(text("links.invalid_color"))

    category_id = draft["category_id"]
    categories = {record.id: record.name for record in database._category_records(connection, list_id)}
    if category_id and category_id not in categories:
        raise LinkNotFoundError
    if category_id:
        category = categories[category_id]
    elif "category" in draft:
        category = _clean(draft["category"], 100) or None
        if category:
            category_id = next((key for key, name in categories.items() if name.casefold() == category.casefold()), None)
            category = categories.get(category_id, category)
    elif previous:
        stored_id, stored_name = database._resolve_item_category(
            connection, list_id, previous["category_id"], previous["stored_category"]
        )
        category_id = stored_id if stored_id not in categories else None
        category = stored_name if category_id else None
    else:
        category = None
    title = _clean(draft["title"], 200) or default_title[:200]
    note = _clean(draft["note"], 2000)
    suggestions = "[]"
    if url.startswith(SEARCH_PREFIX):
        if "search_suggestions" in draft:
            lines = _clean(draft["search_suggestions"], 12000).splitlines()
            suggestions = json.dumps(list(dict.fromkeys(_clean(line, 500) for line in lines if line.strip())),
                                     ensure_ascii=False)
        elif previous:
            suggestions = previous["search_suggestions_json"]
    stamp = datetime.now(UTC).isoformat()
    values = (title, note, url, category_id, category, stamp)
    if previous:
        connection.execute("""
            UPDATE list_items SET name=?, description=?, url=?, category_id=?, category=?, updated_at=? WHERE id=?
        """, (*values, entry_id))
    else:
        entry_id = str(uuid4())
        connection.execute("""
            INSERT INTO list_items (name, description, url, category_id, category, updated_at, id, list_id, created_at, position)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position),-1)+1 FROM list_items WHERE list_id=?))
        """, (*values, entry_id, list_id, stamp, list_id))
    check_mode = "no" if internal else draft.get("check_mode", previous["check_mode"] if previous else "default")
    check_result = previous["check_result"] if previous and previous["url"] == url else None
    show_value = bool(draft.get("show_entity_value", previous["show_entity_value"] if previous else False))
    connection.execute("""
        INSERT INTO link_item_details(item_id, url_key, icon, color, check_mode, check_result, search_suggestions_json, show_entity_value)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET url_key=excluded.url_key, icon=excluded.icon, color=excluded.color,
            check_mode=excluded.check_mode, check_result=excluded.check_result,
            search_suggestions_json=excluded.search_suggestions_json, show_entity_value=excluded.show_entity_value
    """, (entry_id, key, icon, color, check_mode, check_result, suggestions, int(show_value)))
    label_ids = database._list_context_label_ids(
        connection, "list_item_labels", "item_id", entry_id, draft["label_ids"], list_id
    )
    database._replace_labels(connection, "list_item_labels", "item_id", entry_id, label_ids)
    return {"id": entry_id}


def change_entry(connection, database, list_id, entry_id, operation, is_admin=False):
    _require_list(connection, list_id)
    entry = _require_entry(connection, list_id, entry_id)
    if not is_admin and action_target(entry["url"]):
        raise PermissionError
    if operation == "delete":
        connection.execute("DELETE FROM list_items WHERE id = ?", (entry_id,))
    elif operation in {"pin", "unpin"}:
        connection.execute("UPDATE link_item_details SET pinned = ? WHERE item_id = ?", (int(operation == "pin"), entry_id))
    else:
        entries = library(connection, database, list_id)["entries"]
        current = next(item for item in entries if item["id"] == entry_id)
        rows = [item for item in entries if item["pinned"] == current["pinned"]
                and item["category"].casefold() == current["category"].casefold()]
        index = next(i for i, row in enumerate(rows) if row["id"] == entry_id)
        destination = index + (-1 if operation == "up" else 1)
        if 0 <= destination < len(rows):
            other = rows[destination]
            connection.executemany("UPDATE list_items SET position = ? WHERE id = ?", [
                (other["position"], entry_id), (entry["position"], other["id"]),
            ])


def _check_enabled(list_record, mode):
    return not list_record["link_check_disabled"] and (
        mode == "yes" or (mode == "default" and list_record["link_check_enabled"])
    )


def check_target(connection, database, list_id, entry_id, url, mode):
    list_record = _require_list(connection, list_id)
    entry = _require_entry(connection, list_id, entry_id) if entry_id else None
    mode = mode if url is not None and mode is not None else entry["check_mode"] if entry else "default"
    if not list_record["enabled"] or not _check_enabled(list_record, mode):
        raise ValueError(text("links.check_disabled"))
    url = (url if url is not None else entry["url"] if entry else "").strip()
    try:
        url_parts(url)
    except ValueError:
        raise ValueError(text("links.invalid_url")) from None
    return url


def save_check_result(connection, database, list_id, entry_id, url, result):
    row = connection.execute(
        ENTRY_SELECT + " WHERE i.list_id=? AND i.id=? AND i.url=?", (list_id, entry_id, url)
    ).fetchone()
    if row is None:
        return False
    list_record = _require_list(connection, list_id)
    if not list_record["enabled"] or not _check_enabled(list_record, row["check_mode"]):
        return False
    current = json.loads(row["check_result"]) if row["check_result"] else None
    if current and current["checked_at"] >= result["checked_at"]:
        return False
    connection.execute("UPDATE link_item_details SET check_result=? WHERE item_id=?", (json.dumps(result), entry_id))
    return True


def check_batch_entries(connection, database, list_id):
    list_record = _require_list(connection, list_id)
    if not list_record["enabled"]:
        return []
    return [(row["id"], row["url"]) for row in connection.execute(
        ENTRY_SELECT + " WHERE i.list_id=? ORDER BY i.position, i.id", (list_id,)
    ) if not internal_target(row["url"]) and _check_enabled(list_record, row["check_mode"])]


@asynccontextmanager
async def _link_request_slot(hass, url, *, wait=False):
    active = hass.data.setdefault("ha_list_manager_active_link_checks", set())
    available = hass.data.setdefault("ha_list_manager_link_check_slot", asyncio.Event())
    while url in active or len(active) >= 2:
        if not wait:
            raise ValueError(text("links.check_busy"))
        available.clear()
        await available.wait()
    active.add(url)
    try:
        yield
    finally:
        active.discard(url)
        available.set()


async def _tls_request_options(url, trust):
    if trust is not None:
        from aiohttp import Fingerprint
        from .link_certificates import certificate_origin

        origin = certificate_origin(url)
        if origin is not None and (certificate := await trust.remembered_certificate(origin[2])):
            if datetime.fromisoformat(certificate["expires_at"]) <= datetime.now(UTC):
                raise LinkCertificateError
            return {"ssl": Fingerprint(bytes.fromhex(certificate["fingerprint"]))}
    return {}


async def async_check_url(hass, url, *, wait=False, trust=None):
    """Probe only response headers with a bounded lifetime and no shared cookies."""
    import aiohttp

    async with _link_request_slot(hass, url, wait=wait):
        result = {"checked_at": datetime.now(UTC).isoformat()}
        try:
            options = await _tls_request_options(url, trust)
            async with asyncio.timeout(4), aiohttp.ClientSession(
                connector=aiohttp.TCPConnector(limit=1, force_close=True),
                cookie_jar=aiohttp.DummyCookieJar(),
            ) as client:
                async with client.head(url, allow_redirects=False, **options) as response:
                    status = response.status
                if status in {405, 501}:
                    async with client.get(url, allow_redirects=False, **options) as response:
                        status = response.status
                result.update(status="http", code=status, ok=200 <= status < 400 or status in {401, 403})
        except TimeoutError:
            result.update(status="timeout", ok=False)
        except (LinkCertificateError, aiohttp.ClientConnectorCertificateError, aiohttp.ServerFingerprintMismatch):
            result.update(status="certificate", ok=False)
        except (aiohttp.ClientError, ValueError):
            result.update(status="connection", ok=False)
        return result


class _PageTitleParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_title = False
        self.finished = False
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag == "title" and not self.finished:
            self.in_title = True
        elif tag == "body":
            self.finished = True

    def handle_endtag(self, tag):
        if tag in {"title", "head"}:
            self.in_title = False
            self.finished = True

    def handle_data(self, data):
        if self.in_title and not self.finished:
            self.parts.append(data)


async def async_page_title(hass, url, *, trust=None):
    """Read only a small, public HTML response prefix without credentials."""
    import aiohttp

    original_url = url
    try:
        url_parts(url)
        async with _link_request_slot(hass, url), asyncio.timeout(2), aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(limit=1, force_close=True),
            cookie_jar=aiohttp.DummyCookieJar(),
            headers={"Accept": "text/html, application/xhtml+xml", "Accept-Encoding": "identity"},
            auto_decompress=False,
        ) as client:
            for hop in range(4):
                options = await _tls_request_options(url, trust)
                async with client.get(url, allow_redirects=False, **options) as response:
                    location = response.headers.get("Location")
                    if hop < 3 and response.status in {301, 302, 303, 307, 308} and location:
                        url = urljoin(url, location)
                        url_parts(url)
                        continue
                    if (response.status != 200 or response.content_type not in {"text/html", "application/xhtml+xml"}
                            or response.headers.get("Content-Encoding", "identity").lower() != "identity"):
                        return ""
                    parser = _PageTitleParser()
                    try:
                        charset = response.charset or "utf-8"
                        b"".decode(charset)  # Reject codecs that do not decode bytes to text.
                        decoder = codecs.getincrementaldecoder(charset)(errors="replace")
                    except LookupError:
                        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                    remaining = 64 * 1024
                    async for chunk in response.content.iter_chunked(4096):
                        parser.feed(decoder.decode(chunk[:remaining]))
                        remaining -= len(chunk)
                        if parser.finished or remaining <= 0:
                            break
                    return " ".join("".join(parser.parts).split())[:200].strip() if parser.finished else ""
    except aiohttp.ClientError as error:
        if isinstance(error, (aiohttp.ClientConnectorCertificateError, aiohttp.ServerFingerprintMismatch)):
            from .link_certificates import certificate_origin

            if certificate_origin(url) == certificate_origin(original_url):
                raise LinkCertificateError from error
    except (TimeoutError, UnicodeError, ValueError):
        pass
    return ""


async def async_review_certificate(hass, url):
    from .link_certificates import inspect_certificate, trust_for

    try:
        url_parts(url)
        async with _link_request_slot(hass, url):
            certificate = await inspect_certificate(hass, url)
    except ValueError:
        return None
    return await trust_for(hass).review(certificate) if certificate else None
