"""Local XMLTV programme guide for the public Open-EPG feeds."""
from __future__ import annotations

import asyncio
from datetime import UTC, date, datetime, time, timedelta
import gzip
from heapq import nsmallest
from ipaddress import ip_address
from io import BytesIO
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


def _latest_slot(now):
    slot = datetime.combine(now.date(), _REFRESH_TIME, _PROVIDER_ZONE)
    return slot if slot <= now else slot - timedelta(days=1)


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


def parse_xmltv(payload, selected, source_url=None):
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
                channels[identifier] = {
                    "id": identifier, "name": _text(element, "display-name", 160) or identifier,
                    "logo": icon_url,
                }
            elif element.tag == "programme":
                identifier = element.get("channel")
                start, stop = _stamp(element.get("start")), _stamp(element.get("stop"))
                if start is not None and stop is not None and stop > start:
                    coverage_start = start if coverage_start is None else min(coverage_start, start)
                    coverage_end = stop if coverage_end is None else max(coverage_end, stop)
                    airing_channels.add(identifier)
                    title = _text(element, "title", 250) if identifier in selected else ""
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
    return {"channels": sorted(channels.values(), key=lambda row: row["name"].casefold()),
            "programmes": programmes, "start": coverage_start, "end": coverage_end}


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


class TvGuide:
    """Own the persisted settings, feed snapshots and daily download task."""

    def __init__(self, hass, entry):
        self.hass = hass
        self.entry = entry
        self.store = Store(hass, 1, f"{DOMAIN}.tv_guide")
        self.favorite_store = Store(hass, 1, f"{DOMAIN}.tv_guide_favorites")
        self.records = {}
        self.favorites = {}
        self.favorite_lock = asyncio.Lock()
        self.lock = asyncio.Lock()
        self.task = None
        self.requests = set()
        self.stopped = False
        self.custom_payload = None

    async def async_start(self):
        self.records = await self.store.async_load() or {}
        self.favorites = await self.favorite_store.async_load() or {}
        self.task = self.entry.async_create_background_task(self.hass, self._worker(), "HA List Manager TV programme")

    async def async_stop(self):
        self.stopped = True
        tasks = set(self.requests)
        if self.task:
            tasks.add(self.task)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.task = None
        self.custom_payload = None

    async def _write(self, **values):
        records = {**self.records, **values}
        await self.store.async_save(records)
        self.records = records

    def playback_settings(self):
        return {"script": "", "players": [], **self.records.get("playback", {})}

    async def save_playback(self, script, players):
        async with self.lock:
            await self._write(playback={"script": script, "players": players})
        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)

    def tune_payload(self, player, feed, station_id, start, title):
        records = self.records
        if station_id not in self._visible_feeds(records).get(feed, ()):
            raise ValueError("Station no longer selected")
        snapshot = records.get("snapshots", {}).get(feed, {})
        station = next((row for row in snapshot.get("channels", ()) if row["id"] == station_id), None)
        programme = next((row for row in snapshot.get("programmes", {}).get(station_id, ())
                          if row["start"] == start and row["title"] == title), None)
        if not station or not programme:
            raise ValueError("Programme no longer available")
        feed_name = records.get("custom_feeds", {}).get(feed, {}).get("name") or next(
            (row["name"] for row in records.get("catalog", _CATALOG_FALLBACK) if row["id"] == feed), feed)
        zone = ZoneInfo(self.hass.config.time_zone)
        now = datetime.now(UTC).timestamp()
        if now < programme["start"]:
            airing_status = "future"
        elif now < programme["end"]:
            airing_status = "live"
        else:
            airing_status = "past"
        return {
            "action": "tune", "player": player,
            "station_id": station_id, "station_name": station["name"], "feed_id": feed, "feed_name": feed_name,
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
        feeds = self.records.get("feeds", {})
        snapshots = self.records.get("snapshots", {})
        custom = self.records.get("custom_feeds", {})
        hidden = self.records.get("hidden_feeds", ())
        return {
            "home_country": getattr(self.hass.config, "country", None),
            "playback": self.playback_settings(),
            "catalog": self.records.get("catalog", _CATALOG_FALLBACK),
            "feeds": [
                {"id": identifier, "selected": selected, "hidden": identifier in hidden,
                 **({"custom": True, "name": custom[identifier]["name"], "country": custom[identifier]["country"]}
                    if identifier in custom else {}),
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

    async def configure(self, feeds, refresh=False, hidden=None):
        if self.stopped:
            return self.settings()
        task = asyncio.current_task()
        self.requests.add(task)
        try:
            async with self.lock:
                existing = self.records.get("feeds", {})
                old_hidden = set(self.records.get("hidden_feeds", ()))
                custom = self.records.get("custom_feeds", {})
                if feeds is not None:
                    valid = {item["id"] for item in self.records.get("catalog", _CATALOG_FALLBACK)} | existing.keys()
                    if any(identifier not in valid for identifier in feeds):
                        raise ValueError("Unknown TV feed")
                    feeds = {identifier: list(dict.fromkeys(channels)) for identifier, channels in feeds.items()}
                    if hidden is not None and not set(hidden) <= feeds.keys():
                        raise ValueError("Unknown hidden TV feed")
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
                    await self._write(feeds=feeds, snapshots=snapshots,
                                      hidden_feeds=sorted((old_hidden if hidden is None else set(hidden)) & feeds.keys()),
                                      custom_feeds={key: value for key, value in custom.items() if key in feeds})
                    if self.custom_payload and self.custom_payload[0] not in feeds:
                        self.custom_payload = None
                current_slot = _latest_slot(datetime.now(_PROVIDER_ZONE)).date().isoformat()
                for identifier, channels in self.records.get("feeds", {}).items():
                    if identifier in self.records.get("hidden_feeds", ()):
                        continue
                    snapshot = self.records.get("snapshots", {}).get(identifier, {})
                    newly_visible = identifier in old_hidden and (
                        snapshot.get("failed") or snapshot.get("slot") != current_slot
                        or set(snapshot.get("selected", ())) != set(channels)
                    )
                    if refresh or (feeds is not None and
                                   (identifier not in existing or set(existing[identifier]) != set(channels) or newly_visible)):
                        await self._refresh(identifier, channels, reuse_payload=not refresh)
                if feeds is not None:
                    self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
        finally:
            self.requests.discard(task)
        return self.settings()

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
                    slot = _latest_slot(datetime.now(_PROVIDER_ZONE)).date().isoformat()
                    try:
                        payload = await self._download(url, _MAX_DOWNLOAD, custom=True)
                        snapshot = await self.hass.async_add_executor_job(parse_xmltv, payload, set(selected), url)
                    except (ClientError, TimeoutError, OSError, EOFError, ElementTree.ParseError, ValueError, zlib.error):
                        raise ValueError("Could not load custom XMLTV feed") from None
                    snapshot.update(checked_at=datetime.now(UTC).isoformat(), failed=False, slot=slot, selected=selected)
                    snapshots = {**snapshots, identifier: snapshot}
                    cached_payload = identifier, slot, payload
                await self._write(feeds={**feeds, identifier: selected}, snapshots=snapshots,
                                  custom_feeds={**custom, identifier: {"name": name, "country": country, "url": url}})
                if cached_payload:
                    self.custom_payload = cached_payload
                self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)
        finally:
            self.requests.discard(task)
        return self.settings()

    async def _refresh(self, identifier, channels, slot=None, *, reuse_payload=False):
        snapshots = self.records.get("snapshots", {})
        old = snapshots.get(identifier, {})
        slot = slot or _latest_slot(datetime.now(_PROVIDER_ZONE)).date().isoformat()
        custom = self.records.get("custom_feeds", {}).get(identifier)
        try:
            if custom:
                url = custom["url"]
                if reuse_payload and self.custom_payload and self.custom_payload[:2] == (identifier, slot):
                    payload = self.custom_payload[2]
                else:
                    payload = await self._download(url, _MAX_DOWNLOAD, custom=True)
                snapshot = await self.hass.async_add_executor_job(parse_xmltv, payload, set(channels), url)
            else:
                payload = await self._download(f"{_FEED_URL}{identifier}.xml.gz", _MAX_DOWNLOAD)
                snapshot = await self.hass.async_add_executor_job(parse_xmltv, payload, set(channels))
            if old.get("end") and snapshot["end"] < old["end"] and snapshot["end"] < datetime.now(UTC).timestamp():
                raise ValueError("Open-EPG guide moved backwards")
        except (ClientError, TimeoutError, OSError, EOFError, ElementTree.ParseError, ValueError, StopIteration, zlib.error) as error:
            _LOGGER.debug("Could not load TV guide feed %s (%s)", identifier, type(error).__name__)
            snapshot = {**old, "failed": True}
        else:
            snapshot.update(checked_at=datetime.now(UTC).isoformat(), failed=False, selected=channels)
            if custom:
                self.custom_payload = identifier, slot, payload
        snapshot["slot"] = slot
        await self._write(snapshots={**snapshots, identifier: snapshot})
        self.hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED)

    async def _worker(self):
        while True:
            now = datetime.now(_PROVIDER_ZONE)
            slot = _latest_slot(now)
            key = slot.date().isoformat()
            async with self.lock:
                for identifier, channels in self.records.get("feeds", {}).items():
                    if identifier in self.records.get("hidden_feeds", ()):
                        continue
                    if self.records.get("snapshots", {}).get(identifier, {}).get("slot") != key:
                        try:
                            await self._refresh(identifier, channels, key)
                        except OSError:
                            _LOGGER.exception("Could not save TV guide feed %s", identifier)
            next_slot = slot + timedelta(days=1)
            await asyncio.sleep(max(0, next_slot.timestamp() - datetime.now(UTC).timestamp()))

    @staticmethod
    def _visible_feeds(records):
        hidden = set(records.get("hidden_feeds", ()))
        return {key: channels for key, channels in records.get("feeds", {}).items() if key not in hidden}

    def _selected_programmes(self, records):
        snapshots = records.get("snapshots", {})
        for feed, selected in self._visible_feeds(records).items():
            snapshot = snapshots.get(feed, {})
            channels = {channel["id"]: channel for channel in snapshot.get("channels", [])}
            for channel_id in selected:
                if channel_id in channels:
                    for programme in snapshot.get("programmes", {}).get(channel_id, []):
                        yield programme, feed, channels[channel_id]

    def is_favorite(self, user_id, title, series=False):
        entry = self.favorites.get(user_id, {}).get(_favorite_key(title))
        return isinstance(entry, dict) if series else entry is not None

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
            if programme["start"] < since:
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

    def search(self, query, include_descriptions, offset=None, include_past=False, as_of=None, before=None):
        """Search a single local snapshot without contacting the feed provider."""
        terms = query.casefold().split()
        if as_of is None:
            as_of = int(datetime.now(UTC).timestamp())
        records = self.records
        zone = ZoneInfo(self.hass.config.time_zone)

        def matches():
            for programme, feed, channel in self._selected_programmes(records):
                if not include_past and programme["end"] <= as_of:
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
            self._programme_hit(programme, feed, station, zone)
            for programme, feed, station in rows[start:end]
        ], "offset": start, "next_offset": end if end < len(rows) else None,
            "previous_before": start or None, "as_of": as_of}

    def programme(self, day):
        zone = ZoneInfo(self.hass.config.time_zone)
        start = int(datetime.combine(day, time.min, zone).timestamp())
        end = int(datetime.combine(day + timedelta(days=1), time.min, zone).timestamp())
        records = self.records
        snapshots = records.get("snapshots", {})
        stations = []
        feeds = self._visible_feeds(records)
        for identifier, selected in feeds.items():
            snapshot = snapshots.get(identifier, {})
            channels = {channel["id"]: channel for channel in snapshot.get("channels", [])}
            for channel_id in selected:
                if channel_id in channels:
                    stations.append({**channels[channel_id], "feed": identifier,
                                     "programmes": [row for row in snapshot.get("programmes", {}).get(channel_id, [])
                                                    if row["start"] < end and row["end"] > start]})
        first, last = self._day_range(records, datetime.now(zone).date(), zone)
        return {"stations": stations, "start": start, "end": end,
                "first_day": first.isoformat(), "last_day": last.isoformat(),
                "configured": bool(feeds), "selected": any(feeds.values())}
