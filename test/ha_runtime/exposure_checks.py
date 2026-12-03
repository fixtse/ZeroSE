"""Assist exposure checks against the pinned real HA policy and service registry."""
import importlib
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from homeassistant.auth.const import GROUP_ID_ADMIN
from homeassistant.components.homeassistant.const import DATA_EXPOSED_ENTITIES
from homeassistant.components.homeassistant.exposed_entities import async_set_assistant_option
from homeassistant.core import SupportsResponse
from homeassistant.helpers.service import async_set_service_schema
from homeassistant.helpers import area_registry as ar, entity_registry as er


async def verify_notification_destinations(hass, device, room, user):
    exposure = importlib.import_module("custom_components.assistant_zero.exposure")
    registry = er.async_get(hass)
    ids = {}
    results, errors = [], []
    connection = SimpleNamespace(user=user, send_result=lambda *args: results.append(args[1]),
                                 send_error=lambda *args: errors.append(args[1]))

    async def command(handler, **data):
        results.clear()
        errors.clear()
        await handler.__wrapped__(hass, connection, {"id": 1, **data})
        return results[-1] if results else None

    def expose(entity, value):
        async_set_assistant_option(hass, "conversation", entity, "should_expose", value)

    try:
        for domain in ("notify", "assist_satellite", "media_player", "tts"):
            item = registry.async_get_or_create(domain, "assistant_zero", "notification-test",
                                                device_id=device.id, suggested_object_id="zero_notification")
            ids[domain] = item.entity_id
            hass.states.async_set(item.entity_id, "idle")
            expose(item.entity_id, True)
        result = await command(exposure._notification_destinations, search=room.name.lower(),
                               domains=["notify", "media_player"], offset=0, limit=1)
        assert result["total"] == 2 and result["next_offset"] == 1, result
        assert result["items"][0]["device"] == device.name and result["items"][0]["room"] == room.name, result
        result = await command(exposure._notification_destinations, search=device.name.lower(),
                               domains=["notify"], offset=0, limit=10)
        assert [item["id"] for item in result["items"]] == [ids["notify"]], result
        text = "light.zero_hidden"
        with patch.object(type(hass.services), "async_call", new=AsyncMock()) as call:
            for domain, action in (("notify", "send_message"), ("assist_satellite", "announce")):
                assert await command(exposure._send_notification, entity_id=ids[domain], message=text) == {"accepted": True}
                assert call.call_args.args == (domain, action, {"entity_id": ids[domain], "message": text})
                assert call.call_args.kwargs["context"].user_id == user.id
            assert await command(exposure._send_notification, entity_id=ids["media_player"],
                                 tts_entity_id=ids["tts"], message=text) == {"accepted": True}
            assert call.call_args.args == ("tts", "speak", {"entity_id": ids["tts"],
                "media_player_entity_id": ids["media_player"], "message": text, "cache": False})
            expose(ids["media_player"], False)
            assert not await command(exposure._send_notification, entity_id=ids["media_player"],
                                     tts_entity_id=ids["tts"], message=text)
            assert call.await_count == 3 and errors == ["not_exposed"], errors
            expose(ids["notify"], False)
            hidden_default = await command(exposure._notification_destinations, search=device.name.lower(),
                                           domains=["notify"], offset=0, limit=10)
            assert hidden_default["items"] == [], hidden_default
            hidden_assign = await command(exposure._notification_destinations, search=device.name.lower(),
                                          domains=["notify"], assignment=True, offset=0, limit=10)
            assert [item["id"] for item in hidden_assign["items"]] == [ids["notify"]], hidden_assign
            pending = await command(exposure._expose_notification_destinations,
                                    entity_ids=[ids["notify"]], confirmed=False)
            assert pending == {"confirmationRequired": [ids["notify"]]}, pending
            exposed = await command(exposure._expose_notification_destinations,
                                    entity_ids=[ids["notify"]], confirmed=True)
            assert exposed == {"exposed": [ids["notify"]]}, exposed
            assert await command(exposure._send_notification, entity_id=ids["notify"], message=text) == {"accepted": True}
            assert call.await_count == 4, call.await_count

        messages = []
        async def panel_devices(call):
            assert call.context.user_id == user.id
            return {"device_ids": [device.id]}

        async def show_message(call):
            messages.append((dict(call.data), call.context.user_id))

        hass.services.async_register("room_companion", "notification_devices", panel_devices,
                                     supports_response=SupportsResponse.ONLY)
        hass.services.async_register("room_companion", "show_message", show_message)
        # The panel remains selectable by room with all notify states removed.
        hass.states.async_remove(ids["notify"])
        panel_id = f"panel.{device.id}"
        result = await command(exposure._notification_destinations, search=room.name.lower(),
                               domains=["panel"], offset=0, limit=10)
        assert result["items"] == [{"id": panel_id, "device_id": device.id,
                                    "name": device.name, "device": device.name, "room": room.name}], result
        assert await command(exposure._expose_notification_destinations,
                             entity_ids=[panel_id], confirmed=False) == {"exposed": []}
        assert await command(exposure._send_notification, device_id=device.id, message=text) == {"accepted": True}
        assert messages == [({"device_id": device.id, "message": text}, user.id)]
        assert await command(exposure._send_notification, device_id="0" * 32, message=text) is None
        assert await command(exposure._send_notification, device_id=device.id, tts_entity_id=ids["tts"], message=text) is None
        ordinary = await hass.auth.async_create_user("Ordinary panel user")
        try:
            connection.user = ordinary
            assert await command(exposure._send_notification, device_id=device.id, message=text) is None
            result = await command(exposure._notification_destinations, search="", domains=["panel"], offset=0, limit=10)
            assert result["items"] == []
            assert len(messages) == 1
        finally:
            await hass.auth.async_remove_user(ordinary)
    finally:
        for service in ("notification_devices", "show_message"):
            hass.services.async_remove("room_companion", service)
        for entity in ids.values():
            hass.states.async_remove(entity)
            registry.async_remove(entity)
    print("Real HA notification destinations: room and device discovery, screen and speech routing, exposure revocation passed")


async def verify_exposure(hass):
    exposure = importlib.import_module("custom_components.assistant_zero.exposure")
    user = await hass.auth.async_create_user("Exposure check", group_ids=[GROUP_ID_ADMIN])
    policy = hass.data[DATA_EXPOSED_ENTITIES]
    prior_default = policy.async_get_expose_new_entities("conversation")
    results, errors, received = [], [], []
    connection = SimpleNamespace(user=user, send_result=lambda *args: results.append(args),
                                 send_error=lambda *args: errors.append(args))

    async def turn_on(call):
        received.append((call.data, call.context.user_id))

    async def command(handler, **data):
        results.clear()
        errors.clear()
        await handler.__wrapped__(hass, connection, {"id": 1, **data})
        return results[-1][1] if results else None

    def expose(entity, value):
        async_set_assistant_option(hass, "conversation", entity, "should_expose", value)

    def rejected(service, data, description=None):
        try:
            exposure.service_targets(hass, user, service, description if description is not None else {"target": {}}, data)
        except ValueError:
            return
        raise AssertionError((service, data))

    try:
        hass.states.async_set("light.zero_exposed", "off", {"friendly_name": "Zero exposed"})
        hass.states.async_set("light.zero_hidden", "off")
        hass.states.async_set("sensor.zero_custom", "12", {"device_class": "temperature"})
        hass.states.async_set("script.zero_test", "off")
        # The native default decision is used, including device classes and expose-new.
        policy.async_set_expose_new_entities("conversation", True)
        assert exposure.permitted(hass, user, "light.zero_exposed")
        assert exposure.permitted(hass, user, "sensor.zero_custom")
        policy.async_set_expose_new_entities("conversation", False)
        hass.states.async_set("light.zero_default_off", "off")
        assert not exposure.permitted(hass, user, "light.zero_default_off")
        expose("sensor.zero_custom", False)
        expose("light.zero_exposed", True)
        expose("light.zero_hidden", False)
        expose("script.zero_test", True)
        checked = await command(exposure._check, entity_ids=["light.zero_exposed", "light.zero_hidden"], control=False)
        assert checked == ["light.zero_exposed"], checked
        items = await command(exposure._entities, search="zero_", offset=0, limit=1)
        assert items["total"] == 2 and items["next_offset"] == 1, items
        assert items["items"][0]["entity_id"] == "light.zero_exposed", items
        area = ar.async_get(hass).async_create("Filter room")
        registry = er.async_get(hass)
        lamp = registry.async_get_or_create("light", "assistant_zero", "filter", suggested_object_id="zero_filter")
        registry.async_update_entity(lamp.entity_id, area_id=area.id)
        hass.states.async_set(lamp.entity_id, "on")
        hass.states.async_set("light.zero_hidden", "on")
        expose(lamp.entity_id, True)
        filtered = await command(exposure._entities, search="zero_", domain="light",
                                 state="on", area="FILTER ROOM", offset=0, limit=1)
        assert filtered == {"items": [{"entity_id": lamp.entity_id, "name": hass.states.get(lamp.entity_id).name,
                                       "state": "on", "area": "Filter room"}], "total": 1, "next_offset": None}, filtered
        filtered = await command(exposure._entities, search="zero_", domain="light",
                                 state="on", offset=0, limit=10)
        assert [item["entity_id"] for item in filtered["items"]] == [lamp.entity_id], filtered
        hass.states.async_remove(lamp.entity_id)
        registry.async_remove(lamp.entity_id)
        ar.async_get(hass).async_delete(area.id)
        state = await command(exposure._entity, entity_id="light.zero_exposed")
        assert state["state"] == "off", state
        assert await command(exposure._entity, entity_id="light.zero_hidden") is None and errors
        # Location assignment can discover a hidden readable entity, but only an explicit
        # administrator confirmation may change Assist's global exposure setting.
        hass.states.async_set("person.zero_assign", "home")
        expose("person.zero_assign", False)
        result = await command(exposure._check, entity_ids=["person.zero_assign"], control=False, assignment=True)
        assert result == ["person.zero_assign"], result
        result = await command(exposure._expose_locations, entity_ids=["person.zero_assign"], confirmed=False)
        assert result == {"confirmationRequired": ["person.zero_assign"]}, result
        assert not exposure.permitted(hass, user, "person.zero_assign")
        result = await command(exposure._expose_locations, entity_ids=["person.zero_assign"], confirmed=True)
        assert result == {"exposed": ["person.zero_assign"]}, result
        assert exposure.permitted(hass, user, "person.zero_assign")
        # Idempotent observation: an already exposed assignment performs no second update.
        assert await command(exposure._expose_locations, entity_ids=["person.zero_assign"], confirmed=True) == {"exposed": []}
        ordinary = await hass.auth.async_create_user("Location ordinary user")
        connection.user = ordinary
        expose("person.zero_assign", False)
        assert await command(exposure._expose_locations, entity_ids=["person.zero_assign"], confirmed=True) is None and errors
        assert not exposure.permitted(hass, user, "person.zero_assign")
        connection.user = user
        await hass.auth.async_remove_user(ordinary)
        # Temporary services use the real HA descriptions registry and actual dispatch.
        hass.services.async_register("light", "zero_check", turn_on)
        async_set_service_schema(hass, "light", "zero_check", {"target": {"entity": [{"domain": "light"}]}})
        hass.services.async_register("script", "zero_test", turn_on)
        async_set_service_schema(hass, "script", "zero_test", {})
        catalog = await command(exposure._services, search="zero_", offset=0, limit=20)
        assert {item["service"] for item in catalog["items"]} == {"light.zero_check", "script.zero_test"}, catalog
        result = await command(exposure._call, service="light.zero_check", data={"entity_id": "light.zero_exposed"})
        assert result["accepted"] and received == [({"entity_id": ["light.zero_exposed"]}, user.id)], received
        result = await command(exposure._call, service="script.zero_test", data={"variables": {"message": "hello"}})
        assert result["accepted"] and len(received) == 2
        for data in [
            {}, {"entity_id": "all"}, {"entity_id": []}, {"entity_id": "light.zero_hidden"},
            {"entity_id": ["light.zero_exposed", "light.zero_hidden"]},
            {"entity_id": "light.zero_exposed", "area_id": "kitchen"},
            {"entity_id": "light.zero_exposed", "device_id": "anything"},
            {"entity_id": "light.zero_exposed", "floor_id": "upstairs"},
            {"entity_id": "light.zero_exposed", "label_id": "anything"},
            {"entity_id": "light.zero_exposed", "target": {"entity_id": "light.zero_hidden"}},
            {"entity_id": "light.zero_exposed", "group_members": ["light.zero_hidden"]},
        ]:
            rejected("light.zero_check", data)
        rejected("switch.turn_on", {"entity_id": "light.zero_exposed"})
        rejected("homeassistant.restart", {"entity_id": "light.zero_exposed"})
        rejected("frigate.restart", {"entity_id": "light.zero_exposed"}, {})
        rejected("conversation.process", {"agent_id": "conversation.zero"}, {})
        # Exposure removal after discovery blocks the very next read and action.
        expose("light.zero_exposed", False)
        assert await command(exposure._entity, entity_id="light.zero_exposed") is None and errors
        assert await command(exposure._call, service="light.zero_check", data={"entity_id": "light.zero_exposed"}) is None and errors
        assert len(received) == 2
        assert await command(exposure._check, entity_ids=["light.zero_exposed"], control=True) == []
        expose("script.zero_test", False)
        rejected("script.zero_test", {})
        # Exposure grants no permissions that the HA user lacks.
        expose("light.zero_exposed", True)
        with patch.object(type(user.permissions), "check_entity", return_value=False):
            assert not exposure.permitted(hass, user, "light.zero_exposed")
            rejected("light.zero_check", {"entity_id": "light.zero_exposed"})
        # An uncertain dispatch is attempted once and never reported as successful.
        async def fail(call):
            received.append((call.data, call.context.user_id))
            raise exposure.HomeAssistantError("Synthetic failure")
        hass.services.async_register("light", "zero_check", fail)
        assert await command(exposure._call, service="light.zero_check", data={"entity_id": "light.zero_exposed"}) is None and errors
        assert len(received) == 3
        print("Real HA Assist exposure: defaults, overrides, pagination, reads, services, scripts, revocation, user permissions, target bypasses and one-shot failures passed")
    finally:
        policy.async_set_expose_new_entities("conversation", prior_default)
        hass.services.async_remove("light", "zero_check")
        hass.services.async_remove("script", "zero_test")
        for entity in ("light.zero_exposed", "light.zero_hidden", "sensor.zero_custom", "script.zero_test", "light.zero_default_off", "person.zero_assign"):
            hass.states.async_remove(entity)
        if not user.is_owner:
            await hass.auth.async_remove_user(user)
