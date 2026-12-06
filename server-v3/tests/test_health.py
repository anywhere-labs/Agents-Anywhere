from __future__ import annotations

import dataclasses


async def test_root_redirects_browsers_to_the_web_workbench(http_client) -> None:
    response = await http_client.get("/", follow_redirects=False)
    assert response.status_code == 307
    assert response.headers["location"] == "https://v3.example.test/"


async def test_root_without_web_origin_describes_the_service(app, http_client) -> None:
    app.state.settings = dataclasses.replace(app.state.settings, web_origin=None)
    response = await http_client.get("/")
    assert response.status_code == 200
    assert response.json()["service"] == "aa-control-plane"


async def test_healthz_reports_version(http_client) -> None:
    body = (await http_client.get("/healthz")).json()
    assert body["ok"] is True and body["version"]
