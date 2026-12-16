"""Home Assistant actions for HA List Manager."""

from asyncio import Lock
from copy import deepcopy
from pathlib import Path

import probatio

from homeassistant.core import HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.service import async_set_service_schema
from homeassistant.util.yaml import load_yaml_dict

from .const import DOMAIN, EVENT_ITEMS_CHANGED, EVENT_LISTS_CHANGED
from .database import ListNotFoundError
from .external_lists import ExternalListError
from .runtime import HaListManagerRuntime

_ADD_ITEM = "add_item"
_ADD_ITEM_SCHEMA = probatio.Schema({
    probatio.Required("list_id"): str,
    probatio.Required("item"): str,
    probatio.Optional("quantity", default=1): int,
})


def _invalid(key: str) -> ServiceValidationError:
    return ServiceValidationError(translation_domain=DOMAIN, translation_key=key)


async def async_register_actions(hass: HomeAssistant, runtime: HaListManagerRuntime) -> None:
    """Expose the shopping action and update its choices when lists change."""
    description = (await hass.async_add_executor_job(
        load_yaml_dict, str(Path(__file__).with_name("services.yaml"))
    ))[_ADD_ITEM]
    last_options = None
    refresh_lock = Lock()
    stopped = False

    async def add_item(call: ServiceCall) -> None:
        list_id = call.data["list_id"]
        name = call.data["item"].strip()
        quantity = call.data["quantity"]
        if not name or len(name) > 200:
            raise _invalid("action_item_name")
        if type(quantity) is not int or not 1 <= quantity <= 1_000_000:
            raise _invalid("action_quantity")
        try:
            target = await runtime.database.async_get_list(list_id)
            if target.list_type != "shopping" or not target.enabled:
                raise _invalid("action_shopping_list")
            if target.provider == "bring":
                await runtime.external_lists.async_add_automation_item(list_id, name, quantity)
            else:
                await runtime.database.async_add_automation_item(list_id, name, quantity)
                hass.bus.async_fire(EVENT_ITEMS_CHANGED, {"list_id": list_id}, context=call.context)
        except ListNotFoundError as err:
            raise _invalid("action_shopping_list") from err
        except (ValueError, ExternalListError) as err:
            raise ServiceValidationError(str(err)) from err

    async def refresh_choices(_event=None) -> None:
        nonlocal last_options
        async with refresh_lock:
            if stopped:
                return
            lists = await runtime.database.async_list_lists()
            options = [
                {"label": entry.name, "value": entry.id}
                for entry in sorted(lists, key=lambda entry: (entry.name.casefold(), entry.id))
                if entry.enabled and entry.list_type == "shopping"
            ]
            if stopped or options == last_options:
                return
            # Re-register to notify connected editors that action metadata changed.
            current = deepcopy(description)
            current["fields"]["list_id"]["selector"]["select"]["options"] = options
            hass.services.async_register(DOMAIN, _ADD_ITEM, add_item, schema=_ADD_ITEM_SCHEMA)
            async_set_service_schema(hass, DOMAIN, _ADD_ITEM, current)
            last_options = options

    unsubscribe = hass.bus.async_listen(EVENT_LISTS_CHANGED, refresh_choices)

    @callback
    def stop() -> None:
        nonlocal stopped
        stopped = True
        unsubscribe()
        if hass.services.has_service(DOMAIN, _ADD_ITEM):
            hass.services.async_remove(DOMAIN, _ADD_ITEM)

    runtime.config_entry.async_on_unload(stop)
    await refresh_choices()
