"""RFC 8628 Device Authorization Grant proxy for Tokens Anywhere (mobile embedded clients).

Keeps Tokens Anywhere OAuth refresh tokens strictly server-side while allowing mobile
WebView clients (iOS, Android, HarmonyOS) to authenticate against allowlisted Tokens
Anywhere sites via SFSafariViewController / Chrome Custom Tabs without custom redirect URIs.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

from aa_control.core.errors import ConflictError, UpstreamUnavailableError, ValidationError
from aa_control.core.models import (
    AssistantTokensDevicePollView,
    AssistantTokensDeviceStartView,
    AssistantTokensView,
    PutAssistantTokensRequest,
)
from aa_control.infra.tokens_client import TokensAnywhereClientPort


async def run_start_tokens_device_flow(
    *,
    tokens_url: str,
    device_client_id: str,
    tokens_client: TokensAnywhereClientPort,
) -> AssistantTokensDeviceStartView:
    res = await tokens_client.start_device_authorization(
        base_url=tokens_url,
        client_id=device_client_id,
    )
    if res.status == "ok" and res.device_code and res.user_code and res.verification_uri and res.verification_uri_complete:
        return AssistantTokensDeviceStartView(
            tokens_url=tokens_url,
            client_id=device_client_id,
            device_code=res.device_code,
            user_code=res.user_code,
            verification_uri=res.verification_uri,
            verification_uri_complete=res.verification_uri_complete,
            expires_in=res.expires_in,
            interval=res.interval,
        )
    if res.status == "unauthorized_client":
        raise ValidationError(
            res.error_description or "Tokens Anywhere site does not support device authorization",
            code="tokens_device_unsupported",
        )
    if res.status == "invalid_request":
        raise ValidationError(
            res.error_description or "Invalid Tokens Anywhere device authorization request",
            code="tokens_device_invalid_request",
        )
    raise UpstreamUnavailableError(
        res.error_description or "Tokens Anywhere authorization service is temporarily unavailable",
        code="tokens_upstream_unavailable",
    )


async def run_poll_tokens_device_flow(
    *,
    user_id: str,
    tokens_url: str,
    device_code: str,
    interval: int | None,
    device_client_id: str,
    tokens_client: TokensAnywhereClientPort,
    persist_tokens: Callable[[PutAssistantTokensRequest, str], Awaitable[AssistantTokensView]],
    cache_access_token: Callable[[str, str], Awaitable[None]],
) -> AssistantTokensDevicePollView:
    res = await tokens_client.poll_device_token(
        device_code=device_code,
        base_url=tokens_url,
        client_id=device_client_id,
    )
    if res.status == "pending":
        return AssistantTokensDevicePollView(status="pending", interval=interval)
    if res.status == "slow_down":
        next_interval = min(60, (interval or 3) + 5)
        return AssistantTokensDevicePollView(status="pending", interval=next_interval)
    if res.status == "denied":
        return AssistantTokensDevicePollView(status="denied")
    if res.status == "expired":
        return AssistantTokensDevicePollView(status="expired")
    if res.status == "unauthorized_client":
        raise ValidationError(
            res.error_description or "Tokens Anywhere site does not support device authorization",
            code="tokens_device_unsupported",
        )
    if res.status != "approved" or not res.access_token:
        raise UpstreamUnavailableError(
            res.error_description or "Tokens Anywhere authorization service is temporarily unavailable",
            code="tokens_upstream_unavailable",
        )

    # Approved! Exchange the access token for the grant's managed API key server-side.
    key_res = await tokens_client.create_managed_key(
        access_token=res.access_token,
        app=device_client_id,
        base_url=tokens_url,
    )
    if key_res.status != "ok" or not key_res.secret:
        if res.refresh_token:
            await tokens_client.revoke_token(
                token=res.refresh_token,
                base_url=tokens_url,
                client_id=device_client_id,
            )
        if key_res.status == "key_limit_reached":
            raise ConflictError(
                key_res.error_description
                or "Tokens Anywhere managed key limit reached; remove unused keys in Tokens",
                code="tokens_key_limit_reached",
            )
        raise UpstreamUnavailableError(
            key_res.error_description or "Failed to fetch managed API key from Tokens Anywhere",
            code="tokens_managed_key_failed",
        )

    try:
        saved = await persist_tokens(
            PutAssistantTokensRequest(
                key=key_res.secret,
                refresh=res.refresh_token,
                tokens_url=tokens_url,
            ),
            device_client_id,
        )
    except Exception:
        if res.refresh_token:
            await tokens_client.revoke_token(
                token=res.refresh_token,
                base_url=tokens_url,
                client_id=device_client_id,
            )
        raise

    if saved.kept:
        # Another device/browser connected first; revoke this redundant grant cleanly.
        if res.refresh_token:
            await tokens_client.revoke_token(
                token=res.refresh_token,
                base_url=tokens_url,
                client_id=device_client_id,
            )
    else:
        await cache_access_token(user_id, res.access_token)

    return AssistantTokensDevicePollView(status="approved", tokens=saved)
