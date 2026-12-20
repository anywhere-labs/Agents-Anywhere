"""Unit tests for scripts/sync-release-to-modelscope.py."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest

SCRIPT_PATH = Path(__file__).resolve().parent / "sync-release-to-modelscope.py"
SPEC = importlib.util.spec_from_file_location("sync_release_to_modelscope", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
mod = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = mod
SPEC.loader.exec_module(mod)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class FakeModelScopeClient:
    def __init__(self, initial_files: dict[str, bytes] | None = None) -> None:
        self.files: dict[str, bytes] = dict(initial_files or {})
        self.calls: list[tuple[str, Any]] = []
        self.logged_in_token: str | None = None

    def login(self, token: str) -> None:
        self.logged_in_token = token
        self.calls.append(("login", None))

    def whoami(self) -> Any:
        return type("User", (), {"username": "t4wefan"})()

    def list_repo_files(self, repo_id: str, revision: str) -> list[mod.RemoteFile]:
        self.calls.append(("list_repo_files", (repo_id, revision)))
        return [
            mod.RemoteFile(path=path, size=len(data), sha256=_sha256(data))
            for path, data in sorted(self.files.items())
        ]

    def upload_folder(
        self,
        repo_id: str,
        folder_path: Path,
        path_in_repo: str,
        revision: str,
        commit_message: str,
        tracker_path: Path,
    ) -> dict[str, Any]:
        uploaded: list[str] = []
        for local in sorted(folder_path.rglob("*")):
            if not local.is_file():
                continue
            rel = local.relative_to(folder_path).as_posix()
            remote_path = f"{path_in_repo}/{rel}"
            self.files[remote_path] = local.read_bytes()
            uploaded.append(remote_path)
        self.calls.append(("upload_folder", uploaded))
        return {"uploaded": uploaded}

    def upload_file(
        self,
        repo_id: str,
        local_path: Path,
        path_in_repo: str,
        revision: str,
        commit_message: str,
    ) -> dict[str, Any]:
        self.files[path_in_repo] = local_path.read_bytes()
        self.calls.append(("upload_file", path_in_repo))
        return {"uploaded": path_in_repo}

    def delete_files(
        self,
        repo_id: str,
        file_paths: list[str],
        revision: str,
        commit_message: str,
    ) -> dict[str, Any]:
        for path in file_paths:
            self.files.pop(path, None)
        self.calls.append(("delete_files", list(file_paths)))
        return {"deleted": list(file_paths)}


def test_version_parsing_sorting_and_alpha_exclusion() -> None:
    v_beta9 = mod.parse_v3_version("v3.0.0-beta.9")
    v_beta12 = mod.parse_v3_version("v3.0.0-beta.12")
    v_rc1 = mod.parse_v3_version("v3.0.0-rc.1")
    v_stable = mod.parse_v3_version("v3.0.0")
    v_alpha = mod.parse_v3_version("v3.1.0-alpha.1")

    assert v_beta9 and v_beta12 and v_rc1 and v_stable and v_alpha
    assert mod.compare_v3_versions(v_beta12, v_beta9) > 0
    assert mod.compare_v3_versions(v_rc1, v_beta12) > 0
    assert mod.compare_v3_versions(v_stable, v_rc1) > 0
    assert mod.is_alpha_v3_version(v_alpha) is True
    assert mod.valid_v3_tag("v3.1.0-alpha.1") is False
    assert mod.valid_v3_tag("v2.0.3") is False
    assert mod.valid_v3_tag("v3.0.0-beta.01") is False
    assert mod.valid_v3_tag("v3.0.0-beta.12") is True


def test_asset_and_prefix_filtering() -> None:
    for ok in [
        "SHA256SUMS.txt",
        "beta-mac.yml",
        "latest.yml",
        "AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip",
        "AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip.blockmap",
        "AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
        "AgentsAnywhere-3.0.0-beta.12-win-x64.exe",
        "AgentsAnywhere-3.0.0-beta.12-linux-x86_64.AppImage",
        "AgentsAnywhere-3.0.0-beta.12-linux-amd64.deb",
        "AgentsAnywhere-3.0.0-beta.12-android.apk",
    ]:
        assert mod.should_sync_v3_asset(ok) is True, ok

    for bad in [
        "AgentsAnywhere-3.0.0-beta.12-android.aab",
        "AgentsAnywhere-3.0.0-beta.12-android-unsigned.apk",
        "anywhere-cli-3.0.0-beta.12.tgz",
        "builder-debug.yml",
        "../escape.zip",
        ".hidden.dmg",
        "subdir/file.zip",
    ]:
        assert mod.should_sync_v3_asset(bad) is False, bad

    assert mod.validate_prefix("/v3/") == "v3"
    for unsafe in ["", "/", "..", "v3/../other", "bad prefix"]:
        with pytest.raises(ValueError):
            mod.validate_prefix(unsafe)


def test_prune_never_touches_root_or_top_level_prefix_files() -> None:
    remote_files = {
        ".gitattributes": mod.RemoteFile(".gitattributes", 100, "a" * 64),
        "Agents Anywhere Setup 2.0.3.exe": mod.RemoteFile("Agents Anywhere Setup 2.0.3.exe", 500, "b" * 64),
        "v3/manifest.json": mod.RemoteFile("v3/manifest.json", 200, "c" * 64),
        "v3/releases.atom": mod.RemoteFile("v3/releases.atom", 300, "d" * 64),
        "v3/notes.txt": mod.RemoteFile("v3/notes.txt", 50, "e" * 64),
        "v3/v3.0.0-beta.12/beta-mac.yml": mod.RemoteFile("v3/v3.0.0-beta.12/beta-mac.yml", 120, "f" * 64),
        "v3/v3.0.0-beta.12/orphan.dmg": mod.RemoteFile("v3/v3.0.0-beta.12/orphan.dmg", 120, "1" * 64),
        "v3/v3.0.0-beta.8/beta-mac.yml": mod.RemoteFile("v3/v3.0.0-beta.8/beta-mac.yml", 120, "2" * 64),
        "v3/v3.0.0-beta.8/old.zip": mod.RemoteFile("v3/v3.0.0-beta.8/old.zip", 120, "3" * 64),
    }
    manifest_releases = {
        "v3.0.0-beta.12": {
            "tag": "v3.0.0-beta.12",
            "version": "3.0.0-beta.12",
            "prerelease": True,
            "assets": {
                "beta-mac.yml": {"filename": "beta-mac.yml", "bytes": 120, "sha256": "f" * 64},
            },
            "yaml": ["beta-mac.yml"],
        }
    }

    pruned = mod.compute_prune_paths(remote_files, prefix="v3", manifest_releases=manifest_releases)
    assert pruned == [
        "v3/v3.0.0-beta.12/orphan.dmg",
        "v3/v3.0.0-beta.8/beta-mac.yml",
        "v3/v3.0.0-beta.8/old.zip",
    ]


def _make_release_payload(tag: str, prerelease: bool, files: dict[str, bytes]) -> dict[str, Any]:
    return {
        "tag_name": tag,
        "draft": False,
        "prerelease": prerelease,
        "assets": [
            {
                "name": name,
                "size": len(data),
                "browser_download_url": f"https://github.com/anywhere-labs/Agents-Anywhere/releases/download/{tag}/{name}",
            }
            for name, data in files.items()
        ],
    }


def test_full_sync_idempotency_and_incremental_mac_update() -> None:
    tag = "v3.0.0-beta.12"
    win_bytes = b"WIN-INSTALLER-PAYLOAD" * 10
    win_yml = b"version: 3.0.0-beta.12\npath: AgentsAnywhere-3.0.0-beta.12-win-x64.exe\n"
    apk_bytes = b"SIGNED-ANDROID-APK" * 10
    aab_bytes = b"PLAY-STORE-BUNDLE"
    tgz_bytes = b"NPM-TARBALL"
    sums_phase1 = (
        f"{_sha256(win_bytes)}  AgentsAnywhere-3.0.0-beta.12-win-x64.exe\n"
        f"{_sha256(apk_bytes)}  AgentsAnywhere-3.0.0-beta.12-android.apk\n"
    ).encode()

    phase_files: dict[str, bytes] = {
        "AgentsAnywhere-3.0.0-beta.12-win-x64.exe": win_bytes,
        "beta.yml": win_yml,
        "AgentsAnywhere-3.0.0-beta.12-android.apk": apk_bytes,
        "AgentsAnywhere-3.0.0-beta.12-android.aab": aab_bytes,
        "anywhere-cli-3.0.0-beta.12.tgz": tgz_bytes,
        "SHA256SUMS.txt": sums_phase1,
    }
    alpha_release = _make_release_payload(
        "v3.1.0-alpha.1",
        False,  # Even mislabeled prerelease=False must be filtered out
        {"alpha-mac.yml": b"version: 3.1.0-alpha.1\n"},
    )
    atom_xml = b'<?xml version="1.0"?><feed><entry><title>v3.0.0-beta.12</title></entry></feed>'
    downloaded_urls: list[str] = []

    client = FakeModelScopeClient(
        initial_files={
            "Agents Anywhere Setup 2.0.3.exe": b"LEGACY-V2",
            "v3/v3.0.0-beta.8/old.exe": b"OLD-BETA-8",
        }
    )

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.startswith("https://api.github.com/repos/anywhere-labs/Agents-Anywhere/releases"):
            return httpx.Response(200, json=[alpha_release, _make_release_payload(tag, True, phase_files)])
        if url == "https://github.com/anywhere-labs/Agents-Anywhere/releases.atom":
            return httpx.Response(200, content=atom_xml, headers={"content-type": "application/atom+xml"})
        if url == "https://modelscope.cn/models/t4wefan/deepseek-harness-desktop/resolve/master/v3/manifest.json":
            raw = client.files.get("v3/manifest.json")
            if raw is None:
                return httpx.Response(404)
            return httpx.Response(200, content=raw, headers={"content-type": "application/json"})
        prefix = f"https://github.com/anywhere-labs/Agents-Anywhere/releases/download/{tag}/"
        if url.startswith(prefix):
            name = url[len(prefix) :]
            downloaded_urls.append(name)
            return httpx.Response(
                302,
                headers={"location": f"https://objects.githubusercontent.com/dl/{tag}/{name}"},
            )
        cdn_prefix = f"https://objects.githubusercontent.com/dl/{tag}/"
        if url.startswith(cdn_prefix):
            name = url[len(cdn_prefix) :]
            data = phase_files[name]
            return httpx.Response(200, content=data, headers={"content-length": str(len(data))})
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    with httpx.Client(transport=transport) as http:
        # Phase 1: Initial sync uploads Win + Android (not .aab/.tgz), updates manifest & atom, prunes beta.8.
        summary1 = mod.sync_releases_to_modelscope(
            client=client,
            http=http,
            required_tag=tag,
            token="test-token",
        )
        assert summary1.retained_tags == [tag]
        assert sorted(summary1.uploaded_assets) == [
            f"v3/{tag}/AgentsAnywhere-3.0.0-beta.12-android.apk",
            f"v3/{tag}/AgentsAnywhere-3.0.0-beta.12-win-x64.exe",
            f"v3/{tag}/SHA256SUMS.txt",
            f"v3/{tag}/beta.yml",
        ]
        assert summary1.manifest_updated is True
        assert summary1.atom_updated is True
        assert summary1.pruned_paths == ["v3/v3.0.0-beta.8/old.exe"]
        assert "Agents Anywhere Setup 2.0.3.exe" in client.files
        assert "v3/v3.0.0-beta.8/old.exe" not in client.files

        # Verify strict atomic ordering: upload_folder -> manifest.json -> releases.atom -> delete_files.
        write_ops = [op for op, _ in client.calls if op in {"upload_folder", "upload_file", "delete_files"}]
        assert write_ops == ["upload_folder", "upload_file", "upload_file", "delete_files"]

        manifest1 = json.loads(client.files["v3/manifest.json"].decode())
        assert manifest1["version"] == 1
        assert list(manifest1["releases"].keys()) == [tag]
        assert manifest1["releases"][tag]["yaml"] == ["beta.yml"]
        assert "AgentsAnywhere-3.0.0-beta.12-android.aab" not in manifest1["releases"][tag]["assets"]
        assert "anywhere-cli-3.0.0-beta.12.tgz" not in manifest1["releases"][tag]["assets"]

        # Phase 2: Immediate re-run is 100% idempotent with ZERO binary downloads & ZERO remote writes.
        downloaded_urls.clear()
        client.calls.clear()
        summary2 = mod.sync_releases_to_modelscope(
            client=client,
            http=http,
            required_tag=tag,
            token="test-token",
        )
        assert summary2.uploaded_assets == []
        assert summary2.manifest_updated is False
        assert summary2.atom_updated is False
        assert summary2.pruned_paths == []
        assert "AgentsAnywhere-3.0.0-beta.12-win-x64.exe" not in downloaded_urls
        assert "AgentsAnywhere-3.0.0-beta.12-android.apk" not in downloaded_urls
        assert [op for op, _ in client.calls if op in {"upload_folder", "upload_file", "delete_files"}] == []

        # Phase 3: Local macOS notarization adds mac assets + beta-mac.yml + updated SHA256SUMS.txt.
        mac_zip = b"MAC-ARM64-ZIP-PAYLOAD" * 10
        mac_blockmap = b"MAC-BLOCKMAP"
        mac_yml = b"version: 3.0.0-beta.12\npath: AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip\n"
        phase_files["AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip"] = mac_zip
        phase_files["AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip.blockmap"] = mac_blockmap
        phase_files["beta-mac.yml"] = mac_yml
        phase_files["SHA256SUMS.txt"] = (
            sums_phase1.decode()
            + f"{_sha256(mac_zip)}  AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip\n"
        ).encode()

        downloaded_urls.clear()
        client.calls.clear()
        summary3 = mod.sync_releases_to_modelscope(
            client=client,
            http=http,
            required_tag=tag,
            token="test-token",
        )
        # Win & Android installers were NOT re-downloaded or re-uploaded!
        assert "AgentsAnywhere-3.0.0-beta.12-win-x64.exe" not in downloaded_urls
        assert "AgentsAnywhere-3.0.0-beta.12-android.apk" not in downloaded_urls
        assert sorted(summary3.uploaded_assets) == [
            f"v3/{tag}/AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip",
            f"v3/{tag}/AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip.blockmap",
            f"v3/{tag}/SHA256SUMS.txt",
            f"v3/{tag}/beta-mac.yml",
        ]
        assert summary3.manifest_updated is True
        assert summary3.atom_updated is False
        manifest3 = json.loads(client.files["v3/manifest.json"].decode())
        assert manifest3["releases"][tag]["yaml"] == ["beta-mac.yml", "beta.yml"]


def test_sha256_mismatch_aborts_before_upload() -> None:
    tag = "v3.0.0-beta.12"
    phase_files = {
        "AgentsAnywhere-3.0.0-beta.12-win-x64.exe": b"CORRUPTED",
        "SHA256SUMS.txt": f"{'0' * 64}  AgentsAnywhere-3.0.0-beta.12-win-x64.exe\n".encode(),
    }
    client = FakeModelScopeClient()

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.startswith("https://api.github.com/repos/anywhere-labs/Agents-Anywhere/releases"):
            return httpx.Response(200, json=[_make_release_payload(tag, True, phase_files)])
        prefix = f"https://github.com/anywhere-labs/Agents-Anywhere/releases/download/{tag}/"
        if url.startswith(prefix):
            data = phase_files[url[len(prefix) :]]
            return httpx.Response(200, content=data, headers={"content-length": str(len(data))})
        return httpx.Response(404)

    with httpx.Client(transport=httpx.MockTransport(handler)) as http, pytest.raises(
        RuntimeError, match="SHA-256 mismatch"
    ):
        mod.sync_releases_to_modelscope(client=client, http=http, required_tag=tag, token="t")
    assert client.files == {}


def test_alpha_required_tag_skips_cleanly() -> None:
    client = FakeModelScopeClient()
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(500))) as http:
        summary = mod.sync_releases_to_modelscope(
            client=client,
            http=http,
            required_tag="v3.1.0-alpha.2",
            token="t",
        )
    assert summary.retained_tags == []
    assert client.calls == []
