from __future__ import annotations

import dataclasses

import pytest

from aa_control.core.config import DesktopUpdateConfig, PreviewConfig, parse_desktop_update_env


async def test_root_redirects_browsers_to_the_web_workbench(http_client) -> None:
    response = await http_client.get("/", follow_redirects=False)
    assert response.status_code == 307
    assert response.headers["location"] == "https://v3.example.test/"


async def test_root_without_web_origin_describes_the_service(app, http_client) -> None:
    app.state.settings = dataclasses.replace(app.state.settings, web_origin=None)
    response = await http_client.get("/")
    assert response.status_code == 200
    assert response.json()["service"] == "aa-control-plane"


async def test_help_redirects_to_web_origin(http_client) -> None:
    root_res = await http_client.get("/help", follow_redirects=False)
    assert root_res.status_code == 307
    assert root_res.headers["location"] == "https://v3.example.test/help"

    sub_res = await http_client.get("/help/security", follow_redirects=False)
    assert sub_res.status_code == 307
    assert sub_res.headers["location"] == "https://v3.example.test/help/security"


async def test_help_without_web_origin_returns_404(app, http_client) -> None:
    app.state.settings = dataclasses.replace(app.state.settings, web_origin=None)
    response = await http_client.get("/help", follow_redirects=False)
    assert response.status_code == 404


async def test_auth_config_exposes_effective_web_origin(app, http_client) -> None:
    # Explicit AA_CONTROL_WEB_ORIGIN is returned verbatim.
    explicit = (await http_client.get("/auth/config")).json()
    assert explicit["web_origin"] == "https://v3.example.test"

    # When web_origin is unset, non-loopback public_origin (e.g. https://host/api/control) derives origin.
    app.state.settings = dataclasses.replace(
        app.state.settings,
        web_origin=None,
        public_origin="https://selfhosted.example.test/api/control",
    )
    app.state.auth_service._settings = app.state.settings
    derived = (await http_client.get("/auth/config")).json()
    assert derived["web_origin"] == "https://selfhosted.example.test"

    # Loopback default never pretends to be a public web origin.
    app.state.settings = dataclasses.replace(
        app.state.settings,
        web_origin=None,
        public_origin="http://127.0.0.1:8080",
    )
    app.state.auth_service._settings = app.state.settings
    local = (await http_client.get("/auth/config")).json()
    assert local["web_origin"] is None


async def test_healthz_reports_version(http_client) -> None:
    body = (await http_client.get("/healthz")).json()
    assert body["ok"] is True and body["version"]
    assert isinstance(body["previews_enabled"], bool)


async def test_healthz_reports_previews_enabled(app, http_client) -> None:
    app.state.settings = dataclasses.replace(
        app.state.settings,
        previews=PreviewConfig(enabled=False),
    )
    assert (await http_client.get("/healthz")).json()["previews_enabled"] is False

    app.state.settings = dataclasses.replace(
        app.state.settings,
        previews=PreviewConfig(
            enabled=True,
            domain="preview.example.test",
            frp_server_addr="frps.example.test:7000",
        ),
    )
    assert (await http_client.get("/healthz")).json()["previews_enabled"] is True


async def test_healthz_announces_the_desktop_release(app, http_client) -> None:
    app.state.settings = dataclasses.replace(
        app.state.settings,
        desktop_update=DesktopUpdateConfig(
            latest_version="3.0.0",
            release_notes="首个正式版",
            download_urls={"darwin": "https://example.test/AA-3.0.0.dmg"},
        ),
    )
    body = (await http_client.get("/healthz")).json()
    assert body["desktop_latest_version"] == "3.0.0"
    assert body["desktop_release_notes"] == "首个正式版"
    assert body["desktop_download_urls"] == {"darwin": "https://example.test/AA-3.0.0.dmg"}


async def test_healthz_omits_desktop_fields_when_unconfigured(http_client) -> None:
    body = (await http_client.get("/healthz")).json()
    assert "desktop_latest_version" not in body
    assert "desktop_download_urls" not in body


def test_desktop_update_env_parsing(monkeypatch) -> None:
    monkeypatch.setenv("AA_CONTROL_DESKTOP_LATEST_VERSION", "3.0.1")
    monkeypatch.setenv("AA_CONTROL_DESKTOP_DOWNLOAD_URLS", '{"darwin": "https://example.test/a.dmg"}')
    parsed = parse_desktop_update_env()
    assert parsed.latest_version == "3.0.1"
    assert parsed.download_urls == {"darwin": "https://example.test/a.dmg"}


def test_desktop_update_env_rejects_bad_json(monkeypatch) -> None:
    monkeypatch.setenv("AA_CONTROL_DESKTOP_DOWNLOAD_URLS", "{not json")
    with pytest.raises(ValueError):
        parse_desktop_update_env()
