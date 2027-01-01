"""Local XMLTV programme guide for the public Open-EPG feeds."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
import gzip
from heapq import nsmallest
from ipaddress import ip_address
from io import BytesIO
from itertools import count
import json
import logging
import re
from unicodedata import normalize
from urllib.parse import urljoin, urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo
from xml.etree import ElementTree
import zlib

from aiohttp import ClientError, ClientTimeout
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.storage import Store

from .const import DOMAIN, EVENT_TV_GUIDE_CHANGED
from .tv_playback import MAX_APP_LOGOS, clean_app_logo, clean_controls, clean_mapping, clean_target

_CATALOG_URL = "https://www.open-epg.com/app/epgfetch.php"
_FEED_URL = "https://www.open-epg.com/files/"
_DOWNLOAD_URL = "https://www.open-epg.com/app/download.php?file="
_FEED_ID = re.compile(r"[a-z0-9_-]{1,64}")
_ICON_URL = re.compile(r"https://images\.open-epg\.com/[a-zA-Z0-9_./%-]+")
_PROVIDER_ZONE = ZoneInfo("Europe/Berlin")
_REFRESH_TIME = time(20, 30)
_MAX_DOWNLOAD = 48 * 1024 * 1024
_MAX_XML = 96 * 1024 * 1024
_SEARCH_PAGE_SIZE = 30
_SEARCH_CONTEXT = 10
_DETECTION_WINDOW = 36 * 3600
_CATALOG_FALLBACK = [
    {"id": "germany", "country": "Germany", "name": "Germany"},
    {"id": "austria", "country": "Austria", "name": "Austria"},
    {"id": "switzerland", "country": "Switzerland", "name": "Switzerland"},
]
_LOGGER = logging.getLogger(__name__)


def _feed_url(value):
    value = value.strip()
    if len(value) > 4096 or "\\" in value or any(character.isspace() or ord(character) < 32 for character in value):
        raise ValueError("Invalid XMLTV URL")
    url = urlsplit(value)
    if url.scheme not in ("http", "https") or not url.hostname or url.username is not None or url.fragment:
        raise ValueError("Invalid XMLTV URL")
    # Link-local and special-purpose addresses aren't local XMLTV servers.
    try:
        address = ip_address(url.hostname)
    except ValueError:
        address = None
    if address and (address.is_link_local or address.is_multicast or address.is_unspecified):
        raise ValueError("Invalid XMLTV host")
    return url, url.port or (443 if url.scheme == "https" else 80)


def _latest_slot(now, refresh_time=_REFRESH_TIME):
    slot = datetime.combine(now.date(), refresh_time, now.tzinfo)
    return slot if slot.timestamp() <= now.timestamp() else slot - timedelta(days=1)


def _text(element, name, limit):
    return (element.findtext(name) or "").strip()[:limit]


def _programme_images(element, source_url):
    urls = []
    for tag in ("image", "icon"):
        for image in element.iterfind(tag):
            value = (image.text if tag == "image" else image.get("src")) or ""
            if not value.strip():
                continue
            try:
                url = urljoin(source_url or _FEED_URL, value.strip())
                _feed_url(url)
            except ValueError:
                continue
            if url not in urls:
                urls.append(url)
                if len(urls) == 3:
                    return urls
    return urls


def _stamp(value):
    if not value:
        return None
    if len(value) == 14 and value.isascii() and value.isdecimal():
        value += " +0000"
    try:
        return int(datetime.strptime(value, "%Y%m%d%H%M%S %z").timestamp())
    except ValueError:
        return None


def parse_catalog(rows):
    """Accept only identifiers for files on the provider's public feed server."""
    feeds = {}
    for row in rows:
        url = row.get("url", "")
        name = row.get("cou", "").strip()
        if name and url.startswith(_FEED_URL) and url.endswith(".xml"):
            identifier = url[len(_FEED_URL):-4]
            if _FEED_ID.fullmatch(identifier):
                country = re.sub(r"\s+[0-9]+$", "", name)
                feeds[identifier] = {"id": identifier, "country": country, "name": name}
    if not feeds:
        raise ValueError("Empty Open-EPG catalogue")
    return list(feeds.values())


def _station_name_at(channel, index):
    names = channel.get("display_names", ())
    return (names[index] if index < len(names) else "") or channel["name"]


def _station_display(channel, index):
    if not index:
        return channel
    return {**channel, "name": _station_name_at(channel, index), "original_name": channel["name"]}


def parse_xmltv(payload, selected, source_url=None, detection_at=None):
    """Collect sender metadata and programme details only for selected stations."""
    data = payload
    if payload.startswith(b"\x1f\x8b"):
        with gzip.GzipFile(fileobj=BytesIO(payload)) as stream:
            data = stream.read(_MAX_XML + 1)
    if len(data) > _MAX_XML or b"<!ENTITY" in data or b"\x00" in data:
        raise ValueError("Unsupported XMLTV data")
    events = iter(ElementTree.iterparse(BytesIO(data), events=("start", "end")))
    _, root = next(events)
    if root.tag != "tv":
        raise ValueError("Invalid XMLTV root")
    depth = 1
    channels = {}
    programmes = {}
    detection = {}
    detection_end = detection_at + _DETECTION_WINDOW if detection_at is not None else None
    airing_channels = set()
    coverage_start = coverage_end = None
    seen = set()
    for event, element in events:
        if event == "start":
            depth += 1
            continue
        if depth == 2:
            if element.tag == "channel" and (identifier := element.get("id")) and len(identifier) <= 256:
                icon = element.find("icon")
                icon_url = icon.get("src", "") if icon is not None else ""
                if source_url and icon_url:
                    try:
                        icon_url = urljoin(source_url, icon_url)
                        logo, _ = _feed_url(icon_url)
                        icon_url = icon_url if logo.scheme == "https" else None
                    except ValueError:
                        icon_url = None
                else:
                    icon_url = icon_url if _ICON_URL.fullmatch(icon_url) else None
                names = [(node.text or "").strip()[:160] for node in element.findall("display-name")]
                name = (names[0] if names else "") or identifier
                channels[identifier] = {"id": identifier, "name": name, "logo": icon_url}
                if len(names) > 1:
                    channels[identifier]["display_names"] = names
            elif element.tag == "programme":
                identifier = element.get("channel")
                start, stop = _stamp(element.get("start")), _stamp(element.get("stop"))
                if start is not None and stop is not None and stop > start:
                    coverage_start = start if coverage_start is None else min(coverage_start, start)
                    coverage_end = stop if coverage_end is None else max(coverage_end, stop)
                    airing_channels.add(identifier)
                    capture = detection_end is not None and start < detection_end and stop > detection_at
                    title = _text(element, "title", 250) if capture or identifier in selected else ""
                    if capture and title:
                        detection.setdefault(_favorite_key(title), []).append([identifier, start, stop])
                    if identifier not in selected:
                        title = ""
                    if title and (key := (identifier, start, stop, title)) not in seen:
                        seen.add(key)
                        programme = {
                            "start": start, "end": stop, "title": title,
                            "subtitle": _text(element, "sub-title", 250),
                            "description": _text(element, "desc", 3000),
                            "episode": _text(element, "episode-num", 80),
                        }
                        images = _programme_images(element, source_url)
                        if images:
                            programme["image"] = images[0]
                            if len(images) > 1:
                                programme["image_fallbacks"] = images[1:]
                        production_date = (element.findtext("date") or "").strip()
                        if match := re.fullmatch(r"([1-9][0-9]{3})(?:[0-9]{4}|-[0-9]{2}-[0-9]{2})?", production_date):
                            programme["year"] = match[1]
                        for tag, field in (("category", "genres"), ("country", "countries")):
                            values = dict.fromkeys(text for child in element.iterfind(tag)
                                                   if (text := (child.text or "").strip()[:120]))
                            if values:
                                programme[field] = list(values)[:12]
                        programmes.setdefault(identifier, []).append(programme)
            root.remove(element)
        depth -= 1

    if not channels or coverage_end is None:
        raise ValueError("Empty XMLTV guide")
    for channel in channels.values():
        channel["has_guide"] = channel["id"] in airing_channels
    for rows in programmes.values():
        rows.sort(key=lambda row: row["start"])
    return {"channels": sorted(channels.values(), key=lambda row: row["name"].casefold()), "name_variants_loaded": True,
            "programmes": programmes, "start": coverage_start, "end": coverage_end,
            **({"detection": {"until": detection_end, "titles": detection}} if detection_end is not None else {})}


def _favorite_key(title):
    return " ".join(normalize("NFKC", title).casefold().split())


def _favorite_title(programme):
    title = programme["title"]
    numbered = re.fullmatch(r"(.+?)\s+\(([0-9]+)\)", title)
    if not numbered:
        return title
    number = int(numbered[2])
    if not 1888 <= number <= 2099 and any(
        number == int(digits)
        for field in ("subtitle", "episode")
        for digits in re.findall(r"[0-9]+", programme.get(field, ""))
    ):
        return numbered[1]
    return title


@dataclass
class _TvTuneResult:
    user: object
    identifier: str = field(default_factory=lambda: uuid4().hex)
    result: dict | None = None
    error: tuple | None = None

    def send_result(self, _msg_id, result):
        self.result = result

    def send_error(self, _msg_id, code, message, **metadata):
        self.error = code, message, metadata


@dataclass
class _TvStartup:
    command: _TvTuneResult
    send: object
    phase: str = "starting"
    ready_at: float = 0


class TvGuide:
    """Own the persisted settings, feed snapshots and daily download task."""

    def __init__(self, hass, entry):
        self.hass = hass
        self.entry = entry
        self.store = Store(hass, 1, f"{DOMAIN}.tv_guide")
        self.order_store = Store(hass, 1, f"{DOMAIN}.tv_guide_order")
        self.playback_store = Store(hass, 1, f"{DOMAIN}.tv_guide_playback")
        self.station_order = None
        self.playback_config = {"targets": {}, "mappings": {}}
        self.remote_tune_requests = count(1)
        self.remote_tune_sequences = {}
        self.startup_tunes = {}
        self.favorite_store = Store(hass, 1, f"{DOMAIN}.tv_guide_favorites")
        self.records = {}
        self.favorites = {}
        self.favorite_lock = asyncio.Lock()
        self.lock = asyncio.Lock()
        self.order_lock = asyncio.Lock()
        self.playback_lock = asyncio.Lock()
        self.schedule_changed = asyncio.Event()
        self.task = None
        self.programme_task = None
        self.programme_queue = {}
        self.programme_active = None
        self.requests = set()
        self.stopped = False
        self.custom_payload = None
        self.detection_retry = {}

    async def async_start(self):
        self.records = await self.store.async_load() or {}
        self.station_order = (await self.order_store.async_load() or {}).get("station_order")
        self.playback_config.update(await self.playback_store.async_load() or {})
        self.favorites = await self.favorite_store.async_load() or {}
        self.task = self.entry.async_create_background_task(self.hass, self._worker(), "HA List Manager TV programme")
        for identifier, selected in self._visible_feeds(self.records).items():
            snapshot = self.records.get("snapshots", {}).get(identifier, {})
            if not snapshot.get("channels") or set(selected) - set(snapshot.get("selected", ())):
                self._queue_programmes(identifier, full=not snapshot.get("channels"))

    async def async_stop(self):
        self.stopped = True
        tasks = set(self.requests)
        if self.task:
            tasks.add(self.task)
        if self.programme_task:
            tasks.add(self.programme_task)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.startup_tunes.clear()
        self.task = None
        self.programme_queue.clear()
        self.custom_payload = None

    def startup_pending(self, target_id):
        startup = self.startup_tunes.get(target_id)
        return startup and startup.phase in ("starting", "waiting")

    def queue_startup_tune(self, target_id, user, power_on, delay, send):
        if self.stopped:
            return None
        command = _TvTuneResult(user)
        if self.startup_pending(target_id):
            startup = self.startup_tunes[target_id]
            startup.command = command
            startup.send = send
        else:
            startup = self.startup_tunes[target_id] = _TvStartup(command, send)
            task = self.entry.async_create_background_task(
                self.hass, self._run_startup_tune(startup, power_on, delay),
                "HA List Manager delayed TV playback",
            )
            self.requests.add(task)
            task.add_done_callback(self.requests.discard)
        return command.identifier

    async def _run_startup_tune(self, startup, power_on, delay):
        powered = _TvTuneResult(startup.command.user)
        try:
            if power_on and not await power_on(powered):
                if startup.command.result is None:
                    startup.command.error = powered.error
                return
            if startup.phase == "cancelled":
                return
            startup.phase = "waiting"
            startup.ready_at = asyncio.get_running_loop().time() + delay
            await asyncio.sleep(delay)
            if startup.command.result is not None:
                return
            startup.phase = "sending"
            await startup.send(startup.command)
        except Exception:
            _LOGGER.exception("Delayed TV playback failed")
            startup.command.send_error(None, "play_failed", "")
        finally:
            startup.phase = "done"
            startup.send = None

    def startup_tune_status(self, target_id, user_id, identifier, *, cancel=False):
        startup = self.startup_tunes.get(target_id)
        if not startup or startup.command.identifier != identifier or startup.command.user.id != user_id:
            return {"action": "cancelled"}, None
        command = startup.command
        if cancel:
            self.cancel_startup_tune(target_id)
        if command.error or command.result is not None:
            return command.result, command.error
        if startup.phase == "waiting":
            remaining = startup.ready_at - asyncio.get_running_loop().time()
            return {"action": "waiting", "remaining": max(0, remaining)}, None
        return {"action": startup.phase}, None

    def cancel_startup_tune(self, target_id, *, power_off=False):
        if self.startup_pending(target_id):
            startup = self.startup_tunes[target_id]
            if not startup.command.error:
                startup.command.result = {"action": "cancelled"}
                if power_off:
                    startup.phase = "cancelled"

    async def _write(self, **values):
        records = {**self.records, **values}
        await self.store.async_save(records)
        self.records = records

    def playback_settings(self):
        return {"script": "", "players": [], **self.records.get("playback", {}),
                "targets": self.playback_config["targets"], "mappings": self.playback_config["mappings"]}

    def app_logo_library(self):
        used = {}
        for target in self.playback_config["targets"].values():
            for app in target.get("apps", []):
                if key := app.get("custom_logo"):
                    used.setdefault(key, set()).add(target["name"])
        return [{"id": key, **logo, "used_by": sorted(used.get(key, ()))}
                for key, logo in self.playback_config.get("app_logos", {}).items()]

    async def change_app_logo(self, identifier, record):
        async with self.playback_lock:
            if self.stopped or self.hass.data.get(f"{DOMAIN}_restore_in_progress"):
                raise ValueError("app_logo")
            logos = dict(self.playback_config.get("app_logos", {}))
            if record is None:
                if identifier not in logos:
                    raise ValueError("app_logo")
                if any(logo["id"] == identifier and logo["used_by"] for logo in self.app_logo_library()):
                    raise ValueError("app_logo_used")
                del logos[identifier]
            else:
                logo = await self.hass.async_add_executor_job(clean_app_logo, record)
                existing = next((key for key, item in logos.items() if item["data"] == logo["data"]), None)
                if existing:
                    return {"id": existing, "logos": self.app_logo_library()}
                if len(logos) >= MAX_APP_LOGOS:
                    raise ValueError("app_logo_limit")
                identifier = uuid4().hex
                logos[identifier] = logo
            playback = {**self.playback_config, "app_logos": logos}
            await self.playback_store.async_save(playback)
            self.playback_config = playback
            return {"id": identifier, "logos": self.app_logo_library()}

    def remote_last_requested(self, identifier):
        return self.playback_config.get("last_requested", {}).get(identifier)

    async def record_remote_tune(self, identifier, entity, feed, station, sequence):
        async with self.playback_lock:
            if self.stopped or self.hass.data.get(f"{DOMAIN}_restore_in_progress"):
                return
            target = self.playback_config["targets"].get(identifier)
            if not target or target["entity"] != entity or sequence <= self.remote_tune_sequences.get(identifier, 0):
                return
            self.remote_tune_sequences[identifier] = sequence
            marker = {"feed": feed, "station": station}
            if self.remote_last_requested(identifier) == marker:
                return
            markers = {**self.playback_config.get("last_requested", {}), identifier: marker}
            playback = {**self.playback_config, "last_requested": markers}
            await self.playback_store.async_save(playback)
            self.playback_config = playback
        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED, {"tv_remote_tuned": True})

    async def save_playback(self, script, players):
        async with self.lock:
            await self._write(playback={"script": script, "players": players})
        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)

    async def change_playback(self, kind, identifier, record):
        async with self.playback_lock:
            if self.stopped or self.hass.data.get(f"{DOMAIN}_restore_in_progress"):
                raise ValueError("id")
            playback = dict(self.playback_config)
            collection = dict(playback[kind])
            if identifier and identifier not in collection:
                raise ValueError("id")
            identifier = identifier or uuid4().hex
            if record is None and identifier not in collection:
                raise ValueError("id")
            if record is None:
                del collection[identifier]
                if kind == "mappings":
                    playback["targets"] = {
                        key: {**target, "mapping": ""} if target["mapping"] == identifier else target
                        for key, target in playback["targets"].items()
                    }
            else:
                if kind == "targets":
                    previous = collection.get(identifier, {})
                    # A dashboard with a cached editor can still save the older target fields.
                    controls = {key: previous[key] for key in ("power", "actions") if key in previous}
                    if previous.get("entity") == record.get("entity") and "apps" in previous:
                        controls["apps"] = previous["apps"]
                    clean = clean_target({**controls, **record}, playback["mappings"])
                    if any(app.get("custom_logo") and app["custom_logo"] not in playback.get("app_logos", {})
                           for app in clean.get("apps", [])):
                        raise ValueError("apps")
                else:
                    clean = clean_mapping(record)
                if any(key != identifier and item["name"].casefold() == clean["name"].casefold()
                       for key, item in collection.items()):
                    raise ValueError("name")
                if len(collection) >= 50 and identifier not in collection:
                    raise ValueError("limit")
                collection[identifier] = clean
            playback[kind] = collection
            target_changed = kind == "targets" and (
                record is None or collection[identifier]["entity"] != self.playback_config["targets"].get(identifier, {}).get("entity")
            )
            if target_changed and identifier in playback.get("last_requested", {}):
                playback["last_requested"] = {key: value for key, value in playback["last_requested"].items() if key != identifier}
            await self.playback_store.async_save(playback)
            self.playback_config = playback
            if target_changed:
                if record is None:
                    self.remote_tune_sequences.pop(identifier, None)
                    self.startup_tunes.pop(identifier, None)
                else:
                    self.remote_tune_sequences[identifier] = next(self.remote_tune_requests)
        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
        return {"id": identifier, "playback": self.playback_settings()}

    async def change_remote_action(self, target_id, action_id, record):
        async with self.playback_lock:
            if self.stopped or self.hass.data.get(f"{DOMAIN}_restore_in_progress"):
                raise ValueError("target")
            targets = self.playback_config["targets"]
            if target_id not in targets:
                raise ValueError("target")
            target = targets[target_id]
            actions = list(target.get("actions", ()))
            if action_id:
                index = next((index for index, action in enumerate(actions) if action["id"] == action_id), None)
                if index is None:
                    raise ValueError("action")
                if record is None:
                    del actions[index]
                else:
                    actions[index] = {**record, "id": action_id}
            elif record is not None:
                actions.append({**record, "id": ""})
            else:
                raise ValueError("action")
            controls = clean_controls({"actions": actions})
            target = dict(target)
            target.pop("actions", None)
            target.update(controls)
            playback = {**self.playback_config, "targets": {**targets, target_id: target}}
            await self.playback_store.async_save(playback)
            self.playback_config = playback
        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
        saved = controls.get("actions", [])
        return {"actions": saved, "id": action_id or saved[-1]["id"]}

    def _tune_station(self, player, feed, station_id):
        records = self.records
        if station_id not in self._visible_feeds(records).get(feed, ()):
            raise ValueError("Station no longer selected")
        snapshot = records.get("snapshots", {}).get(feed, {})
        station = next((row for row in snapshot.get("channels", ()) if row["id"] == station_id), None)
        if not station:
            raise ValueError("Programme no longer available")
        display = _station_display(station, records.get("name_indexes", {}).get(feed, 0))
        return {
            "action": "tune", "player": player, "station_id": station_id, "station_name": display["name"],
            "feed_id": feed, "feed_name": self._feed_name(records, feed),
        }, snapshot.get("programmes", {}).get(station_id, ())

    def station_lookup_names(self, feed, station_id, name):
        index = self.records.get("name_indexes", {}).get(feed, 0)
        if not index:
            return name, ()
        channels = self.records.get("snapshots", {}).get(feed, {}).get("channels", ())
        station = next((row for row in channels if row["id"] == station_id), None)
        return (station["name"], tuple(station.get("display_names", ()))) if station else (name, ())

    @staticmethod
    def _feed_name(records, feed):
        return records.get("custom_feeds", {}).get(feed, {}).get("name") or next(
            (row["name"] for row in records.get("catalog", _CATALOG_FALLBACK) if row["id"] == feed), feed)

    def tune_payload(self, player, feed, station_id, start, title):
        payload, programmes = self._tune_station(player, feed, station_id)
        programme = next((row for row in programmes if row["start"] == start and row["title"] == title), None)
        if not programme:
            raise ValueError("Programme no longer available")
        return {**payload, **self._tune_programme(programme)}

    def remote_tune_payload(self, player, feed, station_id):
        payload, programmes = self._tune_station(player, feed, station_id)
        now = datetime.now(UTC).timestamp()
        programme = next((row for row in programmes if row["start"] <= now < row["end"]), None)
        return {**payload, **(self._tune_programme(programme) if programme else {"is_live": False})}

    def _tune_programme(self, programme):
        zone = ZoneInfo(self.hass.config.time_zone)
        now = datetime.now(UTC).timestamp()
        if now < programme["start"]:
            airing_status = "future"
        elif now < programme["end"]:
            airing_status = "live"
        else:
            airing_status = "past"
        return {
            "title": programme["title"], "subtitle": programme.get("subtitle"), "episode": programme.get("episode"),
            "start": datetime.fromtimestamp(programme["start"], zone).isoformat(),
            "end": datetime.fromtimestamp(programme["end"], zone).isoformat(),
            "is_live": airing_status == "live", "airing_status": airing_status,
            "description": programme.get("description"), "year": programme.get("year"),
            "genres": programme.get("genres", []), "countries": programme.get("countries", []),
            "image_url": programme.get("image"),
        }

    async def _download(self, url, limit, *, custom=False):
        session = async_get_clientsession(self.hass)
        # The public .xml.gz links currently redirect to a same-host download.
        if url.startswith(_FEED_URL):
            expected = _DOWNLOAD_URL + url.removeprefix(_FEED_URL)
        else:
            expected = None
        payload_or_redirect = await self._download_response(session, url, limit, expected, custom)
        if isinstance(payload_or_redirect, str):
            return await self._download_response(session, payload_or_redirect, limit)
        return payload_or_redirect

    async def _download_response(self, session, url, limit, redirect=None, same_origin=False):
        async with session.get(url, allow_redirects=False, timeout=ClientTimeout(total=45)) as response:
            if response.status in (301, 302, 303, 307, 308):
                location = response.headers.get("Location")
                if redirect and location == redirect:
                    return redirect
                if same_origin and location:
                    target = urljoin(url, location)
                    original, port = _feed_url(url)
                    address, target_port = _feed_url(target)
                    if (address.scheme, address.hostname, target_port) == (original.scheme, original.hostname, port):
                        return target
            if response.status != 200:
                raise ValueError(f"HTTP {response.status}")
            payload = bytearray()
            async for chunk in response.content.iter_chunked(65536):
                payload.extend(chunk)
                if len(payload) > limit:
                    raise ValueError("XMLTV download too large")
            return bytes(payload)

    async def _load_catalog(self):
        today = datetime.now(_PROVIDER_ZONE).date()
        last = self.records.get("catalog_at")
        if last and date.fromisoformat(last) + timedelta(days=7) > today:
            return
        try:
            feeds = parse_catalog(json.loads(await self._download(_CATALOG_URL, 1024 * 1024)))
        except (ClientError, TimeoutError, ValueError, TypeError, AttributeError):
            return
        await self._write(catalog=feeds, catalog_at=today.isoformat())

    def settings(self):
        """Return source configuration for the administrator-only settings commands."""
        feeds = self.records.get("feeds", {})
        snapshots = self.records.get("snapshots", {})
        custom = self.records.get("custom_feeds", {})
        hidden = self.records.get("hidden_feeds", ())
        name_indexes = self.records.get("name_indexes", {})
        return {
            "home_country": getattr(self.hass.config, "country", None),
            "playback": self.playback_settings(),
            "catalog": self.records.get("catalog", _CATALOG_FALLBACK),
            "refresh_time": self.refresh_time.isoformat(timespec="minutes"),
            "station_order": self._station_order(feeds, self._saved_station_order(self.records)),
            "feeds": [
                {"id": identifier, "selected": selected, "hidden": identifier in hidden,
                 "name_index": name_indexes.get(identifier, 0),
                 "display_names_loaded": snapshots.get(identifier, {}).get("name_variants_loaded", False),
                 **({"custom": True, "name": custom[identifier]["name"], "country": custom[identifier]["country"],
                     "url": custom[identifier]["url"]}
                    if identifier in custom else {}),
                 "programme_loading": identifier not in hidden and (
                     identifier in self.programme_queue or self.programme_active == identifier
                 ),
                 **{key: snapshots.get(identifier, {}).get(key) for key in ("channels", "checked_at", "start", "end", "failed")}}
                for identifier, selected in feeds.items()
            ],
        }

    async def load_settings(self):
        if not self.stopped:
            task = asyncio.current_task()
            self.requests.add(task)
            try:
                async with self.lock:
                    await self._load_catalog()
            finally:
                self.requests.discard(task)
        return self.settings()

    async def load_display_names(self, identifier):
        """Backfill the display-name preview without updating stored programme data."""
        task = asyncio.current_task()
        self.requests.add(task)
        try:
            async with self.lock:
                if self.stopped or identifier not in self.records.get("feeds", {}):
                    raise ValueError("Unknown TV feed")
                snapshots = self.records.get("snapshots", {})
                old = snapshots.get(identifier, {})
                if not old.get("channels") or old.get("name_variants_loaded"):
                    return
                url = self.records.get("custom_feeds", {}).get(identifier, {}).get("url")
                slot = self._refresh_slot().date().isoformat()
                try:
                    loaded, _ = await self._read_programmes(identifier, (), url, slot, reuse_payload=True)
                except (ClientError, TimeoutError, OSError, EOFError, ElementTree.ParseError, ValueError, zlib.error):
                    raise ValueError("Could not load station names") from None
                variants = {(row["id"], row["name"]): row.get("display_names")
                            for row in loaded["channels"]}
                channels = []
                for row in old["channels"]:
                    names = variants.get((row["id"], row["name"]))
                    channels.append({**row, "display_names": names} if names else row)
                await self._write(snapshots={**snapshots, identifier: {
                    **old, "channels": channels, "name_variants_loaded": True,
                }})
        finally:
            self.requests.discard(task)

    @staticmethod
    def _station_order(feeds, order):
        selected = dict.fromkeys((feed, channel) for feed, channels in feeds.items() for channel in channels)
        ordered = dict.fromkeys(pair for pair in map(tuple, order) if pair in selected)
        return list(ordered | selected)

    def _saved_station_order(self, records):
        # Older installations keep their order in the EPG cache until the next save.
        return records.get("station_order", ()) if self.station_order is None else self.station_order

    async def _save_station_order(self, order):
        await self.order_store.async_save({"station_order": order})
        self.station_order = order

    @property
    def refresh_time(self):
        return time.fromisoformat(self.records.get("refresh_time", _REFRESH_TIME.isoformat()))

    def _refresh_slot(self):
        zone = ZoneInfo(self.hass.config.time_zone)
        return _latest_slot(datetime.now(zone), self.refresh_time)

    async def configure(self, feeds, refresh=False, hidden=None, station_order=None, refresh_time=None, *,
                        remove_feed=None, name_indexes=None):
        if refresh_time is not None and not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", refresh_time):
            raise ValueError("Invalid TV guide refresh time")
        if self.stopped:
            return self.settings()
        task = asyncio.current_task()
        self.requests.add(task)
        try:
            if feeds is None and station_order is not None:
                async with self.order_lock:
                    existing = self.records.get("feeds", {})
                    order = self._station_order(existing, station_order)
                    if order != self._station_order(existing, self._saved_station_order(self.records)):
                        await self._save_station_order(order)
                        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
                return self.settings()
            async with self.lock:
                existing = self.records.get("feeds", {})
                if remove_feed is not None:
                    if remove_feed not in existing:
                        return self.settings()
                    feeds = {identifier: selected for identifier, selected in existing.items() if identifier != remove_feed}
                old_hidden = set(self.records.get("hidden_feeds", ()))
                custom = self.records.get("custom_feeds", {})
                if feeds is not None:
                    valid = {item["id"] for item in self.records.get("catalog", _CATALOG_FALLBACK)} | existing.keys()
                    if any(identifier not in valid for identifier in feeds):
                        raise ValueError("Unknown TV feed")
                    feeds = {identifier: list(dict.fromkeys(channels)) for identifier, channels in feeds.items()}
                    if hidden is not None and not set(hidden) <= feeds.keys():
                        raise ValueError("Unknown hidden TV feed")
                    if name_indexes is not None and (not name_indexes.keys() <= feeds.keys() or any(
                        type(index) is not int or index < 0 for index in name_indexes.values()
                    )):
                        raise ValueError("Invalid TV station name choice")
                    indexes = self.records.get("name_indexes", {}) if name_indexes is None else name_indexes
                    schedule_changed = refresh_time is not None and time.fromisoformat(refresh_time) != self.refresh_time
                    snapshots = {}
                    for identifier, snapshot in self.records.get("snapshots", {}).items():
                        if identifier not in feeds:
                            continue
                        wanted = set(feeds[identifier])
                        # The snapshot can no longer satisfy channels whose rows were discarded.
                        snapshots[identifier] = {
                            **snapshot,
                            "selected": [channel for channel in snapshot.get("selected", existing.get(identifier, []))
                                         if channel in wanted],
                            "programmes": {channel: rows for channel, rows in snapshot.get("programmes", {}).items()
                                           if channel in wanted},
                        }
                    async with self.order_lock:
                        saved_order = self._saved_station_order(self.records)
                        order = self._station_order(feeds, saved_order if station_order is None else station_order)
                        await self._write(feeds=feeds, snapshots=snapshots,
                                          hidden_feeds=sorted((old_hidden if hidden is None else set(hidden)) & feeds.keys()),
                                          name_indexes={key: index for key, index in indexes.items() if key in feeds and index},
                                          custom_feeds={key: value for key, value in custom.items() if key in feeds},
                                          **({"refresh_time": refresh_time} if schedule_changed else {}))
                        if schedule_changed:
                            self.schedule_changed.set()
                        if station_order is not None or (saved_order and list(map(tuple, saved_order)) != order):
                            await self._save_station_order(order)
                    if self.custom_payload and self.custom_payload[0] not in feeds:
                        self.custom_payload = None
                    self.detection_retry = {key: retry for key, retry in self.detection_retry.items() if key in feeds}
                current_slot = self._refresh_slot().date().isoformat()
                queued = []
                for identifier, channels in self.records.get("feeds", {}).items():
                    if identifier in self.records.get("hidden_feeds", ()):
                        continue
                    snapshot = self.records.get("snapshots", {}).get(identifier, {})
                    if refresh:
                        await self._refresh(identifier, channels)
                    elif feeds is not None:
                        added = set(channels) - set(existing.get(identifier, ()))
                        newly_visible = identifier in old_hidden
                        full = identifier not in existing or (newly_visible and (
                            snapshot.get("failed") or (snapshot.get("slot") or "") < current_slot
                        ))
                        missing = newly_visible and (set(channels) - set(snapshot.get("selected", ())))
                        if full or added or missing:
                            self._queue_programmes(identifier, full=full)
                            queued.append(identifier)
                if feeds is not None:
                    self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
        finally:
            self.requests.discard(task)
        return {**self.settings(), **({"programme_updates": queued} if queued else {})}

    async def configure_custom(self, identifier, name, country, url):
        """Validate the XMLTV download before replacing a saved URL or selection."""
        task = asyncio.current_task()
        self.requests.add(task)
        try:
            async with self.lock:
                if self.stopped:
                    return self.settings()
                custom = self.records.get("custom_feeds", {})
                previous = custom.get(identifier)
                feeds = self.records.get("feeds", {})
                if identifier and previous is None:
                    raise ValueError("Unknown custom XMLTV feed")
                if not identifier:
                    if len(custom) >= 32 or len(feeds) >= 150:
                        raise ValueError("Too many custom XMLTV feeds")
                    identifier = f"custom-{uuid4().hex}"
                snapshots = self.records.get("snapshots", {})
                selected = feeds.get(identifier, [])
                url = url or (previous or {}).get("url", "")
                _feed_url(url)
                cached_payload = None
                if previous is None or url != previous["url"] or identifier not in snapshots:
                    slot = self._refresh_slot().date().isoformat()
                    try:
                        payload = await self._download(url, _MAX_DOWNLOAD, custom=True)
                        snapshot = await self.hass.async_add_executor_job(
                            parse_xmltv, payload, set(selected), url, datetime.now(UTC).timestamp(),
                        )
                    except (ClientError, TimeoutError, OSError, EOFError, ElementTree.ParseError, ValueError, zlib.error):
                        raise ValueError("Could not load custom XMLTV feed") from None
                    snapshot.update(checked_at=datetime.now(UTC).isoformat(), failed=False, slot=slot, selected=selected)
                    snapshots = {**snapshots, identifier: snapshot}
                    cached_payload = identifier, slot, url, payload
                await self._write(feeds={**feeds, identifier: selected}, snapshots=snapshots,
                                  custom_feeds={**custom, identifier: {"name": name, "country": country, "url": url}})
                if cached_payload:
                    self.custom_payload = cached_payload
                self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
        finally:
            self.requests.discard(task)
        return self.settings()

    async def _read_programmes(self, identifier, channels, url, slot, *, reuse_payload=False):
        if url:
            if reuse_payload and self.custom_payload and self.custom_payload[:3] == (identifier, slot, url):
                payload = self.custom_payload[3]
            else:
                payload = await self._download(url, _MAX_DOWNLOAD, custom=True)
        else:
            payload = await self._download(f"{_FEED_URL}{identifier}.xml.gz", _MAX_DOWNLOAD)
        snapshot = await self.hass.async_add_executor_job(
            parse_xmltv, payload, set(channels), url, datetime.now(UTC).timestamp(),
        )
        return snapshot, payload if url else None

    def _queue_programmes(self, identifier, *, full):
        self.programme_queue[identifier] = full or self.programme_queue.get(identifier, False)
        if not self.programme_task:
            self.programme_task = asyncio.create_task(self._load_queued_programmes(), name="HA List Manager new TV stations")

    async def _load_queued_programmes(self):
        try:
            while self.programme_queue and not self.stopped:
                async with self.lock:
                    identifier = next(iter(self.programme_queue))
                    full = self.programme_queue.pop(identifier)
                    visible = self._visible_feeds(self.records)
                    if identifier not in visible:
                        continue
                    selected = visible[identifier]
                    old = self.records.get("snapshots", {}).get(identifier, {})
                    slot = self._refresh_slot().date().isoformat()
                    full = not old.get("channels") or (full and (old.get("slot") != slot or old.get("failed")))
                    already_loaded = set(old.get("selected", ()))
                    missing = [channel for channel in selected if channel not in already_loaded]
                    if not full and not missing:
                        continue
                    self.programme_active = identifier
                    channels = selected if full else missing
                    url = self.records.get("custom_feeds", {}).get(identifier, {}).get("url")
                try:
                    await self._load_new_programmes(identifier, channels, url, old, slot, full)
                finally:
                    self.programme_active = None
                    if not self.stopped:
                        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
        finally:
            self.programme_task = None

    async def _load_new_programmes(self, identifier, channels, url, old, slot, full):
        try:
            loaded, payload = await self._read_programmes(identifier, channels, url, slot, reuse_payload=True)
            self._validate_refresh(old, loaded)
        except (ClientError, TimeoutError, OSError, EOFError, ElementTree.ParseError, ValueError, StopIteration, zlib.error):
            _LOGGER.debug("Could not load programme data for new TV stations in %s", identifier, exc_info=True)
            loaded = None

        async with self.lock:
            selected = self._visible_feeds(self.records).get(identifier)
            snapshots = self.records.get("snapshots", {})
            current = snapshots.get(identifier, {})
            current_url = self.records.get("custom_feeds", {}).get(identifier, {}).get("url")
            if selected is None or current_url != url:
                return
            wanted = set(selected) & set(channels)
            if not wanted and not full:
                return
            if current.get("checked_at") != old.get("checked_at"):
                # Another refresh may already have loaded these stations while this download was running.
                if set(selected) - set(current.get("selected", ())):
                    self._queue_programmes(identifier, full=False)
                return
            snapshot = {**current, "failed": loaded is None}
            if loaded is not None:
                available = set(current.get("selected", ())) | wanted
                programmes = {**current.get("programmes", {}), **loaded["programmes"]}
                # A partial import must not hide still-available schedule days for retained stations.
                for channel in selected:
                    if channel not in wanted and (rows := programmes.get(channel)):
                        loaded["start"] = min(loaded["start"], rows[0]["start"])
                        loaded["end"] = max(loaded["end"], max(row["end"] for row in rows))
                snapshot.update(
                    loaded,
                    programmes={channel: programmes[channel] for channel in selected if channel in programmes},
                    selected=[channel for channel in selected if channel in available],
                    checked_at=datetime.now(UTC).isoformat(),
                    slot=slot if full else current.get("slot", ""),
                )
                if payload is not None:
                    self.custom_payload = identifier, slot, url, payload
            try:
                await self._write(snapshots={**snapshots, identifier: snapshot})
            except OSError:
                _LOGGER.exception("Could not save programme data for new TV stations in %s", identifier)
                self.records = {**self.records, "snapshots": {**snapshots, identifier: {**current, "failed": True}}}

    @staticmethod
    def _validate_refresh(old, snapshot):
        if old.get("end") and snapshot["end"] < old["end"] and snapshot["end"] < datetime.now(UTC).timestamp():
            raise ValueError("Open-EPG guide moved backwards")

    async def _refresh(self, identifier, channels, slot=None, *, reuse_payload=False):
        snapshots = self.records.get("snapshots", {})
        old = snapshots.get(identifier, {})
        slot = slot or self._refresh_slot().date().isoformat()
        url = self.records.get("custom_feeds", {}).get(identifier, {}).get("url")
        try:
            snapshot, payload = await self._read_programmes(identifier, channels, url, slot, reuse_payload=reuse_payload)
            self._validate_refresh(old, snapshot)
        except (ClientError, TimeoutError, OSError, EOFError, ElementTree.ParseError, ValueError, StopIteration, zlib.error) as error:
            _LOGGER.debug("Could not load TV guide feed %s (%s)", identifier, type(error).__name__)
            snapshot = {**old, "failed": True}
        else:
            snapshot.update(checked_at=datetime.now(UTC).isoformat(), failed=False, selected=channels)
            if payload is not None:
                self.custom_payload = identifier, slot, url, payload
        snapshot["slot"] = slot
        await self._write(snapshots={**snapshots, identifier: snapshot})
        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)

    async def detect_stations(self, identifier, titles):
        """Find current broadcasts for the reported title, including unselected stations."""
        now = datetime.now(UTC).timestamp()
        snapshot = self.records.get("snapshots", {}).get(identifier, {})
        if snapshot.get("detection", {}).get("until", 0) <= now:
            if self.stopped:
                return None
            task = asyncio.current_task()
            self.requests.add(task)
            try:
                async with self.lock:
                    selected = self.records.get("feeds", {}).get(identifier)
                    if selected is None or self.stopped:
                        return None
                    now = datetime.now(UTC).timestamp()
                    snapshot = self.records.get("snapshots", {}).get(identifier, {})
                    if snapshot.get("detection", {}).get("until", 0) <= now and self.detection_retry.get(identifier, 0) <= now:
                        # Backfill existing snapshots once and avoid fetching on every zap after a failed download.
                        self.detection_retry[identifier] = now + 60
                        await self._refresh(identifier, selected, reuse_payload=True)
                        snapshot = self.records.get("snapshots", {}).get(identifier, {})
            finally:
                self.requests.discard(task)
        now = datetime.now(UTC).timestamp()
        index = snapshot.get("detection", {})
        if index.get("until", 0) <= now or not snapshot["start"] <= now < snapshot["end"]:
            return None
        for title in titles:
            matches = {
                station: (start, end) for station, start, end in index["titles"].get(_favorite_key(title), ())
                if start <= now < end
            }
            if matches:
                name_index = self.records.get("name_indexes", {}).get(identifier, 0)
                return [{**_station_display(row, name_index), "start": matches[row["id"]][0], "end": matches[row["id"]][1]}
                        for row in snapshot["channels"] if row["id"] in matches]
        return []

    async def _worker(self):
        while True:
            async with self.lock:
                self.schedule_changed.clear()
                slot = self._refresh_slot()
                key = slot.date().isoformat()
                for identifier, channels in self.records.get("feeds", {}).items():
                    if identifier in self.records.get("hidden_feeds", ()):
                        continue
                    recorded = self.records.get("snapshots", {}).get(identifier, {}).get("slot") or ""
                    if recorded < key:
                        try:
                            await self._refresh(identifier, channels, key)
                        except OSError:
                            _LOGGER.exception("Could not save TV guide feed %s", identifier)
            next_slot = slot + timedelta(days=1)
            try:
                await asyncio.wait_for(self.schedule_changed.wait(),
                                       timeout=max(0, next_slot.timestamp() - datetime.now(UTC).timestamp()))
            except TimeoutError:
                pass

    @staticmethod
    def _visible_feeds(records):
        hidden = set(records.get("hidden_feeds", ()))
        return {key: channels for key, channels in records.get("feeds", {}).items() if key not in hidden}

    def _selected_programmes(self, records):
        snapshots = records.get("snapshots", {})
        for feed, selected in self._visible_feeds(records).items():
            snapshot = snapshots.get(feed, {})
            name_index = records.get("name_indexes", {}).get(feed, 0)
            channels = {channel["id"]: _station_display(channel, name_index) for channel in snapshot.get("channels", [])}
            for channel_id in selected:
                if channel_id in channels:
                    for programme in snapshot.get("programmes", {}).get(channel_id, []):
                        yield programme, feed, channels[channel_id]

    def is_favorite(self, user_id, title, series=False):
        entry = self.favorites.get(user_id, {}).get(_favorite_key(title))
        return isinstance(entry, dict) if series else entry is not None

    def favorite_rules(self, user_id):
        return {key: isinstance(entry, dict) for key, entry in self.favorites.get(user_id, {}).items()}

    @staticmethod
    def _programme_for_user(programme, user_id):
        if user_id is None:
            return programme
        return {**programme, "favorite_key": _favorite_key(_favorite_title(programme))}

    async def set_favorite(self, user_id, title, favorite, series=False):
        key = _favorite_key(title)
        async with self.favorite_lock:
            entries = self.favorites.get(user_id, {})
            if self.is_favorite(user_id, title, series) != favorite:
                entries = dict(entries)
                if favorite:
                    entries[key] = {"title": title} if series else title
                else:
                    entries.pop(key)
                updated = {**self.favorites, user_id: entries}
                if not entries:
                    updated.pop(user_id)
                await self.favorite_store.async_save(updated)
                self.favorites = updated
        return favorite

    def _favorite_broadcasts(self, entries, since):
        for programme, feed, channel in self._selected_programmes(self.records):
            if programme["end"] <= since:
                continue
            key = _favorite_key(_favorite_title(programme))
            keys = [key] if key in entries else []
            prefix, separator, suffix = key.partition(":")
            prefix = prefix.strip()
            if separator and suffix.strip() and isinstance(entries.get(prefix), dict):
                keys.append(prefix)
            if keys:
                yield programme, feed, channel, keys

    def favorite_programmes(self, user_id):
        entries = self.favorites.get(user_id, {})
        if not entries:
            return []
        now = datetime.now(UTC).timestamp()
        zone = ZoneInfo(self.hass.config.time_zone)
        upcoming = {}
        for programme, feed, channel, keys in self._favorite_broadcasts(entries, now):
            for matched in keys:
                previous = upcoming.get(matched)
                if previous is None or programme["start"] < previous["programme"]["start"]:
                    upcoming[matched] = self._programme_hit(programme, feed, channel, zone)
        results = [{"title": self._saved_favorite_title(entry), "next": upcoming.get(key)}
                   for key, entry in entries.items()]
        return sorted(results, key=lambda row: (
            row["next"]["programme"]["start"] if row["next"] else float("inf"), row["title"].casefold()
        ))

    def favorite_timeline(self, user_id, offset=0, as_of=None):
        since = as_of if as_of is not None else int(datetime.now(UTC).timestamp())
        entries = self.favorites.get(user_id, {})
        zone = ZoneInfo(self.hass.config.time_zone)
        end = offset + _SEARCH_PAGE_SIZE
        broadcasts = nsmallest(end + 1, self._favorite_broadcasts(entries, since),
                              key=lambda row: (row[0]["start"], row[1], row[2]["id"], row[0]["title"])) if entries else []
        return {"results": [
            # An exact favorite takes precedence when both it and its series match the same broadcast.
            {"title": self._saved_favorite_title(entries[keys[0]]), "next": self._programme_hit(programme, feed, channel, zone)}
            for programme, feed, channel, keys in broadcasts[offset:end]
        ], "next_offset": end if len(broadcasts) > end else None, "as_of": since}

    @staticmethod
    def _saved_favorite_title(entry):
        return entry["title"] if isinstance(entry, dict) else entry

    @staticmethod
    def _programme_hit(programme, feed, channel, zone):
        return {"programme": programme, "station": {**channel, "feed": feed},
                "day": datetime.fromtimestamp(programme["start"], zone).date().isoformat()}

    def day_range(self):
        zone = ZoneInfo(self.hass.config.time_zone)
        today = datetime.now(zone).date()
        return self._day_range(self.records, today, zone)

    def _day_range(self, records, today, zone):
        first, last = today - timedelta(days=2), today + timedelta(days=7)
        for key, selected in self._visible_feeds(records).items():
            snapshot = records.get("snapshots", {}).get(key, {})
            if selected and snapshot.get("start") is not None and snapshot.get("end") is not None:
                first = min(first, datetime.fromtimestamp(snapshot["start"], zone).date())
                last = max(last, datetime.fromtimestamp(snapshot["end"] - 1, zone).date())
        return first, last

    def search(self, query, include_descriptions, offset=None, include_past=False, as_of=None, before=None,
               user_id=None, live_only=False):
        """Search a single local snapshot without contacting the feed provider."""
        terms = query.casefold().split()
        if as_of is None:
            as_of = int(datetime.now(UTC).timestamp())
        records = self.records
        zone = ZoneInfo(self.hass.config.time_zone)

        def matches():
            for programme, feed, channel in self._selected_programmes(records):
                if live_only and not programme["start"] <= as_of < programme["end"]:
                    continue
                if not live_only and not include_past and programme["end"] <= as_of:
                    continue
                if not terms:
                    yield programme, feed, channel
                    continue
                fields = [programme["title"], programme.get("subtitle", "")]
                if include_descriptions:
                    fields.append(programme.get("description", ""))
                text = " ".join(fields).casefold()
                if all(term in text for term in terms):
                    yield programme, feed, channel

        rows = sorted(matches(), key=lambda item: (item[0]["start"], item[1], item[2]["id"], item[0]["title"]))
        if before is not None:
            end = min(before, len(rows))
            start = max(0, end - _SEARCH_PAGE_SIZE)
        else:
            if offset is None:
                current = next((i for i, (programme, _, _) in enumerate(rows) if programme["end"] > as_of), None)
                offset = max(0, len(rows) - _SEARCH_PAGE_SIZE if current is None else current - _SEARCH_CONTEXT)
            start = min(offset, len(rows))
            end = min(start + _SEARCH_PAGE_SIZE, len(rows))
        return {"results": [
            self._programme_hit(self._programme_for_user(programme, user_id), feed, station, zone)
            for programme, feed, station in rows[start:end]
        ], "offset": start, "next_offset": end if end < len(rows) else None,
            "previous_before": start or None, "as_of": as_of, "favorite_rules": self.favorite_rules(user_id)}

    def _ordered_channels(self, records, snapshots):
        feeds = self._visible_feeds(records)
        channels = {(feed, channel["id"]): channel for feed in feeds
                    for channel in snapshots.get(feed, {}).get("channels", [])}
        for feed, channel_id in self._station_order(feeds, self._saved_station_order(records)):
            channel = channels.get((feed, channel_id))
            if channel is not None:
                yield feed, _station_display(channel, records.get("name_indexes", {}).get(feed, 0))

    def remote_channels(self):
        records = self.records
        return [{**channel, "feed": feed, "source": self._feed_name(records, feed)}
                for feed, channel in self._ordered_channels(records, records.get("snapshots", {}))]

    def programme(self, day, user_id=None):
        zone = ZoneInfo(self.hass.config.time_zone)
        start = int(datetime.combine(day, time.min, zone).timestamp())
        end = int(datetime.combine(day + timedelta(days=1), time.min, zone).timestamp())
        records = self.records
        snapshots = records.get("snapshots", {})
        feeds = self._visible_feeds(records)
        stations = [{**channel, "feed": feed,
                                 "programmes": [self._programme_for_user(row, user_id)
                                                for row in snapshots[feed].get("programmes", {}).get(channel["id"], [])
                                                if row["start"] < end and row["end"] > start]}
                    for feed, channel in self._ordered_channels(records, snapshots)]
        first, last = self._day_range(records, datetime.now(zone).date(), zone)
        return {"stations": stations, "start": start, "end": end,
                "first_day": first.isoformat(), "last_day": last.isoformat(),
                "configured": bool(feeds), "selected": any(feeds.values()), "favorite_rules": self.favorite_rules(user_id)}
