"""Authenticated card operations and administrator-only management API."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Mapping
from datetime import UTC, date, datetime
from functools import wraps
from typing import Any

from aiohttp import ClientError
import probatio

from homeassistant.auth.permissions.const import POLICY_CONTROL, POLICY_READ
from homeassistant.components import websocket_api
from homeassistant.core import Context, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util

from .localization import (
    async_use_language,
    error_translation_metadata,
    system_language,
    text as localized_text,
)
from .tv_playback import (
    control_requests as tv_control_requests,
    service_request as tv_service_request,
    station_key as tv_station_key,
    station_resolver as tv_station_resolver,
    station_value as tv_station_value,
)
from .const import (
    DATABASE_SCHEMA_VERSION,
    DATA_WEBSOCKET_REGISTERED,
    DOMAIN,
    EVENT_INVENTORY_CHANGED,
    EVENT_ITEMS_CHANGED,
    EVENT_LISTS_CHANGED,
    EVENT_LINK_LISTS_CHANGED,
    EVENT_SCAN_PROCESSED,
    EVENT_SCANNER_TARGET_CHANGED,
    EVENT_TV_GUIDE_CHANGED,
    LIST_TYPES,
    SCANNER_ACTIONS,
    SCANNER_ROUTING,
)
from .database import (
    CategoryNotFoundError,
    ChipNotFoundError,
    DuplicateEANError,
    DuplicateCategoryError,
    DuplicateChipError,
    DishNotFoundError,
    DishesDisabledError,
    DuplicateDishError,
    DuplicateInventoryProductError,
    DuplicateInventoryGroupError,
    DuplicateListNameError,
    DuplicateNotificationProfileNameError,
    DuplicateLabelError,
    InventoryEntryNotFoundError,
    InventoryGroupNotFoundError,
    InventoryListRequiredError,
    InvalidInventoryGroupMembersError,
    LabelNotFoundError,
    ListItemNotFoundError,
    ListNotFoundError,
    NotificationProfileNotFoundError,
    ProductNotFoundError,
    ProductChipRenameRequired,
    DuplicateScannerAddressError,
    ScannerNotFoundError,
    ScopeChangeConfirmationRequired,
)
from .open_facts import OpenFactsLookupError, async_lookup_open_facts
from .product_sources import product_source_settings, public_source_settings
from .external_lists import ExternalListError
from .entity_history_import import async_import_entity_history
from .runtime import HaListManagerRuntime
from .frontend_assets import assets_for
from .panel import LINK_SIDEBAR_OPTION, async_register_panel, link_sidebar_settings, update_link_sidebar
from .scanner import normalize_scanner_address
from . import links, shopping_debug, watchlist
from .tmdb import Tmdb
from . import watchlist_streaming
from .watchlist_cache import availability_key, streaming_region, valid_region, watchlist_cache
from .watchlist_subscriptions import watchlist_subscriptions
from .localization import current_language
from .const import EVENT_WATCHLIST_CHANGED
from .tandoor import TandoorClient, TandoorError, normalize_tandoor_url

_LOGGER = logging.getLogger(__name__)

NOTIFICATION_PROVIDERS = {"notify_entity", "notify_service", "ntfy", "persistent"}
NOTIFICATION_FORMATS = {"plain", "markdown", "html"}


def localized_command(schema):
    """Accept a UI language without changing command IDs or permissions."""
    def decorate(handler):
        @websocket_api.async_response
        @wraps(handler)
        async def localized_handler(hass, connection, msg):
            request = {key: value for key, value in msg.items() if key != "language"}
            async with async_use_language(hass, msg.get("language") or system_language()):
                return await handler(hass, connection, request)
        return websocket_api.websocket_command({**schema, probatio.Optional("language"): str})(localized_handler)
    return decorate


def _runtime(hass: HomeAssistant) -> HaListManagerRuntime:
    return hass.data[DOMAIN]


def _entity_history_display_options(hass, entity_id, use_ha_precision) -> dict[str, Any]:
    """Read current HA presentation metadata without altering stored samples."""
    registry_entry = er.async_get(hass).async_get(entity_id)
    entry_options = getattr(registry_entry, "options", None)
    options = entry_options.get("sensor") if isinstance(entry_options, Mapping) else None
    precision = None
    if isinstance(options, Mapping):
        precision = options.get("display_precision")
        if precision is None:
            precision = options.get("suggested_display_precision")
        if type(precision) is not int or precision < 0:
            precision = None
    return {
        "use_ha_precision": use_ha_precision,
        "display_precision": precision,
    }


def _send_error(connection, msg_id, code, message):
    """Keep API error codes while supplying HA's standard translation fields."""
    metadata = error_translation_metadata(message)
    if isinstance(message, HomeAssistantError) and getattr(message, "translation_key", None):
        metadata = {
            "translation_domain": message.translation_domain,
            "translation_key": message.translation_key,
            "translation_placeholders": message.translation_placeholders,
        }
    connection.send_error(msg_id, code, str(message), **metadata)


def _require_list_context(connection, msg: dict[str, Any]) -> bool:
    """Expose effective list choices without opening unscoped administration."""
    if connection.user.is_admin or str(msg.get("list_id") or "").strip():
        return True
    _send_error(connection, msg["id"], "unauthorized", localized_text("errors.unauthorized"))
    return False


def _clean_text(value: Any, *, maximum: int, required: bool) -> str | None:
    if value is None:
        if required:
            raise ValueError(localized_text("errors.value_required"))
        return None
    cleaned = str(value).strip()
    if required and not cleaned:
        raise ValueError(localized_text("errors.value_required"))
    if len(cleaned) > maximum:
        raise ValueError(localized_text("errors.text_too_long", maximum=maximum))
    return cleaned or None


def _send_input_error(
    connection: websocket_api.ActiveConnection, msg: dict[str, Any], error: Exception
) -> None:
    _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, error)


def _fire_lists_changed(hass: HomeAssistant, list_id: str | None = None) -> None:
    """Notify entity platforms and open administration panels about list changes."""
    hass.bus.async_fire(EVENT_LISTS_CHANGED, {"list_id": list_id})


def _fire_items_changed(hass: HomeAssistant, list_id: str) -> None:
    """Notify the matching To-do entity after an item mutation."""
    hass.bus.async_fire(EVENT_ITEMS_CHANGED, {"list_id": list_id})


async def _alexa_result(hass, connection, msg, operation, **kwargs) -> None:
    """Keep the fixed Alexa intake administrative, including its diagnostics."""
    try:
        manager = _runtime(hass).alexa
        result = await getattr(manager, operation)(**kwargs)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except HomeAssistantError as error:
        _send_error(connection, msg["id"], "alexa_error", error)
        return
    except Exception:
        _send_error(connection, msg["id"], "alexa_error", localized_text("alexa.processing_failed"))
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/alexa/get"})
async def websocket_alexa_get(hass, connection, msg) -> None:
    """Return settings, eligible sources and the durable intake status."""
    await _alexa_result(hass, connection, msg, "async_get")


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/alexa/set", probatio.Required("settings"): dict})
async def websocket_alexa_set(hass, connection, msg) -> None:
    """Configure one source and one fixed local shopping target."""
    await _alexa_result(hass, connection, msg, "async_set", values=msg["settings"])


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/alexa/aliases/set",
    probatio.Required("aliases"): list,
    probatio.Required("expected_aliases"): list,
})
async def websocket_alexa_aliases_set(hass, connection, msg) -> None:
    """Persist alias CRUD without overwriting settings from other editors."""
    await _alexa_result(hass, connection, msg, "async_set_aliases",
                       aliases=msg["aliases"], expected_aliases=msg["expected_aliases"])


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/alexa/outbox/resolve",
    probatio.Required("job_id"): str,
    probatio.Required("action"): probatio.In({"bind", "cancel"}),
    probatio.Optional("uid"): str,
})
async def websocket_alexa_outbox_resolve(hass, connection, msg) -> None:
    """Resolve a create acknowledgement without retrying the cloud create."""
    await _alexa_result(hass, connection, msg, "async_resolve_outbox",
                       job_id=msg["job_id"], action=msg["action"], uid=msg.get("uid"))


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/alexa/preview"})
async def websocket_alexa_preview(hass, connection, msg) -> None:
    """Preview existing open entries without importing or cleaning anything."""
    await _alexa_result(hass, connection, msg, "async_preview")


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/alexa/process", probatio.Optional("include_existing", default=False): bool})
async def websocket_alexa_process(hass, connection, msg) -> None:
    """Retry intake, or explicitly include the entries excluded at activation."""
    await _alexa_result(hass, connection, msg, "async_process", include_existing=msg.get("include_existing", False))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/alexa/test",
    probatio.Required("settings"): dict,
    probatio.Required("text"): str,
})
async def websocket_alexa_test(hass, connection, msg) -> None:
    """Test an unsaved recognition draft without changing lists or settings."""
    await _alexa_result(hass, connection, msg, "async_test", settings=msg["settings"], input_text=msg["text"])


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/alexa/rules",
    probatio.Required("language_code"): str,
    probatio.Required("kind"): probatio.In({"numbers", "units"}),
    probatio.Optional("query", default=""): str,
    probatio.Optional("offset", default=0): int,
    probatio.Optional("limit", default=50): int,
})
async def websocket_alexa_rules(hass, connection, msg) -> None:
    """Return one bounded page of shipped recognition rules for a language."""
    await _alexa_result(hass, connection, msg, "async_rules", language_code=msg["language_code"],
                       kind=msg["kind"], query=msg["query"], offset=msg["offset"], limit=msg["limit"])


def _hidden_link_sidebar_lists(entry) -> set[str]:
    return set(entry.options.get(LINK_SIDEBAR_OPTION, {}).get("hidden_list_ids", ()))


async def _link_sidebar_start_available(runtime, list_id: str | None) -> bool:
    if not list_id:
        return False
    available = await runtime.database.async_link_operation(links.library, None)
    return list_id not in _hidden_link_sidebar_lists(runtime.config_entry) and any(
        record["id"] == list_id for record in available["lists"]
    )


def _set_link_sidebar_visibility(hass, list_id: str, visible: bool) -> None:
    entry = _runtime(hass).config_entry
    hidden = _hidden_link_sidebar_lists(entry)
    if visible == (list_id not in hidden):
        return
    if visible:
        hidden.discard(list_id)
    else:
        hidden.add(list_id)
    settings = {**entry.options.get(LINK_SIDEBAR_OPTION, {}), "hidden_list_ids": sorted(hidden)}
    hass.config_entries.async_update_entry(entry, options={**entry.options, LINK_SIDEBAR_OPTION: settings})


async def _link_result(hass, connection, msg, operation, *args):
    try:
        result = await _runtime(hass).database.async_link_operation(operation, *args)
    except links.LinkNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("links.not_found"))
        return
    except links.DuplicateLinkError as error:
        _send_error(connection, msg["id"], "duplicate_link", links.duplicate_message(str(error), error.count))
        return
    except PermissionError:
        _send_error(connection, msg["id"], websocket_api.ERR_UNAUTHORIZED, localized_text("errors.unauthorized"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    if operation is links.library:
        if msg.get("sidebar"):
            hidden = _hidden_link_sidebar_lists(_runtime(hass).config_entry)
            result["lists"] = [record for record in result["lists"] if record["id"] not in hidden]
        batch = _runtime(hass).link_check_batch
        if connection.user.is_admin and batch and batch["list_id"] == msg.get("list_id"):
            result["check_batch"] = _link_check_batch_snapshot(batch)
    elif operation is not links.preview_duplicate:
        hass.bus.async_fire(EVENT_LINK_LISTS_CHANGED, {"list_id": msg["list_id"]})
        hass.bus.async_fire(EVENT_ITEMS_CHANGED, {"list_id": msg["list_id"]})
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/library",
    probatio.Optional("list_id"): str,
    probatio.Optional("sidebar"): bool,
})
async def websocket_link_library(hass, connection, msg):
    await _link_result(hass, connection, msg, links.library, msg.get("list_id"))


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/links/sidebar/get"})
async def websocket_link_sidebar_get(hass, connection, msg):
    runtime = _runtime(hass)
    settings = link_sidebar_settings(runtime.config_entry.options)
    if settings["start_mode"] == "list" and not await _link_sidebar_start_available(runtime, settings["start_list_id"]):
        settings.update(start_mode="overview", start_list_id=None)
    connection.send_result(msg["id"], settings)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/sidebar/save",
    probatio.Required("settings"): {
        probatio.Required("enabled"): bool,
        probatio.Required("start_mode"): probatio.In({"overview", "list"}),
        probatio.Optional("start_list_id", default=None): probatio.Any(str, None),
        probatio.Required("layout"): probatio.In({"list", "tiles", "auto"}),
        probatio.Required("show_notes"): bool,
        probatio.Required("show_link_address"): bool,
    },
})
async def websocket_link_sidebar_save(hass, connection, msg):
    runtime = _runtime(hass)
    settings = msg["settings"]
    if (settings["enabled"] and settings["start_mode"] == "list"
            and not await _link_sidebar_start_available(runtime, settings["start_list_id"])):
        _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("links.sidebar_choose_start"))
        return
    try:
        update_link_sidebar(hass, settings)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    entry = runtime.config_entry
    stored_settings = {**entry.options.get(LINK_SIDEBAR_OPTION, {}), **settings}
    hass.config_entries.async_update_entry(entry, options={**entry.options, LINK_SIDEBAR_OPTION: stored_settings})
    connection.send_result(msg["id"], settings)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/duplicate_preview",
    probatio.Required("list_id"): str,
    probatio.Optional("entry_id"): str,
    probatio.Required("url"): str,
})
async def websocket_link_duplicate_preview(hass, connection, msg):
    await _link_result(hass, connection, msg, links.preview_duplicate, msg["list_id"],
                       msg.get("entry_id"), msg["url"], connection.user.is_admin)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/save_entry",
    probatio.Required("list_id"): str,
    probatio.Optional("entry_id"): str,
    probatio.Required("entry"): {
        probatio.Required("url"): str,
        **{probatio.Optional(key, default=""): str for key in ("title", "note", "icon", "color")},
        probatio.Optional("label_ids", default=list): [str],
        probatio.Optional("category_id", default=None): probatio.Any(str, None),
        probatio.Optional("category"): str,
        probatio.Optional("check_mode"): probatio.In({"default", "yes", "no"}),
        probatio.Optional("search_suggestions"): str,
        probatio.Optional("show_entity_value"): bool,
    },
    probatio.Optional("allow_duplicate", default=False): bool,
})
async def websocket_link_save_entry(hass, connection, msg):
    await _link_result(hass, connection, msg, links.save_entry, msg["list_id"],
                       msg.get("entry_id"), msg["entry"], msg["allow_duplicate"], connection.user.is_admin)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/change_entry",
    probatio.Required("list_id"): str,
    probatio.Required("entry_id"): str,
    probatio.Required("operation"): probatio.In({"pin", "unpin", "up", "down", "delete"}),
})
async def websocket_link_change_entry(hass, connection, msg):
    await _link_result(hass, connection, msg, links.change_entry, msg["list_id"],
                       msg["entry_id"], msg["operation"], connection.user.is_admin)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/page_title",
    probatio.Required("url"): str,
})
async def websocket_link_page_title(hass, connection, msg):
    from .link_certificates import trust_for

    try:
        title = await links.async_page_title(hass, msg["url"].strip(), trust=trust_for(hass))
    except links.LinkCertificateError:
        connection.send_result(msg["id"], {"title": "", "certificate_error": True})
    else:
        connection.send_result(msg["id"], {"title": title})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/certificate",
    probatio.Required("url"): str,
})
async def websocket_link_certificate(hass, connection, msg):
    certificate = await links.async_review_certificate(hass, msg["url"].strip())
    connection.send_result(msg["id"], {"certificate": certificate})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/trust_certificate",
    probatio.Required("url"): str,
    probatio.Required("fingerprint"): str,
    probatio.Required("previous"): probatio.Any(str, None),
})
async def websocket_link_trust_certificate(hass, connection, msg):
    from .link_certificates import trust_for

    certificate = await links.async_review_certificate(hass, msg["url"].strip())
    trusted = bool(certificate and certificate["fingerprint"] == msg["fingerprint"] and
                   await trust_for(hass).remember(certificate, msg["previous"]))
    connection.send_result(msg["id"], {"trusted": trusted})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/certificates",
    probatio.Optional("url"): str,
})
async def websocket_link_certificates(hass, connection, msg):
    from .link_certificates import certificate_origin, trust_for

    trust = trust_for(hass)
    if "url" not in msg:
        connection.send_result(msg["id"], {"certificates": await trust.certificates()})
        return
    try:
        url = msg["url"].strip()
        links.url_parts(url)
        origin = certificate_origin(url)
    except ValueError:
        origin = None
    certificate = await trust.remembered_certificate(origin[2]) if origin is not None else None
    connection.send_result(msg["id"], {"certificate": certificate})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/revoke_certificate",
    probatio.Required("authority"): str,
    probatio.Required("fingerprint"): str,
    probatio.Required("confirm"): bool,
})
async def websocket_link_revoke_certificate(hass, connection, msg):
    from .link_certificates import trust_for

    trust = trust_for(hass)
    removed = msg["confirm"] and await trust.revoke(msg["authority"], msg["fingerprint"])
    connection.send_result(msg["id"], {"removed": removed, "certificates": await trust.certificates()})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/check",
    probatio.Required("list_id"): str,
    probatio.Optional("entry_id"): str,
    probatio.Optional("url"): str,
    probatio.Optional("check_mode"): probatio.In({"default", "yes", "no"}),
})
async def websocket_link_check(hass, connection, msg):
    from .link_certificates import trust_for

    database = _runtime(hass).database
    list_id, entry_id = msg["list_id"], msg.get("entry_id")
    try:
        url = await database.async_link_operation(
            links.check_target, list_id, entry_id, msg.get("url"), msg.get("check_mode")
        )
        result = await links.async_check_url(hass, url, trust=trust_for(hass))
        if entry_id and await database.async_link_operation(
            links.save_check_result, list_id, entry_id, url, result
        ):
            hass.bus.async_fire(EVENT_ITEMS_CHANGED, {"list_id": list_id})
    except links.LinkNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("links.not_found"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], result)


def _link_check_batch_snapshot(state):
    return {**state, "pending_ids": list(state["pending_ids"])}


async def _run_link_check_batch(hass, database, state, entries):
    from .link_certificates import trust_for

    remaining = iter(entries)
    list_id = state["list_id"]

    def publish_progress(entry=None):
        progress = {key: value for key, value in state.items() if key != "pending_ids"}
        data = {"list_id": list_id, "check_batch": progress}
        if entry is not None:
            data["check_entry"] = entry
        hass.bus.async_fire(EVENT_LINK_LISTS_CHANGED, data)

    async def worker():
        for entry_id, expected_url in remaining:
            update = {"id": entry_id, "url": expected_url}
            try:
                url = await database.async_link_operation(links.check_target, list_id, entry_id, None, None)
            except (links.LinkNotFoundError, ValueError):
                url = None
            if url == expected_url:
                result = await links.async_check_url(hass, url, wait=True, trust=trust_for(hass))
                if await database.async_link_operation(links.save_check_result, list_id, entry_id, url, result):
                    state["checked"] += 1
                    state["reachable"] += int(result["ok"])
                    update["result"] = result
            state["pending_ids"].discard(entry_id)
            state["done"] += 1
            publish_progress(update)

    try:
        async with asyncio.TaskGroup() as group:
            for _ in range(min(2, len(entries))):
                group.create_task(worker())
    except Exception:
        state["failed"] = True
        _LOGGER.exception("Link availability batch stopped")
    finally:
        state["running"] = False
        state["pending_ids"].clear()
        publish_progress()
        _fire_items_changed(hass, list_id)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/links/check_batch",
    probatio.Required("list_id"): str,
    probatio.Required("confirm"): bool,
})
async def websocket_link_check_batch(hass, connection, msg):
    runtime = _runtime(hass)
    list_id = msg["list_id"]
    try:
        if not msg["confirm"]:
            raise ValueError(localized_text("links.check_batch_confirmation_required"))
        entries = await runtime.database.async_link_operation(links.check_batch_entries, list_id)
        if runtime.link_check_batch and runtime.link_check_batch["running"]:
            raise ValueError(localized_text("links.check_batch_busy"))
        if not entries:
            raise ValueError(localized_text("links.check_batch_empty"))
    except links.LinkNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("links.not_found"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    run_id = runtime.link_check_batch["run_id"] + 1 if runtime.link_check_batch else 1
    state = {"list_id": list_id, "run_id": run_id, "running": True, "failed": False,
             "done": 0, "checked": 0, "reachable": 0, "total": len(entries),
             "pending_ids": {entry_id for entry_id, _ in entries}}
    runtime.link_check_batch = state
    runtime.config_entry.async_create_background_task(
        hass, _run_link_check_batch(hass, runtime.database, state, entries), "HA List Manager link checks"
    )
    snapshot = _link_check_batch_snapshot(state)
    hass.bus.async_fire(EVENT_LINK_LISTS_CHANGED, {"list_id": list_id, "check_batch": snapshot})
    connection.send_result(msg["id"], snapshot)


@callback
def async_register_websocket_commands(hass: HomeAssistant) -> None:
    """Register commands once for the current Home Assistant process."""
    if hass.data.get(DATA_WEBSOCKET_REGISTERED):
        return
    hass.data[DATA_WEBSOCKET_REGISTERED] = True

    websocket_api.async_register_command(hass, websocket_alexa_get)
    websocket_api.async_register_command(hass, websocket_alexa_set)
    websocket_api.async_register_command(hass, websocket_alexa_aliases_set)
    websocket_api.async_register_command(hass, websocket_alexa_outbox_resolve)
    websocket_api.async_register_command(hass, websocket_alexa_preview)
    websocket_api.async_register_command(hass, websocket_alexa_process)
    websocket_api.async_register_command(hass, websocket_alexa_test)
    websocket_api.async_register_command(hass, websocket_alexa_rules)

    websocket_api.async_register_command(hass, websocket_subscribe)
    websocket_api.async_register_command(hass, websocket_get_list_script_settings)
    websocket_api.async_register_command(hass, websocket_set_list_script_settings)
    websocket_api.async_register_command(hass, websocket_info)
    websocket_api.async_register_command(hass, websocket_frontend_info)
    websocket_api.async_register_command(hass, websocket_frontend_renew)
    websocket_api.async_register_command(hass, websocket_list_favorites)
    websocket_api.async_register_command(hass, websocket_set_favorite)
    websocket_api.async_register_command(hass, websocket_link_library)
    websocket_api.async_register_command(hass, websocket_link_sidebar_get)
    websocket_api.async_register_command(hass, websocket_link_sidebar_save)
    websocket_api.async_register_command(hass, websocket_link_duplicate_preview)
    websocket_api.async_register_command(hass, websocket_link_save_entry)
    websocket_api.async_register_command(hass, websocket_link_change_entry)
    websocket_api.async_register_command(hass, websocket_link_page_title)
    websocket_api.async_register_command(hass, websocket_link_certificate)
    websocket_api.async_register_command(hass, websocket_link_trust_certificate)
    websocket_api.async_register_command(hass, websocket_link_certificates)
    websocket_api.async_register_command(hass, websocket_link_revoke_certificate)
    websocket_api.async_register_command(hass, websocket_link_check)
    websocket_api.async_register_command(hass, websocket_link_check_batch)
    websocket_api.async_register_command(hass, websocket_list_lists)
    websocket_api.async_register_command(hass, websocket_create_list)
    websocket_api.async_register_command(hass, websocket_update_list)
    websocket_api.async_register_command(hass, websocket_list_scope_impact)
    websocket_api.async_register_command(hass, websocket_delete_list)
    websocket_api.async_register_command(hass, websocket_sync_external_list)
    websocket_api.async_register_command(hass, websocket_list_items)
    websocket_api.async_register_command(hass, websocket_shopping_debug_manage)
    websocket_api.async_register_command(hass, websocket_shopping_debug_record)
    websocket_api.async_register_command(hass, websocket_create_item)
    websocket_api.async_register_command(hass, websocket_item_action_chip)
    websocket_api.async_register_command(hass, websocket_item_action_rule)
    websocket_api.async_register_command(hass, websocket_item_action_send)
    websocket_api.async_register_command(hass, websocket_update_item)
    websocket_api.async_register_command(hass, websocket_set_item_completed)
    websocket_api.async_register_command(hass, websocket_check_item)
    websocket_api.async_register_command(hass, websocket_todo_qr_preview)
    websocket_api.async_register_command(hass, websocket_todo_qr_apply)
    websocket_api.async_register_command(hass, websocket_reorder_items)
    websocket_api.async_register_command(hass, websocket_delete_item)
    websocket_api.async_register_command(hass, websocket_list_products)
    websocket_api.async_register_command(hass, websocket_lookup_product)
    websocket_api.async_register_command(hass, websocket_create_product)
    websocket_api.async_register_command(hass, websocket_update_product)
    websocket_api.async_register_command(hass, websocket_list_category_products)
    websocket_api.async_register_command(hass, websocket_set_product_list_category)
    websocket_api.async_register_command(hass, websocket_delete_product)
    websocket_api.async_register_command(hass, websocket_get_settings)
    websocket_api.async_register_command(hass, websocket_update_settings)
    websocket_api.async_register_command(hass, websocket_test_tandoor)
    websocket_api.async_register_command(hass, websocket_test_product_source)
    websocket_api.async_register_command(hass, websocket_product_source_key)
    websocket_api.async_register_command(hass, websocket_list_tandoor_categories)
    websocket_api.async_register_command(hass, websocket_search_tandoor_recipes)
    websocket_api.async_register_command(hass, websocket_get_tandoor_recipe)
    for handler in (websocket_watchlist_state, websocket_watchlist_catalog, websocket_watchlist_search,
                    websocket_watchlist_title, websocket_watchlist_season,
                    websocket_watchlist_cast, websocket_watchlist_preview, websocket_watchlist_filmography,
                    websocket_watchlist_regions, websocket_watchlist_availability, websocket_watchlist_appearances,
                    websocket_watchlist_subscriptions_get, websocket_watchlist_subscriptions_save,
                    websocket_watchlist_progress, websocket_watchlist_resume_filter, websocket_watchlist_label,
                    websocket_watchlist_label_settings, websocket_watchlist_favorite,
                    websocket_watchlist_progress_mode, websocket_watchlist_continue,
                    websocket_watchlist_management, websocket_watchlist_management_save,
                    websocket_watchlist_sync, websocket_watchlist_play,
                    websocket_watchlist_orders, websocket_watchlist_order_save,
                    websocket_watchlist_streaming_catalog, websocket_watchlist_streaming_search,
                    websocket_watchlist_streaming_overrides, websocket_watchlist_streaming_save,
                    websocket_watchlist_streaming_resolve, websocket_watchlist_streaming_keyboard):
        websocket_api.async_register_command(hass, handler)
    for handler in (websocket_tv_guide_settings, websocket_tv_guide_save, websocket_tv_guide_custom, websocket_tv_guide_remove_feed, websocket_tv_guide_refresh,
                    websocket_tv_guide_display_names,
                    websocket_tv_guide_programme, websocket_tv_guide_destinations, websocket_tv_guide_detect,
                    websocket_tv_guide_search, websocket_tv_guide_playback_save,
                    websocket_tv_guide_playback_change, websocket_tv_guide_action_change, websocket_tv_guide_app_sources,
                    websocket_tv_guide_app_logos, websocket_tv_guide_app_logo_change,
                    websocket_tv_guide_playback_test, websocket_tv_guide_tune, websocket_tv_guide_startup,
                    websocket_tv_remote_catalog, websocket_tv_remote_tune, websocket_tv_remote_play_url,
                    websocket_tv_remote_control,
                    websocket_tv_guide_favorites, websocket_tv_guide_favorite_timeline, websocket_tv_guide_favorite):
        websocket_api.async_register_command(hass, handler)
    websocket_api.async_register_command(hass, websocket_tandoor_library_info)
    websocket_api.async_register_command(hass, websocket_tandoor_library_browse)
    websocket_api.async_register_command(hass, websocket_tandoor_library_recipe)
    websocket_api.async_register_command(hass, websocket_list_categories)
    websocket_api.async_register_command(hass, websocket_list_category_rules)
    websocket_api.async_register_command(hass, websocket_set_category_rules)
    websocket_api.async_register_command(hass, websocket_update_category_rule)
    websocket_api.async_register_command(hass, websocket_resolve_category_rule)
    websocket_api.async_register_command(hass, websocket_resolve_chip_categories)
    websocket_api.async_register_command(hass, websocket_create_category)
    websocket_api.async_register_command(hass, websocket_update_category)
    websocket_api.async_register_command(hass, websocket_delete_category)
    websocket_api.async_register_command(hass, websocket_get_category_order)
    websocket_api.async_register_command(hass, websocket_set_category_order)
    websocket_api.async_register_command(hass, websocket_reset_category_order)
    websocket_api.async_register_command(hass, websocket_list_labels)
    websocket_api.async_register_command(hass, websocket_create_label)
    websocket_api.async_register_command(hass, websocket_update_label)
    websocket_api.async_register_command(hass, websocket_delete_label)
    websocket_api.async_register_command(hass, websocket_list_chips)
    websocket_api.async_register_command(hass, websocket_create_chip)
    websocket_api.async_register_command(hass, websocket_update_chip)
    websocket_api.async_register_command(hass, websocket_delete_chip)
    websocket_api.async_register_command(hass, websocket_list_dishes)
    websocket_api.async_register_command(hass, websocket_create_dish)
    websocket_api.async_register_command(hass, websocket_update_dish)
    websocket_api.async_register_command(hass, websocket_delete_dish)
    websocket_api.async_register_command(hass, websocket_add_dish_to_list)
    websocket_api.async_register_command(hass, websocket_list_label_filters)
    websocket_api.async_register_command(hass, websocket_save_label_filter)
    websocket_api.async_register_command(hass, websocket_delete_label_filter)
    websocket_api.async_register_command(hass, websocket_list_important_chips)
    websocket_api.async_register_command(hass, websocket_set_important_chip)
    websocket_api.async_register_command(hass, websocket_set_hidden_chip)
    websocket_api.async_register_command(hass, websocket_list_inventory_lists)
    websocket_api.async_register_command(hass, websocket_list_inventory)
    websocket_api.async_register_command(hass, websocket_inventory_options)
    websocket_api.async_register_command(hass, websocket_inventory_lookup_product)
    websocket_api.async_register_command(hass, websocket_add_inventory_product)
    websocket_api.async_register_command(hass, websocket_create_inventory_entry)
    websocket_api.async_register_command(hass, websocket_update_inventory_entry)
    websocket_api.async_register_command(hass, websocket_adjust_inventory_entry)
    websocket_api.async_register_command(hass, websocket_undo_inventory_booking)
    websocket_api.async_register_command(hass, websocket_get_inventory_restock_settings)
    websocket_api.async_register_command(hass, websocket_set_inventory_restock_settings)
    websocket_api.async_register_command(hass, websocket_preview_inventory_restock)
    websocket_api.async_register_command(hass, websocket_apply_inventory_restock)
    websocket_api.async_register_command(hass, websocket_reset_inventory_restock_latch)
    websocket_api.async_register_command(hass, websocket_confirm_zero_stock_restock)
    websocket_api.async_register_command(hass, websocket_set_inventory_hidden)
    websocket_api.async_register_command(hass, websocket_delete_inventory_entry)
    websocket_api.async_register_command(hass, websocket_list_inventory_groups)
    websocket_api.async_register_command(hass, websocket_create_inventory_group)
    websocket_api.async_register_command(hass, websocket_update_inventory_group)
    websocket_api.async_register_command(hass, websocket_delete_inventory_group)
    websocket_api.async_register_command(hass, websocket_camera_scan)
    websocket_api.async_register_command(hass, websocket_product_camera_scan)
    websocket_api.async_register_command(hass, websocket_product_scanner_target)
    websocket_api.async_register_command(hass, websocket_list_scanners)
    websocket_api.async_register_command(hass, websocket_script_qr_list)
    websocket_api.async_register_command(hass, websocket_script_qr_create)
    websocket_api.async_register_command(hass, websocket_script_qr_delete)
    websocket_api.async_register_command(hass, websocket_create_scanner)
    websocket_api.async_register_command(hass, websocket_update_scanner)
    websocket_api.async_register_command(hass, websocket_delete_scanner)
    websocket_api.async_register_command(hass, websocket_get_scanner_target)
    websocket_api.async_register_command(hass, websocket_set_scanner_target)
    websocket_api.async_register_command(hass, websocket_clear_scanner_target)
    websocket_api.async_register_command(hass, websocket_simulate_scan)
    websocket_api.async_register_command(hass, websocket_pending_scans)
    websocket_api.async_register_command(hass, websocket_pending_scans_for_list)
    websocket_api.async_register_command(hass, websocket_hold_pending_scan)
    websocket_api.async_register_command(hass, websocket_view_pending_scan)
    websocket_api.async_register_command(hass, websocket_edit_pending_scan)
    websocket_api.async_register_command(hass, websocket_release_pending_scan)
    websocket_api.async_register_command(hass, websocket_discard_pending_scan)
    websocket_api.async_register_command(hass, websocket_resolve_pending_scan)
    websocket_api.async_register_command(hass, websocket_dismiss_pending_scan)
    websocket_api.async_register_command(hass, websocket_scan_history)
    websocket_api.async_register_command(hass, websocket_list_notification_profiles)
    websocket_api.async_register_command(hass, websocket_create_notification_profile)
    websocket_api.async_register_command(hass, websocket_update_notification_profile)
    websocket_api.async_register_command(hass, websocket_delete_notification_profile)
    websocket_api.async_register_command(hass, websocket_list_notification_assignments)
    websocket_api.async_register_command(hass, websocket_set_notification_assignments)
    websocket_api.async_register_command(hass, websocket_test_notification_profile)
    websocket_api.async_register_command(hass, websocket_send_list_notification)
    websocket_api.async_register_command(hass, websocket_list_tracked_entities)
    websocket_api.async_register_command(hass, websocket_set_entity_tracking)
    websocket_api.async_register_command(hass, websocket_delete_entity_history)
    websocket_api.async_register_command(hass, websocket_hide_unavailable_entity_states)
    websocket_api.async_register_command(hass, websocket_get_entity_history)
    websocket_api.async_register_command(hass, websocket_save_entity_sample)
    websocket_api.async_register_command(hass, websocket_delete_entity_sample)
    websocket_api.async_register_command(hass, websocket_import_entity_history)
    websocket_api.async_register_command(hass, websocket_legacy_import_analyze)
    websocket_api.async_register_command(hass, websocket_legacy_import_preview)
    websocket_api.async_register_command(hass, websocket_legacy_import_apply)


def _legacy_import_manager(hass):
    from .legacy_import_manager import LegacyImportManager
    runtime = _runtime(hass)
    if runtime.legacy_import is None:
        runtime.legacy_import = LegacyImportManager(hass, runtime)
    return runtime.legacy_import


async def _legacy_import_response(connection, msg, operation):
    from .data_backup import BackupError
    from .legacy_import import LegacyImportError
    try:
        result = await operation
    except LegacyImportError as error:
        values = error.values
        field_key = {
            "entry": "import.field_entry", "uid": "import.field_uid",
            "summary": "import.field_summary", "name": "import.field_name",
            "description": "import.field_description", "category": "import.field_category",
            "quantity": "import.field_quantity", "recurrence_interval": "import.field_interval",
            "status": "import.field_status", "due": "import.field_due",
        }.get(values.get("field"))
        if field_key:
            values = {**values, "field": localized_text(field_key)}
        _send_error(connection, msg["id"], error.code,
                    localized_text(error.translation_key, **values))
    except DuplicateListNameError:
        _send_error(connection, msg["id"], "target_exists", localized_text("import.target_exists"))
    except BackupError:
        _send_error(connection, msg["id"], "backup_failed", localized_text("import.backup_failed"))
    except Exception:
        # Parser/service exceptions may contain old YAML or credentials.
        _send_error(connection, msg["id"], "import_failed", localized_text("import.import_failed"))
    else:
        connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/legacy_import/analyze",
    probatio.Required("yaml"): str,
    probatio.Optional("files"): dict,
})
async def websocket_legacy_import_analyze(hass, connection, msg):
    """Retain only supported, sanitized legacy configuration fields."""
    await _legacy_import_response(connection, msg, _legacy_import_manager(hass).analyze(
        connection.user.id, msg["yaml"], msg.get("files"),
    ))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/legacy_import/preview",
    probatio.Required("draft_id"): str,
    probatio.Required("sources"): [dict],
    probatio.Optional("include_items", default=True): bool,
})
async def websocket_legacy_import_preview(hass, connection, msg):
    """Read selected To-do sources without modifying any data."""
    await _legacy_import_response(connection, msg, _legacy_import_manager(hass).preview(
        connection.user.id, msg["draft_id"], msg["sources"], msg.get("include_items", True),
    ))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/legacy_import/apply",
    probatio.Required("plan_id"): str,
    probatio.Required("confirm"): bool,
})
async def websocket_legacy_import_apply(hass, connection, msg):
    """Commit one confirmed preview, even if its browser disconnects."""
    if msg["confirm"] is not True:
        _send_error(connection, msg["id"], "confirmation_required", localized_text("import.confirmation_required"))
        return
    task = hass.async_create_task(
        _legacy_import_manager(hass).apply(connection.user.id, msg["plan_id"]),
        "HA List Manager legacy import",
    )
    await _legacy_import_response(connection, msg, asyncio.shield(task))


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/subscribe",
    probatio.Required("event_type"): probatio.In({
        EVENT_ITEMS_CHANGED,
        EVENT_LISTS_CHANGED,
        EVENT_LINK_LISTS_CHANGED,
        EVENT_INVENTORY_CHANGED,
        EVENT_WATCHLIST_CHANGED,
        EVENT_TV_GUIDE_CHANGED,
        EVENT_SCANNER_TARGET_CHANGED,
        EVENT_SCAN_PROCESSED,
    }),
})
async def websocket_subscribe(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Subscribe cards to their own updates without exposing the HA event bus."""
    @callback
    def forward_event(event) -> None:
        data = event.as_dict().get("data", {})
        if data.get("check_batch") and not connection.user.is_admin:
            return
        if (data.get("label_filters") or data.get("watchlist_private") or data.get("tv_guide_favorites")) and data.get("user_id") != connection.user.id:
            return
        connection.send_message(websocket_api.event_message(msg["id"], event.as_dict()))

    connection.subscriptions[msg["id"]] = hass.bus.async_listen(
        msg["event_type"], forward_event
    )
    connection.send_result(msg["id"])


@websocket_api.require_admin
@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/entity_history/list"}
)
async def websocket_list_tracked_entities(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return every configured independent history source."""
    records = await _runtime(hass).database.async_list_tracked_entities()
    connection.send_result(
        msg["id"], {"entities": [
            {**record.as_dict(), **_entity_history_display_options(hass, record.entity_id, record.use_ha_precision)}
            for record in records
        ]}
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/entity_history/set",
        probatio.Required("entity_id"): str,
        probatio.Optional("enabled"): bool,
        probatio.Optional("ignore_unavailable"): bool,
        probatio.Optional("use_ha_precision"): bool,
    }
)
async def websocket_set_entity_tracking(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Enable or pause storage for one entity without deleting its archive."""
    entity_id = msg["entity_id"].strip().lower()
    if not entity_id or "." not in entity_id:
        _send_error(connection,
            msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("errors.entity_id_invalid")
        )
        return
    runtime = _runtime(hass)
    if runtime.entity_history is None:
        _send_error(connection,
            msg["id"], websocket_api.ERR_UNKNOWN_ERROR, localized_text("errors.history_unavailable")
        )
        return
    options = {key: msg[key] for key in ("ignore_unavailable", "use_ha_precision") if key in msg}
    try:
        await runtime.entity_history.async_set_tracking(entity_id, msg.get("enabled"), **options)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    records = await runtime.database.async_list_tracked_entities()
    record = next(item for item in records if item.entity_id == entity_id)
    connection.send_result(msg["id"], {"entity": {
        **record.as_dict(), **_entity_history_display_options(hass, entity_id, record.use_ha_precision),
    }})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/entity_history/hide_unavailable",
        probatio.Required("entity_id"): str,
    }
)
async def websocket_hide_unavailable_entity_states(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Hide unavailable originals without deleting their import identities."""
    entity_id = msg["entity_id"].strip().lower()
    database = _runtime(hass).database
    try:
        hidden = await database.async_hide_unavailable_entity_states(entity_id)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    records = await database.async_list_tracked_entities()
    record = next(item for item in records if item.entity_id == entity_id)
    connection.send_result(msg["id"], {"hidden": hidden, "entity": record.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/entity_history/delete",
        probatio.Required("entity_id"): str,
    }
)
async def websocket_delete_entity_history(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete one explicitly selected archive."""
    entity_id = msg["entity_id"].strip().lower()
    runtime = _runtime(hass)
    await runtime.database.async_delete_entity_history(entity_id)
    if runtime.entity_history:
        await runtime.entity_history.async_refresh()
    connection.send_result(msg["id"], {"deleted": True})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/entity_history/get",
        probatio.Required("entity_id"): str,
        probatio.Optional("start_time"): str,
        probatio.Optional("end_time"): str,
        probatio.Optional("limit", default=10000): int,
        probatio.Optional("latest", default=False): bool,
        probatio.Optional("attribute"): str,
        probatio.Optional("min_value"): probatio.Any(int, float),
        probatio.Optional("max_value"): probatio.Any(int, float),
        probatio.Optional("before_id"): int,
        probatio.Optional("include_hidden", default=False): bool,
    }
)
async def websocket_get_entity_history(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return stored snapshots if the user may read the source entity."""
    entity_id = msg["entity_id"].strip().lower()
    if msg.get("include_hidden") and not connection.user.is_admin:
        _send_error(connection, msg["id"], "unauthorized", localized_text("errors.unauthorized"))
        return
    if not connection.user.permissions.check_entity(entity_id, POLICY_READ):
        _send_error(connection,
            msg["id"], "unauthorized", localized_text("errors.unauthorized")
        )
        return
    limit = max(1, min(int(msg["limit"]), 20000))
    min_value = float(msg["min_value"]) if "min_value" in msg else None
    max_value = float(msg["max_value"]) if "max_value" in msg else None
    if min_value is not None and max_value is not None and min_value > max_value:
        _send_error(connection,
            msg["id"], websocket_api.ERR_INVALID_FORMAT,
            localized_text("errors.numeric_range_invalid"),
        )
        return
    database = _runtime(hass).database
    records, truncated, query_limited = await database.async_query_entity_history(
        entity_id,
        msg.get("start_time"),
        msg.get("end_time"),
        limit,
        msg["latest"],
        msg.get("attribute"),
        min_value,
        max_value,
        msg.get("before_id"),
        msg.get("include_hidden", False),
    )
    options = await database.async_get_entity_history_options(entity_id)
    connection.send_result(
        msg["id"],
        {
            "entity_id": entity_id,
            "states": [record.as_dict() for record in records],
            "truncated": truncated,
            "query_limited": query_limited,
            **_entity_history_display_options(hass, entity_id, options.get("use_ha_precision") is True),
        },
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/entity_history/sample/save",
        probatio.Required("entity_id"): str,
        probatio.Required("state"): str,
        probatio.Required("attributes"): dict,
        probatio.Required("timestamp"): str,
        probatio.Optional("record_id"): int,
        probatio.Optional("hidden"): bool,
    }
)
async def websocket_save_entity_sample(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Allow administrators to add or correct archived measurements only."""
    try:
        record_id = await _runtime(hass).database.async_save_entity_sample(
            msg["entity_id"].strip().lower(), msg["state"], msg["attributes"],
            msg["timestamp"], msg.get("record_id"),
            msg.get("hidden"),
        )
    except (TypeError, ValueError) as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"record_id": record_id})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/entity_history/sample/delete",
        probatio.Required("entity_id"): str,
        probatio.Required("record_id"): int,
    }
)
async def websocket_delete_entity_sample(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete a manual measurement; original sources must be hidden instead."""
    try:
        await _runtime(hass).database.async_delete_entity_sample(
            msg["entity_id"].strip().lower(), msg["record_id"]
        )
    except (TypeError, ValueError) as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"deleted": True})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/entity_history/import",
        probatio.Required("entity_id"): str,
        probatio.Optional("start_time"): str,
        probatio.Optional("end_time"): str,
        probatio.Optional("include_recorder", default=True): bool,
        probatio.Optional("include_long_term_statistics", default=False): bool,
    }
)
async def websocket_import_entity_history(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Backfill one independent archive from Home Assistant Recorder data."""
    entity_id = msg["entity_id"].strip().lower()
    if not entity_id or "." not in entity_id:
        _send_error(connection,
            msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("errors.entity_id_invalid")
        )
        return
    if not msg["include_recorder"] and not msg["include_long_term_statistics"]:
        _send_error(connection,
            msg["id"], websocket_api.ERR_INVALID_FORMAT,
            localized_text("errors.history_source_required"),
        )
        return

    def parse_time(value: str | None, fallback: datetime | None) -> datetime | None:
        if not value:
            return fallback
        parsed = dt_util.parse_datetime(value)
        if parsed is None:
            raise ValueError(localized_text("errors.datetime_invalid"))
        return dt_util.as_utc(parsed)

    try:
        start_time = parse_time(msg.get("start_time"), datetime(1970, 1, 1, tzinfo=UTC))
        end_time = parse_time(msg.get("end_time"), None)
        assert start_time is not None
        if end_time is not None and end_time <= start_time:
            raise ValueError(localized_text("errors.time_range_invalid"))
        result = await async_import_entity_history(
            hass,
            _runtime(hass).database,
            entity_id=entity_id,
            start_time=start_time,
            end_time=end_time,
            include_recorder=msg["include_recorder"],
            include_long_term_statistics=msg["include_long_term_statistics"],
        )
    except (HomeAssistantError, RuntimeError, ValueError) as error:
        _send_error(connection,
            msg["id"], websocket_api.ERR_UNKNOWN_ERROR, error
        )
        return
    records = await _runtime(hass).database.async_list_tracked_entities()
    record = next((item for item in records if item.entity_id == entity_id), None)
    connection.send_result(
        msg["id"], {**result, "entity": record.as_dict() if record else None}
    )


@localized_command({probatio.Required("type"): f"{DOMAIN}/frontend/info"})
async def websocket_frontend_info(hass, connection, msg):
    """Allow every card user to detect an updated frontend without admin data."""
    connection.send_result(msg["id"], assets_for(hass).info())


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/frontend/renew"})
async def websocket_frontend_renew(hass, connection, msg):
    """Renew only frontend URLs; never clear user data or browser storage."""
    await async_register_panel(hass, renew=True)
    connection.send_result(msg["id"], assets_for(hass).info())


@websocket_api.require_admin
@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/info"}
)
async def websocket_info(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return basic backend status."""
    runtime = _runtime(hass)
    lists = await runtime.database.async_list_lists()
    products = await runtime.database.async_list_products()
    categories = await runtime.database.async_list_categories()
    labels = await runtime.database.async_list_labels()
    chips = await runtime.database.async_list_chips()
    dishes = await runtime.database.async_list_dishes()
    statistics = await runtime.database.async_overview_statistics()
    connection.send_result(
        msg["id"],
        {
            "database_ready": True,
            "database_file": runtime.database.path.name,
            "schema_version": await runtime.database.async_schema_version(),
            "supported_schema_version": DATABASE_SCHEMA_VERSION,
            "list_count": len(lists),
            "product_count": len(products),
            "category_count": len(categories),
            "label_count": len(labels),
            "chip_count": len(chips),
            "dish_count": len(dishes),
            "statistics": statistics,
        },
    )


@websocket_api.require_admin
@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/favorites/list"}
)
async def websocket_list_favorites(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return navigation favorites for the authenticated Home Assistant user."""
    favorites = await _runtime(hass).database.async_list_user_favorites(
        connection.user.id
    )
    connection.send_result(msg["id"], {"favorites": favorites})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/favorites/set",
        probatio.Required("section"): str,
        probatio.Optional("tab"): probatio.Any(str, None),
        probatio.Optional("target_id"): probatio.Any(str, None),
        probatio.Required("enabled"): bool,
    }
)
async def websocket_set_favorite(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Add or remove one navigation favorite for the authenticated user."""
    allowed_sections = {
        "lists", "products", "categories", "labels", "chips", "dishes", "inventory",
        "entity_history", "history", "notifications", "alexa", "watchlist", "tv_guide", "settings", "backup", "statistics",
    }
    section = msg["section"].strip()
    if section not in allowed_sections:
        _send_error(connection,
            msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("errors.favorite_section_invalid")
        )
        return
    try:
        tab = _clean_text(msg.get("tab"), maximum=50, required=False)
        target_id = _clean_text(
            msg.get("target_id"), maximum=100, required=False
        )
        favorites = await _runtime(hass).database.async_set_user_favorite(
            connection.user.id, section, tab, target_id, msg["enabled"]
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"favorites": favorites})


@websocket_api.require_admin
@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/notifications/profiles/list"}
)
async def websocket_list_notification_profiles(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return all reusable notification destinations."""
    records = await _runtime(hass).database.async_list_notification_profiles()
    connection.send_result(
        msg["id"], {"profiles": [record.as_dict() for record in records]}
    )


def _notification_profile_values(hass: HomeAssistant, msg: dict[str, Any]) -> dict[str, Any]:
    values = {
        "name": _clean_text(msg["name"], maximum=100, required=True),
        "provider": msg["provider"],
        "target": _clean_text(msg["target"], maximum=255, required=True),
        "title": _clean_text(msg.get("title"), maximum=200, required=False),
        "click_url": _clean_text(msg.get("click_url"), maximum=1000, required=False),
        "message_format": msg["message_format"],
        "enabled": msg.get("enabled", True),
    }
    if values["provider"] == "notify_entity" and values["message_format"] != "plain":
        entity = er.async_get(hass).async_get(values["target"])
        if entity is None or entity.platform != "telegram_bot":
            raise ValueError(localized_text("backend.notify_plain_text_only"))
    return values


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/notifications/profiles/create",
    probatio.Required("name"): str,
    probatio.Required("provider"): probatio.In(NOTIFICATION_PROVIDERS),
    probatio.Required("target"): str,
    probatio.Optional("title"): probatio.Any(str, None),
    probatio.Optional("click_url"): probatio.Any(str, None),
    probatio.Required("message_format"): probatio.In(NOTIFICATION_FORMATS),
    probatio.Optional("enabled", default=True): bool,
})
async def websocket_create_notification_profile(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a reusable notification destination."""
    try:
        record = await _runtime(hass).database.async_create_notification_profile(
            **_notification_profile_values(hass, msg)
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateNotificationProfileNameError:
        _send_error(connection, msg["id"], "already_exists", localized_text("backend.name_already_used"))
        return
    connection.send_result(msg["id"], {"profile": record.as_dict()})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/notifications/profiles/update",
    probatio.Required("profile_id"): str,
    probatio.Required("name"): str,
    probatio.Required("provider"): probatio.In(NOTIFICATION_PROVIDERS),
    probatio.Required("target"): str,
    probatio.Optional("title"): probatio.Any(str, None),
    probatio.Optional("click_url"): probatio.Any(str, None),
    probatio.Required("message_format"): probatio.In(NOTIFICATION_FORMATS),
    probatio.Optional("enabled", default=True): bool,
})
async def websocket_update_notification_profile(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a reusable notification destination."""
    try:
        record = await _runtime(hass).database.async_update_notification_profile(
            msg["profile_id"], **_notification_profile_values(hass, msg)
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateNotificationProfileNameError:
        _send_error(connection, msg["id"], "already_exists", localized_text("backend.name_already_used"))
        return
    except NotificationProfileNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.delivery_target_missing"))
        return
    connection.send_result(msg["id"], {"profile": record.as_dict()})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/notifications/profiles/delete",
    probatio.Required("profile_id"): str,
})
async def websocket_delete_notification_profile(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete one notification destination."""
    try:
        await _runtime(hass).database.async_delete_notification_profile(msg["profile_id"])
    except NotificationProfileNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.delivery_target_missing"))
        return
    connection.send_result(msg["id"])


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/notifications/assignments/list",
    probatio.Optional("list_id"): str,
})
async def websocket_list_notification_assignments(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the configured list-to-destination assignments."""
    if not _require_list_context(connection, msg):
        return
    try:
        records = await _runtime(hass).database.async_list_notification_assignments(
            msg.get("list_id")
        )
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    assignments = [record.as_dict() for record in records]
    if not connection.user.is_admin:
        # Cards only need the assigned destination's display name and availability.
        assignments = [
            {
                "list_id": record["list_id"],
                "profile_id": record["profile_id"],
                "manual_enabled": record["manual_enabled"],
                "profile": {key: record["profile"][key] for key in ("id", "name", "enabled")},
            }
            for record in assignments
        ]
    connection.send_result(msg["id"], {"assignments": assignments})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/notifications/assignments/set",
    probatio.Required("list_id"): str,
    probatio.Optional("profile_ids"): [str],
    probatio.Optional("assignments"): [{
        probatio.Required("profile_id"): str,
        probatio.Optional("manual_enabled", default=True): bool,
        probatio.Optional("automatic_mode", default="off"): probatio.In(
            {"off", "changes", "full", "changes_and_full"}
        ),
        probatio.Optional("delay_seconds", default=15): int,
        probatio.Optional("notify_on_add", default=True): bool,
        probatio.Optional("notify_on_increase", default=True): bool,
        probatio.Optional("notify_on_decrease", default=True): bool,
        probatio.Optional("notify_on_edit", default=True): bool,
        probatio.Optional("notify_on_complete", default=False): bool,
        probatio.Optional("notify_on_reopen", default=False): bool,
        probatio.Optional("notify_on_delete", default=True): bool,
    }],
})
async def websocket_set_notification_assignments(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Replace the notification destinations assigned to one list."""
    try:
        assignments = msg.get("assignments")
        if assignments is None:
            assignments = msg.get("profile_ids", [])
        records = await _runtime(hass).database.async_set_notification_assignments(
            msg["list_id"], assignments
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except (ListNotFoundError, NotificationProfileNotFoundError) as error:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, error)
        return
    connection.send_result(
        msg["id"], {"assignments": [record.as_dict() for record in records]}
    )


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/notifications/test",
    probatio.Required("profile_id"): str,
})
async def websocket_test_notification_profile(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Send one test message through a configured destination."""
    runtime = _runtime(hass)
    profiles = await runtime.database.async_list_notification_profiles()
    profile = next((item for item in profiles if item.id == msg["profile_id"]), None)
    if profile is None:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.delivery_target_missing"))
        return
    try:
        await runtime.notifications.async_test(profile)
    except HomeAssistantError as error:
        _send_error(connection, msg["id"], "send_failed", error)
        return
    connection.send_result(msg["id"], {"sent": True})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/notifications/send_list",
    probatio.Required("list_id"): str,
    probatio.Optional("profile_ids"): [str],
})
async def websocket_send_list_notification(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Send a list manually to its assigned destinations."""
    runtime = _runtime(hass)
    try:
        sent = await runtime.notifications.async_send_list(
            msg["list_id"], msg.get("profile_ids")
        )
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    except HomeAssistantError as error:
        _send_error(connection, msg["id"], "send_failed", error)
        return
    connection.send_result(msg["id"], {"sent_profile_ids": sent})


@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/lists/list"}
)
async def websocket_list_lists(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return all backend lists."""
    database = _runtime(hass).database
    records = await database.async_list_lists()
    statuses = await database.async_list_external_sync_statuses()
    hidden = _hidden_link_sidebar_lists(_runtime(hass).config_entry)
    result = []
    for record in records:
        data = record.as_dict()
        if record.list_type == "links":
            data["link_sidebar_visible"] = record.id not in hidden
        if record.provider == "bring":
            data["sync_status"] = statuses.get(record.id, {
                "status": "never",
                "last_attempt_at": None,
                "last_success_at": None,
                "last_change_at": None,
                "last_error": None,
            })
        result.append(data)
    connection.send_result(msg["id"], {"lists": result})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/lists/create",
        probatio.Required("name"): str,
        probatio.Optional("capitalize_first_letter", default=False): bool,
        probatio.Required("list_type"): probatio.In((*LIST_TYPES, "bring")),
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("external_entity_id"): probatio.Any(str, None),
        probatio.Optional("label_conflict_policy", default="specific"): probatio.In(
            {"specific", "separate", "global"}
        ),
        probatio.Optional("use_global_categories", default=True): bool,
        probatio.Optional("use_type_categories", default=True): bool,
        probatio.Optional("use_global_labels", default=True): bool,
        probatio.Optional("use_type_labels", default=True): bool,
        probatio.Optional("use_list_labels", default=True): bool,
        probatio.Optional("use_global_chips", default=True): bool,
        probatio.Optional("use_type_chips", default=True): bool,
        probatio.Optional("link_check_enabled", default=True): bool,
        probatio.Optional("link_check_disabled", default=False): bool,
        probatio.Optional("link_sidebar_visible", default=True): bool,
        probatio.Optional("use_dishes", default=False): bool,
        probatio.Optional("use_tandoor", default=False): bool,
        probatio.Optional("tandoor_skip_small_units", default=False): bool,
        probatio.Optional("tandoor_include_ingredients", default=True): bool,
        probatio.Optional("tandoor_excluded_units", default=""): str,
        probatio.Optional("tandoor_result_limit", default=100): probatio.In({10, 25, 50, 100}),
        probatio.Optional("auto_delete_completed"): bool,
        probatio.Optional("auto_delete_delay_minutes"): probatio.All(int, probatio.Range(min=0,max=525600)),
        probatio.Optional("auto_delete_confirm"): bool,
    }
)
async def websocket_create_list(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a backend list."""
    try:
        name = _clean_text(msg["name"], maximum=100, required=True)
        icon = _clean_text(msg.get("icon"), maximum=100, required=False)
        requested_type = msg["list_type"]
        provider = "bring" if requested_type == "bring" else "local"
        list_type = "shopping" if provider == "bring" else requested_type
        external_entity_id = _clean_text(
            msg.get("external_entity_id"), maximum=255, required=provider == "bring"
        )
        if provider == "bring":
            _runtime(hass).external_lists.validate_bring_entity(external_entity_id)
        tandoor_excluded_units = _clean_text(
            msg.get("tandoor_excluded_units"), maximum=500, required=False
        ) or ""
        record = await _runtime(hass).database.async_create_list(
            auto_delete_completed=msg.get("auto_delete_completed", False),
            auto_delete_delay_minutes=msg.get("auto_delete_delay_minutes", 0),
            auto_delete_confirm=msg.get("auto_delete_confirm", False),
            name=name,
            list_type=list_type,
            icon=icon,
            provider=provider,
            capitalize_first_letter=msg["capitalize_first_letter"],
            external_entity_id=external_entity_id,
            label_conflict_policy=msg["label_conflict_policy"],
            use_global_categories=msg["use_global_categories"],
            use_type_categories=msg["use_type_categories"],
            use_global_labels=msg["use_global_labels"],
            use_type_labels=msg["use_type_labels"],
            use_list_labels=msg["use_list_labels"],
            use_global_chips=msg["use_global_chips"],
            use_type_chips=msg["use_type_chips"],
            link_check_enabled=msg["link_check_enabled"],
            link_check_disabled=msg["link_check_disabled"],
            use_dishes=msg["use_dishes"],
            use_tandoor=msg["use_tandoor"],
            tandoor_skip_small_units=msg["tandoor_skip_small_units"],
            tandoor_include_ingredients=msg["tandoor_include_ingredients"],
            tandoor_excluded_units=tandoor_excluded_units,
            tandoor_result_limit=msg["tandoor_result_limit"],
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateListNameError:
        _send_error(connection,
            msg["id"], "already_exists", localized_text("errors.list_name_exists")
        )
        return

    data = record.as_dict()
    if record.list_type == "links":
        visible = msg["link_sidebar_visible"]
        if not visible:
            _set_link_sidebar_visibility(hass, record.id, visible)
        data["link_sidebar_visible"] = visible
    _fire_lists_changed(hass, record.id)
    connection.send_result(msg["id"], {"list": data})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/lists/update",
        probatio.Required("list_id"): str,
        probatio.Optional("name"): str,
        probatio.Optional("capitalize_first_letter"): bool,
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("enabled"): bool,
        probatio.Optional("external_entity_id"): probatio.Any(str, None),
        probatio.Optional("label_conflict_policy"): probatio.In(
            {"specific", "separate", "global"}
        ),
        probatio.Optional("use_global_categories"): bool,
        probatio.Optional("use_type_categories"): bool,
        probatio.Optional("use_global_labels"): bool,
        probatio.Optional("use_type_labels"): bool,
        probatio.Optional("use_list_labels"): bool,
        probatio.Optional("use_global_chips"): bool,
        probatio.Optional("use_type_chips"): bool,
        probatio.Optional("link_check_enabled"): bool,
        probatio.Optional("link_check_disabled"): bool,
        probatio.Optional("link_sidebar_visible"): bool,
        probatio.Optional("use_dishes"): bool,
        probatio.Optional("use_tandoor"): bool,
        probatio.Optional("tandoor_skip_small_units"): bool,
        probatio.Optional("tandoor_include_ingredients"): bool,
        probatio.Optional("tandoor_excluded_units"): str,
        probatio.Optional("tandoor_result_limit"): probatio.In({10, 25, 50, 100}),
        probatio.Optional("confirm_scope_changes", default=False): bool,
        probatio.Optional("auto_delete_completed"): bool,
        probatio.Optional("auto_delete_delay_minutes"): probatio.All(int, probatio.Range(min=0,max=525600)),
        probatio.Optional("auto_delete_confirm"): bool,
    }
)
async def websocket_update_list(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a backend list."""
    try:
        name = (
            _clean_text(msg["name"], maximum=100, required=True)
            if "name" in msg
            else None
        )
        icon = _clean_text(msg.get("icon"), maximum=100, required=False)
        tandoor_excluded_units = (
            _clean_text(msg.get("tandoor_excluded_units"), maximum=500, required=False) or ""
            if "tandoor_excluded_units" in msg else None
        )
        updates: dict[str, Any] = {
            "auto_delete_completed": msg.get("auto_delete_completed"),
            "auto_delete_delay_minutes": msg.get("auto_delete_delay_minutes"),
            "auto_delete_confirm": msg.get("auto_delete_confirm"),
            "name": name,
            "icon": icon,
            "enabled": msg.get("enabled"),
            "capitalize_first_letter": msg.get("capitalize_first_letter"),
            "label_conflict_policy": msg.get("label_conflict_policy"),
            "use_global_categories": msg.get("use_global_categories"),
            "use_type_categories": msg.get("use_type_categories"),
            "use_global_labels": msg.get("use_global_labels"),
            "use_type_labels": msg.get("use_type_labels"),
            "use_list_labels": msg.get("use_list_labels"),
            "use_global_chips": msg.get("use_global_chips"),
            "use_type_chips": msg.get("use_type_chips"),
            "link_check_enabled": msg.get("link_check_enabled"),
            "link_check_disabled": msg.get("link_check_disabled"),
            "use_dishes": msg.get("use_dishes"),
            "use_tandoor": msg.get("use_tandoor"),
            "tandoor_skip_small_units": msg.get("tandoor_skip_small_units"),
            "tandoor_include_ingredients": msg.get("tandoor_include_ingredients"),
            "tandoor_excluded_units": tandoor_excluded_units,
            "tandoor_result_limit": msg.get("tandoor_result_limit"),
            "confirm_scope_changes": msg["confirm_scope_changes"],
        }
        if "external_entity_id" in msg:
            external_entity_id = _clean_text(
                msg.get("external_entity_id"), maximum=255, required=True
            )
            _runtime(hass).external_lists.validate_bring_entity(external_entity_id)
            updates["external_entity_id"] = external_entity_id
        record = await _runtime(hass).database.async_update_list(
            msg["list_id"],
            **updates,
        )
    except ScopeChangeConfirmationRequired as error:
        _send_error(connection,
            msg["id"], "scope_change_confirmation_required",
            error,
        )
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateListNameError:
        _send_error(connection,
            msg["id"], "already_exists", localized_text("errors.list_name_exists")
        )
        return
    except ListNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found")
        )
        return

    data = record.as_dict()
    if record.list_type == "links":
        if "link_sidebar_visible" in msg:
            _set_link_sidebar_visibility(hass, record.id, msg["link_sidebar_visible"])
        data["link_sidebar_visible"] = record.id not in _hidden_link_sidebar_lists(_runtime(hass).config_entry)
    _fire_lists_changed(hass, record.id)
    connection.send_result(msg["id"], {"list": data})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/lists/scope-impact",
        probatio.Required("list_id"): str,
        probatio.Required("use_global_categories"): bool,
        probatio.Required("use_type_categories"): bool,
        probatio.Required("use_global_labels"): bool,
        probatio.Required("use_type_labels"): bool,
        probatio.Required("use_global_chips"): bool,
        probatio.Required("use_type_chips"): bool,
    }
)
async def websocket_list_scope_impact(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Preview concrete assignments changed by list scope switches."""
    try:
        impact = await _runtime(hass).database.async_preview_list_scope_changes(
            msg["list_id"],
            use_global_categories=msg["use_global_categories"],
            use_type_categories=msg["use_type_categories"],
            use_global_labels=msg["use_global_labels"],
            use_type_labels=msg["use_type_labels"],
            use_global_chips=msg["use_global_chips"],
            use_type_chips=msg["use_type_chips"],
        )
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    connection.send_result(msg["id"], {"impact": impact})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/lists/delete",
        probatio.Required("list_id"): str,
    }
)
async def websocket_delete_list(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete a backend list."""
    try:
        await _runtime(hass).database.async_delete_list(msg["list_id"])
    except ListNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found")
        )
        return
    _set_link_sidebar_visibility(hass, msg["list_id"], True)
    _fire_lists_changed(hass, msg["list_id"])
    connection.send_result(msg["id"])


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/lists/sync",
        probatio.Required("list_id"): str,
    }
)
async def websocket_sync_external_list(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Synchronize one external list immediately and return diagnostics."""
    runtime = _runtime(hass)
    try:
        records = await runtime.external_lists.async_sync(msg["list_id"])
        statuses = await runtime.database.async_list_external_sync_statuses()
    except ListNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found")
        )
        return
    except ExternalListError as error:
        _send_error(connection, msg["id"], "external_list_error", error)
        return
    connection.send_result(msg["id"], {
        "items": [item.as_dict() for item in records],
        "sync_status": statuses.get(msg["list_id"]),
    })


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/items/list",
        probatio.Required("list_id"): str,
        probatio.Optional("debug", default=False): bool,
    }
)
async def websocket_list_items(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the entries belonging to one backend list."""
    try:
        list_record = await _runtime(hass).database.async_get_list(msg["list_id"])
        debug_session = None
        if msg.get("debug") and list_record.list_type == "shopping":
            debug_session = await _runtime(hass).database.async_shopping_debug_token(list_record.id)
        if list_record.provider == "bring":
            records = await _runtime(hass).external_lists.async_sync(msg["list_id"])
        else:
            records = await _runtime(hass).database.async_list_items(msg["list_id"])
    except ListNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found")
        )
        return
    except ExternalListError as error:
        _send_error(connection, msg["id"], "external_list_error", error)
        return
    category_names = await _runtime(hass).database.async_get_item_category_names(msg["list_id"])
    result: dict[str, Any] = {"items": [
        {**item.as_dict(), "category_name": category_names.get(item.category_id)}
        for item in records
    ]}
    if list_record.provider == "bring":
        statuses = await _runtime(hass).database.async_list_external_sync_statuses()
        result["sync_status"] = statuses.get(list_record.id)
    if msg.get("debug") and list_record.list_type == "shopping":
        result["debug_session"] = debug_session
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/shopping_debug/record",
    probatio.Required("list_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("token"): probatio.All(str, probatio.Length(min=32, max=32)),
    probatio.Required("entry"): dict,
})
async def websocket_shopping_debug_record(hass, connection, msg):
    """Accept an opt-in measurement, with ownership taken from the connection."""
    try:
        recorded = await _runtime(hass).database.async_shopping_debug_record(
            msg["list_id"], connection.user.id, msg["token"], msg["entry"],
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"recorded": recorded})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/shopping_debug/manage",
    probatio.Required("list_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("action"): probatio.In(("history", "start", "stop", "delete", "clear", "export")),
    probatio.Optional("entry_id"): probatio.All(str, probatio.Length(min=32, max=32)),
    probatio.Optional("entry_ids"): probatio.All(
        [probatio.All(str, probatio.Length(min=32, max=32))], probatio.Length(min=1, max=250),
    ),
    probatio.Optional("offset", default=0): probatio.All(int, probatio.Range(min=0, max=1_000_000)),
    probatio.Optional("anonymize", default=True): bool,
    probatio.Optional("include_statistics", default=False): bool,
})
async def websocket_shopping_debug_manage(hass, connection, msg):
    """Control the shared session and inspect only the requested list."""
    db = _runtime(hass).database
    action = msg["action"]
    try:
        result = await db.async_shopping_debug_manage(
            msg["list_id"], action, msg.get("entry_id"), msg.get("offset", 0), msg.get("entry_ids"),
        )
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    names = {}
    if action != "export" or not msg.get("anonymize", True):
        for user_id in {entry["user_id"] for entry in result["entries"]}:
            user = await hass.auth.async_get_user(user_id)
            if user:
                names[user_id] = user.name
    if action == "export":
        include_statistics = msg.get("include_statistics", False)
        export = {"measurements": shopping_debug.anonymous_entries(result["entries"], names, include_statistics)}
        if include_statistics:
            statistics = await db.async_overview_statistics()
            keys = ("products_total", "categories_saved", "categories_dynamic", "labels_total", "items_shopping", "items_bring")
            export["current_statistics"] = {key: statistics[key] for key in keys if key in statistics}
        connection.send_result(msg["id"], export)
        return
    display_entries = shopping_debug.anonymous_entries(result["entries"], names)
    result["entries"] = [
        {**display, "id": original["id"]}
        for display, original in zip(display_entries, result["entries"], strict=True)
    ]
    connection.send_result(msg["id"], result)


_SHOPPING_PRODUCT_DETAILS_SCHEMA = {
    probatio.Required("name"): str,
    probatio.Optional("ean"): probatio.Any(str, None),
    probatio.Optional("original_name"): probatio.Any(str, None),
    probatio.Optional("brand"): probatio.Any(str, None),
    probatio.Optional("package_quantity"): probatio.Any(str, None),
    probatio.Optional("image_url"): probatio.Any(str, None),
    probatio.Optional("category_id"): probatio.Any(str, None),
    probatio.Optional("label_ids"): [str],
    probatio.Optional("allow_duplicate_name"): bool,
}


def _shopping_product_details(data: dict | None) -> dict | None:
    if data is None:
        return None
    return {
        "name": _clean_text(data.get("name"), maximum=200, required=True),
        "ean": _clean_ean(data.get("ean")),
        "original_name": _clean_text(data.get("original_name"), maximum=200, required=False),
        "brand": _clean_text(data.get("brand"), maximum=200, required=False),
        "package_quantity": _clean_text(data.get("package_quantity"), maximum=100, required=False),
        "image_url": _clean_text(data.get("image_url"), maximum=1000, required=False),
        "category_id": _clean_text(data.get("category_id"), maximum=64, required=False),
        "label_ids": _clean_label_ids(data.get("label_ids")),
        "allow_duplicate_name": data.get("allow_duplicate_name") is True,
    }


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/items/create",
        probatio.Required("list_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("description"): probatio.Any(str, None),
        probatio.Optional("url"): probatio.Any(str, None),
        probatio.Required("quantity"): int,
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("due_at"): probatio.Any(str, None),
        probatio.Optional("monitoring_paused"): bool,
        probatio.Optional("recurrence_interval"): probatio.Any(int, None),
        probatio.Optional("recurrence_unit"): probatio.Any(
            probatio.In({"H", "D", "M"}), None
        ),
        probatio.Optional("label_ids"): [str],
        probatio.Optional("product_id"): probatio.Any(str, None),
        probatio.Optional("offer_only"): bool,
        probatio.Optional("remember_product_category"): bool,
        probatio.Optional("remember_product_labels"): bool,
        probatio.Optional("create_product"): bool,
        probatio.Optional("product_details"): _SHOPPING_PRODUCT_DETAILS_SCHEMA,
        probatio.Optional("create_list_chip"): bool,
        probatio.Optional("extras_request_id"): str,
    }
)
async def websocket_create_item(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create an entry in a backend list."""
    create_product = msg.get("create_product", False) or "product_details" in msg
    create_list_chip = msg.get("create_list_chip", False)
    try:
        list_record = await _runtime(hass).database.async_get_list(msg["list_id"])
        if "url" in msg and list_record.list_type != "todo":
            raise ValueError(localized_text("backend.todo_url_only"))
        values = {
            "offer_only": msg.get("offer_only", False),
            "name": _clean_text(msg["name"], maximum=200, required=True),
            "description": _clean_text(msg.get("description"), maximum=2000, required=False),
            "quantity": _clean_quantity(msg["quantity"]),
            "category_id": _clean_text(msg.get("category_id"), maximum=64, required=False),
            "category": _clean_text(msg.get("category"), maximum=100, required=False),
            "label_ids": _clean_label_ids(msg.get("label_ids")),
            "product_id": _clean_text(msg.get("product_id"), maximum=64, required=False),
        }
        if "monitoring_paused" in msg and list_record.list_type != "todo":
            raise ValueError(localized_text("backend.todo_monitoring_only"))
        recurrence_interval, recurrence_unit = _clean_recurrence(
            msg.get("recurrence_interval"), msg.get("recurrence_unit")
        )
        if list_record.list_type != "todo" and recurrence_interval is not None:
            raise ValueError(localized_text("errors.recurrence_todo_only"))
        if create_product or create_list_chip or "extras_request_id" in msg:
            request_id = None
            if "extras_request_id" in msg:
                from uuid import UUID

                try:
                    request_id = str(UUID(msg["extras_request_id"]))
                except ValueError:
                    raise ValueError(localized_text("errors.request_id_invalid")) from None
            record = await _runtime(hass).database.async_save_shopping_item_with_extras(
                msg["list_id"], {
                    **values, "due_at": _clean_text(msg.get("due_at"), maximum=40, required=False),
                    "remember_product_category": msg.get("remember_product_category", False),
                    "remember_product_labels": msg.get("remember_product_labels", False),
                }, create_product=create_product, create_list_chip=create_list_chip, request_id=request_id,
                product_details=_shopping_product_details(msg.get("product_details")),
            )
        elif list_record.provider == "bring":
            if msg.get("remember_product_category", False) or msg.get("remember_product_labels", False):
                raise ValueError(localized_text("backend.local_shopping_target_required"))
            record = await _runtime(hass).external_lists.async_create_item(
                msg["list_id"], **values
            )
        else:
            record = await _runtime(hass).database.async_create_item(
                msg["list_id"],
                values["name"], values["description"], values["quantity"],
                values["category_id"], values["category"],
                _clean_text(msg.get("due_at"), maximum=40, required=False),
                values["label_ids"], values["product_id"], None,
                recurrence_interval, recurrence_unit, values["offer_only"],
                msg.get("remember_product_category", False),
                msg.get("remember_product_labels", False),
                msg.get("monitoring_paused", False),
                url=msg.get("url"),
            )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ListNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found")
        )
        return
    except DuplicateEANError:
        _send_error(connection, msg["id"], "ean_already_exists", localized_text("errors.ean_assigned"))
        return
    except ExternalListError as error:
        _send_error(connection, msg["id"], "external_list_error", error)
        return
    except (CategoryNotFoundError, LabelNotFoundError, ProductNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_definition_missing")
        )
        return
    if list_record.provider != "bring":
        _fire_items_changed(hass, record.list_id)
        if create_product or msg.get("remember_product_labels", False):
            _fire_lists_changed(hass)
        elif create_list_chip or msg.get("remember_product_category", False):
            _fire_lists_changed(hass, record.list_id)
    connection.send_result(msg["id"], {"item": record.as_dict()})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/item_actions/chip",
    probatio.Required("list_id"): str,
    probatio.Required("name"): str,
    probatio.Optional("product_id"): probatio.Any(str, None),
    probatio.Optional("category_id"): str,
    probatio.Optional("create_only"): bool,
})
async def websocket_item_action_chip(hass, connection, msg) -> None:
    """Save an entry chip only for the list operated by the card."""
    try:
        product_id = _clean_text(msg.get("product_id"), maximum=64, required=False)
        if "category_id" in msg and product_id is None and not connection.user.is_admin:
            _send_error(connection, msg["id"], websocket_api.ERR_UNAUTHORIZED, localized_text("errors.unauthorized"))
            return
        chip, created = await _runtime(hass).database.async_create_item_action_chip(
            _clean_text(msg["list_id"], maximum=64, required=True),
            _clean_text(msg["name"], maximum=100, required=True),
            product_id,
            **({"category_id": _clean_text(msg["category_id"], maximum=64, required=True)}
               if "category_id" in msg else {}),
            **({"create_only": True} if msg.get("create_only") else {}),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except (ListNotFoundError, ProductNotFoundError, CategoryNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_definition_missing"))
        return
    if created or "category_id" in msg:
        _fire_lists_changed(hass, msg["list_id"])
    connection.send_result(msg["id"], {"chip": chip.as_dict(), "created": created})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/item_actions/rule",
    probatio.Required("list_id"): str,
    probatio.Required("name"): str,
    probatio.Required("category_id"): str,
})
async def websocket_item_action_rule(hass, connection, msg) -> None:
    """Append an exact rule without mutating shared category definitions."""
    try:
        category, created = await _runtime(hass).database.async_create_item_action_rule(
            _clean_text(msg["list_id"], maximum=64, required=True),
            _clean_text(msg["name"], maximum=100, required=True),
            _clean_text(msg["category_id"], maximum=64, required=True),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except (ListNotFoundError, CategoryNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_or_list_missing"))
        return
    if created:
        _fire_lists_changed(hass, msg["list_id"])
    connection.send_result(msg["id"], {"category": category.as_dict(), "created": created})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/item_actions/send",
    probatio.Required("source_list_id"): str,
    probatio.Optional("source_item_id"): str,
    probatio.Optional("source_entry_id"): str,
    probatio.Required("target_list_id"): str,
    probatio.Required("quantity"): int,
})
async def websocket_item_action_send(hass, connection, msg) -> None:
    """Copy one persisted article into another local shopping list."""
    try:
        item, merged, target = await _runtime(hass).database.async_send_item_action(
            _clean_text(msg["source_list_id"], maximum=64, required=True),
            _clean_text(msg.get("source_item_id"), maximum=64, required=False),
            _clean_text(msg.get("source_entry_id"), maximum=64, required=False),
            _clean_text(msg["target_list_id"], maximum=64, required=True),
            _clean_quantity(msg["quantity"]),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except (ListNotFoundError, ListItemNotFoundError, InventoryEntryNotFoundError, ProductNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_definition_missing"))
        return
    _fire_items_changed(hass, target.id)
    connection.send_result(msg["id"], {"item": item.as_dict(), "merged": merged, "list": target.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/items/update",
        probatio.Required("item_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("description"): probatio.Any(str, None),
        probatio.Optional("url"): probatio.Any(str, None),
        probatio.Required("quantity"): int,
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("due_at"): probatio.Any(str, None),
        probatio.Optional("monitoring_paused"): bool,
        probatio.Optional("mark_checked"): bool,
        probatio.Optional("recurrence_interval"): probatio.Any(int, None),
        probatio.Optional("recurrence_unit"): probatio.Any(
            probatio.In({"H", "D", "M"}), None
        ),
        probatio.Required("completed"): bool,
        probatio.Optional("label_ids"): [str],
        probatio.Optional("product_id"): probatio.Any(str, None),
        probatio.Optional("offer_only"): bool,
        probatio.Optional("remember_product_category"): bool,
        probatio.Optional("remember_product_labels"): bool,
        probatio.Optional("create_product"): bool,
        probatio.Optional("product_details"): _SHOPPING_PRODUCT_DETAILS_SCHEMA,
    }
)
async def websocket_update_item(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update an entry in a backend list."""
    create_product = msg.get("create_product", False) or "product_details" in msg
    try:
        updates = {
            "name": _clean_text(msg["name"], maximum=200, required=True),
            "description": _clean_text(
                msg.get("description"), maximum=2000, required=False
            ),
            "quantity": _clean_quantity(msg["quantity"]),
            "category_id": _clean_text(
                msg.get("category_id"), maximum=64, required=False
            ),
            "category": _clean_text(msg.get("category"), maximum=100, required=False),
            "due_at": _clean_text(msg.get("due_at"), maximum=40, required=False),
            "completed": msg["completed"],
            "label_ids": _clean_label_ids(msg.get("label_ids")),
        }
        if "offer_only" in msg:
            updates["offer_only"] = msg["offer_only"]
        if "product_id" in msg:
            updates["product_id"] = _clean_text(
                msg["product_id"], maximum=64, required=False
            )
        existing = await _runtime(hass).database.async_get_item(msg["item_id"])
        list_record = await _runtime(hass).database.async_get_list(existing.list_id)
        if "url" in msg:
            if list_record.list_type != "todo":
                raise ValueError(localized_text("backend.todo_url_only"))
            updates["url"] = msg["url"]
        if any(key in msg for key in ("monitoring_paused", "mark_checked")) and list_record.list_type != "todo":
            raise ValueError(localized_text("backend.todo_monitoring_only"))
        for key in ("monitoring_paused", "mark_checked"):
            if key in msg:
                updates[key] = msg[key]
        if "recurrence_interval" in msg or "recurrence_unit" in msg:
            recurrence_interval, recurrence_unit = _clean_recurrence(
                msg.get("recurrence_interval"), msg.get("recurrence_unit")
            )
        else:
            recurrence_interval = existing.recurrence_interval
            recurrence_unit = existing.recurrence_unit
        if list_record.list_type != "todo" and recurrence_interval is not None:
            raise ValueError(localized_text("errors.recurrence_todo_only"))
        updates["recurrence_interval"] = recurrence_interval
        updates["recurrence_unit"] = recurrence_unit
        if create_product:
            record = await _runtime(hass).database.async_save_shopping_item_with_extras(
                existing.list_id, updates, create_product=True, item_id=existing.id,
                product_details=_shopping_product_details(msg.get("product_details")),
            )
        elif list_record.provider == "bring":
            if msg.get("remember_product_category", False) or msg.get("remember_product_labels", False):
                raise ValueError(localized_text("backend.local_shopping_target_required"))
            record = await _runtime(hass).external_lists.async_update_item(
                msg["item_id"], **updates
            )
        else:
            record = await _runtime(hass).database.async_update_item(
                msg["item_id"], **updates,
                remember_product_category=msg.get("remember_product_category", False),
                remember_product_labels=msg.get("remember_product_labels", False),
            )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ListItemNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.item_not_found")
        )
        return
    except DuplicateEANError:
        _send_error(connection, msg["id"], "ean_already_exists", localized_text("errors.ean_assigned"))
        return
    except ExternalListError as error:
        _send_error(connection, msg["id"], "external_list_error", error)
        return
    except (CategoryNotFoundError, LabelNotFoundError, ProductNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_definition_missing")
        )
        return
    if list_record.provider != "bring":
        _fire_items_changed(hass, record.list_id)
        if create_product or msg.get("remember_product_labels", False):
            _fire_lists_changed(hass)
        elif msg.get("remember_product_category", False):
            _fire_lists_changed(hass, record.list_id)
    connection.send_result(msg["id"], {"item": record.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/items/set_completed",
        probatio.Required("item_id"): str,
        probatio.Required("completed"): bool,
    }
)
async def websocket_set_item_completed(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Set the completed state of an entry."""
    try:
        existing = await _runtime(hass).database.async_get_item(msg["item_id"])
        list_record = await _runtime(hass).database.async_get_list(existing.list_id)
        if list_record.provider == "bring":
            record = await _runtime(hass).external_lists.async_set_completed(
                msg["item_id"], msg["completed"]
            )
        else:
            record = await _runtime(hass).database.async_set_item_completed(
                msg["item_id"], msg["completed"]
            )
    except ListItemNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.item_not_found")
        )
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ExternalListError as error:
        _send_error(connection, msg["id"], "external_list_error", error)
        return
    if list_record.provider != "bring":
        _fire_items_changed(hass, record.list_id)
    connection.send_result(msg["id"], {"item": record.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/items/check",
        probatio.Required("item_id"): str,
    }
)
async def websocket_check_item(hass, connection, msg):
    """Set only the task's last-check timestamp using the backend clock."""
    try:
        record = await _runtime(hass).database.async_check_item(msg["item_id"])
    except ListItemNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.item_not_found"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    _fire_items_changed(hass, record.list_id)
    connection.send_result(msg["id"], {"item": record.as_dict()})


@localized_command({probatio.Required("type"): f"{DOMAIN}/todo_qr/preview", probatio.Required("code"): str})
async def websocket_todo_qr_preview(hass, connection, msg):
    from .todo_qr import parse_code, validate_task
    try:
        item_id, action = parse_code(msg["code"])
        item = await _runtime(hass).database.async_get_item(item_id)
        target = await _runtime(hass).database.async_get_list(item.list_id)
        validate_task(item, target, action)
    except (ValueError, ListItemNotFoundError, ListNotFoundError):
        _send_input_error(connection, msg, ValueError(localized_text("todoqr.unavailable")))
        return
    connection.send_result(msg["id"], {"item": item.as_dict(), "list_name": target.name, "action": action})


@localized_command({probatio.Required("type"): f"{DOMAIN}/todo_qr/apply", probatio.Required("code"): str, probatio.Required("request_id"): str})
async def websocket_todo_qr_apply(hass, connection, msg):
    try:
        result = await _runtime(hass).database.async_apply_todo_qr(msg["code"], msg["request_id"], hass.config.time_zone)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    if not result["duplicate"]:
        _fire_items_changed(hass, result["item"]["list_id"])
    connection.send_result(msg["id"], result)


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/items/reorder",
        probatio.Required("list_id"): str,
        probatio.Required("item_ids"): [str],
    }
)
async def websocket_reorder_items(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Persist the manual order of a local list."""
    try:
        list_record = await _runtime(hass).database.async_get_list(msg["list_id"])
        if list_record.provider != "local":
            raise ValueError(localized_text("errors.external_reorder_unavailable"))
        records = await _runtime(hass).database.async_reorder_items(
            msg["list_id"], msg["item_ids"]
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    _fire_items_changed(hass, msg["list_id"])
    connection.send_result(msg["id"], {"items": [item.as_dict() for item in records]})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/items/delete",
        probatio.Required("item_id"): str,
    }
)
async def websocket_delete_item(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete an entry from a backend list."""
    try:
        existing = await _runtime(hass).database.async_get_item(msg["item_id"])
        list_record = await _runtime(hass).database.async_get_list(existing.list_id)
        if list_record.list_type == "links":
            await _link_result(hass, connection, {**msg, "list_id": existing.list_id},
                               links.change_entry, existing.list_id, msg["item_id"], "delete",
                               connection.user.is_admin)
            return
        if list_record.provider == "bring":
            list_id = await _runtime(hass).external_lists.async_delete_item(
                msg["item_id"]
            )
        else:
            list_id = await _runtime(hass).database.async_delete_item(msg["item_id"])
    except ListItemNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.item_not_found")
        )
        return
    except ExternalListError as error:
        _send_error(connection, msg["id"], "external_list_error", error)
        return
    if list_record.provider != "bring":
        _fire_items_changed(hass, list_id)
    connection.send_result(msg["id"])


def _clean_quantity(value: int) -> int:
    """Validate a list-item quantity."""
    if isinstance(value, bool) or value < 0 or value > 1_000_000:
        raise ValueError(localized_text("errors.quantity_invalid"))
    return value


def _clean_recurrence(
    interval: int | None, unit: str | None
) -> tuple[int | None, str | None]:
    """Validate an optional To-do recurrence."""
    if interval is None and unit is None:
        return None, None
    if (
        not isinstance(interval, int)
        or isinstance(interval, bool)
        or interval < 1
        or interval > 1_000_000
    ):
        raise ValueError(localized_text("errors.recurrence_interval_invalid"))
    normalized_unit = str(unit or "").upper()
    if normalized_unit not in {"H", "D", "M"}:
        raise ValueError(localized_text("errors.recurrence_unit_invalid"))
    return interval, normalized_unit


def _clean_label_ids(value: Any) -> list[str]:
    """Normalize a list of label IDs while preserving its order."""
    if value is None:
        return []
    cleaned = [
        _clean_text(label_id, maximum=64, required=True) for label_id in value
    ]
    return list(dict.fromkeys(cleaned))


def _clean_category_ids(value: Any) -> list[str]:
    """Normalize product-category assignments while preserving priority input."""
    if value is None:
        return []
    cleaned = [
        _clean_text(category_id, maximum=64, required=True)
        for category_id in value
    ]
    return list(dict.fromkeys(cleaned))


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/products/list",
        probatio.Optional("search"): str,
        probatio.Optional("label_id"): probatio.Any(str, None),
        probatio.Optional("limit"): int,
        probatio.Optional("offset"): int,
    }
)
async def websocket_list_products(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return products matching an optional search term."""
    search = _clean_text(msg.get("search"), maximum=200, required=False)
    label_id = _clean_text(msg.get("label_id"), maximum=64, required=False)
    limit = msg.get("limit")
    offset = msg.get("offset", 0)
    database = _runtime(hass).database
    if limit is not None:
        if isinstance(limit, bool) or limit not in (10, 25, 50, 100):
            _send_input_error(connection, msg, ValueError(localized_text("errors.product_page_size_invalid")))
            return
        if isinstance(offset, bool) or offset < 0:
            _send_input_error(connection, msg, ValueError(localized_text("errors.product_offset_invalid")))
            return
        products, total = await database.async_list_products_page(
            search, label_id, limit, offset
        )
    else:
        products = await database.async_list_products(search, label_id)
        total = len(products)
    connection.send_result(
        msg["id"],
        {
            "products": [product.as_dict() for product in products],
            "total": total,
            "limit": limit,
            "offset": offset,
        },
    )


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/products/lookup",
        probatio.Required("ean"): str,
        probatio.Optional("product_id"): probatio.Any(str, None),
    }
)
async def websocket_lookup_product(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Check for a duplicate and otherwise resolve an EAN from Open Food Facts."""
    try:
        ean = _clean_ean(msg["ean"])
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    if ean is None:
        _send_input_error(connection, msg, ValueError(localized_text("errors.ean_required")))
        return

    database = _runtime(hass).database
    product = await database.async_get_product_by_ean(ean)
    if product is not None and product.id != msg.get("product_id"):
        connection.send_result(
            msg["id"], {"duplicate": product.as_dict(), "product": None}
        )
        return

    try:
        lookup = await async_lookup_open_facts(hass, ean)
    except OpenFactsLookupError as error:
        _send_error(connection,
            msg["id"], "lookup_unavailable", getattr(error, "message", localized_text("errors.open_facts_unavailable"))
        )
        return
    if lookup is None:
        _send_error(connection,
            msg["id"], "product_not_found", localized_text("errors.ean_product_missing")
        )
        return

    connection.send_result(
        msg["id"], {"duplicate": None, "product": {"ean": ean, **lookup}, "lookup_source": getattr(lookup, "lookup_source", "off")}
    )


async def _save_product_request(hass, connection, msg, product_id=None, **details):
    runtime = _runtime(hass)
    if msg.get("scan_id"):
        return await runtime.scanner.async_resolve_product_scan(
            msg["scan_id"], _clean_scan_session(msg.get("session_id", "")), connection,
            product_id=product_id, **details)
    if product_id is not None:
        return await runtime.database.async_update_product(product_id, **details)
    return await runtime.database.async_create_product(**details)


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/products/create",
        probatio.Optional("scan_id"): str,
        probatio.Optional("session_id"): str,
        probatio.Optional("ean"): probatio.Any(str, None),
        probatio.Required("name"): str,
        probatio.Optional("original_name"): probatio.Any(str, None),
        probatio.Optional("brand"): probatio.Any(str, None),
        probatio.Optional("package_quantity"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("category_ids"): [str],
        probatio.Optional("image_url"): probatio.Any(str, None),
        probatio.Optional("label_ids"): [str],
    }
)
async def websocket_create_product(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a product."""
    if msg.get("scan_id") and not connection.user.is_admin:
        _send_error(connection, msg["id"], websocket_api.ERR_UNAUTHORIZED, localized_text("errors.unauthorized"))
        return
    try:
        product = await _save_product_request(hass, connection, msg,
            ean=_clean_ean(msg.get("ean")),
            name=_clean_text(msg["name"], maximum=200, required=True),
            original_name=_clean_text(
                msg.get("original_name"), maximum=200, required=False
            ),
            brand=_clean_text(msg.get("brand"), maximum=200, required=False),
            package_quantity=_clean_text(
                msg.get("package_quantity"), maximum=100, required=False
            ),
            category=_clean_text(msg.get("category"), maximum=100, required=False),
            image_url=_clean_text(msg.get("image_url"), maximum=1000, required=False),
            source="open_food_facts" if msg.get("original_name") else "manual",
            label_ids=_clean_label_ids(msg.get("label_ids")),
            category_ids=_clean_category_ids(msg.get("category_ids")),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateEANError:
        _send_error(connection,
            msg["id"], "ean_already_exists", localized_text("errors.ean_assigned")
        )
        return
    except (LabelNotFoundError, CategoryNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_or_label_missing"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"product": product.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/products/update",
        probatio.Optional("scan_id"): str,
        probatio.Optional("session_id"): str,
        probatio.Required("product_id"): str,
        probatio.Optional("list_id"): str,
        probatio.Optional("confirm_chip_rename"): bool,
        probatio.Optional("rename_matching_chips"): bool,
        probatio.Optional("chip_rename_from"): str,
        probatio.Optional("ean"): probatio.Any(str, None),
        probatio.Required("name"): str,
        probatio.Optional("original_name"): probatio.Any(str, None),
        probatio.Optional("brand"): probatio.Any(str, None),
        probatio.Optional("package_quantity"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("category_ids"): [str],
        probatio.Optional("image_url"): probatio.Any(str, None),
        probatio.Optional("label_ids"): [str],
    }
)
async def websocket_update_product(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a product."""
    if msg.get("scan_id") and not connection.user.is_admin:
        _send_error(connection, msg["id"], websocket_api.ERR_UNAUTHORIZED, localized_text("errors.unauthorized"))
        return
    try:
        product = await _save_product_request(hass, connection, msg,
            msg["product_id"],
            rename_matching_chips=msg.get("rename_matching_chips", None if msg.get("confirm_chip_rename") else False),
            chip_rename_from=msg.get("chip_rename_from"),
            ean=_clean_ean(msg.get("ean")),
            name=_clean_text(msg["name"], maximum=200, required=True),
            original_name=_clean_text(
                msg.get("original_name"), maximum=200, required=False
            ),
            brand=_clean_text(msg.get("brand"), maximum=200, required=False),
            package_quantity=_clean_text(
                msg.get("package_quantity"), maximum=100, required=False
            ),
            category=_clean_text(msg.get("category"), maximum=100, required=False),
            image_url=_clean_text(msg.get("image_url"), maximum=1000, required=False),
            label_ids=_clean_label_ids(msg.get("label_ids")),
            list_id=msg.get("list_id"),
            category_ids=(
                _clean_category_ids(msg.get("category_ids"))
                if "category_ids" in msg else None
            ),
        )
    except ProductChipRenameRequired as error:
        connection.send_result(msg["id"], {"chip_rename_confirmation": error.confirmation})
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateEANError:
        _send_error(connection,
            msg["id"], "ean_already_exists", localized_text("errors.ean_assigned")
        )
        return
    except ProductNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_not_found")
        )
        return
    except (LabelNotFoundError, CategoryNotFoundError, ListNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_or_label_missing"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"product": product.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/products/list",
        probatio.Required("category_id"): str,
        probatio.Optional("search"): str,
    }
)
async def websocket_list_category_products(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return explicit members and optional product-search matches."""
    try:
        search = _clean_text(msg.get("search"), maximum=200, required=False)
        database = _runtime(hass).database
        assigned = await database.async_list_products_for_category(msg["category_id"])
        matches = (
            await database.async_list_products(search)
            if search
            else await database.async_list_recent_products(100)
        )
    except CategoryNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_not_found")
        )
        return
    connection.send_result(
        msg["id"],
        {
            "assigned": [product.as_dict() for product in assigned],
            "products": [product.as_dict() for product in matches[:100]],
            "total": len(matches),
        },
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/products/category/set",
        probatio.Required("product_id"): str,
        probatio.Required("list_id"): str,
        probatio.Required("category_id"): probatio.Any(str, None),
        probatio.Optional("replace_existing", default=False): bool,
        probatio.Optional("use_available_category", default=False): bool,
    }
)
async def websocket_set_product_list_category(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Set one list-specific product category without rewriting other scopes."""
    try:
        runtime = _runtime(hass)
        list_record = await runtime.database.async_get_list(msg["list_id"])
        manager = runtime.external_lists if list_record.provider == "bring" else runtime.database
        product, previous, changed, list_type = (
            await manager.async_set_product_list_category(
                msg["product_id"],
                msg["list_id"],
                msg["category_id"],
                msg["replace_existing"],
                use_available_category=msg.get("use_available_category", False),
            )
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except (ProductNotFoundError, CategoryNotFoundError, ListNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_category_list_missing")
        )
        return
    conflict = bool(
        previous is not None
        and msg["category_id"] is not None
        and previous.id != msg["category_id"]
        and not changed
    )
    if changed:
        _fire_items_changed(hass, msg["list_id"])
        if list_type == "inventory":
            _fire_inventory_changed(hass, list_id=msg["list_id"], entry_id=None)
    connection.send_result(
        msg["id"],
        {
            "product": product.as_dict(),
            "changed": changed,
            "conflict": previous.as_dict() if conflict else None,
        },
    )


@websocket_api.require_admin
@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/settings/get"}
)
async def websocket_get_settings(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return backend product-name defaults."""
    runtime = _runtime(hass)
    options = runtime.config_entry.options
    database = runtime.database
    connection.send_result(
        msg["id"],
        {
            "watchlist_preferences": await database._async_run(watchlist.preferences, database),
            "append_brand_to_product_name": bool(
                options.get("append_brand_to_product_name", False)
            ),
            "append_quantity_to_product_name": bool(
                options.get("append_quantity_to_product_name", False)
            ),
            "scanner_default_list_id": options.get("scanner_default_list_id"),
            "scanner_default_action": options.get("scanner_default_action", "add"),
            "tandoor_url": options.get("tandoor_url"),
            "tandoor_token_configured": bool(options.get("tandoor_token")),
            "tmdb_token_configured": bool(options.get("tmdb_token")),
            "watchlist_region": options.get("watchlist_region"),
            "watchlist_share_subscriptions": bool(options.get("watchlist_share_subscriptions", False)),
            "watchlist_home_region": streaming_region(hass, {}),
            **public_source_settings(options),
        },
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/settings/update",
        probatio.Required("append_brand_to_product_name"): bool,
        probatio.Required("append_quantity_to_product_name"): bool,
        probatio.Optional("scanner_default_list_id"): probatio.Any(str, None),
        probatio.Optional("scanner_default_action"): probatio.In(SCANNER_ACTIONS),
        probatio.Optional("tandoor_url"): probatio.Any(str, None),
        probatio.Optional("tandoor_token"): probatio.Any(str, None),
        probatio.Optional("tmdb_token"): probatio.Any(str, None),
        probatio.Optional("watchlist_region"): probatio.Any(str, None),
        probatio.Optional("watchlist_share_subscriptions"): bool,
        probatio.Optional("watchlist_preferences"): {
            probatio.Required("default_mode"): probatio.In({"shared", "personal"}),
            probatio.Required("allow_override"): bool,
            probatio.Required("show_all_favorites"): bool,
        },
        probatio.Optional("product_data_source"): probatio.In(["off", "custom"]),
        probatio.Optional("product_api_url"): probatio.Any(str, None),
        probatio.Optional("product_api_key"): probatio.Any(str, None),
        probatio.Optional("product_fallback_missing"): bool,
        probatio.Optional("product_fallback_error"): bool,
    }
)
async def websocket_update_settings(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update backend product-name defaults."""
    runtime = _runtime(hass)
    try:
        options = product_source_settings(dict(runtime.config_entry.options), msg)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    tandoor_url = (
        normalize_tandoor_url(msg.get("tandoor_url"))
        if "tandoor_url" in msg
        else options.get("tandoor_url")
    )
    tandoor_token = str(msg.get("tandoor_token") or "").strip()
    options.update(
        {
            "append_brand_to_product_name": msg["append_brand_to_product_name"],
            "append_quantity_to_product_name": msg[
                "append_quantity_to_product_name"
            ],
            "scanner_default_list_id": _clean_text(
                msg.get("scanner_default_list_id"), maximum=64, required=False
            ),
            "scanner_default_action": msg.get("scanner_default_action", "add"),
            "tandoor_url": tandoor_url,
            "tandoor_token": (
                tandoor_token if tandoor_token
                else options.get("tandoor_token", "") if tandoor_url
                else ""
            ),
        }
    )
    if "tmdb_token" in msg:
        token = (msg["tmdb_token"] or "").strip()
        if len(token) > 2048 or token and not all(char.isascii() and char.isprintable() and not char.isspace() for char in token):
            _send_error(connection, msg["id"], "invalid_input", localized_text("watchlist.credentials"))
            return
        if token:
            options["tmdb_token"] = token
        else:
            options.pop("tmdb_token", None)
    if "watchlist_region" in msg:
        region = msg["watchlist_region"]
        if region is not None and not valid_region(region):
            _send_error(connection, msg["id"], "invalid_input", localized_text("watchlist.invalid_region"))
            return
        options["watchlist_region"] = region
    if "watchlist_share_subscriptions" in msg:
        options["watchlist_share_subscriptions"] = msg["watchlist_share_subscriptions"]
    database = runtime.database
    if prefs := msg.get("watchlist_preferences"):
        preferences = await database._async_run(
            watchlist.set_preferences, database, prefs["default_mode"], prefs["allow_override"], prefs["show_all_favorites"],
        )
    else:
        preferences = await database._async_run(watchlist.preferences, database)
    hass.config_entries.async_update_entry(runtime.config_entry, options=options)
    if {"tmdb_token", "watchlist_region", "watchlist_share_subscriptions"}.intersection(msg) or prefs:
        hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {})
    connection.send_result(
        msg["id"],
        {
            "watchlist_preferences": preferences,
            **{key: value for key, value in options.items() if key not in {"tandoor_token", "product_api_key", "tmdb_token"}},
            "tmdb_token_configured": bool(options.get("tmdb_token")),
            "watchlist_home_region": streaming_region(hass, {}),
            "watchlist_share_subscriptions": bool(options.get("watchlist_share_subscriptions", False)),
            "tandoor_token_configured": bool(options.get("tandoor_token")),
            **public_source_settings(options),
        },
    )


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/product_source/key"})
async def websocket_product_source_key(hass, connection, msg):
    """Reveal a saved credential only on an explicit administrator request."""
    connection.send_result(msg["id"], {"key": _runtime(hass).config_entry.options.get("product_api_key", "")})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/product_source/test",
    probatio.Optional("product_data_source"): probatio.In(["off", "custom"]),
    probatio.Optional("product_api_url"): probatio.Any(str, None),
    probatio.Optional("product_api_key"): probatio.Any(str, None),
})
async def websocket_test_product_source(hass, connection, msg):
    """Probe only the selected source: no saving, fallback or product creation."""
    try:
        options = product_source_settings(_runtime(hass).config_entry.options, msg)
        result = await async_lookup_open_facts(hass, "4062139025398", options=options, probe=True)
    except (ValueError, OpenFactsLookupError) as error:
        _send_error(connection, msg["id"], "lookup_unavailable", getattr(error, "message", str(error)))
        return
    connection.send_result(msg["id"], {"connected": True, "product_found": result is not None})


def _tandoor_client(hass: HomeAssistant) -> TandoorClient:
    runtime = _runtime(hass)
    options = runtime.config_entry.options
    config = (
        str(options.get("tandoor_url") or ""),
        str(options.get("tandoor_token") or ""),
    )
    if runtime.tandoor is None or runtime.tandoor_config != config:
        runtime.tandoor = TandoorClient(hass, *config)
        runtime.tandoor_config = config
    return runtime.tandoor


def _relay_tandoor_image(hass: HomeAssistant, recipe: dict[str, Any]) -> dict[str, Any]:
    """Replace a private Tandoor URL with the local, token-protected image relay."""
    if not recipe.get("image") or recipe.get("id") is None:
        return recipe
    runtime = _runtime(hass)
    return {
        **recipe,
        "image": (
            f"/api/{DOMAIN}/tandoor/image/{int(recipe['id'])}"
            f"?token={runtime.tandoor_image_token}"
        ),
    }


async def _require_tandoor_list(hass: HomeAssistant, list_id: str) -> Any:
    record = await _runtime(hass).database.async_get_list(list_id)
    if record.list_type != "shopping" or record.provider != "local" or not record.use_tandoor:
        raise ValueError(localized_text("backend.tandoor_disabled"))
    return record


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/tandoor/test",
        probatio.Optional("url"): probatio.Any(str, None),
        probatio.Optional("token"): probatio.Any(str, None),
    }
)
async def websocket_test_tandoor(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Test the stored Tandoor connection without returning credentials."""
    try:
        options = _runtime(hass).config_entry.options
        url = normalize_tandoor_url(msg.get("url")) if "url" in msg else options.get("tandoor_url")
        token = str(msg.get("token") or options.get("tandoor_token") or "").strip()
        result = await TandoorClient(hass, str(url or ""), token).async_test()
    except (TandoorError, ValueError) as error:
        _send_error(connection, msg["id"], "tandoor_error", error)
        return
    connection.send_result(msg["id"], result)


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/tandoor/categories/list",
        probatio.Required("list_id"): str,
    }
)
async def websocket_list_tandoor_categories(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return up to 100 Tandoor recipe books as optional search categories."""
    try:
        await _require_tandoor_list(hass, msg["list_id"])
        categories = await _tandoor_client(hass).async_categories(limit=100)
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    except (TandoorError, ValueError) as error:
        _send_error(connection, msg["id"], "tandoor_error", error)
        return
    connection.send_result(msg["id"], {"categories": categories})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/tandoor/recipes/search",
        probatio.Required("list_id"): str,
        probatio.Optional("query", default=""): str,
        probatio.Optional("category_id"): int,
        probatio.Optional("include_ingredients", default=True): bool,
    }
)
async def websocket_search_tandoor_recipes(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Search recipes for a shopping list that explicitly enables Tandoor."""
    try:
        record = await _require_tandoor_list(hass, msg["list_id"])
        recipes = await _tandoor_client(hass).async_search(
            msg["query"],
            limit=record.tandoor_result_limit,
            category_id=msg.get("category_id"),
            include_ingredients=msg["include_ingredients"],
        )
        recipes = [_relay_tandoor_image(hass, recipe) for recipe in recipes]
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    except (TandoorError, ValueError) as error:
        _send_error(connection, msg["id"], "tandoor_error", error)
        return
    connection.send_result(msg["id"], {"recipes": recipes})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/tandoor/recipes/get",
        probatio.Required("list_id"): str,
        probatio.Required("recipe_id"): int,
    }
)
async def websocket_get_tandoor_recipe(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return one recipe and structured ingredients."""
    try:
        await _require_tandoor_list(hass, msg["list_id"])
        recipe = await _tandoor_client(hass).async_recipe(msg["recipe_id"])
        recipe = _relay_tandoor_image(hass, recipe)
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    except (TandoorError, ValueError) as error:
        _send_error(connection, msg["id"], "tandoor_error", error)
        return
    connection.send_result(msg["id"], {"recipe": recipe})


@localized_command({probatio.Required("type"): f"{DOMAIN}/tandoor/library/info"})
async def websocket_tandoor_library_info(hass, connection, msg):
    """Read-only cookbook access for authenticated dashboard users."""
    options = _runtime(hass).config_entry.options
    configured = bool(options.get("tandoor_url") and options.get("tandoor_token"))
    try:
        books = await _tandoor_client(hass).async_library_books() if configured else []
    except (TandoorError, ValueError) as error:
        _send_error(connection, msg["id"], "tandoor_error", error)
        return
    connection.send_result(msg["id"], {"configured": configured, "books": books})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tandoor/library/browse",
    probatio.Optional("query", default=""): str,
    probatio.Optional("book_id"): probatio.All(int, probatio.Range(min=1)),
    probatio.Optional("include_ingredients", default=False): bool,
    probatio.Optional("include_text", default=False): bool,
    probatio.Optional("page", default=1): probatio.All(int, probatio.Range(min=1, max=100000)),
    probatio.Optional("page_size", default=24): probatio.All(int, probatio.Range(min=1, max=48)),
})
async def websocket_tandoor_library_browse(hass, connection, msg):
    try:
        result = await _tandoor_client(hass).async_library(
            (_clean_text(msg["query"], maximum=200, required=False) or ""), msg.get("book_id"), msg["page"], msg["page_size"],
            include_ingredients=msg["include_ingredients"], include_text=msg["include_text"])
        result["recipes"] = [_relay_tandoor_image(hass, recipe) for recipe in result["recipes"]]
    except (TandoorError, ValueError) as error:
        _send_error(connection, msg["id"], "tandoor_error", error)
        return
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tandoor/library/recipe",
    probatio.Required("recipe_id"): probatio.All(int, probatio.Range(min=1)),
})
async def websocket_tandoor_library_recipe(hass, connection, msg):
    try:
        recipe = await _tandoor_client(hass).async_recipe(msg["recipe_id"])
    except (TandoorError, ValueError) as error:
        _send_error(connection, msg["id"], "tandoor_error", error)
        return
    connection.send_result(msg["id"], {"recipe": _relay_tandoor_image(hass, recipe)})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/products/delete",
        probatio.Required("product_id"): str,
    }
)
async def websocket_delete_product(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete a product."""
    try:
        await _runtime(hass).database.async_delete_product(msg["product_id"])
    except ProductNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_not_found")
        )
        return
    connection.send_result(msg["id"])


def _clean_ean(value: Any) -> str | None:
    """Normalize and validate an optional barcode."""
    ean = _clean_text(value, maximum=32, required=False)
    if ean is not None and (not ean.isdigit() or len(ean) < 4):
        raise ValueError(localized_text("errors.ean_invalid"))
    return ean


def _clean_color(value: Any) -> str | None:
    """Normalize and validate an optional RGB hex color."""
    color = _clean_text(value, maximum=7, required=False)
    if color is not None:
        if not color.startswith("#") or len(color) != 7:
            raise ValueError(localized_text("errors.color_invalid"))
        try:
            int(color[1:], 16)
        except ValueError as error:
            raise ValueError(localized_text("errors.color_invalid")) from error
        color = color.upper()
    return color


def _clean_category_scope(
    msg: dict[str, Any]
) -> tuple[str, str | None, str | None]:
    """Validate a category scope and its optional list reference."""
    scope = msg["scope"]
    list_type = _clean_text(msg.get("list_type"), maximum=20, required=False)
    list_id = _clean_text(msg.get("list_id"), maximum=64, required=False)
    if scope == "global":
        list_type = None
        list_id = None
    elif scope == "list_type":
        if list_type not in LIST_TYPES:
            raise ValueError(localized_text("backend.select_valid_list_type"))
        list_id = None
    elif list_id is None:
        raise ValueError(localized_text("errors.category_list_required"))
    else:
        list_type = None
    return scope, list_type, list_id


def _clean_category_position(value: Any) -> int | None:
    """Validate an optional user-controlled category sort position."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > 1_000_000:
        raise ValueError(localized_text("errors.category_position_invalid"))
    return value


def _clean_category_rules(value: Any) -> list[str]:
    """Validate the transport shape of simple category wildcard rules."""
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError(localized_text("backend.assignment_rules_require_list"))
    if len(value) > 100:
        raise ValueError(localized_text("backend.category_rule_limit"))
    patterns = [
        _clean_text(pattern, maximum=100, required=True)
        for pattern in value
        if isinstance(pattern, str) and pattern.strip()
    ]
    if any(not pattern.replace("*", "").strip() for pattern in patterns):
        raise ValueError(localized_text("errors.rule_word_required"))
    return patterns


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/rules/list",
        probatio.Required("category_id"): str,
    }
)
async def websocket_list_category_rules(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return automatic item-name rules for one category."""
    try:
        rules = await _runtime(hass).database.async_list_category_rules(
            msg["category_id"]
        )
    except CategoryNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_not_found")
        )
        return
    connection.send_result(msg["id"], {"rules": rules})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/rules/set",
        probatio.Required("category_id"): str,
        probatio.Required("patterns"): [str],
    }
)
async def websocket_set_category_rules(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Replace automatic item-name rules for one category."""
    try:
        rules = await _runtime(hass).database.async_replace_category_rules(
            msg["category_id"], _clean_category_rules(msg["patterns"])
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except CategoryNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_not_found")
        )
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"rules": rules})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/rules/update",
        probatio.Required("rule_id"): str,
        probatio.Required("expected_pattern"): str,
        probatio.Required("pattern"): str,
    }
)
async def websocket_update_category_rule(hass, connection, msg):
    """Edit one category rule from its existing definition."""
    try:
        await _runtime(hass).database.async_update_category_rule(
            _clean_text(msg["rule_id"], maximum=64, required=True),
            _clean_text(msg["expected_pattern"], maximum=200, required=True),
            _clean_text(msg["pattern"], maximum=100, required=True),
        )
    except CategoryNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_not_found"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"])


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/rules/resolve",
        probatio.Required("list_id"): str,
        probatio.Required("name"): str,
    }
)
async def websocket_resolve_category_rule(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Resolve the automatic category shown in a list-item dialog."""
    try:
        category = await _runtime(hass).database.async_resolve_category_rule(
            _clean_text(msg["list_id"], maximum=64, required=True),
            _clean_text(msg["name"], maximum=200, required=True),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    connection.send_result(
        msg["id"], {"category": category.as_dict() if category else None}
    )


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/chips/resolve",
        probatio.Required("list_id"): str,
        probatio.Required("candidates"): [{
            probatio.Required("key"): str,
            probatio.Required("name"): str,
            probatio.Optional("product_id"): probatio.Any(str, None),
        }],
    }
)
async def websocket_resolve_chip_categories(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Resolve category-chip groups in one request."""
    try:
        raw_candidates = msg["candidates"]
        if len(raw_candidates) > 2000:
            raise ValueError(localized_text("backend.chip_query_limit"))
        candidates = [
            {
                "key": _clean_text(candidate["key"], maximum=200, required=True),
                "name": _clean_text(candidate["name"], maximum=200, required=True),
                "product_id": _clean_text(
                    candidate.get("product_id"), maximum=64, required=False
                ),
            }
            for candidate in raw_candidates
        ]
        resolved = await _runtime(hass).database.async_resolve_chip_categories(
            _clean_text(msg["list_id"], maximum=64, required=True), candidates
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    connection.send_result(
        msg["id"],
        {
            "resolutions": [
                {"key": key, "category": category.as_dict() if category else None}
                for key, category in resolved.items()
            ]
        },
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/list",
        probatio.Optional("list_id"): str,
    }
)
async def websocket_list_categories(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return permanent and dynamically detected categories."""
    database = _runtime(hass).database
    list_id = msg.get("list_id")
    categories = await database.async_list_categories(list_id)
    dynamic = [] if list_id else await database.async_list_dynamic_categories()
    connection.send_result(
        msg["id"],
        {
            "categories": [category.as_dict() for category in categories],
            "dynamic": dynamic,
        },
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/create",
        probatio.Required("name"): str,
        probatio.Required("scope"): probatio.In(("global", "list_type", "list")),
        probatio.Optional("list_type"): probatio.Any(str, None),
        probatio.Optional("list_id"): probatio.Any(str, None),
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Optional("position"): probatio.Any(int, None),
        probatio.Optional("rules"): [str],
        probatio.Optional("source_category"): str,
        probatio.Optional("source_list_id"): str,
    }
)
async def websocket_create_category(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a permanent category."""
    category = None
    database = _runtime(hass).database
    try:
        scope, list_type, list_id = _clean_category_scope(msg)
        patterns = _clean_category_rules(msg.get("rules"))
        category = await database.async_create_category(
            name=_clean_text(msg["name"], maximum=100, required=True),
            scope=scope,
            list_type=list_type,
            list_id=list_id,
            icon=_clean_text(msg.get("icon"), maximum=100, required=False),
            color=_clean_color(msg.get("color")),
            position=_clean_category_position(msg.get("position")),
            source_category=_clean_text(msg["source_category"], maximum=100, required=True) if "source_category" in msg else None,
            source_list_id=_clean_text(msg["source_list_id"], maximum=100, required=True) if "source_list_id" in msg else None,
            rules=patterns,
        )
        rules = await database.async_list_category_rules(category.id)
    except ValueError as error:
        if category is not None:
            await database.async_delete_category(category.id)
        _send_input_error(connection, msg, error)
        return
    except DuplicateCategoryError:
        _send_error(connection,
            msg["id"], "category_already_exists", localized_text("errors.category_exists")
        )
        return
    except (ListNotFoundError, CategoryNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    _fire_lists_changed(hass)
    connection.send_result(
        msg["id"], {"category": category.as_dict(), "rules": rules}
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/update",
        probatio.Required("category_id"): str,
        probatio.Required("name"): str,
        probatio.Required("scope"): probatio.In(("global", "list_type", "list")),
        probatio.Optional("list_type"): probatio.Any(str, None),
        probatio.Optional("list_id"): probatio.Any(str, None),
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Optional("position"): probatio.Any(int, None),
        probatio.Optional("rules"): [str],
    }
)
async def websocket_update_category(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a permanent category."""
    try:
        scope, list_type, list_id = _clean_category_scope(msg)
        database = _runtime(hass).database
        category = await database.async_update_category(
            msg["category_id"],
            name=_clean_text(msg["name"], maximum=100, required=True),
            scope=scope,
            list_type=list_type,
            list_id=list_id,
            icon=_clean_text(msg.get("icon"), maximum=100, required=False),
            color=_clean_color(msg.get("color")),
            position=_clean_category_position(msg.get("position")),
        )
        rules = (
            await database.async_replace_category_rules(
                category.id, _clean_category_rules(msg.get("rules"))
            )
            if "rules" in msg
            else await database.async_list_category_rules(category.id)
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateCategoryError:
        _send_error(connection,
            msg["id"], "category_already_exists", localized_text("errors.category_exists")
        )
        return
    except (CategoryNotFoundError, ListNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_or_list_missing")
        )
        return
    _fire_lists_changed(hass)
    connection.send_result(
        msg["id"], {"category": category.as_dict(), "rules": rules}
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/delete",
        probatio.Required("category_id"): str,
    }
)
async def websocket_delete_category(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete a permanent category definition."""
    try:
        await _runtime(hass).database.async_delete_category(msg["category_id"])
    except CategoryNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_not_found")
        )
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"])


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/order/get",
        probatio.Optional("scope"): probatio.In(("global", "list_type", "list")),
        probatio.Optional("list_type"): str,
        probatio.Optional("list_id"): str,
        probatio.Optional("include_rule_entries"): bool,
    }
)
async def websocket_get_category_order(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return a base category order or one list's effective combined order."""
    if not _require_list_context(connection, msg):
        return
    if "scope" in msg and not connection.user.is_admin:
        _send_error(connection, msg["id"], "unauthorized", localized_text("errors.unauthorized"))
        return
    rule_entries = None
    try:
        database = _runtime(hass).database
        if "scope" in msg:
            scope, list_type, list_id = _clean_category_scope(msg)
            categories = await database.async_get_category_base_order(
                scope, list_id, list_type
            )
            custom = False
        else:
            list_id = _clean_text(msg.get("list_id"), maximum=64, required=True)
            categories = await database.async_get_category_order(list_id)
            custom = await database.async_has_custom_category_order(list_id)
            if msg.get("include_rule_entries"):
                rule_entries = await database.async_list_category_rule_entries(list_id)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    connection.send_result(
        msg["id"],
        {
            "categories": [category.as_dict() for category in categories],
            "custom": custom,
            **({"rule_entries": rule_entries} if rule_entries is not None else {}),
        },
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/order/set",
        probatio.Optional("scope"): probatio.In(("global", "list_type", "list")),
        probatio.Optional("list_type"): str,
        probatio.Optional("list_id"): str,
        probatio.Required("category_ids"): [str],
    }
)
async def websocket_set_category_order(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Store a base category order or a combined override for one list."""
    try:
        database = _runtime(hass).database
        if "scope" in msg:
            scope, list_type, list_id = _clean_category_scope(msg)
            categories = await database.async_set_category_base_order(
                scope, list_id, msg["category_ids"], list_type
            )
            custom = False
        else:
            list_id = _clean_text(msg.get("list_id"), maximum=64, required=True)
            categories = await database.async_set_category_order(
                list_id, msg["category_ids"]
            )
            custom = True
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    _fire_lists_changed(hass, msg.get("list_id") if "scope" not in msg else None)
    connection.send_result(
        msg["id"],
        {
            "categories": [category.as_dict() for category in categories],
            "custom": custom,
        },
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/categories/order/reset",
        probatio.Required("list_id"): str,
    }
)
async def websocket_reset_category_order(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Remove one list's combined override and return its inherited order."""
    try:
        categories = await _runtime(hass).database.async_reset_category_order(
            msg["list_id"]
        )
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.list_not_found"))
        return
    _fire_lists_changed(hass, msg.get("list_id") if "scope" not in msg else None)
    connection.send_result(
        msg["id"],
        {
            "categories": [category.as_dict() for category in categories],
            "custom": False,
        },
    )


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/labels/list",
        probatio.Optional("list_id"): str,
    }
)
async def websocket_list_labels(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return all reusable labels."""
    if not _require_list_context(connection, msg):
        return
    try:
        labels = await _runtime(hass).database.async_list_labels(msg.get("list_id"))
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    connection.send_result(
        msg["id"], {"labels": [label.as_dict() for label in labels]}
    )


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/labels/create",
        probatio.Required("name"): str,
        probatio.Optional("hide_in_items", default=False): bool,
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Optional("scope", default="global"): probatio.In(
            {"global", "list_type", "list"}
        ),
        probatio.Optional("list_type"): probatio.Any(
            probatio.In({"shopping", "inventory", "todo"}), None
        ),
        probatio.Optional("list_id"): probatio.Any(str, None),
    }
)
async def websocket_create_label(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a reusable label."""
    try:
        label = await _runtime(hass).database.async_create_label(
            hide_in_items=msg["hide_in_items"],
            name=_clean_text(msg["name"], maximum=100, required=True),
            icon=_clean_text(msg.get("icon"), maximum=100, required=False),
            color=_clean_color(msg.get("color")),
            scope=msg["scope"],
            list_type=msg.get("list_type"),
            list_id=msg.get("list_id"),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateLabelError:
        _send_error(connection, msg["id"], "label_already_exists", localized_text("errors.label_exists"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"label": label.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/labels/update",
        probatio.Required("label_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("hide_in_items", default=False): bool,
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Optional("scope", default="global"): probatio.In(
            {"global", "list_type", "list"}
        ),
        probatio.Optional("list_type"): probatio.Any(
            probatio.In({"shopping", "inventory", "todo"}), None
        ),
        probatio.Optional("list_id"): probatio.Any(str, None),
    }
)
async def websocket_update_label(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a reusable label."""
    try:
        label = await _runtime(hass).database.async_update_label(
            msg["label_id"],
            hide_in_items=msg["hide_in_items"],
            name=_clean_text(msg["name"], maximum=100, required=True),
            icon=_clean_text(msg.get("icon"), maximum=100, required=False),
            color=_clean_color(msg.get("color")),
            scope=msg["scope"],
            list_type=msg.get("list_type"),
            list_id=msg.get("list_id"),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateLabelError:
        _send_error(connection, msg["id"], "label_already_exists", localized_text("errors.label_exists"))
        return
    except LabelNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.label_not_found"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"label": label.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/labels/delete",
        probatio.Required("label_id"): str,
    }
)
async def websocket_delete_label(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete a reusable label and all of its assignments."""
    try:
        await _runtime(hass).database.async_delete_label(msg["label_id"])
    except LabelNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.label_not_found"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"])


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/chips/list",
        probatio.Optional("list_id"): str,
    }
)
async def websocket_list_chips(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return all chips or the effective chips for one list."""
    if not _require_list_context(connection, msg):
        return
    try:
        database = _runtime(hass).database
        chips = await database.async_list_chips(msg.get("list_id"))
        hidden = await database.async_list_hidden_chips(msg.get("list_id"))
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    connection.send_result(msg["id"], {"chips": [chip.as_dict() for chip in chips], "hidden": hidden})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/chips/hidden/set",
        probatio.Required("list_id"): str,
        probatio.Required("target_type"): probatio.In({"chip", "product", "category_rule"}),
        probatio.Required("target_id"): str,
        probatio.Required("hidden"): bool,
    }
)
async def websocket_set_hidden_chip(hass, connection, msg) -> None:
    """Hide or restore a quick-entry chip in one shopping list."""
    try:
        await _runtime(hass).database.async_set_hidden_chip(
            msg["list_id"], msg["target_type"], msg["target_id"], msg["hidden"]
        )
    except (ListNotFoundError, ChipNotFoundError, ProductNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.chip_not_found"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    hass.bus.async_fire(EVENT_ITEMS_CHANGED, {"list_id": msg["list_id"], "chip_visibility": True})
    connection.send_result(msg["id"])


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/chips/create",
        probatio.Required("name"): str,
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Optional("scope", default="global"): probatio.In(
            {"global", "list_type", "list"}
        ),
        probatio.Optional("list_type"): probatio.Any(
            probatio.In({"shopping", "inventory", "todo"}), None
        ),
        probatio.Optional("list_id"): probatio.Any(str, None),
        probatio.Optional("product_id"): probatio.Any(str, None),
        probatio.Optional("chip_kind", default="entry"): probatio.In(
            {"entry", "todo_template"}
        ),
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("template_data"): probatio.Any(dict, None),
    }
)
async def websocket_create_chip(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a reusable quick-add chip."""
    if not _require_list_context(connection, msg):
        return
    if msg.get("scope", "global") != "list" and not connection.user.is_admin:
        _send_error(connection, msg["id"], "unauthorized", localized_text("errors.unauthorized"))
        return
    try:
        chip = await _runtime(hass).database.async_create_chip(
            name=_clean_text(msg["name"], maximum=100, required=True),
            color=_clean_color(msg.get("color")),
            scope=msg["scope"],
            list_type=msg.get("list_type"),
            list_id=msg.get("list_id"),
            product_id=msg.get("product_id"),
            chip_kind=msg["chip_kind"],
            icon=_clean_text(msg.get("icon"), maximum=100, required=False),
            template_data=msg.get("template_data"),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateChipError:
        _send_error(connection, msg["id"], "chip_already_exists", localized_text("errors.chip_exists"))
        return
    except ProductNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.product_not_found"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"chip": chip.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/chips/update",
        probatio.Required("chip_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Optional("scope", default="global"): probatio.In(
            {"global", "list_type", "list"}
        ),
        probatio.Optional("list_type"): probatio.Any(
            probatio.In({"shopping", "inventory", "todo"}), None
        ),
        probatio.Optional("list_id"): probatio.Any(str, None),
        probatio.Optional("product_id"): probatio.Any(str, None),
        probatio.Optional("chip_kind", default="entry"): probatio.In(
            {"entry", "todo_template"}
        ),
        probatio.Optional("icon"): probatio.Any(str, None),
        probatio.Optional("template_data"): probatio.Any(dict, None),
        probatio.Optional("replace_existing", default=False): bool,
    }
)
async def websocket_update_chip(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a reusable quick-add chip."""
    try:
        chip = await _runtime(hass).database.async_update_chip(
            msg["chip_id"],
            name=_clean_text(msg["name"], maximum=100, required=True),
            color=_clean_color(msg.get("color")),
            scope=msg["scope"],
            list_type=msg.get("list_type"),
            list_id=msg.get("list_id"),
            product_id=msg.get("product_id"),
            replace_existing=msg["replace_existing"],
            chip_kind=msg["chip_kind"],
            icon=_clean_text(msg.get("icon"), maximum=100, required=False),
            template_data=msg.get("template_data"),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateChipError:
        _send_error(connection, msg["id"], "chip_already_exists", localized_text("errors.chip_exists"))
        return
    except (ChipNotFoundError, ProductNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.chip_or_product_missing"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"chip": chip.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/chips/delete",
        probatio.Required("chip_id"): str,
    }
)
async def websocket_delete_chip(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete a reusable quick-add chip."""
    try:
        await _runtime(hass).database.async_delete_chip(msg["chip_id"])
    except ChipNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.chip_not_found"))
        return
    _fire_lists_changed(hass)
    connection.send_result(msg["id"])


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/dishes/list",
        probatio.Optional("list_id"): str,
    }
)
async def websocket_list_dishes(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return all dishes or the dishes enabled for one list."""
    if not _require_list_context(connection, msg):
        return
    try:
        dishes = await _runtime(hass).database.async_list_dishes(msg.get("list_id"))
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    connection.send_result(msg["id"], {"dishes": [dish.as_dict() for dish in dishes]})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/dishes/create",
        probatio.Required("name"): str,
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Required("items"): list,
    }
)
async def websocket_create_dish(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a central reusable dish."""
    try:
        dish = await _runtime(hass).database.async_create_dish(
            name=_clean_text(msg["name"], maximum=100, required=True),
            color=_clean_color(msg.get("color")), items=msg["items"],
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateDishError:
        _send_error(connection, msg["id"], "dish_already_exists", localized_text("backend.dish_already_exists"))
        return
    except ProductNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.product_not_found"))
        return
    connection.send_result(msg["id"], {"dish": dish.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/dishes/update",
        probatio.Required("dish_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("color"): probatio.Any(str, None),
        probatio.Required("items"): list,
    }
)
async def websocket_update_dish(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a central reusable dish."""
    try:
        dish = await _runtime(hass).database.async_update_dish(
            msg["dish_id"],
            name=_clean_text(msg["name"], maximum=100, required=True),
            color=_clean_color(msg.get("color")), items=msg["items"],
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateDishError:
        _send_error(connection, msg["id"], "dish_already_exists", localized_text("backend.dish_already_exists"))
        return
    except (DishNotFoundError, ProductNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.dish_or_product_not_found"))
        return
    connection.send_result(msg["id"], {"dish": dish.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/dishes/delete",
        probatio.Required("dish_id"): str,
    }
)
async def websocket_delete_dish(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete one central dish."""
    try:
        await _runtime(hass).database.async_delete_dish(msg["dish_id"])
    except DishNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.dish_not_found"))
        return
    connection.send_result(msg["id"])


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/dishes/add_to_list",
        probatio.Required("dish_id"): str,
        probatio.Required("list_id"): str,
        probatio.Optional("items"): list,
    }
)
async def websocket_add_dish_to_list(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Add selected ingredients of one dish to a shopping list."""
    try:
        result = await _runtime(hass).database.async_add_dish_to_list(
            msg["dish_id"], msg["list_id"], msg.get("items")
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except (DishNotFoundError, ListNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.dish_or_list_missing"))
        return
    except DishesDisabledError:
        _send_error(connection, msg["id"], "dishes_disabled", localized_text("backend.dishes_disabled"))
        return
    _fire_items_changed(hass, msg["list_id"])
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/label_filters/list",
    probatio.Required("list_id"): str,
})
async def websocket_list_label_filters(hass, connection, msg) -> None:
    try:
        filters = await _runtime(hass).database.async_list_label_filters(connection.user.id, msg["list_id"])
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    connection.send_result(msg["id"], {"filters": filters})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/label_filters/save",
    probatio.Required("list_id"): str,
    probatio.Optional("filter_id"): str,
    probatio.Required("name"): str,
    probatio.Required("label_ids"): [str],
    probatio.Required("include_unlabeled"): bool,
    probatio.Optional("revision"): int,
})
async def websocket_save_label_filter(hass, connection, msg) -> None:
    try:
        record = await _runtime(hass).database.async_save_label_filter(
            connection.user.id, msg["list_id"], msg.get("filter_id"), msg["name"],
            msg["label_ids"], msg["include_unlabeled"], msg.get("revision"))
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    hass.bus.async_fire(EVENT_LISTS_CHANGED, {"list_id": msg["list_id"],
                        "user_id": connection.user.id, "label_filters": True})
    connection.send_result(msg["id"], {"filter": record})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/label_filters/delete",
    probatio.Required("list_id"): str,
    probatio.Required("filter_id"): str,
    probatio.Required("revision"): int,
})
async def websocket_delete_label_filter(hass, connection, msg) -> None:
    try:
        await _runtime(hass).database.async_delete_label_filter(
            connection.user.id, msg["list_id"], msg["filter_id"], msg["revision"])
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    hass.bus.async_fire(EVENT_LISTS_CHANGED, {"list_id": msg["list_id"],
                        "user_id": connection.user.id, "label_filters": True})
    connection.send_result(msg["id"])


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/chips/important/list",
        probatio.Required("list_id"): str,
    }
)
async def websocket_list_important_chips(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return list-specific important chip and product targets."""
    try:
        assignments = await _runtime(
            hass
        ).database.async_list_important_chip_assignments(msg["list_id"])
    except ListNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.list_not_found"))
        return
    connection.send_result(msg["id"], {"assignments": assignments})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/chips/important/set",
        probatio.Required("list_id"): str,
        probatio.Required("target_type"): probatio.In({"chip", "product", "category_rule"}),
        probatio.Required("target_id"): str,
        probatio.Required("important"): bool,
    }
)
async def websocket_set_important_chip(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Add or remove a list-specific important-chip target."""
    try:
        await _runtime(hass).database.async_set_important_chip_assignment(
            msg["list_id"],
            msg["target_type"],
            msg["target_id"],
            msg["important"],
        )
    except (ListNotFoundError, ChipNotFoundError, ProductNotFoundError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("backend.chip_not_found"))
        return
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    _fire_items_changed(hass, msg["list_id"])
    connection.send_result(msg["id"])


def _clean_stock(value: Any, *, optional: bool = False) -> int | None:
    """Validate stock values received from the frontend."""
    if value is None and optional:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(localized_text("errors.stock_integer_required"))
    if value < 0 or value > 1000000:
        raise ValueError(localized_text("errors.stock_invalid"))
    return value


def _inventory_product_name(
    hass: HomeAssistant, name: str, brand: str | None, quantity: str | None
) -> str:
    """Apply the configured product-name defaults without duplicating a brand."""
    options = _runtime(hass).config_entry.options
    parts = [name]
    if (
        options.get("append_brand_to_product_name", False)
        and brand
        and brand.casefold() not in name.casefold()
    ):
        parts.append(brand)
    if options.get("append_quantity_to_product_name", False) and quantity:
        parts.append(quantity)
    return " – ".join(parts)


def _fire_inventory_changed(
    hass: HomeAssistant, *, list_id: str, entry_id: str | None
) -> None:
    """Notify open cards after a persisted inventory change."""
    hass.bus.async_fire(
        EVENT_INVENTORY_CHANGED,
        {"list_id": list_id, "entry_id": entry_id},
    )


@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/inventory/lists"}
)
async def websocket_list_inventory_lists(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return inventory lists available to a card."""
    records = await _runtime(hass).database.async_list_inventory_lists()
    connection.send_result(msg["id"], {"lists": [record.as_dict() for record in records]})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/list",
        probatio.Required("list_id"): str,
    }
)
async def websocket_list_inventory(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return all product stock records of an inventory list."""
    try:
        records = await _runtime(hass).database.async_list_inventory(msg["list_id"])
    except (ListNotFoundError, InventoryListRequiredError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_missing")
        )
        return
    connection.send_result(
        msg["id"], {"entries": [record.as_dict() for record in records]}
    )


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/options",
        probatio.Required("list_id"): str,
        probatio.Optional("search"): str,
    }
)
async def websocket_inventory_options(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return products and permitted categories for the inventory input."""
    database = _runtime(hass).database
    list_id = msg["list_id"]
    try:
        inventory_lists = await database.async_list_inventory_lists()
        inventory_list = next((record for record in inventory_lists if record.id == list_id), None)
        if inventory_list is None:
            raise InventoryListRequiredError(list_id)
        products = await database.async_list_products(
            _clean_text(msg.get("search"), maximum=200, required=False), None
        )
        ordered_categories = await database.async_get_category_order(list_id)
        labels = await database.async_list_labels(list_id)
    except (ListNotFoundError, InventoryListRequiredError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_missing")
        )
        return
    allowed_categories = [
        {**category.as_dict(), "manual_position": position}
        for position, category in enumerate(ordered_categories)
    ]
    effective_labels = {label.name.casefold(): label for label in labels}

    def product_labels(product):
        return list({
            label.name.casefold(): effective_labels[label.name.casefold()].as_dict()
            for label in product.labels
            if label.name.casefold() in effective_labels and (
                label.scope == "global" and inventory_list.use_global_labels
                or label.scope == "list_type" and label.list_type == inventory_list.list_type
                and inventory_list.use_type_labels
                or label.scope == "list" and label.list_id == list_id
            )
        }.values())

    connection.send_result(
        msg["id"],
        {
            "products": [
                {**product.as_dict(), "labels": product_labels(product)} for product in products
            ],
            "categories": allowed_categories,
            "labels": [label.as_dict() for label in labels],
        },
    )


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/lookup",
        probatio.Required("ean"): str,
    }
)
async def websocket_inventory_lookup_product(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Resolve an EAN for the inventory dialog without persisting it."""
    try:
        ean = _clean_ean(msg["ean"])
        if ean is None:
            raise ValueError(localized_text("errors.ean_required"))
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    database = _runtime(hass).database
    local_product = await database.async_get_product_by_ean(ean)
    if local_product is not None:
        connection.send_result(
            msg["id"], {"local": True, "product": local_product.as_dict()}
        )
        return
    try:
        lookup = await async_lookup_open_facts(hass, ean)
    except OpenFactsLookupError as error:
        _send_error(connection,
            msg["id"], "lookup_unavailable", getattr(error, "message", localized_text("errors.open_facts_unavailable"))
        )
        return
    if lookup is None:
        _send_error(connection,
            msg["id"], "product_not_found", localized_text("errors.ean_product_missing")
        )
        return
    connection.send_result(
        msg["id"],
        {
            "local": False,
            "lookup_source": getattr(lookup, "lookup_source", "off"),
            "product": {
                "ean": ean,
                "name": _inventory_product_name(
                    hass,
                    lookup["name"],
                    lookup.get("brand"),
                    lookup.get("package_quantity"),
                ),
                "original_name": lookup["name"],
                "brand": lookup.get("brand"),
                "package_quantity": lookup.get("package_quantity"),
                "image_url": lookup.get("image_url"),
            },
        },
    )


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/add",
        probatio.Required("list_id"): str,
        probatio.Required("value"): str,
        probatio.Required("quantity"): int,
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("minimum_stock"): probatio.Any(int, None),
        probatio.Optional("product_id"): probatio.Any(str, None),
        probatio.Optional("ean"): probatio.Any(str, None),
        probatio.Optional("name"): probatio.Any(str, None),
        probatio.Optional("original_name"): probatio.Any(str, None),
        probatio.Optional("brand"): probatio.Any(str, None),
        probatio.Optional("package_quantity"): probatio.Any(str, None),
        probatio.Optional("image_url"): probatio.Any(str, None),
        probatio.Optional("label_ids"): [str],
    }
)
async def websocket_add_inventory_product(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Resolve a product name or EAN and add it to one inventory list."""
    try:
        value = _clean_text(msg["value"], maximum=200, required=True)
        quantity = _clean_stock(msg["quantity"])
        category_id = _clean_text(
            msg.get("category_id"), maximum=64, required=False
        )
        category = _clean_text(msg.get("category"), maximum=100, required=False)
        minimum_stock = _clean_stock(msg.get("minimum_stock"), optional=True)
        product_id = _clean_text(msg.get("product_id"), maximum=64, required=False)
        explicit_ean = _clean_ean(msg.get("ean"))
        explicit_name = _clean_text(msg.get("name"), maximum=200, required=False)
        explicit_original_name = _clean_text(
            msg.get("original_name"), maximum=200, required=False
        )
        explicit_brand = _clean_text(msg.get("brand"), maximum=200, required=False)
        explicit_quantity = _clean_text(
            msg.get("package_quantity"), maximum=100, required=False
        )
        explicit_image = _clean_text(
            msg.get("image_url"), maximum=1000, required=False
        )
        labels_supplied = "label_ids" in msg
        explicit_label_ids = _clean_label_ids(msg.get("label_ids"))
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return

    database = _runtime(hass).database
    product = None
    is_ean = explicit_ean is not None or (value.isdigit() and 4 <= len(value) <= 32)
    try:
        inventory_entries = await database.async_list_inventory(msg["list_id"])
        products = await database.async_list_products(None, None)
        if product_id:
            product = next((item for item in products if item.id == product_id), None)
            if product is None:
                raise ProductNotFoundError(product_id)
        elif is_ean:
            ean = explicit_ean or value
            product = await database.async_get_product_by_ean(ean)
            if product is None:
                lookup = await async_lookup_open_facts(hass, ean)
                if lookup is None:
                    if not explicit_name:
                        _send_error(connection,
                            msg["id"], "product_not_found", localized_text("errors.ean_product_missing")
                        )
                        return
                    lookup = {
                        "name": explicit_original_name or explicit_name,
                        "brand": explicit_brand,
                        "package_quantity": explicit_quantity,
                        "image_url": explicit_image,
                    }
                original_name = explicit_original_name or lookup.get("name") or explicit_name or ean
                brand = explicit_brand or lookup.get("brand")
                package_quantity = explicit_quantity or lookup.get("package_quantity")
                product = await database.async_create_product(
                    ean=ean,
                    name=explicit_name or _inventory_product_name(
                        hass, original_name, brand, package_quantity
                    ),
                    original_name=original_name,
                    brand=brand,
                    package_quantity=package_quantity,
                    category=None,
                    image_url=explicit_image or lookup.get("image_url"),
                    source="open_food_facts",
                    label_ids=explicit_label_ids,
                )
        else:
            matches = products
            product = next(
                (item for item in matches if item.name.casefold() == value.casefold()),
                None,
            )
            if product is None:
                product = await database.async_create_product(
                    ean=None,
                    name=explicit_name or value,
                    original_name=explicit_original_name,
                    brand=explicit_brand,
                    package_quantity=explicit_quantity,
                    category=None,
                    image_url=explicit_image,
                    source="manual",
                    label_ids=explicit_label_ids,
                )

        if product is not None and labels_supplied:
            product = await database.async_update_product(
                product.id,
                ean=product.ean,
                name=product.name,
                original_name=product.original_name,
                brand=product.brand,
                package_quantity=product.package_quantity,
                category=None,
                image_url=product.image_url,
                label_ids=explicit_label_ids,
                list_id=msg["list_id"],
            )
            _fire_lists_changed(hass)

        existing = next(
            (
                entry
                for entry in inventory_entries
                if entry.product_id == product.id
            ),
            None,
        )
        if existing is not None:
            record = await database.async_update_inventory_entry(
                existing.id,
                stock=existing.stock + quantity,
                minimum_stock=minimum_stock if minimum_stock is not None else existing.minimum_stock,
                category_id=category_id if category_id is not None else existing.category_id,
                category=category if category is not None else existing.category_name,
                hidden=False,
            )
        else:
            record = await database.async_create_inventory_entry(
                list_id=msg["list_id"],
                product_id=product.id,
                stock=quantity,
                minimum_stock=minimum_stock,
                category_id=category_id,
                category=category,
            )
    except OpenFactsLookupError as error:
        _send_error(connection,
            msg["id"], "lookup_unavailable", getattr(error, "message", localized_text("errors.open_facts_unavailable"))
        )
        return
    except (ListNotFoundError, InventoryListRequiredError, ProductNotFoundError, CategoryNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_assignment_missing")
        )
        return
    except (DuplicateEANError, DuplicateInventoryProductError):
        _send_error(connection, msg["id"], "duplicate", localized_text("errors.product_exists"))
        return
    _fire_inventory_changed(hass, list_id=record.list_id, entry_id=record.id)
    connection.send_result(msg["id"], {"entry": record.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/create",
        probatio.Required("list_id"): str,
        probatio.Required("product_id"): str,
        probatio.Required("stock"): int,
        probatio.Optional("minimum_stock"): probatio.Any(int, None),
        probatio.Optional("restock_quantity"): int,
        probatio.Optional("restock_mode"): probatio.Any(str, None),
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("hidden"): bool,
    }
)
async def websocket_create_inventory_entry(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Assign a product to an inventory list."""
    try:
        record = await _runtime(hass).database.async_create_inventory_entry(
            list_id=msg["list_id"],
            product_id=msg["product_id"],
            stock=_clean_stock(msg["stock"]),
            minimum_stock=_clean_stock(msg.get("minimum_stock"), optional=True),
            restock_quantity=_clean_stock(msg.get("restock_quantity", 1)),
            restock_mode=msg.get("restock_mode", "inherit"),
            category_id=_clean_text(msg.get("category_id"), maximum=64, required=False),
            category=_clean_text(msg.get("category"), maximum=100, required=False),
            hidden=msg.get("hidden", False),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateInventoryProductError:
        _send_error(connection,
            msg["id"], "inventory_product_exists", localized_text("errors.inventory_product_exists")
        )
        return
    except (ListNotFoundError, InventoryListRequiredError, ProductNotFoundError, CategoryNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_product_missing")
        )
        return
    _fire_inventory_changed(hass, list_id=record.list_id, entry_id=record.id)
    connection.send_result(msg["id"], {"entry": record.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/update",
        probatio.Required("entry_id"): str,
        probatio.Required("stock"): int,
        probatio.Optional("minimum_stock"): probatio.Any(int, None),
        probatio.Optional("restock_quantity"): int,
        probatio.Optional("restock_mode"): probatio.Any(str, None),
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("hidden"): bool,
        probatio.Optional("label_ids"): [str],
    }
)
async def websocket_update_inventory_entry(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Correct stock, configure restocking and optionally edit product labels."""
    try:
        record = await _runtime(hass).database.async_update_inventory_entry(
            msg["entry_id"],
            stock=_clean_stock(msg["stock"]),
            minimum_stock=_clean_stock(msg.get("minimum_stock"), optional=True),
            restock_quantity=_clean_stock(msg.get("restock_quantity"), optional=True),
            restock_mode=msg.get("restock_mode"),
            category_id=_clean_text(msg.get("category_id"), maximum=64, required=False),
            category=_clean_text(msg.get("category"), maximum=100, required=False),
            hidden=msg.get("hidden", False),
            label_ids=_clean_label_ids(msg["label_ids"]) if "label_ids" in msg else None,
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except LabelNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.category_or_label_missing")
        )
        return
    except (InventoryEntryNotFoundError, CategoryNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_entry_missing")
        )
        return
    _fire_inventory_changed(hass, list_id=record.list_id, entry_id=record.id)
    if "label_ids" in msg:
        _fire_lists_changed(hass)
    connection.send_result(msg["id"], {"entry": record.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/visibility",
        probatio.Required("entry_id"): str,
        probatio.Required("hidden"): bool,
    }
)
async def websocket_set_inventory_hidden(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Persist the visible state selected from an inventory card."""
    try:
        record = await _runtime(hass).database.async_set_inventory_hidden(
            msg["entry_id"], msg["hidden"]
        )
    except InventoryEntryNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_entry_missing")
        )
        return
    _fire_inventory_changed(hass, list_id=record.list_id, entry_id=record.id)
    connection.send_result(msg["id"], {"entry": record.as_dict()})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/inventory/undo",
    probatio.Required("token"): str,
    probatio.Optional("include_transfer", default=False): bool,
})
async def websocket_undo_inventory_booking(hass, connection, msg) -> None:
    """Reverse only a still-current booking, never a newer user's change."""
    try:
        result = await _runtime(hass).database.async_undo_inventory_booking(msg["token"], msg["include_transfer"])
    except (ValueError, InventoryEntryNotFoundError) as error:
        _send_input_error(connection, msg, error)
        return
    _fire_inventory_changed(hass, list_id=result["list_id"], entry_id=result["entry"]["id"] if result["entry"] else None)
    if result["target_list_id"]:
        _fire_items_changed(hass, result["target_list_id"])
    connection.send_result(msg["id"], result)


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/adjust",
        probatio.Required("entry_id"): str,
        probatio.Required("delta"): int,
    }
)
async def websocket_adjust_inventory_entry(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Adjust stock from an inventory card."""
    delta = msg["delta"]
    if isinstance(delta, bool) or delta == 0 or abs(delta) > 1000000:
        _send_input_error(connection, msg, ValueError(localized_text("errors.delta_invalid")))
        return
    try:
        result = await _runtime(hass).database.async_adjust_inventory_with_restock(
            msg["entry_id"], delta
        )
    except InventoryEntryNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_entry_missing")
        )
        return
    record = result["entry"]
    _fire_inventory_changed(hass, list_id=record["list_id"], entry_id=record["id"])
    if result.get("transfer"):
        _fire_items_changed(hass, result["transfer"]["target_list_id"])
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/inventory/restock/settings/get",
    probatio.Required("list_id"): str,
})
async def websocket_get_inventory_restock_settings(hass, connection, msg) -> None:
    """Return automatic restock settings."""
    try:
        settings = await _runtime(hass).database.async_get_inventory_restock_settings(msg["list_id"])
    except (ListNotFoundError, InventoryListRequiredError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_missing"))
        return
    connection.send_result(msg["id"], {"settings": settings.as_dict()})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/inventory/restock/settings/set",
    probatio.Required("list_id"): str,
    probatio.Optional("target_list_id"): probatio.Any(str, None),
    probatio.Required("enabled"): bool,
    probatio.Optional("mode"): probatio.Any(str, None),
    probatio.Optional("fixed_quantity"): probatio.Any(int, None),
})
async def websocket_set_inventory_restock_settings(hass, connection, msg) -> None:
    """Persist automatic restock settings."""
    try:
        settings = await _runtime(hass).database.async_set_inventory_restock_settings(
            msg["list_id"], msg.get("target_list_id"), msg["enabled"],
            msg.get("mode"), _clean_stock(msg.get("fixed_quantity"), optional=True),
        )
    except (ValueError, ListNotFoundError, InventoryListRequiredError) as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"settings": settings.as_dict()})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/inventory/restock/preview",
    probatio.Required("list_id"): str,
})
async def websocket_preview_inventory_restock(hass, connection, msg) -> None:
    """Preview current shortages and existing open quantities."""
    try:
        result = await _runtime(hass).database.async_preview_inventory_restock(msg["list_id"])
    except (ListNotFoundError, InventoryListRequiredError) as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/inventory/restock/apply",
    probatio.Required("list_id"): str,
})
async def websocket_apply_inventory_restock(hass, connection, msg) -> None:
    """Transfer current shortages after an explicit card confirmation."""
    try:
        result = await _runtime(hass).database.async_apply_inventory_restock(msg["list_id"])
    except (ValueError, ListNotFoundError, InventoryListRequiredError) as error:
        _send_input_error(connection, msg, error)
        return
    _fire_items_changed(hass, result["target_list_id"])
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/inventory/restock/latch/reset",
    probatio.Required("list_id"): str,
    probatio.Required("source_type"): str,
    probatio.Required("source_id"): str,
})
async def websocket_reset_inventory_restock_latch(hass, connection, msg) -> None:
    """Reset a fixed-mode latch."""
    try:
        await _runtime(hass).database.async_reset_inventory_restock_latch(
            msg["list_id"], msg["source_type"], msg["source_id"]
        )
    except (ValueError, ListNotFoundError, InventoryListRequiredError) as error:
        _send_input_error(connection, msg, error)
        return
    _fire_inventory_changed(hass, list_id=msg["list_id"], entry_id=None)
    connection.send_result(msg["id"], {"success": True})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/inventory/restock/confirm_zero",
    probatio.Required("entry_id"): str,
    probatio.Required("quantity"): int,
})
async def websocket_confirm_zero_stock_restock(hass, connection, msg) -> None:
    """Confirm adding a removal attempted while stock was already zero."""
    try:
        result = await _runtime(hass).database.async_confirm_zero_stock_restock(
            msg["entry_id"], msg["quantity"]
        )
    except (ValueError, InventoryEntryNotFoundError) as error:
        _send_input_error(connection, msg, error)
        return
    _fire_items_changed(hass, result["target_list_id"])
    connection.send_result(msg["id"], {"transfer": result})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/delete",
        probatio.Required("entry_id"): str,
    }
)
async def websocket_delete_inventory_entry(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Remove a product from an inventory list."""
    try:
        list_id = await _runtime(hass).database.async_delete_inventory_entry(
            msg["entry_id"]
        )
    except InventoryEntryNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_entry_missing")
        )
        return
    _fire_inventory_changed(hass, list_id=list_id, entry_id=None)
    connection.send_result(msg["id"], {"success": True})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/groups/list",
        probatio.Required("list_id"): str,
    }
)
async def websocket_list_inventory_groups(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return all explicit variant groups of an inventory list."""
    try:
        groups = await _runtime(hass).database.async_list_inventory_groups(
            msg["list_id"]
        )
    except (ListNotFoundError, InventoryListRequiredError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_missing")
        )
        return
    connection.send_result(
        msg["id"], {"groups": [group.as_dict() for group in groups]}
    )


def _inventory_group_payload(msg: dict[str, Any]) -> dict[str, Any]:
    """Validate the shared group create/update payload."""
    return {
        "name": _clean_text(msg["name"], maximum=200, required=True),
        "minimum_stock": _clean_stock(msg.get("minimum_stock"), optional=True),
        "restock_quantity": _clean_stock(
            msg.get("restock_quantity", None if "group_id" in msg else 1),
            optional="group_id" in msg,
        ),
        "restock_mode": msg.get("restock_mode", None if "group_id" in msg else "inherit"),
        "category_id": _clean_text(
            msg.get("category_id"), maximum=64, required=False
        ),
        "category": _clean_text(msg.get("category"), maximum=100, required=False),
        "member_ids": list(dict.fromkeys(msg["member_ids"])),
    }


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/groups/create",
        probatio.Required("list_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("minimum_stock"): probatio.Any(int, None),
        probatio.Optional("restock_quantity"): int,
        probatio.Optional("restock_mode"): probatio.Any(str, None),
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Required("member_ids"): [str],
    }
)
async def websocket_create_inventory_group(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a list-local inventory group."""
    try:
        group = await _runtime(hass).database.async_create_inventory_group(
            list_id=msg["list_id"], **_inventory_group_payload(msg)
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except InvalidInventoryGroupMembersError as error:
        _send_error(connection, msg["id"], "invalid_group_members", error)
        return
    except DuplicateInventoryGroupError:
        _send_error(connection,
            msg["id"], "duplicate_inventory_group", localized_text("errors.group_name_exists")
        )
        return
    except (ListNotFoundError, InventoryListRequiredError, CategoryNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_category_missing")
        )
        return
    _fire_inventory_changed(hass, list_id=group.list_id, entry_id=None)
    connection.send_result(msg["id"], {"group": group.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/groups/update",
        probatio.Required("group_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("minimum_stock"): probatio.Any(int, None),
        probatio.Optional("restock_quantity"): int,
        probatio.Optional("restock_mode"): probatio.Any(str, None),
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Required("member_ids"): [str],
    }
)
async def websocket_update_inventory_group(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Update a list-local inventory group and its members."""
    try:
        group = await _runtime(hass).database.async_update_inventory_group(
            msg["group_id"], **_inventory_group_payload(msg)
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except InvalidInventoryGroupMembersError as error:
        _send_error(connection, msg["id"], "invalid_group_members", error)
        return
    except DuplicateInventoryGroupError:
        _send_error(connection,
            msg["id"], "duplicate_inventory_group", localized_text("errors.group_name_exists")
        )
        return
    except (InventoryGroupNotFoundError, CategoryNotFoundError):
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_group_category_missing")
        )
        return
    _fire_inventory_changed(hass, list_id=group.list_id, entry_id=None)
    connection.send_result(msg["id"], {"group": group.as_dict()})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/inventory/groups/delete",
        probatio.Required("group_id"): str,
    }
)
async def websocket_delete_inventory_group(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Dissolve an inventory group without deleting its products."""
    try:
        list_id = await _runtime(hass).database.async_delete_inventory_group(
            msg["group_id"]
        )
    except InventoryGroupNotFoundError:
        _send_error(connection,
            msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_group_missing")
        )
        return
    _fire_inventory_changed(hass, list_id=list_id, entry_id=None)
    connection.send_result(msg["id"])


def _clean_scanner_address(value: Any) -> str:
    address = normalize_scanner_address(
        _clean_text(value, maximum=100, required=True)
    )
    if not address:
        raise ValueError(localized_text("errors.scanner_address_required"))
    return address


def _scanner_route_values(msg: dict[str, Any]) -> tuple[str, str | None, str | None]:
    routing = msg["routing"]
    list_id = _clean_text(msg.get("list_id"), maximum=64, required=False)
    action = msg.get("action")
    if routing == "active_target":
        return routing, None, None
    if list_id is None or action not in SCANNER_ACTIONS:
        raise ValueError(localized_text("errors.scanner_route_required"))
    return routing, list_id, action


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/scanner/products/camera",
    probatio.Required("ean"): str,
    probatio.Required("request_id"): str,
})
async def websocket_product_camera_scan(hass, connection, msg):
    from uuid import UUID, uuid5, NAMESPACE_URL
    try:
        request_id = str(UUID(msg["request_id"]))
        scan_id = str(uuid5(NAMESPACE_URL, f"ha-list-manager:product-camera:{connection.user.id}:{request_id}"))
        result = await _runtime(hass).scanner.async_queue_product_scan(
            _clean_ean(msg["ean"]), scan_id=scan_id)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/scanner/products/target/set"})
async def websocket_product_scanner_target(hass, connection, msg):
    target = await _runtime(hass).scanner.async_set_product_target()
    connection.send_result(msg["id"], {"target": target.as_dict()})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/scanner/camera",
    probatio.Required("list_id"): str,
    probatio.Required("ean"): str,
    probatio.Required("request_id"): str,
    probatio.Optional("quantity", default=1): int,
    probatio.Optional("confirm", default=False): bool,
    probatio.Optional("name"): str,
    probatio.Optional("description"): probatio.Any(str,None),
    probatio.Optional("category_id"): probatio.Any(str,None),
    probatio.Optional("category"): probatio.Any(str,None),
    probatio.Optional("label_ids", default=[]): [str],
    probatio.Optional("offer_only", default=False): bool,
    probatio.Optional("remember_product_category", default=False): bool,
    probatio.Optional("remember_product_labels", default=False): bool,
    probatio.Optional("brand"): probatio.Any(str,None),
    probatio.Optional("package_quantity"): probatio.Any(str,None),
    probatio.Optional("image_url"): probatio.Any(str,None),
    probatio.Optional("product_source"): probatio.In(["manual","open_food_facts"]),
})
async def websocket_camera_scan(hass, connection, msg):
    try:
        from uuid import UUID
        request_id = str(UUID(msg["request_id"]))
        details = None
        product_data = None
        if msg["confirm"]:
            details = {
                "name": _clean_text(msg.get("name"), maximum=200, required=True),
                "description": _clean_text(msg.get("description"), maximum=2000, required=False),
                "category_id": _clean_text(msg.get("category_id"),maximum=64,required=False),
                "category": _clean_text(msg.get("category"),maximum=100,required=False),
                "label_ids": _clean_label_ids(msg["label_ids"]),
                "offer_only": msg["offer_only"],
                "remember_product_category": msg["remember_product_category"],
                "remember_product_labels": msg["remember_product_labels"],
            }
            product_data = {"name": details["name"],
                "brand": _clean_text(msg.get("brand"),maximum=200,required=False),
                "package_quantity": _clean_text(msg.get("package_quantity"),maximum=100,required=False),
                "image_url": _clean_text(msg.get("image_url"),maximum=1000,required=False),
                "source": msg.get("product_source","manual"),
            }
        result = await _runtime(hass).scanner.async_camera_scan(
            msg["list_id"], msg["ean"], request_id, connection.user.id,
            _clean_quantity(msg["quantity"]), confirm=msg["confirm"],
            item_data=details, product_data=product_data)
    except (ValueError, ListNotFoundError) as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], result)


def _script_qr_result(options):
    from .scanner import SCRIPT_QR_PREFIX
    return {"codes": [
        {"id": code_id, "code": SCRIPT_QR_PREFIX + code_id, **record}
        for code_id, record in options.get("script_qr_codes", {}).items()
    ]}


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/script_qr/list"})
async def websocket_script_qr_list(hass, connection, msg):
    connection.send_result(msg["id"], _script_qr_result(_runtime(hass).config_entry.options))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/script_qr/create",
    probatio.Required("script_entity"): str,
    probatio.Optional("identifier", default=""): str,
})
async def websocket_script_qr_create(hass, connection, msg):
    from uuid import uuid4

    script = msg["script_entity"].strip()
    try:
        if not script.startswith("script.") or hass.states.get(script) is None:
            raise ValueError(localized_text("scripts.qr_unavailable"))
        identifier = _clean_text(msg["identifier"], maximum=100, required=False)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    entry = _runtime(hass).config_entry
    options = dict(entry.options)
    codes = dict(options.get("script_qr_codes", {}))
    code_id = uuid4().hex
    codes[code_id] = {"script_entity": script, "identifier": identifier or ""}
    options["script_qr_codes"] = codes
    hass.config_entries.async_update_entry(entry, options=options)
    connection.send_result(msg["id"], {**_script_qr_result(options), "created_id": code_id})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/script_qr/delete",
    probatio.Required("code_id"): str,
})
async def websocket_script_qr_delete(hass, connection, msg):
    entry = _runtime(hass).config_entry
    options = dict(entry.options)
    codes = dict(options.get("script_qr_codes", {}))
    codes.pop(msg["code_id"], None)
    options["script_qr_codes"] = codes
    hass.config_entries.async_update_entry(entry, options=options)
    connection.send_result(msg["id"], _script_qr_result(options))


@websocket_api.require_admin
@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/scanners/list"}
)
async def websocket_list_scanners(hass, connection, msg) -> None:
    records = await _runtime(hass).database.async_list_scanners()
    manager = _runtime(hass).scanner
    from .entity_scanner import usb_scanners, prepare_config
    scanners = []
    for item in records:
        data = item.as_dict()
        if item.entity:
            try:
                data["entity"] = prepare_config(hass, item.entity, item.source_type)
            except ValueError:
                pass
        scanners.append(data)
    connection.send_result(msg["id"], {"scanners": scanners, "usb_scanners": usb_scanners(hass), "mqtt_error": manager.mqtt_error if manager else None})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanners/create",
        probatio.Required("name"): str,
        probatio.Optional("address", default=""): str,
        probatio.Optional("source_type", default="eyoyo"): probatio.In(("eyoyo", "mqtt", "entity", "usb_mqtt")),
        probatio.Optional("mqtt"): probatio.Any(dict, None),
        probatio.Optional("entity"): probatio.Any(dict, None),
        probatio.Required("enabled"): bool,
        probatio.Required("routing"): probatio.In(SCANNER_ROUTING),
        probatio.Optional("list_id"): probatio.Any(str, None),
        probatio.Optional("action"): probatio.Any(probatio.In(SCANNER_ACTIONS), None),
    }
)
async def websocket_create_scanner(hass, connection, msg) -> None:
    try:
        from .entity_scanner import prepare_config
        entity = prepare_config(hass, msg.get("entity"), msg["source_type"]) if msg["source_type"] in {"entity", "usb_mqtt"} else None
        routing, list_id, action = _scanner_route_values(msg)
        record = await _runtime(hass).database.async_create_scanner(
            name=_clean_text(msg["name"], maximum=100, required=True),
            address=_clean_scanner_address(msg["address"]) if msg["source_type"] == "eyoyo" else "",
            source_type=msg["source_type"], mqtt=msg.get("mqtt"), entity=entity,
            enabled=msg["enabled"], routing=routing,
            list_id=list_id, action=action,
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateScannerAddressError:
        _send_error(connection, msg["id"], "scanner_exists", localized_text("errors.scanner_address_exists"))
        return
    except (ListNotFoundError, InventoryListRequiredError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_missing"))
        return
    if _runtime(hass).scanner is not None:
        await _runtime(hass).scanner.async_refresh_mqtt()
    connection.send_result(msg["id"], {"scanner": record.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanners/update",
        probatio.Required("scanner_id"): str,
        probatio.Required("name"): str,
        probatio.Optional("address", default=""): str,
        probatio.Optional("source_type", default="eyoyo"): probatio.In(("eyoyo", "mqtt", "entity", "usb_mqtt")),
        probatio.Optional("mqtt"): probatio.Any(dict, None),
        probatio.Optional("entity"): probatio.Any(dict, None),
        probatio.Required("enabled"): bool,
        probatio.Required("routing"): probatio.In(SCANNER_ROUTING),
        probatio.Optional("list_id"): probatio.Any(str, None),
        probatio.Optional("action"): probatio.Any(probatio.In(SCANNER_ACTIONS), None),
    }
)
async def websocket_update_scanner(hass, connection, msg) -> None:
    try:
        from .entity_scanner import prepare_config
        entity = prepare_config(hass, msg.get("entity"), msg["source_type"]) if msg["source_type"] in {"entity", "usb_mqtt"} else None
        routing, list_id, action = _scanner_route_values(msg)
        record = await _runtime(hass).database.async_update_scanner(
            msg["scanner_id"],
            name=_clean_text(msg["name"], maximum=100, required=True),
            address=_clean_scanner_address(msg["address"]) if msg["source_type"] == "eyoyo" else "",
            source_type=msg["source_type"], mqtt=msg.get("mqtt"), entity=entity,
            enabled=msg["enabled"], routing=routing,
            list_id=list_id, action=action,
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except DuplicateScannerAddressError:
        _send_error(connection, msg["id"], "scanner_exists", localized_text("errors.scanner_address_exists"))
        return
    except (ScannerNotFoundError, ListNotFoundError, InventoryListRequiredError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.scanner_inventory_missing"))
        return
    if _runtime(hass).scanner is not None:
        await _runtime(hass).scanner.async_refresh_mqtt()
    connection.send_result(msg["id"], {"scanner": record.as_dict()})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanners/delete",
        probatio.Required("scanner_id"): str,
    }
)
async def websocket_delete_scanner(hass, connection, msg) -> None:
    try:
        await _runtime(hass).database.async_delete_scanner(msg["scanner_id"])
    except ScannerNotFoundError:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.scanner_not_found"))
        return
    if _runtime(hass).scanner is not None:
        await _runtime(hass).scanner.async_refresh_mqtt()
    connection.send_result(msg["id"])


@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/scanner/target/get"}
)
async def websocket_get_scanner_target(hass, connection, msg) -> None:
    target = await _runtime(hass).database.async_get_scanner_target()
    connection.send_result(msg["id"], {"target": target.as_dict() if target else None})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanner/target/set",
        probatio.Required("list_id"): str,
        probatio.Required("action"): probatio.In(SCANNER_ACTIONS),
    }
)
async def websocket_set_scanner_target(hass, connection, msg) -> None:
    try:
        target = await _runtime(hass).scanner.async_set_target(
            msg["list_id"], msg["action"]
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except (ListNotFoundError, InventoryListRequiredError):
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.inventory_list_missing"))
        return
    connection.send_result(msg["id"], {"target": target.as_dict()})


@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/scanner/target/clear"}
)
async def websocket_clear_scanner_target(hass, connection, msg) -> None:
    target = await _runtime(hass).database.async_get_scanner_target()
    if target and target.action == "product" and not connection.user.is_admin:
        _send_error(connection, msg["id"], websocket_api.ERR_UNAUTHORIZED, localized_text("errors.unauthorized"))
        return
    await _runtime(hass).scanner.async_clear_target()
    connection.send_result(msg["id"], {"target": None})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanner/simulate",
        probatio.Required("ean"): str,
        probatio.Required("list_id"): str,
        probatio.Required("action"): probatio.In(SCANNER_ACTIONS),
        probatio.Optional("scanner_id"): probatio.Any(str, None),
        probatio.Optional("quantity", default=1): int,
        probatio.Optional("corrected_stock"): probatio.Any(int, None),
        probatio.Optional("minimum_stock"): probatio.Any(int, None),
        probatio.Optional("delay_seconds", default=0): int,
    }
)
async def websocket_simulate_scan(hass, connection, msg) -> None:
    quantity = msg.get("quantity", 1)
    corrected_stock = msg.get("corrected_stock")
    delay_seconds = msg.get("delay_seconds", 0)
    if isinstance(quantity, bool) or not 1 <= quantity <= 1_000_000:
        _send_input_error(connection, msg, ValueError(localized_text("errors.positive_quantity_invalid")))
        return
    if corrected_stock is not None and (
        isinstance(corrected_stock, bool) or not 0 <= corrected_stock <= 1_000_000
    ):
        _send_input_error(connection, msg, ValueError(localized_text("errors.stock_invalid")))
        return
    if isinstance(delay_seconds, bool) or not 0 <= delay_seconds <= 300:
        _send_input_error(connection, msg, ValueError(localized_text("errors.delay_invalid")))
        return
    scan = {
        "ean": msg["ean"], "source": "simulation",
        "scanner_id": msg.get("scanner_id"), "list_id": msg["list_id"],
        "action": msg["action"], "quantity": quantity,
        "corrected_stock": corrected_stock,
    }
    if delay_seconds:
        hass.async_create_task(_async_delayed_simulation(hass, delay_seconds, scan))
        connection.send_result(msg["id"], {
            "scheduled": True, "delay_seconds": delay_seconds,
            "message": localized_text("backend.scan_scheduled", p0=delay_seconds),
        })
        return
    result = await _runtime(hass).scanner.async_process_scan(
        **scan,
    )
    connection.send_result(msg["id"], result)


async def _async_delayed_simulation(
    hass: HomeAssistant, delay_seconds: int, scan: dict[str, Any]
) -> None:
    """Run a simulated scan independently of the administration frontend."""
    await asyncio.sleep(delay_seconds)
    await _runtime(hass).scanner.async_process_scan(**scan)


@websocket_api.require_admin
@localized_command(
    {probatio.Required("type"): f"{DOMAIN}/scanner/queue/list"}
)
async def websocket_pending_scans(hass, connection, msg) -> None:
    """Return scans waiting for product data or a corrected stock value."""
    records = await _runtime(hass).scanner.async_pending_scans()
    connection.send_result(msg["id"], {"scans": records})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanner/queue/list_for_list",
        probatio.Required("list_id"): str,
    }
)
async def websocket_pending_scans_for_list(hass, connection, msg) -> None:
    """Return actionable scans for one inventory or shopping list."""
    scans = await _runtime(hass).scanner.async_pending_scans(msg["list_id"])
    connection.send_result(msg["id"], {"scans": scans})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanner/queue/hold",
        probatio.Required("scan_id"): str,
    }
)
async def websocket_hold_pending_scan(hass, connection, msg) -> None:
    """Legacy view notification; opening a scan never claims its editor slot."""
    if not await _require_product_scan_admin(hass, connection, msg):
        return
    record = await _runtime(hass).database.async_get_scan_history_record(msg["scan_id"])
    if record is None or record.status not in {"queued", "offered", "needs_input"}:
        _send_error(connection, msg["id"], websocket_api.ERR_NOT_FOUND, localized_text("errors.offered_scan_missing"))
        return
    connection.send_result(msg["id"], {"scan": record.as_dict()})


async def _require_product_scan_admin(hass, connection, msg):
    if connection.user.is_admin:
        return True
    record = await _runtime(hass).database.async_get_scan_history_record(msg["scan_id"])
    if record and record.action == "product":
        _send_error(connection, msg["id"], websocket_api.ERR_UNAUTHORIZED, localized_text("errors.unauthorized"))
        return False
    return True


def _clean_scan_session(value: str) -> str:
    return _clean_text(value, maximum=100, required=True)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/scanner/queue/view",
    probatio.Required("scan_id"): str,
    probatio.Required("session_id"): str,
    probatio.Optional("open", default=True): bool,
})
async def websocket_view_pending_scan(hass, connection, msg) -> None:
    if not await _require_product_scan_admin(hass, connection, msg):
        return
    try:
        record = await _runtime(hass).scanner.async_view_pending_scan(
            msg["scan_id"], _clean_scan_session(msg["session_id"]), connection, msg["open"])
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"scan": record})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/scanner/queue/edit",
    probatio.Required("scan_id"): str,
    probatio.Required("session_id"): str,
})
async def websocket_edit_pending_scan(hass, connection, msg) -> None:
    if not await _require_product_scan_admin(hass, connection, msg):
        return
    try:
        record = await _runtime(hass).scanner.async_edit_pending_scan(
            msg["scan_id"], _clean_scan_session(msg["session_id"]), connection)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"scan": record})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/scanner/queue/release",
    probatio.Required("scan_id"): str,
    probatio.Required("session_id"): str,
})
async def websocket_release_pending_scan(hass, connection, msg) -> None:
    if not await _require_product_scan_admin(hass, connection, msg):
        return
    try:
        record = await _runtime(hass).scanner.async_release_pending_scan(
            msg["scan_id"], _clean_scan_session(msg["session_id"]), connection)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"scan": record})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/scanner/queue/discard",
    probatio.Required("scan_id"): str,
    probatio.Required("session_id"): str,
})
async def websocket_discard_pending_scan(hass, connection, msg) -> None:
    if not await _require_product_scan_admin(hass, connection, msg):
        return
    try:
        record = await _runtime(hass).scanner.async_discard_pending_scan(
            msg["scan_id"], session_id=_clean_scan_session(msg["session_id"]), connection=connection)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"success": True, "scan": record})


@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanner/queue/resolve",
        probatio.Required("scan_id"): str,
        probatio.Optional("session_id"): str,
        probatio.Optional("corrected_stock"): probatio.Any(int, None),
        probatio.Optional("minimum_stock"): probatio.Any(int, None),
        probatio.Optional("restock_quantity"): int,
        probatio.Optional("restock_mode"): probatio.Any(str, None),
        probatio.Optional("category_id"): probatio.Any(str, None),
        probatio.Optional("category"): probatio.Any(str, None),
        probatio.Optional("name"): probatio.Any(str, None),
        probatio.Optional("original_name"): probatio.Any(str, None),
        probatio.Optional("brand"): probatio.Any(str, None),
        probatio.Optional("package_quantity"): probatio.Any(str, None),
        probatio.Optional("product_category"): probatio.Any(str, None),
        probatio.Optional("image_url"): probatio.Any(str, None),
        probatio.Optional("label_ids"): [str],
        probatio.Optional("restock_zero", default=False): bool,
    }
)
async def websocket_resolve_pending_scan(hass, connection, msg) -> None:
    """Complete one pending scan from a card or the administration panel."""
    if not await _require_product_scan_admin(hass, connection, msg):
        return
    try:
        corrected_stock = _clean_stock(msg.get("corrected_stock"), optional=True)
        product_data = None
        product_label_ids = (
            _clean_label_ids(msg["label_ids"]) if "label_ids" in msg else None
        )
        if msg.get("name") is not None:
            product_data = {
                "name": _clean_text(msg.get("name"), maximum=300, required=True),
                "original_name": _clean_text(msg.get("original_name"), maximum=300, required=False),
                "brand": _clean_text(msg.get("brand"), maximum=200, required=False),
                "package_quantity": _clean_text(msg.get("package_quantity"), maximum=100, required=False),
                "product_category": _clean_text(msg.get("product_category"), maximum=200, required=False),
                "image_url": _clean_text(msg.get("image_url"), maximum=2000, required=False),
                "label_ids": product_label_ids or [],
            }
        result = await _runtime(hass).scanner.async_resolve_pending_scan(
            msg["scan_id"], corrected_stock=corrected_stock,
            session_id=_clean_scan_session(msg["session_id"]) if "session_id" in msg else None,
            connection=connection,
            minimum_stock=_clean_stock(msg.get("minimum_stock"), optional=True),
            restock_quantity=_clean_stock(msg.get("restock_quantity"), optional=True),
            restock_mode=msg.get("restock_mode"),
            category_id=_clean_text(msg.get("category_id"), maximum=100, required=False),
            category=_clean_text(msg.get("category"), maximum=200, required=False),
            product_data=product_data,
            product_label_ids=product_label_ids,
            restock_zero=msg.get("restock_zero", False),
        )
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanner/queue/dismiss",
        probatio.Required("scan_id"): str,
    }
)
async def websocket_dismiss_pending_scan(hass, connection, msg) -> None:
    """Dismiss a queued scan without applying it."""
    try:
        record = await _runtime(hass).scanner.async_discard_pending_scan(msg["scan_id"])
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], {"success": True, "scan": record})


@websocket_api.require_admin
@localized_command(
    {
        probatio.Required("type"): f"{DOMAIN}/scanner/history",
        probatio.Optional("limit", default=100): int,
        probatio.Optional("offset", default=0): int,
    }
)
async def websocket_scan_history(hass, connection, msg) -> None:
    records, total = await _runtime(hass).database.async_list_scan_history(
        msg.get("limit", 100), msg.get("offset", 0)
    )
    connection.send_result(
        msg["id"], {"history": [item.as_dict() for item in records], "total": total}
    )


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/lists/script/get",
    probatio.Required("list_id"): str,
})
async def websocket_get_list_script_settings(hass, connection, msg):
    """Return one list's script and translated, type-specific event choices."""
    try:
        result = await _runtime(hass).database.async_get_list_script_settings(msg["list_id"])
    except ListNotFoundError as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/lists/script/set",
    probatio.Required("list_id"): str,
    probatio.Required("enabled"): bool,
    probatio.Optional("script_entity"): probatio.Any(str, None),
    probatio.Required("events"): [str],
})
async def websocket_set_list_script_settings(hass, connection, msg):
    """Only administrators may attach a Home Assistant script to a list."""
    entity_id = msg.get("script_entity")
    if msg["enabled"] and (not entity_id or hass.states.get(entity_id) is None):
        _send_input_error(connection, msg, ValueError(localized_text("scripts.script_missing")))
        return
    try:
        result = await _runtime(hass).database.async_set_list_script_settings(
            msg["list_id"], msg["enabled"], entity_id, msg["events"],
        )
    except (ValueError, ListNotFoundError) as error:
        _send_input_error(connection, msg, error)
        return
    connection.send_result(msg["id"], result)


_WATCHLIST_KIND = probatio.In({"movie", "tv"})
_WATCHLIST_ID = probatio.All(int, probatio.Range(min=1, max=2147483647))
_WATCHLIST_SEASON = probatio.All(int, probatio.Range(min=0, max=9999))
_WATCHLIST_MEDIA = {
    probatio.Required("kind"): _WATCHLIST_KIND,
    probatio.Required("media_id"): _WATCHLIST_ID,
}


def _watchlist_client(hass):
    options = _runtime(hass).config_entry.options
    return Tmdb(hass, options.get("tmdb_token"), options.get("watchlist_metadata_language") or current_language())


_WATCHLIST_ITEM = {
    probatio.Required("kind"): probatio.In({"movie", "tv", "collection"}),
    probatio.Required("media_id"): _WATCHLIST_ID,
}


async def _watchlist_state(hass, user_id=None, resume_after=None):
    runtime = _runtime(hass)
    database = runtime.database
    result = await database._async_run(watchlist.state, database, user_id)
    options = runtime.config_entry.options
    region = streaming_region(hass, options)
    playback = watchlist.playback_settings(options)
    cache = watchlist_cache(hass)
    today = date.today().isoformat()
    for title in result["titles"]:
        next_episode = title.get("continue_watching")
        if not next_episode or "title" in next_episode:
            continue
        season, number = next_episode["season"], next_episode["episode"]
        key = f"resume:{title['id']}:{season}:{number}"
        record = await cache.read(key, 24)
        if (options.get("tmdb_token") and resume_after and resume_after[0] == title["id"]
                and season != resume_after[1] and (record is None or record["stale"])):
            try:
                episode = await _watchlist_client(hass).episode(title["id"], season, number)
                await cache.write(key, episode)
            except (watchlist.WatchlistError, KeyError, TypeError, ValueError):
                pass  # The progress update already succeeded; the series image is still usable.
            # Progress or title details may have changed while TMDB was responding.
            return await _watchlist_state(hass, user_id)
        if record:
            details = watchlist.resume_details(season, record["data"])
            if details.get("date", "") > today:
                del title["continue_watching"]
            else:
                next_episode.update(details)
    return {**result, "configured": bool(options.get("tmdb_token")), "region": region,
            "players": playback["players"] if playback["script"] else [],
            "local_sources": playback["local_sources"] if playback["script"] else [],
            "availability": await cache.availability(region, result["titles"]) if region and result["titles"] else {},
            "dated_resume_only": await watchlist_subscriptions(hass).dated_resume_only(user_id) if user_id else False,
            "subscriptions": await _watchlist_subscription_view(hass, options, region, user_id)}


async def _watchlist_subscription_view(hass, options, region, user_id):
    if not region or user_id is None:
        return {"own": [], "household": []}
    peers = ()
    if options.get("watchlist_share_subscriptions", False):
        peers = [user.id for user in await hass.auth.async_get_users() if user.is_active and not user.system_generated]
    return await watchlist_subscriptions(hass).view(region, user_id, peers)


async def _watchlist_episodes(hass, title, number, refresh=False):
    summary = watchlist.season_summary(title, number)
    database = _runtime(hass).database
    media_id = title["id"]
    generation = title.get("season_cache_generation")
    episodes = await database._async_run(watchlist.stored_season, database, media_id, number)
    fresh = generation is None or number in title.get("season_cache_fresh", [])
    if (episodes is not None and not refresh and fresh
            and len(episodes) == summary["count"]):
        return episodes
    try:
        episodes = await _watchlist_client(hass).season(media_id, number)
    except watchlist.WatchlistError:
        if episodes is not None and not refresh:
            return episodes
        raise
    await database._async_run(watchlist.save_season, database, media_id, number, episodes, generation)
    return episodes


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/state"})
async def websocket_watchlist_state(hass, connection, msg):
    connection.send_result(msg["id"], await _watchlist_state(hass, connection.user.id))


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/resume_filter",
                    probatio.Required("dated_only"): bool})
async def websocket_watchlist_resume_filter(hass, connection, msg):
    user_id = connection.user.id
    await watchlist_subscriptions(hass).save_dated_resume_only(user_id, msg["dated_only"])
    hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {"watchlist_private": True, "user_id": user_id})
    connection.send_result(msg["id"], {"dated_resume_only": msg["dated_only"]})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/search",
    probatio.Required("kind"): probatio.In({"movie", "tv", "all"}),
    probatio.Required("query"): probatio.All(str, probatio.Length(min=1, max=200)),
    probatio.Optional("page", default=1): probatio.All(int, probatio.Range(min=1, max=500)),
})
async def websocket_watchlist_search(hass, connection, msg):
    try:
        query = _clean_text(msg["query"], maximum=200, required=True)
        result = await _watchlist_client(hass).search(msg["kind"], query, msg["page"])
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/catalog",
    probatio.Optional("query"): probatio.All(str, probatio.Length(max=200)),
    probatio.Optional("page"): probatio.All(int, probatio.Range(min=1, max=1_000_000)),
})
async def websocket_watchlist_catalog(hass, connection, msg):
    runtime = _runtime(hass)
    database = runtime.database
    options = runtime.config_entry.options
    region = streaming_region(hass, options)
    query, page = msg.get("query"), msg.get("page")
    paged = page is not None or query is not None
    titles = await database._async_run(watchlist.catalog, database, (query or "") if paged else None, page or 1)
    result = {
        "configured": bool(options.get("tmdb_token")),
        "region": region,
        "subscriptions": await _watchlist_subscription_view(hass, options, region, connection.user.id),
        "titles": titles,
    }
    if paged:
        result.update(titles=titles[:watchlist.CATALOG_PAGE_SIZE], more=len(titles) > watchlist.CATALOG_PAGE_SIZE)
    connection.send_result(msg["id"], result)



@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/title",
    **_WATCHLIST_ITEM,
    probatio.Required("action"): probatio.In({"add", "remove", "refresh", "add_collection"}),
})
async def websocket_watchlist_title(hass, connection, msg):
    database = _runtime(hass).database
    kind, media_id, action = msg["kind"], msg["media_id"], msg["action"]
    try:
        if kind == "collection" and action != "add_collection":
            raise watchlist.watchlist_error("missing_title")
        if action == "remove":
            await database._async_run(watchlist.remove_title, database, kind, media_id)
        elif action == "add_collection":
            if kind == "collection":
                collection = await database._async_run(watchlist.stored_collection, database, media_id)
            else:
                title = await database._async_run(watchlist.stored_title, database, kind, media_id)
                collection = title.get("collection")
            if not collection:
                raise watchlist.watchlist_error("missing_collection")
            state = await _watchlist_state(hass)
            existing = {row["id"] for row in state["titles"] if row["kind"] == "movie"}
            client = _watchlist_client(hass)
            titles = [
                await client.title("movie", part["id"], collection=collection)
                for part in collection["parts"] if part["id"] not in existing
            ]
            await database._async_run(watchlist.save_titles, database, titles)
        else:
            if action == "refresh":
                saved = await database._async_run(watchlist.stored_title, database, kind, media_id)
                client = _watchlist_client(hass)
                title = await client.title(kind, media_id, full_cast=True) if "full_cast" in saved else await client.title(kind, media_id)
            else:
                if await database._async_run(watchlist.stored_title, database, kind, media_id, True) is not None:
                    await _watchlist_changed(hass, connection, msg["id"])
                    return
                title = await _watchlist_client(hass).title(kind, media_id)
            await database._async_run(watchlist.save_titles, database, [title], action == "refresh")
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    await _watchlist_changed(hass, connection, msg["id"])


def _watchlist_message(error):
    return error if isinstance(error, watchlist.WatchlistError) else localized_text("watchlist.remote")


async def _watchlist_changed(hass, connection, msg_id, private=False, resume_after=None):
    event = {"watchlist_private": True, "user_id": connection.user.id} if private else {}
    state = await _watchlist_state(hass, connection.user.id, resume_after)
    hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, event)
    connection.send_result(msg_id, state)


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/cast", **_WATCHLIST_MEDIA,
                    probatio.Optional("full", default=True): bool})
async def websocket_watchlist_cast(hass, connection, msg):
    database = _runtime(hass).database
    kind, media_id, full = msg["kind"], msg["media_id"], msg.get("full", True)
    try:
        saved = await database._async_run(watchlist.stored_title, database, kind, media_id, True)
        cached = saved.get("full_cast") if saved is not None else None
        if cached is not None and (kind != "tv" or not full
                                   or saved.get("full_cast_revision") == watchlist.TV_FULL_CAST_REVISION):
            cast = cached if full else saved["cast"]
        else:
            client = _watchlist_client(hass)
            try:
                cast = await client.cast(kind, media_id, full)
            except watchlist.WatchlistError:
                if cached is None:
                    raise
                cast = cached
            else:
                if saved is not None:
                    await database._async_run(watchlist.save_cast, database, kind, media_id, cast,
                                              cast[:watchlist.CAST_LIMIT], full)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], cast)


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/preview", **_WATCHLIST_MEDIA})
async def websocket_watchlist_preview(hass, connection, msg):
    try:
        result = await _watchlist_client(hass).title(msg["kind"], msg["media_id"], preview=True)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], result)


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/filmography",
                    probatio.Required("person_id"): _WATCHLIST_ID})
async def websocket_watchlist_filmography(hass, connection, msg):
    try:
        result = await _watchlist_client(hass).filmography(msg["person_id"])
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/regions"})
async def websocket_watchlist_regions(hass, connection, msg):
    cache = watchlist_cache(hass)
    cached = await cache.read("regions", 168)
    if not cached or cached["stale"]:
        try:
            values = await _watchlist_client(hass).streaming_regions()
            cached = await cache.write("regions", sorted({value for value in values if valid_region(value)}))
        except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
            if not cached:
                _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
                return
    connection.send_result(msg["id"], cached["data"])


async def _watchlist_provider_catalog_record(hass, region, *, refresh=False, allow_missing=False):
    key = f"providers:{region}"
    cache = watchlist_cache(hass)
    record = await cache.read(key, 168)
    if record and not record["data"]:
        record = None
    if refresh or not record or record["stale"]:
        try:
            values = await _watchlist_client(hass).streaming_providers(region)
            if not values:
                raise ValueError("empty provider catalog")
            record = await cache.write(key, values, persistent=True)
        except (watchlist.WatchlistError, KeyError, TypeError, ValueError):
            if record is None and not allow_missing:
                raise
            return record, True
    return record, False


async def _watchlist_provider_catalog(hass, region):
    record, _ = await _watchlist_provider_catalog_record(hass, region)
    return record["data"]


def _streaming_settings(hass):
    return _runtime(hass).config_entry.options.get("watchlist_streaming", {})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/streaming/catalog",
    probatio.Optional("kind"): _WATCHLIST_KIND,
    probatio.Optional("media_id"): _WATCHLIST_ID,
    probatio.Optional("refresh", default=False): bool,
})
async def websocket_watchlist_streaming_catalog(hass, connection, msg):
    runtime = _runtime(hass)
    options = runtime.config_entry.options
    region = streaming_region(hass, options)
    management = "media_id" not in msg and connection.user.is_admin
    if msg.get("refresh") and not management:
        _send_error(connection, msg["id"], "unauthorized", localized_text("errors.unauthorized"))
        return
    can_refresh = bool(management and region and options.get("tmdb_token"))
    rules = _streaming_settings(hass).get("rules", {})
    catalog_record = None
    catalog_failed = False
    try:
        providers = []
        groups = {}
        if region and "media_id" in msg:
            if "kind" not in msg:
                raise ValueError("kind")
            values = await _watchlist_client(hass).availability(msg["kind"], msg["media_id"], region)
            for offer, items in values["groups"].items():
                for item in items:
                    groups.setdefault(str(item["id"]), {**item, "offer": offer})
            providers = list(groups.values())
        elif can_refresh:
            catalog_record, catalog_failed = await _watchlist_provider_catalog_record(
                hass, region, refresh=msg.get("refresh", False), allow_missing=True,
            )
            if catalog_record is not None:
                providers = catalog_record["data"]
        catalog_ids = {str(item["id"]) for item in providers}
        providers = [item for item in providers if str(item["id"]) not in rules]
        providers.extend({
            "id": key, **rule,
            **({"offer": groups[key]["offer"]} if key in groups else {}),
            **({"catalog_missing": True} if catalog_record is not None and key.isdecimal() and key not in catalog_ids else {}),
        } for key, rule in rules.items() if key in groups or key.startswith("custom-") or management)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    result = {"region": region, "providers": sorted(providers, key=lambda row: row["name"].casefold())}
    if "media_id" in msg:
        result["subscriptions"] = await _watchlist_subscription_view(hass, options, region, connection.user.id)
    if management:
        result.update(
            can_refresh=can_refresh,
            catalog_checked_at=(catalog_record or {}).get("checked_at"),
            catalog_failed=catalog_failed,
        )
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/streaming/search",
    probatio.Required("provider"): str,
    probatio.Optional("region"): str,
    probatio.Required("query"): probatio.All(str, probatio.Length(min=1, max=200)),
    probatio.Optional("page", default=1): probatio.All(int, probatio.Range(min=1, max=500)),
})
async def websocket_watchlist_streaming_search(hass, connection, msg):
    region = msg.get("region") or streaming_region(hass, _runtime(hass).config_entry.options)
    provider = msg["provider"]
    if not valid_region(region) or not re.fullmatch(r"[1-9][0-9]{0,9}", provider):
        _send_error(connection, msg["id"], "invalid_input", localized_text("streaming.invalid"))
        return
    cache = watchlist_cache(hass)
    concurrency = asyncio.Semaphore(4)

    async def has_provider(title):
        kind, media_id = title["kind"], title["id"]
        key = availability_key(region, kind, media_id)
        async with concurrency:
            try:
                record = await cache.read(key, 24)
                if record is None or record["stale"]:
                    record = await cache.write(key, await client.availability(kind, media_id, region),
                                               persistent=bool(record and record.get("persistent")))
                return any(str(row["id"]) == provider
                           for group in record["data"]["groups"].values() for row in group)
            except (watchlist.WatchlistError, KeyError, TypeError, ValueError):
                return None

    try:
        query = _clean_text(msg["query"], maximum=200, required=True)
        client = _watchlist_client(hass)
        page = await client.search("all", query, msg["page"])
        available = await asyncio.gather(*(has_provider(title) for title in page["results"]))
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], {
        "results": [title for title, match in zip(page["results"], available, strict=True) if match],
        "more": page["more"], "incomplete": None in available,
    })


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/streaming/overrides"})
async def websocket_watchlist_streaming_overrides(hass, connection, msg):
    database = _runtime(hass).database
    overrides = _streaming_settings(hass).get("overrides", {})
    rows = []
    for key, record in overrides.items():
        region, kind, media_id, provider = key.split(":")
        url = record.get("url", "") if isinstance(record, dict) else record
        title = record.get("title", "") if isinstance(record, dict) else ""
        if url:
            rows.append({"kind": kind, "media_id": int(media_id), "provider": provider,
                         "region": region, "url": url, "title": title})
    if any(not row["title"] for row in rows):
        titles = await database._async_run(watchlist.catalog, database)
        names = {(item["kind"], item["id"]): item["title"] for item in titles}
        for row in rows:
            row["title"] = row["title"] or names.get((row["kind"], row["media_id"]), "")
        if _runtime(hass).config_entry.options.get("tmdb_token"):
            client = _watchlist_client(hass)
            cache = watchlist_cache(hass)
            semaphore = asyncio.Semaphore(4)

            async def legacy_title(kind, media_id):
                key = f"streaming-title:{client.language}:{kind}:{media_id}"
                async with semaphore:
                    record = await cache.read(key, 168)
                    if record and not record["stale"]:
                        return record["data"]
                    try:
                        data = await client.get(f"{kind}/{media_id}", missing_ok=True)
                        title = data.get("title" if kind == "movie" else "name", "")
                        await cache.write(key, title)
                        return title
                    except watchlist.WatchlistError:
                        return record["data"] if record else ""

            missing = dict.fromkeys((row["kind"], row["media_id"]) for row in rows if not row["title"])
            found = await asyncio.gather(*(legacy_title(*key) for key in missing))
            names.update(zip(missing, found, strict=True))
            for row in rows:
                row["title"] = row["title"] or names.get((row["kind"], row["media_id"]), "")
    connection.send_result(msg["id"], {"links": rows})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/streaming/save",
    probatio.Required("provider"): str,
    probatio.Optional("rule"): probatio.Any(dict, None),
    probatio.Optional("override"): dict,
})
async def websocket_watchlist_streaming_save(hass, connection, msg):
    runtime = _runtime(hass)
    entry = runtime.config_entry
    settings = _streaming_settings(hass)
    rules = dict(settings.get("rules", {}))
    overrides = dict(settings.get("overrides", {}))
    provider = msg["provider"]
    try:
        if not re.fullmatch(r"[1-9][0-9]{0,9}|custom-[a-f0-9-]{36}", provider):
            raise ValueError("provider")
        if "rule" in msg:
            row = msg["rule"]
            if row is None:
                rules.pop(provider, None)
            else:
                rules[provider] = {
                    "name": _clean_text(row["name"], maximum=120, required=True),
                    "logo": _clean_text(row.get("logo") or "", maximum=180, required=False) or "",
                    "automatic": bool(row.get("automatic", True)) and provider.isdecimal(),
                    "app": _clean_text(row.get("app"), maximum=120, required=False) or "",
                    "direct": watchlist_streaming.template(row.get("direct", "").strip()),
                    "search": watchlist_streaming.template(row.get("search", "").strip()),
                }
        if "override" in msg:
            row = msg["override"]
            if row["kind"] not in {"movie", "tv"} or type(row["media_id"]) is not int or row["media_id"] < 1 or not valid_region(row["region"]):
                raise ValueError("title")
            key = f"{row['region']}:{row['kind']}:{row['media_id']}:{provider}"
            if row["url"].strip():
                previous = overrides.get(key)
                title = _clean_text(row.get("title"), maximum=240, required=False)
                if title is None and isinstance(previous, dict):
                    title = previous.get("title")
                overrides[key] = {"url": watchlist_streaming.url(row["url"].strip(), app=True),
                                  "title": title or ""}
            else:
                overrides.pop(key, None)
    except (AttributeError, KeyError, TypeError, ValueError):
        _send_error(connection, msg["id"], "invalid_input", localized_text("streaming.invalid"))
        return
    hass.config_entries.async_update_entry(entry, options={**entry.options, "watchlist_streaming": {
        "rules": rules, "overrides": overrides,
    }})
    connection.send_result(msg["id"], {})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/streaming/resolve", **_WATCHLIST_MEDIA,
    probatio.Required("provider"): str,
    probatio.Optional("region"): str,
    probatio.Optional("direct"): str,
    probatio.Optional("search"): str,
    probatio.Optional("automatic", default=True): bool,
})
async def websocket_watchlist_streaming_resolve(hass, connection, msg):
    runtime = _runtime(hass)
    region = streaming_region(hass, runtime.config_entry.options)
    admin = connection.user.is_admin
    if admin and msg.get("region"):
        region = msg["region"]
    provider = msg["provider"]
    settings = _streaming_settings(hass)
    rule = settings.get("rules", {}).get(provider, {})
    kind, media_id = msg["kind"], msg["media_id"]
    result = {"region": region, "automatic": None, "override": "", "direct": None, "search": None, "lookup_failed": False}
    try:
        if not valid_region(region) or not re.fullmatch(r"[1-9][0-9]{0,9}|custom-[a-f0-9-]{36}", provider):
            raise ValueError("region")
        direct, search = (watchlist_streaming.template(msg[field].strip()) if admin and field in msg
                          else rule.get(field, "") for field in ("direct", "search"))
        automatic = msg["automatic"] if admin and "direct" in msg else rule.get("automatic", True)
        client = _watchlist_client(hass)
        override = settings.get("overrides", {}).get(f"{region}:{kind}:{media_id}:{provider}", "")
        result["override"] = override.get("url", "") if isinstance(override, dict) else override
        if automatic and provider.isdecimal():
            cache = watchlist_cache(hass)
            key = f"streaming-links:v2:{region}:{kind}:{media_id}"
            record = await cache.read(key, 6)
            if not record or record["stale"]:
                try:
                    offers = await watchlist_streaming.fetch_offers(client.session, kind, media_id, region)
                    record = await cache.write(key, {str(key): value for key, value in offers.items()})
                except (ClientError, TimeoutError, ValueError):
                    result["lookup_failed"] = True
                    record = None
            offers = (record or {}).get("data", {})
            result["automatic"] = offers.get(provider)
            if offers and not result["automatic"]:
                catalog = await _watchlist_provider_catalog(hass, region)
                name = next((row["name"] for row in catalog if str(row["id"]) == provider), "")
                result["automatic"] = offers.get(watchlist_streaming.provider_key(name))
        if direct or search:
            title = await client.title(kind, media_id, preview=True)
            result["direct"] = watchlist_streaming.expand(direct, title, region)
            result["search"] = watchlist_streaming.expand(search, title, region)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/streaming/keyboard",
    probatio.Required("player"): str,
    probatio.Required("text"): probatio.All(str, probatio.Length(max=250)),
    probatio.Optional("require_focus", default=False): bool,
})
async def websocket_watchlist_streaming_keyboard(hass, connection, msg):
    player = msg["player"]
    registry = er.async_get(hass)
    entry = registry.async_get(player)
    if (not entry or entry.platform != "apple_tv" or not player.startswith("media_player.")
            or not entry.config_entry_id or not connection.user.permissions.check_entity(player, POLICY_CONTROL)):
        _send_error(connection, msg["id"], "keyboard_unavailable", localized_text("streaming.keyboard_unavailable"))
        return
    if msg.get("require_focus"):
        focus = _apple_tv_keyboard_focus(registry, entry, connection.user)
        if not focus or not (state := hass.states.get(focus)) or state.state != "on":
            _send_error(connection, msg["id"], "keyboard_unavailable", localized_text("streaming.keyboard_unavailable"))
            return
    service = "set_keyboard_text" if msg["text"] else "clear_keyboard_text"
    data = {"config_entry_id": entry.config_entry_id}
    if msg["text"]:
        data["text"] = msg["text"]
    try:
        await hass.services.async_call("apple_tv", service, data,
                                       blocking=True, context=Context(user_id=connection.user.id))
    except HomeAssistantError:
        _send_error(connection, msg["id"], "keyboard_unavailable", localized_text("streaming.keyboard_unavailable"))
        return
    connection.send_result(msg["id"], {})


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/subscriptions/get"})
async def websocket_watchlist_subscriptions_get(hass, connection, msg):
    options = _runtime(hass).config_entry.options
    region = streaming_region(hass, options)
    try:
        providers = await _watchlist_provider_catalog(hass, region) if region else []
        selection = await _watchlist_subscription_view(hass, options, region, connection.user.id)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], {"region": region, "providers": providers, **selection})


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/subscriptions/save",
                    probatio.Required("region"): str,
                    probatio.Required("provider_ids"): probatio.All([_WATCHLIST_ID], probatio.Length(max=500))})
async def websocket_watchlist_subscriptions_save(hass, connection, msg):
    runtime = _runtime(hass)
    options = runtime.config_entry.options
    region = streaming_region(hass, options)
    user_id = connection.user.id
    ids = set(msg["provider_ids"])
    try:
        if not region or region != msg["region"]:
            raise watchlist.watchlist_error("subscriptions_region_changed")
        store = watchlist_subscriptions(hass)
        if ids:
            previous = await store.view(region, user_id)
            added = ids.difference(previous["own"])
            if added and not added.issubset({item["id"] for item in await _watchlist_provider_catalog(hass, region)}):
                raise watchlist.watchlist_error("subscriptions_invalid")
        options = runtime.config_entry.options
        if streaming_region(hass, options) != region:
            raise watchlist.watchlist_error("subscriptions_region_changed")
        await store.save(region, user_id, ids)
        selection = await _watchlist_subscription_view(hass, options, region, user_id)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    shared = options.get("watchlist_share_subscriptions", False)
    hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {} if shared else {"watchlist_private": True, "user_id": user_id})
    connection.send_result(msg["id"], {"region": region, **selection})


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/availability", **_WATCHLIST_MEDIA,
                    probatio.Optional("cached_only", default=False): bool,
                    probatio.Optional("refresh", default=False): bool,
                    probatio.Optional("playback", default=False): bool})
async def websocket_watchlist_availability(hass, connection, msg):
    options = _runtime(hass).config_entry.options
    region = streaming_region(hass, options)
    kind, media_id = msg["kind"], msg["media_id"]
    extras = {}
    if msg.get("playback"):
        extras["last_source"] = await watchlist_subscriptions(hass).playback_source(
            connection.user.id, kind, media_id,
        )
    if region is None:
        connection.send_result(msg["id"], {"region": None, "record": None, **extras})
        return
    database = _runtime(hass).database
    saved = await database._async_run(watchlist.stored_title, database, kind, media_id, True)
    key = availability_key(region, kind, media_id)
    ttl = 24 * watchlist.sync_interval(watchlist.sync_settings(options), saved) if saved else 24
    cache = watchlist_cache(hass)
    cached = await cache.read(key, ttl)
    if not msg.get("cached_only") and (msg.get("refresh") or not cached or cached["stale"]):
        try:
            values = await _watchlist_client(hass).availability(kind, media_id, region)
            cached = await cache.write(key, values, persistent=saved is not None)
            if saved:
                hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {})
        except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
            _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
            return
    connection.send_result(msg["id"], {"region": region, "record": cached, **extras})


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/appearances",
                    probatio.Required("media_id"): _WATCHLIST_ID, probatio.Required("person_id"): _WATCHLIST_ID,
                    probatio.Optional("credit_ids"): probatio.All([str], probatio.Length(max=12))})
async def websocket_watchlist_appearances(hass, connection, msg):
    media_id, person_id = msg["media_id"], msg["person_id"]
    client = _watchlist_client(hass)
    key = f"appearances:v3:{client.language}:{media_id}:{person_id}"
    cache = watchlist_cache(hass)
    cached = await cache.read(key, 168)
    if not cached or cached["stale"]:
        try:
            values = await client.appearances(media_id, person_id, msg.get("credit_ids", []))
            cached = await cache.write(key, values)
        except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
            if not cached:
                _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
                return
    connection.send_result(msg["id"], cached["data"])


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/season",
    probatio.Required("media_id"): _WATCHLIST_ID,
    probatio.Required("season"): _WATCHLIST_SEASON,
    probatio.Optional("refresh", default=False): bool,
})
async def websocket_watchlist_season(hass, connection, msg):
    database = _runtime(hass).database
    try:
        title = await database._async_run(watchlist.stored_title, database, "tv", msg["media_id"])
        episodes = await _watchlist_episodes(hass, title, msg["season"], msg["refresh"])
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], episodes)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/progress",
    **_WATCHLIST_MEDIA,
    probatio.Required("seen"): bool,
    probatio.Optional("mode"): probatio.In({"shared", "personal"}),
    probatio.Optional("season"): _WATCHLIST_SEASON,
    probatio.Optional("episode"): _WATCHLIST_ID,
})
async def websocket_watchlist_progress(hass, connection, msg):
    database = _runtime(hass).database
    kind, media_id, seen = msg["kind"], msg["media_id"], msg["seen"]
    number, episode = msg.get("season"), msg.get("episode")
    try:
        title = await database._async_run(watchlist.stored_title, database, kind, media_id)
        points = []
        if kind == "movie":
            if number is not None or episode is not None:
                raise watchlist.watchlist_error("missing_season")
            number, episode = -1, -1
            points = [(number, episode)]
        else:
            if number is not None:
                seasons = [watchlist.season_summary(title, number)]
            else:
                if episode is not None:
                    raise watchlist.watchlist_error("missing_season")
                seasons = title["seasons"]
            if seen:
                today = date.today().isoformat()
                for season in seasons:
                    if (season["date"] and season["date"] > today) or not season["count"]:
                        continue
                    episodes = await _watchlist_episodes(hass, title, season["number"])
                    points.extend(watchlist.released_points(episodes, season["number"], episode))
                if episode is not None and not points:
                    raise watchlist.watchlist_error("missing_episode")
        mode = await database._async_run(
            watchlist.set_seen, database, kind, media_id, seen, points, number, episode,
            connection.user.id, msg.get("mode"),
        )
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    resume_after = (media_id, number) if kind == "tv" and seen and number is not None else None
    await _watchlist_changed(hass, connection, msg["id"], private=mode == "personal", resume_after=resume_after)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/continue",
    probatio.Required("kind"): "tv",
    probatio.Required("media_id"): _WATCHLIST_ID,
    probatio.Required("mode"): probatio.In({"shared", "personal"}),
    probatio.Required("previous"): probatio.Any(None, probatio.All([int], probatio.Length(min=2, max=2))),
    probatio.Optional("season"): _WATCHLIST_SEASON,
    probatio.Optional("episode"): _WATCHLIST_ID,
})
async def websocket_watchlist_continue(hass, connection, msg):
    database = _runtime(hass).database
    media_id, number, episode = msg["media_id"], msg.get("season"), msg.get("episode")
    target = None
    try:
        if number is not None or episode is not None:
            if number is None or episode is None:
                raise watchlist.watchlist_error("missing_episode")
            title = await database._async_run(watchlist.stored_title, database, "tv", media_id)
            summary = watchlist.season_summary(title, number)
            if (summary.get("date") or "") > date.today().isoformat():
                raise watchlist.watchlist_error("missing_episode")
            episodes = await _watchlist_episodes(hass, title, number)
            if not watchlist.released_points(episodes, number, episode):
                raise watchlist.watchlist_error("missing_episode")
            target = (number, episode)
        mode = await database._async_run(
            watchlist.set_continue, database, media_id, target, msg["previous"], connection.user.id, msg["mode"],
        )
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    await _watchlist_changed(hass, connection, msg["id"], private=mode == "personal")


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/progress_mode",
    **_WATCHLIST_MEDIA,
    probatio.Required("mode"): probatio.In({"shared", "personal"}),
})
async def websocket_watchlist_progress_mode(hass, connection, msg):
    database = _runtime(hass).database
    try:
        await database._async_run(watchlist.set_progress_mode, database, msg["kind"], msg["media_id"], msg["mode"])
    except watchlist.WatchlistError as error:
        _send_error(connection, msg["id"], "watchlist_error", error)
        return
    await _watchlist_changed(hass, connection, msg["id"])


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/label",
    **_WATCHLIST_ITEM,
    probatio.Required("added"): [probatio.All(str, probatio.Length(min=1, max=64))],
    probatio.Required("removed"): [probatio.All(str, probatio.Length(min=1, max=64))],
})
async def websocket_watchlist_label(hass, connection, msg):
    database = _runtime(hass).database
    try:
        await database._async_run(watchlist.update_labels, database, msg["kind"], msg["media_id"],
                                  msg["added"], msg["removed"])
    except watchlist.WatchlistError as error:
        _send_error(connection, msg["id"], "watchlist_error", error)
        return
    await _watchlist_changed(hass, connection, msg["id"])


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/label_settings",
    probatio.Optional("action", default="get"): probatio.In({"get", "save", "delete", "share"}),
    probatio.Optional("label_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Optional("name"): str,
    probatio.Optional("icon"): probatio.Any(str, None),
    probatio.Optional("color"): probatio.Any(str, None),
    probatio.Optional("enabled"): bool,
})
async def websocket_watchlist_label_settings(hass, connection, msg):
    """Manage labels available to the Watchlist dashboard card."""
    database = _runtime(hass).database
    action, label_id = msg["action"], msg.get("label_id")
    try:
        if action == "save":
            await database._async_run(
                watchlist.save_custom_label, database, label_id,
                _clean_text(msg.get("name"), maximum=100, required=True),
                _clean_text(msg.get("icon"), maximum=100, required=False),
                _clean_color(msg.get("color")),
            )
        elif action == "delete":
            if not label_id:
                raise ValueError(localized_text("errors.value_required"))
            await database._async_run(watchlist.delete_custom_label, database, label_id)
        elif action == "share":
            if "enabled" not in msg:
                raise ValueError(localized_text("errors.value_required"))
            await database._async_run(watchlist.set_use_global_labels, database, msg["enabled"])
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    except watchlist.WatchlistError as error:
        _send_error(connection, msg["id"], "watchlist_error", error)
        return
    if action != "get":
        hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {})
    connection.send_result(msg["id"], await database._async_run(watchlist.label_settings, database))

@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/favorite",
    **_WATCHLIST_ITEM,
    probatio.Required("favorite"): bool,
})
async def websocket_watchlist_favorite(hass, connection, msg):
    """Change a favorite for the authenticated user only."""
    database = _runtime(hass).database
    user_id = connection.user.id
    try:
        update, share = await database._async_run(watchlist.set_favorite, database, user_id,
                                           msg["kind"], msg["media_id"], msg["favorite"])
    except watchlist.WatchlistError as error:
        _send_error(connection, msg["id"], "watchlist_error", error)
        return
    connection.send_result(msg["id"], update)
    hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {
        "watchlist_private": True, "user_id": user_id, "favorite_update": update,
    })
    if share:
        hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {"favorite_update": {
            key: value for key, value in update.items() if key != "favorite"
        }})


def _watchlist_management(runtime):
    options = runtime.config_entry.options
    return {"settings": watchlist.sync_settings(options), "playback": watchlist.playback_settings(options),
            "metadata_language": options.get("watchlist_metadata_language", ""),
            **runtime.watchlist_sync.status()}


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/manage"})
async def websocket_watchlist_management(hass, connection, msg):
    connection.send_result(msg["id"], _watchlist_management(_runtime(hass)))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/manage/save",
    probatio.Optional("tmdb_token"): probatio.Any(str, None),
    probatio.Required("region"): probatio.Any(str, None),
    probatio.Required("share_subscriptions"): bool,
    probatio.Required("preferences"): {
        probatio.Required("default_mode"): probatio.In({"shared", "personal"}),
        probatio.Required("allow_override"): bool,
        probatio.Required("show_all_favorites"): bool,
    },
    probatio.Required("settings"): {
        probatio.Required("enabled"): bool,
        probatio.Required("time"): str,
        probatio.Required("active_days"): probatio.All(int, probatio.Range(min=1, max=365)),
        probatio.Required("catalog_days"): probatio.All(int, probatio.Range(min=1, max=365)),
    },
    probatio.Required("script"): str,
    probatio.Required("players"): probatio.All(str, probatio.Length(max=4000)),
    probatio.Optional("metadata_language"): str,
    probatio.Optional("local_sources"): probatio.All(str, probatio.Length(max=4000)),
})
async def websocket_watchlist_management_save(hass, connection, msg):
    runtime = _runtime(hass)
    token = (msg.get("tmdb_token") or "").strip()
    region = msg["region"]
    metadata_language = msg.get("metadata_language", runtime.config_entry.options.get("watchlist_metadata_language", ""))
    script = msg["script"].strip()
    players = list(dict.fromkeys(line.strip() for line in msg["players"].splitlines() if line.strip()))
    local_sources = watchlist.playback_settings(runtime.config_entry.options)["local_sources"]
    if "local_sources" in msg:
        local_sources = list(dict.fromkeys(line.strip() for line in msg["local_sources"].splitlines() if line.strip()))
    error = None
    if region is not None and not valid_region(region):
        error = "invalid_region"
    elif len(token) > 2048 or token and not all(char.isascii() and char.isprintable() and not char.isspace() for char in token):
        error = "credentials"
    elif not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", msg["settings"]["time"]):
        error = "sync_invalid_time"
    elif script and (not re.fullmatch(r"script\.[a-z0-9_]+", script) or hass.states.get(script) is None):
        error = "play_script_missing"
    elif len(players) > 50 or any(len(player) > 100 for player in players):
        error = "play_invalid_players"
    elif len(local_sources) > 50 or any(len(source) > 100 for source in local_sources):
        error = "play_invalid_local_sources"
    if metadata_language and not re.fullmatch(r"[a-z]{2}(?:-[A-Z]{2})?", metadata_language):
        _send_error(connection, msg["id"], "invalid_input", localized_text("streaming.invalid_language"))
        return
    if error:
        _send_error(connection, msg["id"], "invalid_input", watchlist.watchlist_error(error))
        return
    database = runtime.database
    preferences = msg["preferences"]
    await database._async_run(
        watchlist.set_preferences, database, preferences["default_mode"],
        preferences["allow_override"], preferences["show_all_favorites"],
    )
    options = {**runtime.config_entry.options, "watchlist_sync": msg["settings"],
               "watchlist_region": region, "watchlist_share_subscriptions": msg["share_subscriptions"],
               "watchlist_playback": {"script": script, "players": players, "local_sources": local_sources}}
    options["watchlist_metadata_language"] = metadata_language
    if "tmdb_token" in msg:
        if token:
            options["tmdb_token"] = token
        else:
            options.pop("tmdb_token", None)
    hass.config_entries.async_update_entry(runtime.config_entry, options=options)
    runtime.watchlist_sync.reschedule()
    hass.bus.async_fire(EVENT_WATCHLIST_CHANGED, {})
    connection.send_result(msg["id"], {**_watchlist_management(runtime), "configured": bool(options.get("tmdb_token"))})


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/sync",
                    probatio.Optional("force", default=False): bool})
async def websocket_watchlist_sync(hass, connection, msg):
    runtime = _runtime(hass)
    if msg["force"]:
        if not runtime.config_entry.options.get("tmdb_token"):
            _send_error(connection, msg["id"], "watchlist_error", watchlist.watchlist_error("setup_required"))
            return
        runtime.watchlist_sync.force()
    connection.send_result(msg["id"], runtime.watchlist_sync.status())


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/watchlist/play", **_WATCHLIST_MEDIA,
    probatio.Required("player"): probatio.All(str, probatio.Length(min=1, max=100)),
    probatio.Optional("season"): _WATCHLIST_SEASON,
    probatio.Optional("episode"): _WATCHLIST_ID,
    probatio.Optional("provider_id"): _WATCHLIST_ID,
    probatio.Optional("local_source"): probatio.All(str, probatio.Length(min=1, max=100)),
})
async def websocket_watchlist_play(hass, connection, msg):
    runtime = _runtime(hass)
    options = runtime.config_entry.options
    settings = watchlist.playback_settings(options)
    script = settings["script"]
    kind, media_id = msg["kind"], msg["media_id"]
    season, episode = msg.get("season"), msg.get("episode")
    database = runtime.database
    try:
        if (not script or msg["player"] not in settings["players"] or not hass.states.get(script)
                or not connection.user.permissions.check_entity(script, POLICY_CONTROL)):
            raise watchlist.watchlist_error("play_script_missing")
        title = await database._async_run(watchlist.stored_title, database, kind, media_id)
        episode_title = None
        if season is not None or episode is not None:
            if kind != "tv" or season is None or episode is None:
                raise watchlist.watchlist_error("missing_episode")
            episodes = await _watchlist_episodes(hass, title, season)
            selected = next((row for row in episodes if row["number"] == episode), None)
            if not selected or not watchlist.released_points(episodes, season, episode):
                raise watchlist.watchlist_error("missing_episode")
            episode_title = selected["title"]
        region = streaming_region(hass, options)
        provider_id, local_source = msg.get("provider_id"), msg.get("local_source")
        if local_source and (provider_id or local_source not in settings["local_sources"]):
            raise watchlist.watchlist_error("play_provider_missing")
        record = await watchlist_cache(hass).read(availability_key(region, kind, media_id), 24) if region and not local_source else None
        provider = None
        if provider_id:
            provider = next((item for items in (record or {}).get("data", {}).get("groups", {}).values()
                             for item in items if item["id"] == provider_id), None)
            if provider is None:
                raise watchlist.watchlist_error("play_provider_missing")
        client = _watchlist_client(hass)
        imdb = title.get("imdb_id")
        episode_imdb = None
        try:
            if "imdb_id" not in title:
                imdb = await client.imdb_id(kind, media_id)
            if episode is not None:
                episode_imdb = await client.imdb_id(kind, media_id, season, episode)
        except watchlist.WatchlistError:
            pass  # The configured script can still choose a device and app.
        variables = {"player": msg["player"], "title": title["title"], "media_type": kind,
                     "tmdb_id": media_id, "season": season, "episode": episode, "episode_title": episode_title,
                     "imdb_id": imdb, "episode_imdb_id": episode_imdb, "region": region,
                     "provider": provider["name"] if provider else local_source, "provider_id": provider_id,
                     "source_type": "local" if local_source else "streaming" if provider else None,
                     "local_source": local_source,
                     "provider_url": provider.get("url") if provider else None,
                     "availability_url": (record or {}).get("data", {}).get("link")}
        if watchlist.playback_settings(runtime.config_entry.options) != settings:
            raise watchlist.watchlist_error("play_script_missing")
        await hass.services.async_call("script", "turn_on", {"entity_id": script, "variables": variables},
                                       blocking=True, context=Context(user_id=connection.user.id))
    except HomeAssistantError:
        _send_error(connection, msg["id"], "watchlist_error", watchlist.watchlist_error("play_failed"))
        return
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    try:
        source = {"local_source": local_source} if local_source else {"provider_id": provider_id} if provider_id else None
        await watchlist_subscriptions(hass).remember_playback_source(connection.user.id, kind, media_id, source)
    except (HomeAssistantError, OSError):
        # Playback already started. A preference write failure must not invite a second start.
        _LOGGER.warning("Could not save the Watchlist playback source", exc_info=True)
    connection.send_result(msg["id"], {})


async def _watchlist_orders(hass, title):
    client = _watchlist_client(hass)
    cache = watchlist_cache(hass)
    key = f"orders:v1:{client.language}:{title['id']}"
    record = await cache.read(key, 168)
    if not record or record["stale"]:
        options = []
        signatures = set()
        for order in await client.episode_orders(title["id"]):
            groups = await client.episode_order(order["id"])
            mapping = tuple(tuple((ep["season"], ep["number"]) for ep in group["episodes"]) for group in groups)
            canonical = tuple(tuple(sorted(group)) for group in mapping)
            flat = tuple(point for group in mapping for point in group)
            if (not flat or len(set(flat)) != len(flat) or mapping in signatures
                    or mapping == canonical and flat == tuple(sorted(flat))
                    and all(len({point[0] for point in group}) == 1 for group in mapping)
                    and len({group[0][0] for group in mapping}) == len(mapping)):
                continue
            signatures.add(mapping)
            options.append({**order, "groups": groups})
        record = await cache.write(key, options)
    return record["data"]


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/orders",
                    probatio.Required("media_id"): _WATCHLIST_ID})
async def websocket_watchlist_orders(hass, connection, msg):
    database = _runtime(hass).database
    try:
        title = await database._async_run(watchlist.stored_title, database, "tv", msg["media_id"])
        result = await _watchlist_orders(hass, title)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    connection.send_result(msg["id"], [{key: order[key] for key in ("id", "name", "type")} for order in result])


@localized_command({probatio.Required("type"): f"{DOMAIN}/watchlist/order",
                    probatio.Required("media_id"): _WATCHLIST_ID,
                    probatio.Required("order"): probatio.All(str, probatio.Length(max=24))})
async def websocket_watchlist_order_save(hass, connection, msg):
    database = _runtime(hass).database
    try:
        title = await database._async_run(watchlist.stored_title, database, "tv", msg["media_id"])
        order = None
        if msg["order"]:
            order = next((item for item in await _watchlist_orders(hass, title) if item["id"] == msg["order"]), None)
            if order is None:
                raise watchlist.watchlist_error("order_unavailable")
        await database._async_run(watchlist.set_episode_order, database, title["id"], order)
    except (watchlist.WatchlistError, KeyError, TypeError, ValueError) as error:
        _send_error(connection, msg["id"], "watchlist_error", _watchlist_message(error))
        return
    await _watchlist_changed(hass, connection, msg["id"])


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/settings",
    probatio.Optional("cached", default=False): bool,
})
async def websocket_tv_guide_settings(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    connection.send_result(msg["id"], guide.settings() if msg.get("cached") else await guide.load_settings())


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/display_names",
    probatio.Required("feed_id"): probatio.All(str, probatio.Length(min=1, max=64)),
})
async def websocket_tv_guide_display_names(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    identifier = msg["feed_id"]
    try:
        await guide.load_display_names(identifier)
    except (ValueError, OSError):
        _send_error(connection, msg["id"], "display_names_failed", localized_text("tvguide.invalid"))
        return
    connection.send_result(msg["id"], next((feed for feed in guide.settings()["feeds"] if feed["id"] == identifier), None))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/playback_save",
    probatio.Required("script"): probatio.All(str, probatio.Length(max=255)),
    probatio.Required("players"): probatio.All(str, probatio.Length(max=4000)),
})
async def websocket_tv_guide_playback_save(hass, connection, msg):
    script = msg["script"].strip()
    players = list(dict.fromkeys(line.strip() for line in msg["players"].splitlines() if line.strip()))
    if script and (not script.startswith("script.") or hass.states.get(script) is None):
        _send_error(connection, msg["id"], "invalid_input", watchlist.watchlist_error("play_script_missing"))
        return
    if len(players) > 50 or any(len(player) > 100 for player in players):
        _send_error(connection, msg["id"], "invalid_input", watchlist.watchlist_error("play_invalid_players"))
        return
    guide = _runtime(hass).tv_guide
    await guide.save_playback(script, players)
    connection.send_result(msg["id"], guide.playback_settings())


def _tv_guide_play_script(hass, user, settings):
    script = settings["script"]
    if script and settings["players"] and hass.states.get(script) and user.permissions.check_entity(script, POLICY_CONTROL):
        return script
    return None


def _tv_guide_target_available(hass, user, target):
    entity = target["entity"]
    state = hass.states.get(entity)
    return state is not None and getattr(state, "state", None) != "unavailable" and user.permissions.check_entity(entity, POLICY_CONTROL)


def _tv_startup_status(hass, user, target):
    power = target.get("power", {})
    status = power.get("status") or power.get("entity")
    if status and user.permissions.check_entity(status, POLICY_READ):
        return getattr(hass.states.get(status), "state", None)
    return None


def _tv_destination_available(hass, user, target, *, starting=False):
    if _tv_guide_target_available(hass, user, target):
        return True
    checks_power = target.get("power", {}).get("startup", "none") != "none"
    return user.permissions.check_entity(target["entity"], POLICY_CONTROL) and (
        starting or (checks_power and _tv_startup_status(hass, user, target) in ("off", "standby"))
    )


def _tv_guide_destinations(hass, user, guide, settings):
    targets = settings["targets"]
    destinations = []
    for identifier, target in targets.items():
        if not user.permissions.check_entity(target["entity"], POLICY_CONTROL):
            continue
        available = _tv_destination_available(hass, user, target, starting=guide.startup_pending(identifier))
        marker = guide.remote_last_requested(identifier)
        destinations.append({"id": f"target:{identifier}", "name": target["name"],
                             **({"last_requested": marker} if marker else {}),
                             **({} if available else {"available": False})})
    if _tv_guide_play_script(hass, user, settings):
        names = {target["name"] for target in targets.values()}
        destinations.extend({"id": f"script:{name}", "name": name, "legacy": True}
                            for name in settings["players"] if name not in names)
    return destinations


@localized_command({probatio.Required("type"): f"{DOMAIN}/tv_guide/destinations"})
async def websocket_tv_guide_destinations(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    connection.send_result(msg["id"], _tv_guide_destinations(hass, connection.user, guide, guide.playback_settings()))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/detect",
    probatio.Required("feed_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("entity_id"): probatio.All(str, probatio.Length(min=1, max=255)),
})
async def websocket_tv_guide_detect(hass, connection, msg):
    entity_id = msg["entity_id"]
    if not entity_id.startswith("media_player.") or not connection.user.permissions.check_entity(entity_id, POLICY_READ):
        _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("tvguide.invalid"))
        return
    player = hass.states.get(entity_id)
    if not player or player.state in ("off", "standby", "unknown", "unavailable"):
        connection.send_result(msg["id"], {"status": "detection_waiting"})
        return
    titles = tuple(dict.fromkeys(
        title.strip()[:250] for key in ("media_title", "media_series_title")
        if isinstance(title := player.attributes.get(key), str) and title.strip()
    ))
    if not titles:
        connection.send_result(msg["id"], {"status": "detection_waiting"})
        return
    matches = await _runtime(hass).tv_guide.detect_stations(msg["feed_id"], titles)
    status = "detection_unavailable" if matches is None else "detection_no_match" if not matches else "detection_matches"
    connection.send_result(msg["id"], {"status": status, "title": titles[0], "matches": matches or []})


async def _tv_guide_service(hass, connection, msg, request, *, failure=None, destination=None):
    domain, action, data = request
    try:
        await hass.services.async_call(domain, action, data, blocking=True, context=Context(user_id=connection.user.id))
    except Exception as error:
        if destination is None and not isinstance(error, HomeAssistantError):
            raise
        code = "play_failed"
        if destination is not None:
            entity = data["entity_id"]
            state = getattr(hass.states.get(entity), "state", None)
            _LOGGER.warning("TV playback failed for %s (%s, state=%s) via %s.%s",
                            destination, entity, state, domain, action, exc_info=True)
            # Apple TV's Companion protocol returns this text for a rejected URL.
            if (domain, action) == ("media_player", "play_media") and data.get("media_content_type") == "url" and (
                str(error).strip().casefold() in {"open url failed", "command failed: open url failed"}
            ):
                code = "play_url_open_failed"
                key = "tvguide.playback_url_open_failed_off" if state == "off" else "tvguide.playback_url_open_failed"
                failure = localized_text(key, target=destination)
            elif domain == "media_player" and state == "off":
                failure = localized_text("tvguide.playback_device_off")
            elif state in (None, "unavailable"):
                failure = localized_text("tvguide.playback_device_unavailable")
            elif isinstance(error, TimeoutError):
                failure = localized_text("tvguide.playback_timeout")
            elif isinstance(error, HomeAssistantError) and getattr(error, "translation_key", None):
                failure = error
            else:
                failure = localized_text("tvguide.playback_service_failed")
        _send_error(connection, msg["id"], code, failure or watchlist.watchlist_error("play_failed"))
        return False
    return True


async def _tv_guide_call(hass, connection, msg, request, *, failure=None):
    if await _tv_guide_service(hass, connection, msg, request, failure=failure):
        connection.send_result(msg["id"], {})


async def _tv_tune_target(hass, connection, msg, guide, target_id, target, request):
    sequence = next(guide.remote_tune_requests)
    if not await _tv_guide_service(hass, connection, msg, request, destination=target["name"]):
        return
    try:
        await guide.record_remote_tune(target_id, target["entity"], msg["feed_id"], msg["station_id"], sequence)
    except (OSError, HomeAssistantError):
        _LOGGER.exception("Could not save the requested TV station for %s (%s)", target["name"], target["entity"])
        _send_error(connection, msg["id"], "save_failed", localized_text("tvremote.station_save_failed"))
        return
    connection.send_result(msg["id"], {"action": "script" if target["mode"] == "script" else "tune"})


def _tv_startup(hass, connection, msg, guide, target_id, target, send):
    phase = msg.get("startup")
    if phase in ("power_on", "continue"):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.startup_reload"))
        return True
    power = target.get("power", {})
    mode = power.get("startup", "none")
    user = connection.user
    state = _tv_startup_status(hass, user, target)
    is_off = state in ("off", "standby")
    pending = guide.startup_pending(target_id)
    if not pending and phase != "schedule" and (mode == "none" or not is_off):
        return False

    if phase is None:
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.startup_reload"))
        return True
    request = tv_control_requests(target).get("on")
    power_on = not pending and is_off
    already_on = state in ("on", "idle", "playing", "paused", "buffering")
    if not pending and (mode == "none" or not (power_on or already_on) or (
        power_on and (not request or not _tv_guide_target_available(hass, user, {"entity": request[2]["entity_id"]}))
    )):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.startup_unavailable"))
        return True
    if phase == "check" and not pending:
        connection.send_result(msg["id"], {"action": "power_required", "mode": mode})
        return True

    mapping = guide.playback_config["mappings"].get(target["mapping"])

    async def turn_on(response):
        response.user = user
        return await _tv_guide_service(hass, response, msg, request, destination=target["name"])

    async def resume(response):
        current_user = await hass.auth.async_get_user(user.id)
        settings = guide.playback_settings()
        current = settings["targets"].get(target_id)
        if (current != target or settings["mappings"].get(target["mapping"]) != mapping
                or not current_user or not current_user.is_active
                or not _tv_guide_target_available(hass, current_user, target)):
            _LOGGER.warning("Delayed TV playback failed for %s (%s): destination, mapping or access changed, or device unavailable",
                            target["name"], target["entity"])
            _send_error(response, msg["id"], "invalid_input", localized_text("tvguide.playback_unavailable"))
            return
        if "station_id" in msg:
            try:
                guide.remote_tune_payload(target["name"], msg["feed_id"], msg["station_id"])
            except ValueError:
                _LOGGER.warning("Delayed TV playback cancelled for %s: station %s in %s is no longer available",
                                target["name"], msg["station_id"], msg["feed_id"])
                _send_error(response, msg["id"], "invalid_input", localized_text("tvremote.station_unavailable"))
                return
        response.user = current_user
        await send(response)

    identifier = guide.queue_startup_tune(target_id, user, turn_on if power_on else None,
                                          power.get("start_delay", 5) if power_on else 0, resume)
    if identifier:
        connection.send_result(msg["id"], {"action": "queued", "target_id": target_id, "job_id": identifier})
    else:
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.startup_unavailable"))
    return True


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/startup",
    probatio.Required("target_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("job_id"): probatio.All(str, probatio.Length(min=32, max=32)),
    probatio.Optional("cancel", default=False): bool,
})
async def websocket_tv_guide_startup(hass, connection, msg):
    result, error = _runtime(hass).tv_guide.startup_tune_status(
        msg["target_id"], connection.user.id, msg["job_id"], cancel=msg["cancel"],
    )
    if error:
        code, message, metadata = error
        connection.send_error(msg["id"], code, message or str(localized_text("tvguide.playback_service_failed")), **metadata)
    else:
        connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/playback_change",
    probatio.Required("kind"): probatio.In(("targets", "mappings")),
    probatio.Optional("record_id", default=""): probatio.All(str, probatio.Length(max=64)),
    probatio.Optional("record"): dict,
})
async def websocket_tv_guide_playback_change(hass, connection, msg):
    try:
        record = msg.get("record") or {}
        if msg["kind"] == "targets" and record.get("apps") and not _is_apple_tv(hass, record.get("entity")):
            raise ValueError("apps")
        result = await _runtime(hass).tv_guide.change_playback(msg["kind"], msg["record_id"], msg.get("record"))
    except ValueError as error:
        code = {"pattern": "invalid_pattern", "name": "invalid_name", "limit": "limit"}.get(str(error), "invalid")
        _send_error(connection, msg["id"], "invalid_input", localized_text(f"tvguide.playback_{code}"))
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/action_change",
    probatio.Required("target_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Optional("action_id", default=""): probatio.All(str, probatio.Length(max=32)),
    probatio.Optional("record"): dict,
})
async def websocket_tv_guide_action_change(hass, connection, msg):
    try:
        result = await _runtime(hass).tv_guide.change_remote_action(msg["target_id"], msg["action_id"], msg.get("record"))
    except ValueError:
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_invalid"))
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/playback_test",
    probatio.Required("target_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("value"): probatio.All(str, probatio.Length(min=1, max=512)),
    probatio.Required("station_name"): probatio.All(str, probatio.Length(min=1, max=160)),
    probatio.Optional("feed_id", default=""): probatio.All(str, probatio.Length(max=64)),
    probatio.Optional("station_id", default=""): probatio.All(str, probatio.Length(max=256)),
})
async def websocket_tv_guide_playback_test(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    target = guide.playback_settings()["targets"].get(msg["target_id"])
    if not target or not _tv_guide_target_available(hass, connection.user, target):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_unavailable"))
        return
    value = msg["value"].strip()
    if not value or any(ord(char) < 32 for char in value):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_invalid"))
        return
    variables = {"action": "tune", "player": target["name"], "test": True,
                 **{key: msg.get(key, "") for key in ("station_name", "station_id", "feed_id")}}
    await _tv_guide_call(hass, connection, msg, tv_service_request(target, value, variables))


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/tune",
    probatio.Optional("startup"): probatio.In(("check", "schedule", "power_on", "continue")),
    probatio.Optional("player"): probatio.All(str, probatio.Length(min=1, max=100)),
    probatio.Optional("destination"): probatio.All(str, probatio.Length(min=1, max=107)),
    probatio.Required("feed_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("station_id"): probatio.All(str, probatio.Length(min=1, max=256)),
    probatio.Required("start"): int,
    probatio.Required("title"): probatio.All(str, probatio.Length(min=1, max=250)),
})
async def websocket_tv_guide_tune(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    settings = guide.playback_settings()
    targets = settings["targets"]
    destination = msg.get("destination")
    if destination:
        selected = next((item for item in _tv_guide_destinations(hass, connection.user, guide, settings)
                         if item["id"] == destination), None)
        if not selected:
            _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_unavailable"))
            return
        player = selected["name"]
        target_id = None if selected.get("legacy") else destination.removeprefix("target:")
        target = targets.get(target_id)
    else:
        player = msg.get("player")
        target_id, target = next(((identifier, item) for identifier, item in targets.items() if item["name"] == player),
                                 (None, None))
    script = None if target else _tv_guide_play_script(hass, connection.user, settings)
    if target and not _tv_destination_available(hass, connection.user, target, starting=guide.startup_pending(target_id)):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_unavailable"))
        return
    if not target and (not script or player not in settings["players"]):
        _send_error(connection, msg["id"], "invalid_input", watchlist.watchlist_error("play_script_missing"))
        return
    try:
        variables = guide.tune_payload(player, msg["feed_id"], msg["station_id"], msg["start"], msg["title"])
    except ValueError:
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.search_result_unavailable"))
        return
    if target:
        try:
            names = guide.station_lookup_names(msg["feed_id"], msg["station_id"], variables["station_name"])
            value = tv_station_value(settings, target, msg["feed_id"], msg["station_id"], *names)
            request = tv_service_request(target, value, variables)
        except ValueError:
            _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_missing_value"))
            return
        async def send(response):
            if value or target["mode"] == "script":
                await _tv_tune_target(hass, response, msg, guide, target_id, target, request)
            elif await _tv_guide_service(hass, response, msg, request, destination=player):
                response.send_result(msg["id"], {"action": "open_app", "source": target["source"]})

        if not _tv_startup(hass, connection, msg, guide, target_id, target, send):
            await send(connection)
        return
    if msg.get("startup") not in (None, "check"):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.startup_unavailable"))
        return
    request = "script", "turn_on", {"entity_id": script, "variables": variables}
    if await _tv_guide_service(hass, connection, msg, request, destination=player):
        connection.send_result(msg["id"], {"action": "script"})


_TV_REMOTE_DIRECTIONS = {
    "navigate_up": ("up", "DPAD_UP"),
    "navigate_left": ("left", "DPAD_LEFT"),
    "navigate_select": ("select", "DPAD_CENTER"),
    "navigate_right": ("right", "DPAD_RIGHT"),
    "navigate_down": ("down", "DPAD_DOWN"),
}
_TV_REMOTE_PLATFORMS = {"apple_tv": 0, "androidtv_remote": 1}


def _is_apple_tv(hass, entity):
    if not isinstance(entity, str) or not entity.startswith("media_player."):
        return False
    entry = er.async_get(hass).async_get(entity)
    return bool(entry and entry.platform == "apple_tv")


def _apple_tv_keyboard_focus(registry, entry, user):
    sensors = [
        candidate.entity_id
        for candidate in er.async_entries_for_config_entry(registry, entry.config_entry_id)
        if candidate.domain == "binary_sensor" and candidate.platform == "apple_tv"
        and candidate.translation_key == "keyboard_focused" and not candidate.disabled
        and user.permissions.check_entity(candidate.entity_id, POLICY_READ)
    ]
    return sensors[0] if len(sensors) == 1 else None


def _tv_remote_keyboard(hass, user, target):
    if not hass.services.has_service("apple_tv", "set_keyboard_text"):
        return None
    registry = er.async_get(hass)
    entry = registry.async_get(target["entity"])
    if not entry or entry.platform != "apple_tv" or not entry.config_entry_id:
        return None
    if entry.domain != "media_player":
        players = [
            candidate
            for candidate in er.async_entries_for_config_entry(registry, entry.config_entry_id)
            if candidate.domain == "media_player" and candidate.platform == "apple_tv"
            and not candidate.disabled and user.permissions.check_entity(candidate.entity_id, POLICY_CONTROL)
        ]
        if len(players) != 1:
            return None
        entry = players[0]
    return {"player": entry.entity_id, "focus": _apple_tv_keyboard_focus(registry, entry, user)}


def _apple_tv_sources(hass, entity):
    state = hass.states.get(entity)
    sources = state.attributes.get("source_list") if state else None
    if not isinstance(sources, (list, tuple)):
        return []
    return list(dict.fromkeys(source for source in sources if isinstance(source, str) and 0 < len(source) <= 255))


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/app_sources",
    probatio.Required("entity"): probatio.All(str, probatio.Length(min=1, max=255)),
})
async def websocket_tv_guide_app_sources(hass, connection, msg):
    entity = msg["entity"]
    supported = _is_apple_tv(hass, entity)
    connection.send_result(msg["id"], {"supported": supported, "sources": _apple_tv_sources(hass, entity) if supported else []})


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/tv_guide/app_logos"})
async def websocket_tv_guide_app_logos(hass, connection, msg):
    connection.send_result(msg["id"], {"logos": _runtime(hass).tv_guide.app_logo_library()})


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/app_logo_change",
    probatio.Optional("record"): {
        probatio.Required("name"): probatio.All(str, probatio.Length(min=1, max=100)),
        probatio.Required("data"): probatio.All(str, probatio.Length(min=1, max=100_000)),
    },
    probatio.Optional("logo_id", default=""): probatio.All(str, probatio.Length(max=32)),
})
async def websocket_tv_guide_app_logo_change(hass, connection, msg):
    try:
        result = await _runtime(hass).tv_guide.change_app_logo(msg["logo_id"], msg.get("record"))
    except ValueError as error:
        key = str(error) if str(error) in {"app_logo_used", "app_logo_limit"} else "app_logo_invalid"
        _send_error(connection, msg["id"], "invalid_input", localized_text(f"tvguide.{key}"))
        return
    connection.send_result(msg["id"], result)


def _tv_navigation_remote(hass, user, target):
    if not hass.services.has_service("remote", "send_command"):
        return None
    registry = er.async_get(hass)
    entry = registry.async_get(target["entity"])
    if entry is None:
        return None
    if entry.domain == "remote":
        candidates = [entry]
    elif entry.device_id:
        candidates = er.async_entries_for_device(registry, entry.device_id)
    else:
        return None
    remotes = [remote for remote in candidates if remote.domain == "remote" and not remote.disabled
               and remote.platform in _TV_REMOTE_PLATFORMS
               and user.permissions.check_entity(remote.entity_id, POLICY_CONTROL)]
    if not remotes:
        return None
    paired = [remote for remote in remotes if remote.config_entry_id == entry.config_entry_id]
    choices = paired or remotes
    return choices[0] if len(choices) == 1 else None


def _tv_remote_controls(user, target):
    permissions = user.permissions
    requests = tv_control_requests(target)
    if not requests:
        return {}
    allowed = {
        command: entity if permissions.check_entity(entity, POLICY_READ) else ""
        for command, (_, _, data) in requests.items()
        if permissions.check_entity(entity := data["entity_id"], POLICY_CONTROL)
    }
    power = target.get("power", {})
    status = power.get("status") or power.get("entity")
    return {
        "power_status": status if status and permissions.check_entity(status, POLICY_READ) else "",
        "power": {command: allowed[command] for command in ("on", "off") if command in allowed},
        "actions": [
            {"id": action["id"], "name": action["name"], "kind": action["kind"], "icon": action["icon"],
             "entity": allowed[action["id"]]}
            for action in target.get("actions", ()) if action["id"] in allowed
        ],
    }


@localized_command({probatio.Required("type"): f"{DOMAIN}/tv_remote/catalog"})
async def websocket_tv_remote_catalog(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    settings = guide.playback_settings()
    user = connection.user
    channels = guide.remote_channels()
    targets = []
    stations_by_mapping = {}
    visible = set()
    for identifier, target in settings["targets"].items():
        if not user.permissions.check_entity(target["entity"], POLICY_CONTROL):
            continue
        mapping = target["mapping"]
        if mapping not in stations_by_mapping:
            resolve = tv_station_resolver(settings, target)
            stations = {}
            station_keys = {}
            for index, row in enumerate(channels):
                original = row.get("original_name")
                value = resolve(row["feed"], row["id"], original or row["name"], row.get("display_names", ()) if original else ())
                if value:
                    key = tv_station_key(original or row["name"]), value
                    station_keys[row["feed"], row["id"]] = key
                    if key not in stations or (not channels[stations[key]].get("logo") and row.get("logo")):
                        stations[key] = index
            aliases = [{"feed": feed, "id": station} for (feed, station), key in station_keys.items()
                       if (channels[stations[key]]["feed"], channels[stations[key]]["id"]) != (feed, station)]
            stations_by_mapping[mapping] = (list(stations.values()), stations, station_keys, aliases)
        indices, representatives, station_keys, aliases = stations_by_mapping[mapping]
        visible.update(indices)
        marker = guide.remote_last_requested(identifier)
        if marker and (key := station_keys.get((marker["feed"], marker["station"]))) is not None:
            row = channels[representatives[key]]
            marker = {"feed": row["feed"], "station": row["id"]}
        remote = _tv_navigation_remote(hass, user, target)
        navigation = None if remote is None else (
            remote.entity_id if user.permissions.check_entity(remote.entity_id, POLICY_READ) else ""
        )
        keyboard = _tv_remote_keyboard(hass, user, target) if remote is not None else None
        targets.append({"id": identifier, "name": target["name"], "stations": indices, "entity": target["entity"],
                        "available": _tv_destination_available(hass, user, target, starting=guide.startup_pending(identifier)),
                        **({"station_aliases": aliases} if aliases else {}),
                        **({"last_requested": marker} if marker else {}),
                        **({"navigation": navigation} if navigation is not None else {}),
                        **({"keyboard": keyboard} if keyboard else {}),
                        **({"apps": target["apps"]} if target.get("apps") and _is_apple_tv(hass, target["entity"]) else {}),
                        **_tv_remote_controls(user, target)})
    configured_logos = guide.playback_config.get("app_logos", {})
    logo_ids = {app["custom_logo"] for target in targets for app in target.get("apps", []) if app.get("custom_logo")}
    logos = {key: configured_logos[key]["data"] for key in logo_ids if key in configured_logos}
    connection.send_result(msg["id"], {"targets": targets, "stations": {str(index): channels[index] for index in visible},
                                      **({"app_logos": logos} if logos else {})})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_remote/tune",
    probatio.Optional("startup"): probatio.In(("check", "schedule", "power_on", "continue")),
    probatio.Required("target_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("feed_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("station_id"): probatio.All(str, probatio.Length(min=1, max=256)),
})
async def websocket_tv_remote_tune(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    settings = guide.playback_settings()
    target_id = msg["target_id"]
    target = settings["targets"].get(target_id)
    if not target or not _tv_destination_available(hass, connection.user, target, starting=guide.startup_pending(target_id)):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_unavailable"))
        return
    try:
        variables = guide.remote_tune_payload(target["name"], msg["feed_id"], msg["station_id"])
    except ValueError:
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvremote.station_unavailable"))
        return
    names = guide.station_lookup_names(msg["feed_id"], msg["station_id"], variables["station_name"])
    value = tv_station_value(settings, target, msg["feed_id"], msg["station_id"], *names)
    if not value:
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_missing_value"))
        return
    request = tv_service_request(target, value, variables)

    async def send(response):
        await _tv_tune_target(hass, response, msg, guide, target_id, target, request)

    if not _tv_startup(hass, connection, msg, guide, target_id, target, send):
        await send(connection)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_remote/play_url",
    probatio.Required("startup"): probatio.In(("check", "schedule")),
    probatio.Required("target_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("url"): probatio.All(str, probatio.Length(min=1, max=4096)),
})
async def websocket_tv_remote_play_url(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    target_id = msg["target_id"]
    target = guide.playback_settings()["targets"].get(target_id)
    if (not target or not target["entity"].startswith("media_player.")
            or not _tv_destination_available(hass, connection.user, target, starting=guide.startup_pending(target_id))):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvguide.playback_unavailable"))
        return
    try:
        url = watchlist_streaming.url(msg["url"], app=True)
    except ValueError:
        _send_error(connection, msg["id"], "invalid_input", localized_text("streaming.invalid"))
        return
    request = ("media_player", "play_media", {
        "entity_id": target["entity"], "media_content_type": "url", "media_content_id": url,
    })

    async def send(response):
        if await _tv_guide_service(hass, response, msg, request, destination=target["name"]):
            response.send_result(msg["id"], {"action": "play_media"})

    if not _tv_startup(hass, connection, msg, guide, target_id, target, send):
        await send(connection)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_remote/control",
    probatio.Required("target_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("command"): probatio.All(str, probatio.Length(min=1, max=36)),
})
async def websocket_tv_remote_control(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    target_id = msg["target_id"]
    target = guide.playback_settings()["targets"].get(target_id)
    user = connection.user
    request = None
    if target and user.permissions.check_entity(target["entity"], POLICY_CONTROL):
        if directions := _TV_REMOTE_DIRECTIONS.get(msg["command"]):
            if remote := _tv_navigation_remote(hass, user, target):
                direction = directions[_TV_REMOTE_PLATFORMS[remote.platform]]
                request = "remote", "send_command", {"entity_id": remote.entity_id, "command": direction}
        elif msg["command"].startswith("app:"):
            if target.get("apps") and _is_apple_tv(hass, target["entity"]):
                app = next((app for app in target["apps"] if app["id"] == msg["command"][4:]), None)
                if app and app["source"] in _apple_tv_sources(hass, target["entity"]):
                    request = "media_player", "select_source", {"entity_id": target["entity"], "source": app["source"]}
        else:
            request = tv_control_requests(target).get(msg["command"])
    entity = request[2]["entity_id"] if request else None
    if not entity or not _tv_guide_target_available(hass, user, {"entity": entity}):
        _send_error(connection, msg["id"], "invalid_input", localized_text("tvremote.control_unavailable"))
        return
    if msg["command"] == "off":
        guide.cancel_startup_tune(target_id, power_off=True)
    await _tv_guide_call(hass, connection, msg, request, failure=localized_text("tvremote.control_failed"))


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/tv_guide/save",
                    probatio.Optional("feeds"): dict,
                    probatio.Optional("hidden"): probatio.All([str], probatio.Length(max=150)),
                    probatio.Optional("name_indexes"): probatio.All(dict, probatio.Length(max=150)),
                    probatio.Optional("refresh_time"): str,
                    probatio.Optional("station_order"): probatio.All([
                        probatio.All([probatio.All(str, probatio.Length(min=1, max=256))],
                                     probatio.Length(min=2, max=2)),
                    ], probatio.Length(max=150_000))})
async def websocket_tv_guide_save(hass, connection, msg):
    feeds = msg.get("feeds")
    if feeds is None and ("station_order" not in msg or any(key in msg for key in ("hidden", "refresh_time", "name_indexes"))):
        _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("tvguide.invalid"))
        return
    if feeds is not None and (len(feeds) > 150 or any(
        not isinstance(feed, str) or not isinstance(channels, list) or len(channels) > 1000
        or any(not isinstance(channel, str) or not 0 < len(channel) <= 256 for channel in channels)
        for feed, channels in feeds.items()
    )):
        _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("tvguide.invalid"))
        return
    try:
        settings = await _runtime(hass).tv_guide.configure(
            feeds, hidden=msg.get("hidden"), station_order=msg.get("station_order"),
            refresh_time=msg.get("refresh_time"), name_indexes=msg.get("name_indexes"),
        )
    except ValueError:
        _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("tvguide.invalid"))
        return
    connection.send_result(msg["id"], settings)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/remove_feed",
    probatio.Required("feed_id"): probatio.All(str, probatio.Length(min=1, max=64)),
})
async def websocket_tv_guide_remove_feed(hass, connection, msg):
    settings = await _runtime(hass).tv_guide.configure(None, remove_feed=msg["feed_id"])
    connection.send_result(msg["id"], settings)


@websocket_api.require_admin
@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/custom",
    probatio.Optional("feed_id"): probatio.All(str, probatio.Length(min=1, max=64)),
    probatio.Required("name"): probatio.All(str, probatio.Length(min=1, max=100)),
    probatio.Optional("country", default=""): probatio.All(str, probatio.Length(max=2)),
    probatio.Optional("url", default=""): probatio.All(str, probatio.Length(max=4096)),
})
async def websocket_tv_guide_custom(hass, connection, msg):
    try:
        name = _clean_text(msg["name"], maximum=100, required=True)
        country = msg["country"].upper()
        if country and (len(country) != 2 or not country.isascii() or not country.isalpha()):
            raise ValueError("Invalid country")
        settings = await _runtime(hass).tv_guide.configure_custom(
            msg.get("feed_id"), name, country, msg["url"].strip())
    except ValueError:
        _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("tvguide.custom_invalid"))
        return
    connection.send_result(msg["id"], settings)


@websocket_api.require_admin
@localized_command({probatio.Required("type"): f"{DOMAIN}/tv_guide/refresh"})
async def websocket_tv_guide_refresh(hass, connection, msg):
    connection.send_result(msg["id"], await _runtime(hass).tv_guide.configure(None, refresh=True))


@localized_command({probatio.Required("type"): f"{DOMAIN}/tv_guide/programme",
                    probatio.Required("day"): str})
async def websocket_tv_guide_programme(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    try:
        day = date.fromisoformat(msg["day"])
        if abs((day - date.today()).days) > 14:
            first, last = guide.day_range()
            if not first <= day <= last:
                raise ValueError("Day outside the guide")
    except ValueError:
        _send_error(connection, msg["id"], websocket_api.ERR_INVALID_FORMAT, localized_text("tvguide.invalid"))
        return
    settings = guide.playback_settings()
    destinations = _tv_guide_destinations(hass, connection.user, guide, settings)
    programme = await hass.async_add_executor_job(guide.programme, day, connection.user.id)
    connection.send_result(msg["id"], {**programme, "destinations": destinations,
                                       "players": [item["name"] for item in destinations if item.get("available", True)]})


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/search",
    probatio.Required("query"): probatio.All(str, probatio.Length(max=200)),
    probatio.Optional("live_only", default=False): bool,
    probatio.Optional("include_descriptions", default=False): bool,
    probatio.Optional("include_past", default=False): bool,
    probatio.Optional("offset"): probatio.All(int, probatio.Range(min=0, max=1000000)),
    probatio.Optional("before"): probatio.All(int, probatio.Range(min=1, max=1000000)),
    probatio.Optional("as_of"): probatio.All(int, probatio.Range(min=0)),
})
async def websocket_tv_guide_search(hass, connection, msg):
    try:
        query = _clean_text(msg["query"], maximum=200, required=not msg["live_only"]) or ""
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    guide = _runtime(hass).tv_guide
    result = await hass.async_add_executor_job(
        guide.search, query, msg["include_descriptions"], msg.get("offset"), msg["include_past"],
        msg.get("as_of"), msg.get("before"), connection.user.id, msg["live_only"]
    )
    connection.send_result(msg["id"], result)


@localized_command({probatio.Required("type"): f"{DOMAIN}/tv_guide/favorites"})
async def websocket_tv_guide_favorites(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    favorites = await hass.async_add_executor_job(guide.favorite_programmes, connection.user.id)
    connection.send_result(msg["id"], favorites)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/favorites_timeline",
    probatio.Optional("offset", default=0): probatio.All(int, probatio.Range(min=0, max=1000000)),
    probatio.Optional("as_of"): probatio.All(int, probatio.Range(min=0)),
})
async def websocket_tv_guide_favorite_timeline(hass, connection, msg):
    guide = _runtime(hass).tv_guide
    result = await hass.async_add_executor_job(
        guide.favorite_timeline, connection.user.id, msg["offset"], msg.get("as_of")
    )
    connection.send_result(msg["id"], result)


@localized_command({
    probatio.Required("type"): f"{DOMAIN}/tv_guide/favorite",
    probatio.Required("title"): probatio.All(str, probatio.Length(min=1, max=250)),
    probatio.Optional("favorite"): bool,
    probatio.Optional("series", default=False): bool,
})
async def websocket_tv_guide_favorite(hass, connection, msg):
    try:
        title = _clean_text(msg["title"], maximum=250, required=True)
    except ValueError as error:
        _send_input_error(connection, msg, error)
        return
    guide = _runtime(hass).tv_guide
    user_id = connection.user.id
    favorite = (await guide.set_favorite(user_id, title, msg["favorite"], msg["series"])
                if "favorite" in msg else guide.is_favorite(user_id, title, msg["series"]))
    result = {"favorite": favorite}
    if "favorite" in msg:
        result["favorite_rules"] = guide.favorite_rules(user_id)
        hass.bus.async_fire(EVENT_TV_GUIDE_CHANGED, {
            "tv_guide_favorites": True, "user_id": user_id, "favorite_rules": result["favorite_rules"],
        })
    connection.send_result(msg["id"], result)
