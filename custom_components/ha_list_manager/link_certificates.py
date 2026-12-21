"""Trust explicitly confirmed TLS certificates for individual link origins."""

import asyncio
from contextlib import suppress
from datetime import UTC, datetime
from hashlib import sha256
import ssl


_STORE_KEY = "ha_list_manager.link_certificates"
_UNKNOWN_ISSUER_ERRORS = {2, 18, 19, 20, 21}


def certificate_origin(url):
    """Keep distinct pins for each HTTPS hostname and port."""
    from yarl import URL

    parsed = URL(url)
    if parsed.scheme != "https" or not parsed.raw_host:
        return None
    host = parsed.raw_host
    port = parsed.port
    authority = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    return host, port, authority


async def inspect_certificate(hass, url):
    """Read the leaf from a verified or rejected handshake without sending HTTP."""
    from cryptography import x509

    origin = certificate_origin(url)
    if origin is None:
        return None
    host, port, authority = origin
    try:
        async with asyncio.timeout(3):
            context = await hass.async_add_executor_job(ssl.create_default_context)
            incoming, outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
            connection = context.wrap_bio(incoming, outgoing, server_hostname=host)
            reader, writer = await asyncio.open_connection(host, port)
            try:
                while True:
                    try:
                        connection.do_handshake()
                    except ssl.SSLWantReadError:
                        writer.write(outgoing.read())
                        await writer.drain()
                        data = await reader.read(16384)
                        if not data:
                            return None
                        incoming.write(data)
                    except ssl.SSLCertVerificationError as error:
                        if error.verify_code not in _UNKNOWN_ISSUER_ERRORS:
                            return None
                        break
                    else:
                        break
                chain = connection.get_unverified_chain()
            finally:
                writer.close()
                with suppress(OSError):
                    await writer.wait_closed()
        if not chain:
            return None
        cert = x509.load_der_x509_certificate(chain[0])
        now = datetime.now(UTC)
        if not cert.not_valid_before_utc <= now < cert.not_valid_after_utc:
            return None
        return {
            "authority": authority,
            "fingerprint": sha256(chain[0]).hexdigest(),
            "subject": cert.subject.rfc4514_string(),
            "issuer": cert.issuer.rfc4514_string(),
            "expires_at": cert.not_valid_after_utc.isoformat(),
        }
    except (TimeoutError, OSError, ValueError):
        return None


class LinkCertificateTrust:
    def __init__(self, store):
        self._store = store
        self._records = None
        self._lock = asyncio.Lock()

    async def _load(self):
        if self._records is None:
            self._records = await self._store.async_load() or {}
        return self._records

    async def remembered_certificate(self, authority):
        async with self._lock:
            return (await self._load()).get(authority)

    async def certificates(self):
        async with self._lock:
            records = await self._load()
            return [records[authority] for authority in sorted(records)]

    async def revoke(self, authority, fingerprint):
        async with self._lock:
            records = await self._load()
            certificate = records.get(authority)
            if certificate is None or certificate["fingerprint"] != fingerprint:
                return False
            updated = records.copy()
            del updated[authority]
            await self._store.async_save(updated)
            self._records = updated
            return True

    async def remember(self, certificate, previous):
        async with self._lock:
            records = await self._load()
            authority = certificate["authority"]
            existing = records.get(authority)
            current = existing["fingerprint"] if existing else None
            if current != previous and current != certificate["fingerprint"]:
                return False
            updated = {**records, authority: certificate}
            await self._store.async_save(updated)
            self._records = updated
            return True

    async def review(self, certificate):
        async with self._lock:
            existing = (await self._load()).get(certificate["authority"])
            return {**certificate, "previous": existing["fingerprint"] if existing else None}


def trust_for(hass):
    from homeassistant.helpers.storage import Store

    if _STORE_KEY not in hass.data:
        hass.data[_STORE_KEY] = LinkCertificateTrust(Store(hass, 1, _STORE_KEY))
    return hass.data[_STORE_KEY]
