#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "httpx>=0.28.0",
#   "loguru>=0.7.0",
#   "modelscope-hub>=0.7.0",
# ]
# ///
"""Idempotent GitHub Release -> ModelScope CDN mirror sync for Agents Anywhere v3.

Publishes verified v3 release assets under `<prefix>/<tag>/<filename>`, along with
`<prefix>/manifest.json` (V3AssetManifest v1) and `<prefix>/releases.atom`, into a
ModelScope model repository without touching files outside `<prefix>/`.

Designed to run both in GitHub Actions (`.github/workflows/release-v3.yml`) and
locally after macOS signing/notarization uploads assets to an existing Release:

    uv run scripts/sync-release-to-modelscope.py --tag v3.0.0-beta.12
    uv run scripts/sync-release-to-modelscope.py --dry-run
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cmp_to_key
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import quote, unquote, urljoin, urlparse

import httpx
from loguru import logger

DEFAULT_GITHUB_REPO = "anywhere-labs/Agents-Anywhere"
DEFAULT_MODELSCOPE_REPO = "t4wefan/deepseek-harness-desktop"
DEFAULT_MODELSCOPE_PREFIX = "v3"
DEFAULT_MODELSCOPE_REVISION = "master"
DEFAULT_KEEP_STABLE = 3
DEFAULT_KEEP_PRERELEASE = 3
MAX_ASSET_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB safety limit
MAX_REDIRECTS = 6
MAX_GITHUB_PAGES = 5

V3_TAG_RE = re.compile(
    r"^v?(3)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
LEADING_ZERO_NUM_RE = re.compile(r"^0\d+$")
SAFE_TAG_RE = re.compile(r"^[A-Za-z0-9._+-]+$")
SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SAFE_PREFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")
SHA256_LINE_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+)$")
SHA256_HEX_RE = re.compile(r"^[0-9a-fA-F]{64}$")

SYNC_BINARY_SUFFIXES = (".zip", ".dmg", ".exe", ".AppImage", ".deb", ".apk")
EXCLUDED_FILENAMES = frozenset({"builder-debug.yml"})


@dataclass(frozen=True)
class V3Version:
    core: tuple[int, int, int]
    prerelease: tuple[str, ...]


@dataclass(frozen=True)
class GitHubAsset:
    name: str
    url: str
    size: int | None = None


@dataclass(frozen=True)
class GitHubRelease:
    tag: str
    version: V3Version
    prerelease: bool
    assets: tuple[GitHubAsset, ...]


@dataclass(frozen=True)
class RemoteFile:
    path: str
    size: int
    sha256: str | None


@dataclass
class SyncSummary:
    retained_tags: list[str] = field(default_factory=list)
    uploaded_assets: list[str] = field(default_factory=list)
    reused_assets: list[str] = field(default_factory=list)
    manifest_updated: bool = False
    atom_updated: bool = False
    pruned_paths: list[str] = field(default_factory=list)


class ModelScopeClient(Protocol):
    def login(self, token: str) -> Any: ...

    def whoami(self) -> Any: ...

    def list_repo_files(self, repo_id: str, revision: str) -> list[RemoteFile]: ...

    def upload_folder(
        self,
        repo_id: str,
        folder_path: Path,
        path_in_repo: str,
        revision: str,
        commit_message: str,
        tracker_path: Path,
    ) -> Any: ...

    def upload_file(
        self,
        repo_id: str,
        local_path: Path,
        path_in_repo: str,
        revision: str,
        commit_message: str,
    ) -> Any: ...

    def delete_files(
        self,
        repo_id: str,
        file_paths: list[str],
        revision: str,
        commit_message: str,
    ) -> Any: ...


class HubModelScopeClient:
    """Thin adapter over `modelscope_hub.api.HubApi`."""

    def __init__(self) -> None:
        from modelscope_hub.api import HubApi

        self._api = HubApi()

    def login(self, token: str) -> Any:
        return self._api.login(token)

    def whoami(self) -> Any:
        return self._api.whoami()

    def list_repo_files(self, repo_id: str, revision: str) -> list[RemoteFile]:
        raw_files = self._api.list_repo_files(
            repo_id,
            repo_type="model",
            revision=revision,
            recursive=True,
        )
        result: list[RemoteFile] = []
        for item in raw_files:
            file_type = getattr(item, "type", "blob")
            if file_type and file_type != "blob":
                continue
            path = str(getattr(item, "path", "") or "").lstrip("/")
            if not path:
                continue
            size = int(getattr(item, "size", 0) or 0)
            sha = getattr(item, "sha256", None)
            sha_norm = sha.lower() if isinstance(sha, str) and SHA256_HEX_RE.match(sha) else None
            result.append(RemoteFile(path=path, size=size, sha256=sha_norm))
        return result

    def upload_folder(
        self,
        repo_id: str,
        folder_path: Path,
        path_in_repo: str,
        revision: str,
        commit_message: str,
        tracker_path: Path,
    ) -> Any:
        return self._api.upload_folder(
            repo_id,
            repo_type="model",
            folder_path=folder_path,
            path_in_repo=path_in_repo,
            revision=revision,
            commit_message=commit_message,
            ignore_patterns=[".ms_upload_cache*", "*.part"],
            use_cache=False,
            disable_tqdm=True,
            sync_remote_repo=False,
            tracker_path=tracker_path,
        )

    def upload_file(
        self,
        repo_id: str,
        local_path: Path,
        path_in_repo: str,
        revision: str,
        commit_message: str,
    ) -> Any:
        return self._api.upload_file(
            repo_id,
            repo_type="model",
            path_or_fileobj=local_path,
            path_in_repo=path_in_repo,
            revision=revision,
            commit_message=commit_message,
            disable_tqdm=True,
        )

    def delete_files(
        self,
        repo_id: str,
        file_paths: list[str],
        revision: str,
        commit_message: str,
    ) -> Any:
        return self._api.delete_files(
            repo_id,
            repo_type="model",
            file_paths=file_paths,
            revision=revision,
            commit_message=commit_message,
        )


def parse_v3_version(tag: str) -> V3Version | None:
    """Parse SemVer v3 tags (`v3.x.y[-pre][+build]`), matching AA-landingpage."""
    match = V3_TAG_RE.match(tag)
    if not match or match.group(0) != tag:
        return None
    raw_pre = match.group(4)
    prerelease = tuple(raw_pre.split(".")) if raw_pre else ()
    if any(LEADING_ZERO_NUM_RE.match(part) for part in prerelease):
        return None
    return V3Version(
        core=(int(match.group(1)), int(match.group(2)), int(match.group(3))),
        prerelease=prerelease,
    )


def is_alpha_v3_version(version: V3Version) -> bool:
    """Alpha releases are strictly isolated from the stable/beta v3 CDN mirror."""
    return bool(version.prerelease) and version.prerelease[0].lower() == "alpha"


def compare_v3_versions(a: V3Version, b: V3Version) -> int:
    for left, right in zip(a.core, b.core, strict=True):
        if left != right:
            return 1 if left > right else -1
    if not a.prerelease or not b.prerelease:
        return int(not a.prerelease) - int(not b.prerelease)
    for idx, left in enumerate(a.prerelease):
        if idx >= len(b.prerelease):
            return 1
        right = b.prerelease[idx]
        if left == right:
            continue
        left_num = left.isdigit()
        right_num = right.isdigit()
        if left_num and right_num:
            return 1 if int(left) > int(right) else -1
        if left_num != right_num:
            return -1 if left_num else 1
        return 1 if left > right else -1
    return len(a.prerelease) - len(b.prerelease)


def valid_v3_tag(tag: str) -> bool:
    if not tag or len(tag) > 128 or ".." in tag or not SAFE_TAG_RE.match(tag):
        return False
    parsed = parse_v3_version(tag)
    return parsed is not None and not is_alpha_v3_version(parsed)


def valid_v3_filename(name: str) -> bool:
    return bool(name) and len(name) <= 255 and ".." not in name and bool(SAFE_FILENAME_RE.match(name))


def validate_prefix(prefix: str) -> str:
    cleaned = prefix.strip().strip("/")
    if not cleaned or ".." in cleaned.split("/") or not SAFE_PREFIX_RE.match(cleaned):
        raise ValueError(
            f"Unsafe or empty ModelScope prefix {prefix!r}; must be a non-empty relative path such as 'v3'."
        )
    return cleaned


def should_sync_v3_asset(filename: str) -> bool:
    """Filter matching `AA-landingpage/lib/server/v3-assets.ts` `shouldSyncV3Asset`."""
    if not valid_v3_filename(filename) or filename in EXCLUDED_FILENAMES:
        return False
    if filename == "SHA256SUMS.txt":
        return True
    if filename.endswith((".yml", ".blockmap")):
        return True
    if filename.endswith("-unsigned.apk"):
        return False
    return filename.endswith(SYNC_BINARY_SUFFIXES)


def parse_sha256_sums(content: str) -> dict[str, str]:
    checksums: dict[str, str] = {}
    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        match = SHA256_LINE_RE.match(line)
        if not match:
            continue
        digest = match.group(1).lower()
        raw_path = match.group(2).strip().removeprefix("./")
        name = raw_path.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
        if valid_v3_filename(name):
            checksums[name] = digest
    return checksums


def allowed_github_asset_url(
    url: str,
    *,
    initial: bool,
    github_repo: str,
    tag: str,
    filename: str,
) -> bool:
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.fragment:
        return False
    host = (parsed.hostname or "").lower()
    if initial:
        expected_path = f"/{github_repo}/releases/download/{tag}/{filename}"
        return host == "github.com" and not parsed.query and unquote(parsed.path) == expected_path
    return host == "github.com" or host == "githubusercontent.com" or host.endswith(".githubusercontent.com")


def select_releases_to_sync(
    releases: list[GitHubRelease],
    *,
    keep_stable: int,
    keep_prerelease: int,
    required_tag: str | None = None,
) -> list[GitHubRelease]:
    """Select top N stable + top M non-alpha prereleases, ensuring `required_tag` if given."""
    eligible = [rel for rel in releases if not is_alpha_v3_version(rel.version)]
    eligible.sort(key=cmp_to_key(lambda a, b: compare_v3_versions(b.version, a.version)))

    stable = [r for r in eligible if not r.prerelease][:keep_stable]
    prerelease = [r for r in eligible if r.prerelease][:keep_prerelease]
    selected_by_tag: dict[str, GitHubRelease] = {r.tag: r for r in (*stable, *prerelease)}

    if required_tag:
        found = next((r for r in eligible if r.tag == required_tag), None)
        if found is None:
            raise RuntimeError(
                f"Requested release tag {required_tag!r} was not found among published non-alpha GitHub v3 releases."
            )
        selected_by_tag[found.tag] = found

    selected = list(selected_by_tag.values())
    selected.sort(key=cmp_to_key(lambda a, b: compare_v3_versions(b.version, a.version)))
    return selected


def parse_github_release_payload(payload: list[dict[str, Any]], github_repo: str) -> list[GitHubRelease]:
    releases: list[GitHubRelease] = []
    for item in payload:
        if not isinstance(item, dict):
            continue
        tag = item.get("tag_name")
        draft = item.get("draft")
        prerelease_flag = item.get("prerelease")
        raw_assets = item.get("assets")
        if not isinstance(tag, str) or not isinstance(draft, bool) or draft:
            continue
        version = parse_v3_version(tag)
        if version is None or is_alpha_v3_version(version) or not valid_v3_tag(tag):
            continue
        if not isinstance(prerelease_flag, bool) or not isinstance(raw_assets, list):
            continue
        assets: list[GitHubAsset] = []
        for raw_asset in raw_assets:
            if not isinstance(raw_asset, dict):
                continue
            name = raw_asset.get("name")
            dl_url = raw_asset.get("browser_download_url")
            size_val = raw_asset.get("size")
            if not isinstance(name, str) or not isinstance(dl_url, str):
                continue
            if not should_sync_v3_asset(name):
                continue
            if not allowed_github_asset_url(
                dl_url,
                initial=True,
                github_repo=github_repo,
                tag=tag,
                filename=name,
            ):
                continue
            size = int(size_val) if isinstance(size_val, int) and size_val > 0 else None
            assets.append(GitHubAsset(name=name, url=dl_url, size=size))
        if not assets:
            continue
        releases.append(
            GitHubRelease(
                tag=tag,
                version=version,
                prerelease=bool(prerelease_flag or version.prerelease),
                assets=tuple(assets),
            )
        )
    return releases


def fetch_github_releases(
    http: httpx.Client,
    *,
    github_repo: str,
    github_token: str | None,
    keep_stable: int,
    keep_prerelease: int,
    required_tag: str | None = None,
) -> list[GitHubRelease]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "Agents-Anywhere-ModelScope-Sync",
    }
    if github_token:
        headers["Authorization"] = f"Bearer {github_token}"

    collected: list[GitHubRelease] = []
    seen_tags: set[str] = set()
    for page in range(1, MAX_GITHUB_PAGES + 1):
        url = f"https://api.github.com/repos/{github_repo}/releases?per_page=50&page={page}"
        resp = http.get(url, headers=headers, timeout=20.0, follow_redirects=False)
        resp.raise_for_status()
        payload = resp.json()
        if not isinstance(payload, list):
            raise TypeError("GitHub releases API returned non-list payload")
        if not payload:
            break
        for rel in parse_github_release_payload(payload, github_repo):
            if rel.tag not in seen_tags:
                seen_tags.add(rel.tag)
                collected.append(rel)

        stable_count = sum(1 for r in collected if not r.prerelease)
        pre_count = sum(1 for r in collected if r.prerelease)
        has_required = required_tag is None or required_tag in seen_tags
        has_next = 'rel="next"' in (resp.headers.get("link") or "")
        if not has_next or (stable_count >= keep_stable and pre_count >= keep_prerelease and has_required):
            break

    return collected


def download_github_asset(
    http: httpx.Client,
    *,
    asset: GitHubAsset,
    target: Path,
    github_repo: str,
    tag: str,
    expected_sha256: str | None = None,
) -> tuple[int, str]:
    current_url = asset.url
    if not allowed_github_asset_url(
        current_url,
        initial=True,
        github_repo=github_repo,
        tag=tag,
        filename=asset.name,
    ):
        raise RuntimeError(f"Refusing unapproved GitHub asset URL: {current_url}")

    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(f"{target.name}.part")
    try:
        for hop in range(MAX_REDIRECTS + 1):
            if not allowed_github_asset_url(
                current_url,
                initial=(hop == 0),
                github_repo=github_repo,
                tag=tag,
                filename=asset.name,
            ):
                raise RuntimeError(f"Refusing unapproved redirect target: {current_url}")

            with http.stream(
                "GET",
                current_url,
                headers={
                    "Accept-Encoding": "identity",
                    "User-Agent": "Agents-Anywhere-ModelScope-Sync",
                },
                follow_redirects=False,
                timeout=httpx.Timeout(connect=20.0, read=600.0, write=60.0, pool=20.0),
            ) as resp:
                if resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("location")
                    if not location or hop == MAX_REDIRECTS:
                        raise RuntimeError(f"Unusable redirect chain while downloading {tag}/{asset.name}")
                    current_url = urljoin(current_url, location)
                    continue

                if resp.status_code != 200:
                    raise RuntimeError(f"Download failed with HTTP {resp.status_code} for {tag}/{asset.name}")

                content_length_raw = resp.headers.get("content-length")
                announced = int(content_length_raw) if content_length_raw and content_length_raw.isdigit() else None
                if announced is not None and (announced <= 0 or announced > MAX_ASSET_BYTES):
                    raise RuntimeError(f"Unusable Content-Length ({content_length_raw}) for {tag}/{asset.name}")

                hasher = hashlib.sha256()
                written = 0
                with partial.open("wb") as fh:
                    for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                        if not chunk:
                            continue
                        written += len(chunk)
                        if written > MAX_ASSET_BYTES:
                            raise RuntimeError(f"Asset exceeds 2 GiB safety limit: {tag}/{asset.name}")
                        hasher.update(chunk)
                        fh.write(chunk)

                digest = hasher.hexdigest()
                if written <= 0 or (announced is not None and written != announced):
                    raise RuntimeError(f"Truncated download ({written} of {announced} bytes): {tag}/{asset.name}")
                if expected_sha256 and digest != expected_sha256.lower():
                    raise RuntimeError(
                        f"SHA-256 mismatch for {tag}/{asset.name}: expected {expected_sha256}, got {digest}"
                    )
                partial.replace(target)
                return written, digest

        raise RuntimeError(f"Redirect loop while downloading {tag}/{asset.name}")
    except Exception:
        partial.unlink(missing_ok=True)
        raise


def fetch_github_atom(http: httpx.Client, github_repo: str) -> bytes | None:
    url = f"https://github.com/{github_repo}/releases.atom"
    try:
        resp = http.get(
            url,
            headers={
                "Accept": "application/atom+xml, application/xml, text/xml",
                "User-Agent": "Agents-Anywhere-ModelScope-Sync",
            },
            timeout=20.0,
            follow_redirects=True,
        )
        if resp.status_code != 200:
            return None
        content = resp.content
        if b"<feed" not in content:
            return None
        return content
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Failed to fetch GitHub releases.atom (non-fatal): {}", exc)
        return None


def fetch_remote_manifest(
    http: httpx.Client,
    *,
    repo_id: str,
    revision: str,
    prefix: str,
) -> dict[str, Any] | None:
    manifest_url = (
        f"https://modelscope.cn/models/{repo_id}/resolve/"
        f"{quote(revision, safe='')}/{quote(prefix, safe='/')}/manifest.json"
    )
    try:
        resp = http.get(
            manifest_url,
            headers={"User-Agent": "Agents-Anywhere-ModelScope-Sync"},
            timeout=15.0,
            follow_redirects=True,
        )
        if resp.status_code != 200:
            return None
        ct = (resp.headers.get("content-type") or "").lower()
        if "text/html" in ct or "application/xhtml" in ct:
            return None
        parsed = resp.json()
        if isinstance(parsed, dict) and parsed.get("version") == 1 and isinstance(parsed.get("releases"), dict):
            return parsed
        return None
    except (httpx.HTTPError, ValueError):
        return None


def build_manifest_document(
    releases_dict: dict[str, dict[str, Any]],
    *,
    updated_at: str | None = None,
) -> dict[str, Any]:
    return {
        "version": 1,
        "updatedAt": updated_at or datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "releases": releases_dict,
    }


def compute_prune_paths(
    remote_files: dict[str, RemoteFile],
    *,
    prefix: str,
    manifest_releases: dict[str, dict[str, Any]],
) -> list[str]:
    """Return remote file paths under `<prefix>/` that are safe to delete.

    Only ever touches `<prefix>/<valid-v3-tag>/<file>`:
    - Any file belonging to a valid v3 tag no longer in `manifest_releases`.
    - Any file inside a retained tag that is no longer listed in `manifest_releases[tag]["assets"]`.
    Never touches `<prefix>/manifest.json`, `<prefix>/releases.atom`, or anything outside `<prefix>/`.
    """
    prefix_slash = f"{prefix}/"
    to_delete: list[str] = []
    for path in sorted(remote_files):
        if not path.startswith(prefix_slash):
            continue
        rel = path[len(prefix_slash) :]
        parts = rel.split("/")
        if len(parts) < 2:
            # Top-level files inside `<prefix>/` (e.g. manifest.json, releases.atom) are preserved.
            continue
        tag = parts[0]
        if not valid_v3_tag(tag):
            continue
        if tag not in manifest_releases:
            to_delete.append(path)
            continue
        if len(parts) == 2:
            filename = parts[1]
            expected_assets = manifest_releases[tag].get("assets", {})
            if filename not in expected_assets:
                to_delete.append(path)
    return to_delete


def can_reuse_remote_asset(
    *,
    asset: GitHubAsset,
    remote: RemoteFile | None,
    expected_sha256: str | None,
) -> bool:
    """Zero-download reuse check when `SHA256SUMS.txt` confirms remote file digest."""
    if remote is None or not remote.sha256 or remote.size <= 0:
        return False
    if not expected_sha256:
        return False
    if remote.sha256.lower() != expected_sha256.lower():
        return False
    return not (asset.size is not None and asset.size > 0 and remote.size != asset.size)


def sync_releases_to_modelscope(
    *,
    client: ModelScopeClient,
    http: httpx.Client,
    github_repo: str = DEFAULT_GITHUB_REPO,
    github_token: str | None = None,
    repo_id: str = DEFAULT_MODELSCOPE_REPO,
    prefix: str = DEFAULT_MODELSCOPE_PREFIX,
    revision: str = DEFAULT_MODELSCOPE_REVISION,
    keep_stable: int = DEFAULT_KEEP_STABLE,
    keep_prerelease: int = DEFAULT_KEEP_PRERELEASE,
    required_tag: str | None = None,
    prune: bool = True,
    dry_run: bool = False,
    token: str | None = None,
    concurrency: int = 4,
) -> SyncSummary:
    clean_prefix = validate_prefix(prefix)
    summary = SyncSummary()

    if required_tag:
        parsed_req = parse_v3_version(required_tag)
        if parsed_req is None:
            raise ValueError(f"Invalid v3 tag: {required_tag!r}")
        if is_alpha_v3_version(parsed_req):
            logger.info(
                "Tag {} is an isolated Alpha release; skipping stable/beta ModelScope mirror sync.",
                required_tag,
            )
            return summary

    if not dry_run:
        if token:
            client.login(token)
        else:
            try:
                user = client.whoami()
                username = getattr(user, "username", None) or getattr(user, "name", None) or "authenticated user"
                logger.info("Using existing local ModelScope session ({})", username)
            except Exception as exc:
                raise RuntimeError(
                    "ModelScope credentials unavailable: set MODELSCOPE_TOKEN or log in locally with `modelscope login`."
                ) from exc

    logger.info("Fetching GitHub releases for {}", github_repo)
    published = fetch_github_releases(
        http,
        github_repo=github_repo,
        github_token=github_token,
        keep_stable=keep_stable,
        keep_prerelease=keep_prerelease,
        required_tag=required_tag,
    )
    selected = select_releases_to_sync(
        published,
        keep_stable=keep_stable,
        keep_prerelease=keep_prerelease,
        required_tag=required_tag,
    )
    if not selected:
        logger.warning("No eligible non-alpha v3 releases found on GitHub; nothing to sync.")
        return summary

    summary.retained_tags = [r.tag for r in selected]
    logger.info("Selected {} release(s) to retain: {}", len(selected), ", ".join(summary.retained_tags))

    remote_list = client.list_repo_files(repo_id, revision)
    remote_files = {item.path: item for item in remote_list}
    remote_manifest = fetch_remote_manifest(http, repo_id=repo_id, revision=revision, prefix=clean_prefix)
    remote_manifest_releases = remote_manifest.get("releases") if isinstance(remote_manifest, dict) else None

    manifest_releases: dict[str, dict[str, Any]] = {}

    with tempfile.TemporaryDirectory(prefix="aa-modelscope-sync-") as tmp_str:
        tmp_root = Path(tmp_str)
        stage_assets = tmp_root / "assets"
        stage_assets.mkdir(parents=True, exist_ok=True)
        scratch = tmp_root / "scratch"
        scratch.mkdir(parents=True, exist_ok=True)

        for rel in selected:
            version_str = rel.tag[1:] if rel.tag[:1] in ("v", "V") else rel.tag
            synced_assets: dict[str, dict[str, Any]] = {}
            yaml_files: list[str] = []

            checksums: dict[str, str] = {}
            sums_asset = next((a for a in rel.assets if a.name == "SHA256SUMS.txt"), None)
            if sums_asset is not None:
                sums_local = scratch / rel.tag / sums_asset.name
                sums_bytes, sums_sha = download_github_asset(
                    http,
                    asset=sums_asset,
                    target=sums_local,
                    github_repo=github_repo,
                    tag=rel.tag,
                )
                checksums = parse_sha256_sums(sums_local.read_text(encoding="utf-8"))
                remote_path = f"{clean_prefix}/{rel.tag}/{sums_asset.name}"
                remote_entry = remote_files.get(remote_path)
                if remote_entry and remote_entry.sha256 == sums_sha and remote_entry.size == sums_bytes:
                    summary.reused_assets.append(remote_path)
                    logger.info("reuse     {} ({} bytes)", remote_path, sums_bytes)
                else:
                    dest = stage_assets / rel.tag / sums_asset.name
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    sums_local.replace(dest)
                    summary.uploaded_assets.append(remote_path)
                    logger.info("stage     {} ({} bytes, {} checksums)", remote_path, sums_bytes, len(checksums))
                synced_assets[sums_asset.name] = {
                    "filename": sums_asset.name,
                    "bytes": sums_bytes,
                    "sha256": sums_sha,
                }

            pending_downloads: list[tuple[GitHubAsset, str, RemoteFile | None, str | None]] = []

            for asset in sorted(rel.assets, key=lambda a: a.name):
                if asset.name == "SHA256SUMS.txt":
                    continue
                remote_path = f"{clean_prefix}/{rel.tag}/{asset.name}"
                remote_entry = remote_files.get(remote_path)
                expected_sha = checksums.get(asset.name)

                if can_reuse_remote_asset(asset=asset, remote=remote_entry, expected_sha256=expected_sha):
                    assert remote_entry is not None and remote_entry.sha256 is not None
                    summary.reused_assets.append(remote_path)
                    synced_assets[asset.name] = {
                        "filename": asset.name,
                        "bytes": remote_entry.size,
                        "sha256": remote_entry.sha256,
                    }
                    logger.info("reuse     {} ({} bytes, verified via SHA256SUMS)", remote_path, remote_entry.size)
                elif dry_run and expected_sha and asset.size is not None:
                    summary.uploaded_assets.append(remote_path)
                    synced_assets[asset.name] = {
                        "filename": asset.name,
                        "bytes": asset.size,
                        "sha256": expected_sha,
                    }
                    logger.info("dry-stage {} ({} bytes)", remote_path, asset.size)
                else:
                    pending_downloads.append((asset, remote_path, remote_entry, expected_sha))

                if asset.name.endswith(".yml"):
                    yaml_files.append(asset.name)

            def _fetch_one(
                item: tuple[GitHubAsset, str, RemoteFile | None, str | None],
                tag_name: str = rel.tag,
            ) -> tuple[GitHubAsset, str, RemoteFile | None, int, str, Path]:
                asset_item, r_path, r_entry, exp_sha = item
                local_tmp = scratch / tag_name / asset_item.name
                file_bytes, file_sha = download_github_asset(
                    http,
                    asset=asset_item,
                    target=local_tmp,
                    github_repo=github_repo,
                    tag=tag_name,
                    expected_sha256=exp_sha,
                )
                return asset_item, r_path, r_entry, file_bytes, file_sha, local_tmp

            max_workers = max(1, min(concurrency, len(pending_downloads))) if pending_downloads else 1
            download_results: list[tuple[GitHubAsset, str, RemoteFile | None, int, str, Path]] = []
            if max_workers == 1:
                for item in pending_downloads:
                    download_results.append(_fetch_one(item))
            else:
                with ThreadPoolExecutor(max_workers=max_workers) as pool:
                    futures = [pool.submit(_fetch_one, item) for item in pending_downloads]
                    for fut in as_completed(futures):
                        download_results.append(fut.result())

            for asset_item, remote_path, remote_entry, file_bytes, file_sha, local_tmp in sorted(
                download_results,
                key=lambda row: row[0].name,
            ):
                if remote_entry and remote_entry.sha256 == file_sha and remote_entry.size == file_bytes:
                    local_tmp.unlink(missing_ok=True)
                    summary.reused_assets.append(remote_path)
                    logger.info("reuse     {} ({} bytes, verified digest)", remote_path, file_bytes)
                else:
                    dest = stage_assets / rel.tag / asset_item.name
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    local_tmp.replace(dest)
                    summary.uploaded_assets.append(remote_path)
                    logger.info(
                        "stage     {} ({} bytes, sha256 {}...)",
                        remote_path,
                        file_bytes,
                        file_sha[:16],
                    )
                synced_assets[asset_item.name] = {
                    "filename": asset_item.name,
                    "bytes": file_bytes,
                    "sha256": file_sha,
                }

            ordered_assets = {k: synced_assets[k] for k in sorted(synced_assets)}
            manifest_releases[rel.tag] = {
                "tag": rel.tag,
                "version": version_str,
                "prerelease": rel.prerelease,
                "assets": ordered_assets,
                "yaml": sorted(yaml_files),
            }

        # Step 1: Upload all new/changed release assets BEFORE updating manifest.json.
        if summary.uploaded_assets:
            commit_tags = ", ".join(sorted({p.split("/")[1] for p in summary.uploaded_assets if "/" in p}))
            msg = f"Sync Agents Anywhere v3 assets ({commit_tags})"
            if dry_run:
                logger.info("[dry-run] would upload {} asset(s) to {}/{}/", len(summary.uploaded_assets), repo_id, clean_prefix)
            else:
                logger.info("Uploading {} staged asset(s) to {}/{}/...", len(summary.uploaded_assets), repo_id, clean_prefix)
                client.upload_folder(
                    repo_id=repo_id,
                    folder_path=stage_assets,
                    path_in_repo=clean_prefix,
                    revision=revision,
                    commit_message=msg,
                    tracker_path=tmp_root / "ms-upload-tracker.json",
                )

        # Step 2: Upload manifest.json ONLY when release entries changed or manifest is absent.
        manifest_remote_path = f"{clean_prefix}/manifest.json"
        manifest_changed = (
            manifest_remote_path not in remote_files
            or remote_manifest_releases is None
            or remote_manifest_releases != manifest_releases
        )
        if manifest_changed:
            manifest_doc = build_manifest_document(manifest_releases)
            manifest_file = tmp_root / "manifest.json"
            manifest_file.write_text(f"{json.dumps(manifest_doc, indent=2)}\n", encoding="utf-8")
            summary.manifest_updated = True
            if dry_run:
                logger.info("[dry-run] would update {}", manifest_remote_path)
            else:
                logger.info("Committing {}", manifest_remote_path)
                client.upload_file(
                    repo_id=repo_id,
                    local_path=manifest_file,
                    path_in_repo=manifest_remote_path,
                    revision=revision,
                    commit_message=f"Update {clean_prefix}/manifest.json ({', '.join(summary.retained_tags)})",
                )
        else:
            logger.info("unchanged {}", manifest_remote_path)

        # Step 3: Refresh releases.atom ONLY when content digest changed.
        atom_bytes = fetch_github_atom(http, github_repo)
        if atom_bytes is not None:
            atom_sha = hashlib.sha256(atom_bytes).hexdigest()
            atom_remote_path = f"{clean_prefix}/releases.atom"
            remote_atom = remote_files.get(atom_remote_path)
            if not (remote_atom and remote_atom.sha256 == atom_sha and remote_atom.size == len(atom_bytes)):
                atom_file = tmp_root / "releases.atom"
                atom_file.write_bytes(atom_bytes)
                summary.atom_updated = True
                if dry_run:
                    logger.info("[dry-run] would update {} ({} bytes)", atom_remote_path, len(atom_bytes))
                else:
                    logger.info("Committing {} ({} bytes)", atom_remote_path, len(atom_bytes))
                    client.upload_file(
                        repo_id=repo_id,
                        local_path=atom_file,
                        path_in_repo=atom_remote_path,
                        revision=revision,
                        commit_message=f"Update {clean_prefix}/releases.atom",
                    )
            else:
                logger.info("unchanged {}", atom_remote_path)

        # Step 4: Prune obsolete files under `<prefix>/<valid-v3-tag>/` AFTER manifest commit.
        if prune:
            prune_paths = compute_prune_paths(
                remote_files,
                prefix=clean_prefix,
                manifest_releases=manifest_releases,
            )
            if prune_paths:
                summary.pruned_paths = prune_paths
                if dry_run:
                    logger.info("[dry-run] would prune {} obsolete file(s): {}", len(prune_paths), ", ".join(prune_paths))
                else:
                    logger.info("Pruning {} obsolete file(s) under {}/...", len(prune_paths), clean_prefix)
                    client.delete_files(
                        repo_id=repo_id,
                        file_paths=prune_paths,
                        revision=revision,
                        commit_message=f"Prune obsolete {clean_prefix}/ release assets",
                    )

    logger.info(
        "Done: releases={} uploaded={} reused={} manifest_updated={} atom_updated={} pruned={}",
        len(summary.retained_tags),
        len(summary.uploaded_assets),
        len(summary.reused_assets),
        summary.manifest_updated,
        summary.atom_updated,
        len(summary.pruned_paths),
    )
    return summary


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Idempotently mirror published Agents Anywhere v3 GitHub Releases to ModelScope.",
    )
    parser.add_argument(
        "--github-repo",
        default=os.environ.get("AA_GITHUB_REPO", DEFAULT_GITHUB_REPO),
        help=f"Source GitHub repository (default: {DEFAULT_GITHUB_REPO})",
    )
    parser.add_argument(
        "--repo-id",
        default=os.environ.get("AA_MODELSCOPE_REPO_ID", DEFAULT_MODELSCOPE_REPO),
        help=f"Target ModelScope model repo (default: {DEFAULT_MODELSCOPE_REPO})",
    )
    parser.add_argument(
        "--prefix",
        default=os.environ.get("AA_MODELSCOPE_PREFIX", DEFAULT_MODELSCOPE_PREFIX),
        help=f"Target subdirectory inside ModelScope repo (default: {DEFAULT_MODELSCOPE_PREFIX})",
    )
    parser.add_argument(
        "--revision",
        default=os.environ.get("AA_MODELSCOPE_REVISION", DEFAULT_MODELSCOPE_REVISION),
        help=f"Target ModelScope branch (default: {DEFAULT_MODELSCOPE_REVISION})",
    )
    parser.add_argument(
        "--tag",
        default=None,
        help="Optional v3 release tag that must be present & synced alongside the retention window.",
    )
    parser.add_argument(
        "--keep-stable",
        type=int,
        default=int(os.environ.get("AA_V3_KEEP_STABLE", str(DEFAULT_KEEP_STABLE))),
        help=f"Number of latest stable v3 releases to retain (default: {DEFAULT_KEEP_STABLE})",
    )
    parser.add_argument(
        "--keep-prerelease",
        type=int,
        default=int(os.environ.get("AA_V3_KEEP_PRERELEASE", str(DEFAULT_KEEP_PRERELEASE))),
        help=f"Number of latest non-alpha prerelease v3 releases to retain (default: {DEFAULT_KEEP_PRERELEASE})",
    )
    parser.add_argument(
        "--no-prune",
        action="store_true",
        help="Do not delete obsolete release files outside the retention window.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Compute sync plan without uploading or deleting anything on ModelScope.",
    )
    parser.add_argument(
        "--token",
        default=None,
        help="ModelScope access token (defaults to MODELSCOPE_TOKEN env var or local login session).",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=4,
        help="Parallel GitHub Release asset downloads (default: 4).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    logger.remove()
    logger.add(sys.stderr, format="<level>{level: <7}</level> | {message}", level="INFO")

    args = build_arg_parser().parse_args(argv)
    if args.keep_stable < 0 or args.keep_stable > 20:
        logger.error("--keep-stable must be between 0 and 20")
        return 2
    if args.keep_prerelease < 0 or args.keep_prerelease > 20:
        logger.error("--keep-prerelease must be between 0 and 20")
        return 2

    token = args.token or os.environ.get("MODELSCOPE_TOKEN") or None
    github_token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or os.environ.get("AA_GITHUB_TOKEN") or None

    client = HubModelScopeClient()
    with httpx.Client() as http:
        sync_releases_to_modelscope(
            client=client,
            http=http,
            github_repo=args.github_repo,
            github_token=github_token,
            repo_id=args.repo_id,
            prefix=args.prefix,
            revision=args.revision,
            keep_stable=args.keep_stable,
            keep_prerelease=args.keep_prerelease,
            required_tag=(args.tag.strip() if args.tag else None),
            prune=not args.no_prune,
            dry_run=args.dry_run,
            token=token,
            concurrency=max(1, args.concurrency),
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
