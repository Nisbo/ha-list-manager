"""Resolve regional streaming offers and expand manually configured links."""

import base64
import binascii
from html.parser import HTMLParser
import json
import re
from urllib.parse import parse_qs, quote, urljoin, urlsplit

from aiohttp import ClientTimeout


_FIELDS = ("title", "original_title", "year", "region", "tmdb_id", "imdb_id")
_PLACEHOLDER = re.compile(r"\{([a-z_]+)\}")
_OFFER_PRIORITY = ("flatrate", "free", "ads", "rent", "buy")
_WEB_HOST = "www.themoviedb.org"
_MAX_PAGE = 2 * 1024 * 1024


def url(value, *, app=False):
    """Validate a player URL. This URL is sent to HA, never fetched here."""
    if not value or len(value) > 4096 or any(char.isspace() or char == "\\" for char in value):
        raise ValueError("url")
    parsed = urlsplit(value)
    if (not parsed.hostname or parsed.username is not None or parsed.port == 0
            or (parsed.scheme not in {"https", "http"}
                and (not app or parsed.scheme in {"file", "data", "javascript", "vbscript", "blob", "ftp"}
                     or not re.fullmatch(r"[a-z][a-z0-9+.-]*", parsed.scheme)))):
        raise ValueError("url")
    return value


def template(value):
    """Validate the configured placeholders before saving a template."""
    if not value:
        return ""
    fields = _PLACEHOLDER.findall(value)
    rest = _PLACEHOLDER.sub("example", value)
    if not fields or set(fields) - set(_FIELDS) or "{" in rest or "}" in rest:
        raise ValueError("template")
    if _PLACEHOLDER.search(urlsplit(value).netloc):
        raise ValueError("template")
    url(rest, app=True)
    return value


def expand(value, title, region):
    if not value:
        return None
    values = {
        "title": title.get("title"),
        "original_title": title.get("original_title") or title.get("title"),
        "year": (title.get("date") or "")[:4],
        "region": region,
        "tmdb_id": title["id"],
        "imdb_id": title.get("imdb_id"),
    }

    def replace(match):
        item = values.get(match[1])
        if not item:
            raise ValueError("template")
        return quote(str(item), safe="")

    try:
        return url(_PLACEHOLDER.sub(replace, value), app=True)
    except ValueError:
        return None


def provider_key(name):
    return re.sub(r"[^a-z0-9]", "", name.casefold().replace("+", " plus "))


class _Offers(HTMLParser):
    def __init__(self, region):
        super().__init__()
        self.region = region.lower()
        self.offers = {}

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        try:
            link = urlsplit(dict(attrs).get("href") or "")
            if link.hostname != "click.justwatch.com":
                return
            params = parse_qs(link.query)
            if params.get("uct_country", [""])[0].lower() != self.region:
                return
            encoded = params["cx"][0]
            contexts = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))["data"]
            offer = next(row["data"] for row in contexts if isinstance(row, dict) and isinstance(row.get("schema"), str)
                         and "com.justwatch/clickout_context/" in row["schema"])
            priority = _OFFER_PRIORITY.index(offer["monetizationType"])
            destination = url(params["r"][0])
            affiliate = urlsplit(destination)
            if affiliate.hostname == "disneyplus.bn5x.net":
                destination = url(parse_qs(affiliate.query)["u"][0])
                host = urlsplit(destination).hostname
                if host != "disneyplus.com" and not host.endswith(".disneyplus.com"):
                    return
            name = offer["provider"]
            if not isinstance(name, str) or not name.strip():
                return
            record = {"url": destination, "offer": offer["monetizationType"], "source": "automatic", "provider": name}
            provider_id = str(int(offer["providerId"]))
            name_key = provider_key(name)
        except (ValueError, KeyError, TypeError, IndexError, StopIteration, binascii.Error):
            return
        for key in (provider_id, name_key):
            if key and (key not in self.offers or priority < self.offers[key][0]):
                self.offers[key] = priority, record


def parse_offers(html, region):
    parser = _Offers(region)
    parser.feed(html)
    parser.close()
    return {key: record for key, (_, record) in parser.offers.items()}


async def fetch_offers(session, kind, media_id, region):
    """Read the public, regional TMDB page with a bounded response size."""
    endpoint = f"https://{_WEB_HOST}/{kind}/{media_id}/watch"
    path = re.compile(rf"/{kind}/{media_id}(?:-[^/]+)?/watch/?")
    for _ in range(3):
        async with session.get(endpoint, params={"locale": region}, allow_redirects=False,
                               timeout=ClientTimeout(total=9)) as response:
            if response.status in {301, 302, 303, 307, 308}:
                target = urlsplit(urljoin(endpoint, response.headers.get("Location", "")))
                if target.scheme != "https" or target.netloc != _WEB_HOST or not path.fullmatch(target.path):
                    raise ValueError("redirect")
                endpoint = target._replace(query="", fragment="").geturl()
                continue
            response.raise_for_status()
            data = bytearray()
            async for chunk in response.content.iter_chunked(65536):
                data.extend(chunk)
                if len(data) > _MAX_PAGE:
                    raise ValueError("page_size")
            return parse_offers(data.decode("utf-8", errors="replace"), region)
    raise ValueError("redirect")
