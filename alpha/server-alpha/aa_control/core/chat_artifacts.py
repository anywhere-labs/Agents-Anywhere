"""Normalize references without visiting user-supplied URLs."""

import re
from urllib.parse import urlsplit

from aa_control.core.chat_models import ArtifactInput
from aa_control.core.chat_rules import clean
from aa_control.core.errors import ValidationError

_FIELDS = {
    "drive_file": {"drive_file_id"},
    "github_pr": {"repo", "number", "state", "url"},
    "github_issue": {"repo", "number", "state", "url"},
    "git_branch": {"repo", "branch", "commit_sha", "url"},
    "link": {"url"},
}


def _web_url(value: str):
    try:
        parsed = urlsplit(value)
        if (
            len(value) <= 4096
            and not re.search(r"[\s\\\x00-\x1f\x7f]", value)
            and parsed.scheme in {"https", "http"}
            and parsed.hostname
            and parsed.username is None
            and parsed.port != 0
        ):
            return parsed
    except ValueError:
        pass
    raise ValidationError("expected an absolute HTTP(S) URL without credentials")


def normalize_artifact(raw: ArtifactInput) -> ArtifactInput:
    a = raw.model_copy()
    extra = a.model_dump(exclude_none=True).keys() - {"kind", "title", "summary"} - _FIELDS[a.kind]
    if extra:
        raise ValidationError("unexpected fields for this artifact kind")
    if a.title is not None:
        a.title = clean(a.title, 256)
    if a.summary is not None:
        a.summary = a.summary.replace("\r\n", "\n").strip() or None
        if a.summary and (
            len(a.summary) > 2000 or re.search(r"[\x00-\x08\x0b-\x1f\x7f]", a.summary)
        ):
            raise ValidationError("invalid artifact summary")
    url = _web_url(a.url) if a.url is not None else None
    if a.kind == "drive_file":
        a.drive_file_id = clean(a.drive_file_id or "", 128)
        return a
    if a.kind == "link":
        if not url:
            raise ValidationError("url required")
        a.title = a.title or clean(url.hostname, 256)
        return a
    if a.kind.startswith("github_"):
        route = "pull" if a.kind == "github_pr" else "issues"
        if url:
            if url.scheme != "https" or not re.fullmatch(
                r"(?:www\.)?github\.com(?::443)?", url.netloc, re.ASCII | re.IGNORECASE
            ):
                raise ValidationError("Use an HTTPS github.com URL or publish as link")
            path = re.fullmatch(rf"/([^/]+/[^/]+)/{route}/([1-9][0-9]{{0,9}})/?", url.path)
            if (
                not path
                or (a.repo is not None and a.repo.lower() != path[1].lower())
                or (a.number is not None and a.number != int(path[2]))
            ):
                raise ValidationError("GitHub URL must match kind, repo and number")
            a.repo, a.number = path[1], int(path[2])
        if not a.number or not 1 <= a.number <= 2_147_483_647:
            raise ValidationError("positive GitHub number required")
        states = {"open", "closed"}
        if a.kind == "github_pr":
            states.update({"merged", "draft"})
        if a.state is not None and a.state not in states:
            raise ValidationError("invalid GitHub state")
        a.url = a.url or f"https://github.com/{a.repo}/{route}/{a.number}"
        a.title = a.title or f"{a.repo}#{a.number}"
    else:
        a.branch = clean(a.branch or "", 255)
        if a.commit_sha is not None and not re.fullmatch("[0-9a-fA-F]{7,64}", a.commit_sha):
            raise ValidationError("invalid commit SHA")
        a.title = a.title or a.branch
    repo = re.fullmatch(r"[\w-]{1,100}/([\w.-]{1,100})", a.repo or "", re.ASCII)
    if not repo or repo[1] in {".", ".."}:
        raise ValidationError("expected repo in owner/repository format")
    return a
