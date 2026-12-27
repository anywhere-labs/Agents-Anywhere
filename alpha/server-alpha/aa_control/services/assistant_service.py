"""Account-level Portable Orches Assistant service: conversation sync, KEK/DEK key envelope
lifecycle, user model providers CRUD, Tokens Anywhere secret storage/balance proxy, and
multi-tab SSE event streaming.

Invariants:
- Encrypted conversations never store or expose plaintext `title`, `settings`, or `messages`
  (`_meta_view` / `_detail_view` null them whenever `row.encrypted` is true).
- Tokens Anywhere API keys are encrypted at rest via `encrypt_tokens_secret` and never
  returned raw; SSE subscriptions enforce `max_sse_connections_per_user`.

Gotchas:
- Key envelope rotation increments `key_version` / `dek_epoch`; resetting encryption must
  coordinate with `DriveService` encrypted assistant VFS artifacts. Keep wire fields optional
  for older Web and mobile clients.
"""

from __future__ import annotations

import json
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager
from typing import Any

from aa_control.core.assistant import (
    DEFAULT_MAX_PROVIDER_CIPHERTEXT_BYTES,
    DEFAULT_MAX_USER_PROVIDERS,
    TokensDecryptError,
    decrypt_tokens_secret,
    encrypt_tokens_secret,
    hash_tokens_key,
    measure_encrypted_conversation_size,
    measure_plaintext_conversation_size,
    serialize_json_compact,
    tokens_key_prefix,
    validate_b64_token,
    validate_conversation_id,
    validate_key_envelope_input,
    validate_provider_id,
    validate_tokens_api_key,
)
from aa_control.core.config import ControlSettings
from aa_control.core.errors import (
    ConflictError,
    NotFoundError,
    PayloadTooLargeError,
    ValidationError,
)
from aa_control.core.models import (
    AssistantConversationDetail,
    AssistantConversationMeta,
    AssistantConversationTombstone,
    AssistantEncryptionStatusResponse,
    AssistantKeyEnvelopeView,
    AssistantStreamEvent,
    AssistantTokensBalanceView,
    AssistantTokensDevicePollView,
    AssistantTokensDeviceStartView,
    AssistantTokensView,
    DeleteAssistantTokensResponse,
    ListAssistantConversationsResponse,
    ListUserProvidersResponse,
    PollAssistantTokensDeviceRequest,
    ProfileEndpointView,
    ProfileModelEntryModel,
    PutAssistantConversationRequest,
    PutAssistantKeyEnvelopeRequest,
    PutAssistantTokensRequest,
    PutUserProviderRequest,
    ResetAssistantEncryptionRequest,
    ResetAssistantEncryptionResponse,
    StartAssistantTokensDeviceRequest,
    TokensModelOverrides,
    UserProviderRecordView,
)
from aa_control.core.utc import unix_ms_to_iso
from aa_control.infra.db.repositories import (
    AssistantConversationMetaRow,
    AssistantConversationRow,
    AssistantKeyEnvelopeRow,
    AssistantTokensConnectionRow,
    ControlRepository,
    UserModelProviderRow,
)
from aa_control.infra.redis_store import AssistantEventSubscription, RedisControlStore
from aa_control.infra.tokens_client import TokensAnywhereClientPort
from aa_control.services.drive_service import DriveService
from aa_control.services.tokens_device_flow import (
    run_poll_tokens_device_flow,
    run_start_tokens_device_flow,
)


def _meta_view(row: AssistantConversationMetaRow) -> AssistantConversationMeta:
    return AssistantConversationMeta(
        id=row.conversation_id,
        encrypted=row.encrypted,
        title=row.title if not row.encrypted else None,
        encrypted_meta=row.encrypted_meta if row.encrypted else None,
        meta_nonce=row.meta_nonce if row.encrypted else None,
        key_version=row.key_version if row.encrypted else None,
        dek_epoch=row.dek_epoch if row.encrypted else None,
        updated_at=row.updated_at,
        hash=row.content_hash,
        device=row.device,
        size=row.size_bytes,
    )


def _detail_view(row: AssistantConversationRow) -> AssistantConversationDetail:
    if row.encrypted:
        return AssistantConversationDetail(
            id=row.conversation_id,
            encrypted=True,
            title=None,
            encrypted_meta=row.encrypted_meta,
            meta_nonce=row.meta_nonce,
            key_version=row.key_version,
            dek_epoch=row.dek_epoch,
            updated_at=row.updated_at,
            hash=row.content_hash,
            device=row.device,
            size=row.size_bytes,
            nonce=row.nonce,
            ciphertext=row.ciphertext,
        )
    return AssistantConversationDetail(
        id=row.conversation_id,
        encrypted=False,
        title=row.title,
        updated_at=row.updated_at,
        hash=row.content_hash,
        device=row.device,
        size=row.size_bytes,
        settings=json.loads(row.settings_json) if row.settings_json is not None else None,
        messages=json.loads(row.messages_json) if row.messages_json is not None else [],
    )


def _envelope_view(row: AssistantKeyEnvelopeRow) -> AssistantKeyEnvelopeView:
    return AssistantKeyEnvelopeView(
        kdf=row.kdf,  # type: ignore[arg-type]
        kdf_params=dict(row.kdf_params),
        salt=row.salt,
        wrap_alg=row.wrap_alg,  # type: ignore[arg-type]
        wrap_nonce=row.wrap_nonce,
        wrapped_dek=row.wrapped_dek,
        key_version=row.key_version,
        dek_epoch=row.dek_epoch,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


class AssistantService:
    """Whole-conversation sync, account KEK/DEK key envelope, and Tokens Anywhere key reuse."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        tokens_client: TokensAnywhereClientPort,
        drive_service: DriveService | None = None,
    ) -> None:
        self._settings = settings
        self._cfg = settings.assistant
        self._repo = repo
        self._redis = redis_store
        self._tokens_client = tokens_client
        self._drive = drive_service
        self._on_pin_changed: Callable[[str], Awaitable[None]] | None = None

    def set_on_pin_changed(self, callback: Callable[[str], Awaitable[None]]) -> None:
        self._on_pin_changed = callback

    @property
    def sse_heartbeat_seconds(self) -> float:
        return self._cfg.sse_heartbeat_seconds

    def open_events(self, user_id: str) -> AbstractAsyncContextManager[AssistantEventSubscription]:
        return self._redis.open_assistant_events(
            user_id,
            max_per_user=self._cfg.max_sse_connections_per_user,
        )

    async def subscribe_events(self, user_id: str) -> AsyncIterator[AssistantStreamEvent]:
        async for ev in self._redis.subscribe_assistant_events(user_id):
            yield ev

    # ------------------------------------------------------------------
    # 1. Whole-conversation sync (GET list / GET one / PUT / DELETE)
    # ------------------------------------------------------------------

    async def list_conversations(self, user_id: str) -> ListAssistantConversationsResponse:
        rows, tombstones = await self._repo.list_assistant_conversations_and_tombstones(user_id)
        return ListAssistantConversationsResponse(
            conversations=[_meta_view(r) for r in rows],
            tombstones=[
                AssistantConversationTombstone(id=t.conversation_id, deleted_at=t.deleted_at)
                for t in tombstones
            ],
            max_conversations=self._cfg.max_conversations,
            max_conversation_bytes=self._cfg.max_conversation_bytes,
        )

    async def get_conversation(
        self,
        *,
        user_id: str,
        conversation_id: str,
    ) -> AssistantConversationDetail:
        cid = validate_conversation_id(conversation_id)
        row = await self._repo.get_assistant_conversation(user_id=user_id, conversation_id=cid)
        if row is None:
            raise NotFoundError("assistant conversation not found")
        return _detail_view(row)

    async def put_conversation(
        self,
        *,
        user_id: str,
        conversation_id: str,
        req: PutAssistantConversationRequest,
    ) -> AssistantConversationMeta:
        cid = validate_conversation_id(conversation_id)
        envelope = await self._repo.get_assistant_key_envelope(user_id)

        messages_json: str | None = None
        settings_json: str | None = None
        title: str | None = None
        key_version: int | None = None
        dek_epoch: int | None = None
        nonce: str | None = None
        ciphertext: str | None = None
        encrypted_meta: str | None = None
        meta_nonce: str | None = None

        if req.encrypted:
            if envelope is None:
                raise ValidationError(
                    "assistant encryption is not enabled for this account",
                    code="encryption_not_enabled",
                )
            if (req.title is not None and req.title != "") or req.messages is not None or req.settings is not None:
                raise ValidationError(
                    "encrypted conversations must not include plaintext title, messages, or settings",
                    code="plaintext_not_allowed",
                )
            if not req.nonce or not req.ciphertext:
                raise ValidationError("encrypted conversations require nonce and ciphertext")
            if req.key_version is None:
                raise ValidationError("encrypted conversations require key_version")
            if req.key_version > envelope.key_version:
                raise ValidationError(
                    f"key_version {req.key_version} exceeds active envelope key_version {envelope.key_version}"
                )
            resolved_epoch = req.dek_epoch if req.dek_epoch is not None else envelope.dek_epoch
            if resolved_epoch != envelope.dek_epoch:
                raise ConflictError(
                    f"dek_epoch mismatch (got {resolved_epoch}, active {envelope.dek_epoch}); refresh key envelope",
                    code="dek_epoch_mismatch",
                )
            nonce = validate_b64_token(req.nonce, field_name="nonce", min_len=12, max_len=64)
            ciphertext = validate_b64_token(
                req.ciphertext,
                field_name="ciphertext",
                min_len=16,
                max_len=self._cfg.max_conversation_bytes + 4096,
            )
            if req.encrypted_meta is not None:
                if len(req.encrypted_meta.encode("utf-8")) > self._cfg.max_encrypted_meta_bytes:
                    raise PayloadTooLargeError(
                        f"encrypted_meta exceeds {self._cfg.max_encrypted_meta_bytes} bytes"
                    )
                encrypted_meta = validate_b64_token(
                    req.encrypted_meta,
                    field_name="encrypted_meta",
                    min_len=16,
                    max_len=self._cfg.max_encrypted_meta_bytes,
                )
            if req.meta_nonce is not None:
                meta_nonce = validate_b64_token(req.meta_nonce, field_name="meta_nonce", min_len=12, max_len=64)

            size_bytes = measure_encrypted_conversation_size(
                ciphertext=ciphertext,
                encrypted_meta=encrypted_meta,
            )
            if size_bytes > self._cfg.max_conversation_bytes:
                raise PayloadTooLargeError(
                    f"conversation exceeds maximum size of {self._cfg.max_conversation_bytes} bytes"
                )
            key_version = req.key_version
            dek_epoch = resolved_epoch
        else:
            if envelope is not None:
                raise ConflictError(
                    "account encryption is enabled; plaintext conversation uploads are rejected",
                    code="encryption_required",
                )
            if any(
                field is not None
                for field in (
                    req.ciphertext,
                    req.nonce,
                    req.encrypted_meta,
                    req.meta_nonce,
                    req.key_version,
                    req.dek_epoch,
                )
            ):
                raise ValidationError("plaintext conversations must not include encryption fields")
            if req.title is None or req.messages is None:
                raise ValidationError("plaintext conversations require title and messages")
            title = req.title
            messages_json = serialize_json_compact(req.messages)
            settings_json = serialize_json_compact(req.settings) if req.settings is not None else None
            size_bytes = measure_plaintext_conversation_size(
                messages_json=messages_json,
                settings_json=settings_json,
            )
            if size_bytes > self._cfg.max_conversation_bytes:
                raise PayloadTooLargeError(
                    f"conversation exceeds maximum size of {self._cfg.max_conversation_bytes} bytes"
                )

        row = await self._repo.upsert_assistant_conversation_and_trim(
            user_id=user_id,
            conversation_id=cid,
            encrypted=req.encrypted,
            title=title,
            updated_at=req.updated_at,
            content_hash=req.hash,
            device=req.device,
            size_bytes=size_bytes,
            messages_json=messages_json,
            settings_json=settings_json,
            key_version=key_version,
            dek_epoch=dek_epoch,
            nonce=nonce,
            ciphertext=ciphertext,
            encrypted_meta=encrypted_meta,
            meta_nonce=meta_nonce,
            max_conversations=self._cfg.max_conversations,
        )

        event_payload: dict[str, Any] = {
            "id": cid,
            "encrypted": row.encrypted,
            "hash": row.content_hash,
            "title": row.title if not row.encrypted else None,
            "updated_at": row.updated_at,
            "device": row.device,
            "size": row.size_bytes,
            "deleted": False,
        }
        if row.encrypted:
            event_payload["encrypted_meta"] = row.encrypted_meta
            event_payload["meta_nonce"] = row.meta_nonce
            event_payload["key_version"] = row.key_version
            event_payload["dek_epoch"] = row.dek_epoch

        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(event="assistant", payload=event_payload),
        )
        return _meta_view(row)

    async def delete_conversation(
        self,
        *,
        user_id: str,
        conversation_id: str,
        device: str = "",
    ) -> None:
        cid = validate_conversation_id(conversation_id)
        clean_device = device[:64]
        deleted_at = await self._repo.delete_assistant_conversation(
            user_id=user_id,
            conversation_id=cid,
            device=clean_device,
        )
        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(
                event="assistant",
                payload={
                    "id": cid,
                    "hash": None,
                    "title": None,
                    "device": clean_device,
                    "deleted": True,
                    "deleted_at": deleted_at,
                },
            ),
        )

    # ------------------------------------------------------------------
    # 2. Account-level KEK/DEK key envelope (any-password multi-device E2EE)
    # ------------------------------------------------------------------

    async def get_encryption_status(self, user_id: str) -> AssistantEncryptionStatusResponse:
        row = await self._repo.get_assistant_key_envelope(user_id)
        if row is None:
            return AssistantEncryptionStatusResponse(enabled=False, envelope=None)
        return AssistantEncryptionStatusResponse(enabled=True, envelope=_envelope_view(row))

    async def put_key_envelope(
        self,
        *,
        user_id: str,
        req: PutAssistantKeyEnvelopeRequest,
    ) -> AssistantEncryptionStatusResponse:
        validated = validate_key_envelope_input(
            kdf=req.kdf,
            kdf_params=req.kdf_params,
            salt=req.salt,
            wrap_alg=req.wrap_alg,
            wrap_nonce=req.wrap_nonce,
            wrapped_dek=req.wrapped_dek,
        )
        if req.expected_version is None or req.expected_version == 0:
            row, created = await self._repo.create_assistant_key_envelope_if_absent(
                user_id=user_id,
                kdf=validated.kdf,
                kdf_params=validated.kdf_params,
                salt=validated.salt,
                wrap_alg=validated.wrap_alg,
                wrap_nonce=validated.wrap_nonce,
                wrapped_dek=validated.wrapped_dek,
            )
            if not created:
                raise ConflictError(
                    f"key envelope already exists at key_version={row.key_version}; pass expected_version to rotate",
                    code="key_version_conflict",
                )
            if self._on_pin_changed:
                await self._on_pin_changed(user_id)
            action = "assistant.encryption_enable"
        else:
            updated = await self._repo.rotate_assistant_key_envelope(
                user_id=user_id,
                expected_version=req.expected_version,
                kdf=validated.kdf,
                kdf_params=validated.kdf_params,
                salt=validated.salt,
                wrap_alg=validated.wrap_alg,
                wrap_nonce=validated.wrap_nonce,
                wrapped_dek=validated.wrapped_dek,
            )
            if updated is None:
                current = await self._repo.get_assistant_key_envelope(user_id)
                if current is None:
                    raise ConflictError(
                        "key envelope is not initialized; omit expected_version or pass 0 to create",
                        code="key_version_conflict",
                    )
                raise ConflictError(
                    f"key_version conflict: expected {req.expected_version}, current is {current.key_version}",
                    code="key_version_conflict",
                )
            row = updated
            action = "assistant.encryption_password_change"

        await self._repo.record_audit(
            user_id=user_id,
            actor=f"user:{user_id}",
            action=action,
            metadata={"kdf": row.kdf, "key_version": row.key_version, "dek_epoch": row.dek_epoch},
        )
        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(
                event="assistant_encryption",
                payload={
                    "enabled": True,
                    "key_version": row.key_version,
                    "dek_epoch": row.dek_epoch,
                    "reset": False,
                    "device": (req.device or "")[:64],
                },
            ),
        )
        return AssistantEncryptionStatusResponse(enabled=True, envelope=_envelope_view(row))

    async def reset_encryption(
        self,
        *,
        user_id: str,
        req: ResetAssistantEncryptionRequest,
    ) -> ResetAssistantEncryptionResponse:
        if not req.confirm_wipe:
            raise ValidationError(
                "confirm_wipe=true is required to discard old ciphertexts and reset encryption",
                code="confirm_wipe_required",
            )
        new_env_dict: dict[str, Any] | None = None
        if req.new_envelope is not None:
            validated = validate_key_envelope_input(
                kdf=req.new_envelope.kdf,
                kdf_params=req.new_envelope.kdf_params,
                salt=req.new_envelope.salt,
                wrap_alg=req.new_envelope.wrap_alg,
                wrap_nonce=req.new_envelope.wrap_nonce,
                wrapped_dek=req.new_envelope.wrapped_dek,
            )
            new_env_dict = {
                "kdf": validated.kdf,
                "kdf_params": validated.kdf_params,
                "salt": validated.salt,
                "wrap_alg": validated.wrap_alg,
                "wrap_nonce": validated.wrap_nonce,
                "wrapped_dek": validated.wrapped_dek,
            }

        row, wiped_conversations, wiped_providers = await self._repo.reset_assistant_encryption(
            user_id=user_id,
            new_envelope=new_env_dict,
        )
        if self._on_pin_changed:
            await self._on_pin_changed(user_id)
        wiped_drive_files = 0
        if req.wipe_drive_vfs and self._drive is not None:
            wiped_drive_files = await self._drive.purge_account_dek_files(
                user_id=user_id,
                actor=f"user:{user_id}",
            )

        await self._repo.record_audit(
            user_id=user_id,
            actor=f"user:{user_id}",
            action="assistant.encryption_reset",
            metadata={
                "enabled": row is not None,
                "key_version": row.key_version if row is not None else None,
                "dek_epoch": row.dek_epoch if row is not None else None,
                "wiped_conversations": wiped_conversations,
                "wiped_drive_files": wiped_drive_files,
                "wiped_providers": wiped_providers,
            },
        )
        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(
                event="assistant_encryption",
                payload={
                    "enabled": row is not None,
                    "key_version": row.key_version if row is not None else None,
                    "dek_epoch": row.dek_epoch if row is not None else None,
                    "reset": True,
                    "device": (req.device or "")[:64],
                },
            ),
        )
        return ResetAssistantEncryptionResponse(
            enabled=row is not None,
            envelope=_envelope_view(row) if row is not None else None,
            wiped_conversations=wiped_conversations,
            wiped_drive_files=wiped_drive_files,
            wiped_providers=wiped_providers,
        )

    async def delete_encryption(
        self,
        *,
        user_id: str,
        confirm_wipe: bool = False,
        wipe_drive_vfs: bool = True,
        device: str = "",
    ) -> ResetAssistantEncryptionResponse:
        if not confirm_wipe:
            enc_convs = await self._repo.count_encrypted_assistant_conversations(user_id)
            enc_provs = await self._repo.count_encrypted_user_providers(user_id)
            enc_files = (
                len(await self._repo.list_account_dek_drive_files(user_id))
                if wipe_drive_vfs and self._drive is not None
                else 0
            )
            if enc_convs > 0 or enc_provs > 0 or enc_files > 0:
                raise ConflictError(
                    "encrypted conversations, providers, or cloud VFS files still exist; pass confirm_wipe=true to remove them",
                    code="encrypted_data_exists",
                )
        return await self.reset_encryption(
            user_id=user_id,
            req=ResetAssistantEncryptionRequest(
                confirm_wipe=True,
                new_envelope=None,
                wipe_drive_vfs=wipe_drive_vfs,
                device=device or None,
            ),
        )

    # ------------------------------------------------------------------
    # 3. Tokens Anywhere managed key reuse & auto-refresh
    # ------------------------------------------------------------------

    def _tokens_secret(self) -> str:
        return self._cfg.tokens.encryption_secret or self._settings.secret_key

    def _resolve_tokens_url(self, requested: str | None) -> str:
        if requested is None or not requested.strip():
            return self._cfg.tokens.base_url
        cleaned = requested.strip().rstrip("/")
        if cleaned not in self._cfg.tokens.allowed_urls:
            raise ValidationError("tokens_url is not in the server's configured Tokens Anywhere sites")
        return cleaned

    def _parse_tokens_overrides(self, raw: str | None) -> TokensModelOverrides | None:
        if not raw:
            return None
        try:
            data = json.loads(raw)
            return TokensModelOverrides.model_validate(data)
        except Exception:
            return None

    def _tokens_view(
        self,
        row: AssistantTokensConnectionRow | None,
        *,
        key: str | None = None,
        kept: bool | None = None,
        hint: str | None = None,
    ) -> AssistantTokensView:
        available_sites = list(self._cfg.tokens.allowed_urls)
        if row is None:
            return AssistantTokensView(
                connected=False,
                hint=hint,
                tokens_url=self._cfg.tokens.base_url,
                client_id=self._cfg.tokens.client_id,
                available_sites=available_sites,
            )
        return AssistantTokensView(
            connected=True,
            key=key,
            prefix=row.key_prefix,
            connected_at=row.created_at,
            refreshed_at=unix_ms_to_iso(row.refreshed_at * 1000),
            kept=kept,
            hint=hint,
            tokens_url=row.tokens_url or self._cfg.tokens.base_url,
            client_id=self._cfg.tokens.client_id,
            available_sites=available_sites,
            model_overrides=self._parse_tokens_overrides(row.model_overrides_json),
        )

    async def get_tokens(self, user_id: str) -> AssistantTokensView:
        row = await self._repo.get_assistant_tokens(user_id)
        if row is None:
            return self._tokens_view(None)
        try:
            key = decrypt_tokens_secret(self._tokens_secret(), row.key_enc)
        except TokensDecryptError:
            return self._tokens_view(
                None,
                hint="Tokens connection could not be decrypted (server secret rotated); please reconnect",
            )
        row = await self._keep_alive_tokens(row)
        return self._tokens_view(row, key=key)

    async def put_tokens(
        self,
        *,
        user_id: str,
        req: PutAssistantTokensRequest,
        client_id: str | None = None,
    ) -> AssistantTokensView:
        key = validate_tokens_api_key(req.key)
        tokens_url = self._resolve_tokens_url(req.tokens_url)
        effective_client_id = (client_id or self._cfg.tokens.client_id).strip() or self._cfg.tokens.client_id
        secret = self._tokens_secret()
        kh = hash_tokens_key(key)
        prefix = tokens_key_prefix(key)
        key_enc = encrypt_tokens_secret(secret, key)
        raw_refresh = req.refresh.strip() if req.refresh and req.refresh.strip() else None
        refresh_enc = encrypt_tokens_secret(secret, raw_refresh) if raw_refresh else None
        now_ts = int(time.time())

        row, created = await self._repo.insert_assistant_tokens_if_absent(
            user_id=user_id,
            key_enc=key_enc,
            key_hash=kh,
            key_prefix=prefix,
            refresh_enc=refresh_enc,
            refreshed_at=now_ts,
            tokens_url=tokens_url,
            client_id=effective_client_id,
        )
        if created:
            await self._repo.record_audit(
                user_id=user_id,
                actor=f"user:{user_id}",
                action="assistant.tokens_connect",
                metadata={"prefix": prefix},
            )
            await self._redis.publish_assistant_event(
                user_id,
                AssistantStreamEvent(
                    event="assistant_tokens",
                    payload={"connected": True, "prefix": prefix},
                ),
            )
            return self._tokens_view(row, key=key, kept=False)

        if row.key_hash == kh:
            if refresh_enc is not None and row.refresh_enc is None:
                await self._repo.update_assistant_tokens_refresh(
                    user_id=user_id,
                    refresh_enc=refresh_enc,
                    refreshed_at=now_ts,
                    client_id=effective_client_id,
                )
                refreshed = await self._repo.get_assistant_tokens(user_id)
                if refreshed is not None:
                    row = refreshed
            return self._tokens_view(row, key=key, kept=False)

        # Another browser connected first: reuse its Key so the caller revokes the extra grant.
        try:
            existing_key = decrypt_tokens_secret(secret, row.key_enc)
        except TokensDecryptError:
            # Stored ciphertext is undecryptable after secret rotation; replace with the new valid Key.
            replaced = await self._repo.replace_assistant_tokens(
                user_id=user_id,
                key_enc=key_enc,
                key_hash=kh,
                key_prefix=prefix,
                refresh_enc=refresh_enc,
                refreshed_at=now_ts,
                tokens_url=tokens_url,
                client_id=effective_client_id,
            )
            await self._redis.publish_assistant_event(
                user_id,
                AssistantStreamEvent(
                    event="assistant_tokens",
                    payload={"connected": True, "prefix": prefix},
                ),
            )
            return self._tokens_view(replaced, key=key, kept=False)

        return self._tokens_view(row, key=existing_key, kept=True)

    async def start_tokens_device_flow(
        self,
        *,
        req: StartAssistantTokensDeviceRequest,
    ) -> AssistantTokensDeviceStartView:
        tokens_url = self._resolve_tokens_url(req.tokens_url)
        return await run_start_tokens_device_flow(
            tokens_url=tokens_url,
            device_client_id=self._cfg.tokens.device_client_id,
            tokens_client=self._tokens_client,
        )

    async def poll_tokens_device_flow(
        self,
        *,
        user_id: str,
        req: PollAssistantTokensDeviceRequest,
    ) -> AssistantTokensDevicePollView:
        tokens_url = self._resolve_tokens_url(req.tokens_url)
        secret = self._tokens_secret()

        async def _persist(put_req: PutAssistantTokensRequest, cid: str) -> AssistantTokensView:
            return await self.put_tokens(user_id=user_id, req=put_req, client_id=cid)

        async def _cache_access(uid: str, access_token: str) -> None:
            await self._redis.set_tokens_access_cache(
                uid,
                encrypt_tokens_secret(secret, access_token),
            )

        return await run_poll_tokens_device_flow(
            user_id=user_id,
            tokens_url=tokens_url,
            device_code=req.device_code.strip(),
            interval=req.interval,
            device_client_id=self._cfg.tokens.device_client_id,
            tokens_client=self._tokens_client,
            persist_tokens=_persist,
            cache_access_token=_cache_access,
        )

    async def put_tokens_overrides(
        self,
        *,
        user_id: str,
        req: TokensModelOverrides,
    ) -> AssistantTokensView:
        if len(req.models) > 500:
            raise ValidationError("too many model overrides (max 500)", code="provider_invalid")
        cleaned_models: dict[str, dict[str, Any]] = {}
        for mid, entry in req.models.items():
            clean_id = mid.strip()[:256]
            if not clean_id:
                continue
            item: dict[str, Any] = {}
            if entry.enabled is not None:
                item["enabled"] = bool(entry.enabled)
            if entry.name is not None and entry.name.strip():
                item["name"] = entry.name.strip()[:120]
            if entry.reasoning is not None:
                item["reasoning"] = entry.reasoning
            if item:
                cleaned_models[clean_id] = item

        seen_formats: list[str] = []
        for fmt in req.disabled_formats:
            if fmt not in seen_formats:
                seen_formats.append(fmt)

        cleaned_manual: list[dict[str, Any]] = []
        seen_manual: set[str] = set()
        for entry in req.manual_models:
            clean_id = entry.id.strip()[:256]
            if not clean_id or clean_id in seen_manual:
                continue
            seen_manual.add(clean_id)
            m_dict: dict[str, Any] = {
                "id": clean_id,
                "enabled": bool(entry.enabled),
                "source": "manual",
            }
            if entry.name and entry.name.strip():
                m_dict["name"] = entry.name.strip()[:120]
            if entry.formats:
                m_dict["formats"] = list(dict.fromkeys(entry.formats))
            if entry.reasoning is not None:
                m_dict["reasoning"] = entry.reasoning
            cleaned_manual.append(m_dict)

        payload_dict = {
            "models": cleaned_models,
            "disabled_formats": seen_formats,
            "manual_models": cleaned_manual,
            "updated_at": req.updated_at if req.updated_at is not None else int(time.time() * 1000),
        }
        updated = await self._repo.update_assistant_tokens_overrides(
            user_id=user_id,
            model_overrides_json=serialize_json_compact(payload_dict),
        )
        if updated is None:
            raise NotFoundError("Tokens Anywhere is not connected for this account")

        key: str | None = None
        try:
            key = decrypt_tokens_secret(self._tokens_secret(), updated.key_enc)
        except TokensDecryptError:
            key = None

        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(
                event="assistant_tokens",
                payload={"connected": True, "overrides_updated": True},
            ),
        )
        return self._tokens_view(updated, key=key)

    async def delete_tokens(
        self,
        *,
        user_id: str,
        expected_key_hash: str | None = None,
    ) -> DeleteAssistantTokensResponse:
        cleaned_hash = expected_key_hash.strip() if expected_key_hash and expected_key_hash.strip() else None
        row, removed = await self._repo.delete_assistant_tokens(
            user_id=user_id,
            expected_key_hash=cleaned_hash,
        )
        if not removed:
            return DeleteAssistantTokensResponse(connected=row is not None, removed=False)

        await self._redis.delete_tokens_access_cache(user_id)

        if row is not None and row.refresh_enc:
            try:
                refresh_token = decrypt_tokens_secret(self._tokens_secret(), row.refresh_enc)
            except TokensDecryptError:
                refresh_token = None
            if refresh_token:
                await self._tokens_client.revoke_token(
                    token=refresh_token,
                    base_url=row.tokens_url or self._cfg.tokens.base_url,
                    client_id=getattr(row, "client_id", None) or self._cfg.tokens.client_id,
                )

        await self._repo.record_audit(
            user_id=user_id,
            actor=f"user:{user_id}",
            action="assistant.tokens_disconnect",
            metadata={"conditional": cleaned_hash is not None},
        )
        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(
                event="assistant_tokens",
                payload={"connected": False},
            ),
        )
        return DeleteAssistantTokensResponse(connected=False, removed=True)

    async def _keep_alive_tokens(
        self,
        row: AssistantTokensConnectionRow,
    ) -> AssistantTokensConnectionRow:
        """Rotate Tokens Anywhere refresh token periodically under a per-user Redis lock."""
        interval = self._cfg.tokens.refresh_interval_seconds
        now_ts = int(time.time())
        if not row.refresh_enc or now_ts - row.refreshed_at < interval:
            return row

        lock_name = f"tokens-refresh:{row.user_id}"
        lock_token = await self._redis.acquire_lock(
            lock_name,
            ttl_seconds=self._cfg.tokens.refresh_lock_ttl_seconds,
        )
        if lock_token is None:
            # Another request/instance is currently rotating this user's refresh token.
            return row

        try:
            fresh = await self._repo.get_assistant_tokens(row.user_id)
            if fresh is None or not fresh.refresh_enc:
                return fresh or row
            now_ts = int(time.time())
            if now_ts - fresh.refreshed_at < interval:
                return fresh

            secret = self._tokens_secret()
            try:
                raw_refresh = decrypt_tokens_secret(secret, fresh.refresh_enc)
            except TokensDecryptError:
                await self._repo.update_assistant_tokens_refresh(
                    user_id=row.user_id,
                    refresh_enc=None,
                )
                return fresh

            result = await self._tokens_client.refresh_token(
                refresh_token=raw_refresh,
                base_url=fresh.tokens_url or self._cfg.tokens.base_url,
                client_id=getattr(fresh, "client_id", None) or self._cfg.tokens.client_id,
            )
            if result.status == "refreshed" and result.refresh_token:
                new_refresh_enc = encrypt_tokens_secret(secret, result.refresh_token)
                await self._repo.update_assistant_tokens_refresh(
                    user_id=row.user_id,
                    refresh_enc=new_refresh_enc,
                    refreshed_at=now_ts,
                )
                if result.access_token:
                    await self._redis.set_tokens_access_cache(
                        row.user_id,
                        encrypt_tokens_secret(secret, result.access_token),
                    )
                updated = await self._repo.get_assistant_tokens(row.user_id)
                return updated or fresh
            if result.status == "invalid_grant":
                await self._repo.update_assistant_tokens_refresh(
                    user_id=row.user_id,
                    refresh_enc=None,
                )
                await self._redis.delete_tokens_access_cache(row.user_id)
                updated = await self._repo.get_assistant_tokens(row.user_id)
                return updated or fresh
            return fresh
        finally:
            await self._redis.release_lock(lock_name, lock_token)

    async def _read_cached_tokens_access(self, user_id: str) -> str | None:
        raw_enc = await self._redis.get_tokens_access_cache(user_id)
        if not raw_enc:
            return None
        try:
            return decrypt_tokens_secret(self._tokens_secret(), raw_enc)
        except TokensDecryptError:
            await self._redis.delete_tokens_access_cache(user_id)
            return None

    async def _obtain_tokens_access_via_refresh(
        self,
        *,
        user_id: str,
        target: str,
        force_refresh: bool = False,
    ) -> tuple[str | None, str | None]:
        """Return ``(access_token, error_reason)`` serialized under the per-user refresh lock."""
        lock_name = f"tokens-refresh:{user_id}"
        lock_token = await self._redis.acquire_lock(
            lock_name,
            ttl_seconds=self._cfg.tokens.refresh_lock_ttl_seconds,
        )
        if lock_token is None:
            # Another request is refreshing; check if cache appeared or ask caller to retry gently.
            cached = await self._read_cached_tokens_access(user_id)
            if cached and not force_refresh:
                return cached, None
            return None, "upstream_unavailable"

        try:
            if not force_refresh:
                cached = await self._read_cached_tokens_access(user_id)
                if cached:
                    return cached, None

            fresh = await self._repo.get_assistant_tokens(user_id)
            if fresh is None:
                return None, "not_connected"
            if not fresh.refresh_enc:
                return None, "reconnect_required"

            secret = self._tokens_secret()
            try:
                raw_refresh = decrypt_tokens_secret(secret, fresh.refresh_enc)
            except TokensDecryptError:
                await self._repo.update_assistant_tokens_refresh(user_id=user_id, refresh_enc=None)
                await self._redis.delete_tokens_access_cache(user_id)
                return None, "reconnect_required"

            result = await self._tokens_client.refresh_token(
                refresh_token=raw_refresh,
                base_url=target,
                client_id=getattr(fresh, "client_id", None) or self._cfg.tokens.client_id,
            )
            if result.status == "refreshed" and result.refresh_token:
                now_ts = int(time.time())
                await self._repo.update_assistant_tokens_refresh(
                    user_id=user_id,
                    refresh_enc=encrypt_tokens_secret(secret, result.refresh_token),
                    refreshed_at=now_ts,
                )
                if result.access_token:
                    await self._redis.set_tokens_access_cache(
                        user_id,
                        encrypt_tokens_secret(secret, result.access_token),
                    )
                    return result.access_token, None
                return None, "upstream_unavailable"
            if result.status == "invalid_grant":
                await self._repo.update_assistant_tokens_refresh(user_id=user_id, refresh_enc=None)
                await self._redis.delete_tokens_access_cache(user_id)
                return None, "reconnect_required"
            return None, "upstream_unavailable"
        finally:
            await self._redis.release_lock(lock_name, lock_token)

    async def get_tokens_balance(self, user_id: str) -> AssistantTokensBalanceView:
        row = await self._repo.get_assistant_tokens(user_id)
        if row is None:
            return AssistantTokensBalanceView(connected=False, reason="not_connected")

        target = (row.tokens_url or self._cfg.tokens.base_url).strip().rstrip("/")
        billing_url = f"{target}/console/settings/billing/"

        access_token = await self._read_cached_tokens_access(user_id)
        used_cache = access_token is not None

        if access_token is None:
            access_token, reason = await self._obtain_tokens_access_via_refresh(
                user_id=user_id,
                target=target,
                force_refresh=False,
            )
            if access_token is None:
                return AssistantTokensBalanceView(
                    connected=reason != "not_connected",
                    currency="USD",
                    tokens_url=target,
                    billing_url=billing_url if reason != "not_connected" else None,
                    reason=reason or "upstream_unavailable",
                )

        bal = await self._tokens_client.get_balance(access_token=access_token, base_url=target)
        if bal.status == "unauthorized" and used_cache:
            await self._redis.delete_tokens_access_cache(user_id)
            fresh_access, reason = await self._obtain_tokens_access_via_refresh(
                user_id=user_id,
                target=target,
                force_refresh=True,
            )
            if fresh_access is None:
                return AssistantTokensBalanceView(
                    connected=reason != "not_connected",
                    currency="USD",
                    tokens_url=target,
                    billing_url=billing_url if reason != "not_connected" else None,
                    reason=reason or "reconnect_required",
                )
            bal = await self._tokens_client.get_balance(access_token=fresh_access, base_url=target)

        if bal.status == "ok":
            return AssistantTokensBalanceView(
                connected=True,
                available=bal.available,
                balance=bal.balance,
                held=bal.held,
                bonus=bal.bonus,
                currency="USD",
                tokens_url=target,
                billing_url=billing_url,
            )

        if bal.status == "unauthorized":
            await self._redis.delete_tokens_access_cache(user_id)
            return AssistantTokensBalanceView(
                connected=True,
                currency="USD",
                tokens_url=target,
                billing_url=billing_url,
                reason="reconnect_required",
            )

        return AssistantTokensBalanceView(
            connected=True,
            currency="USD",
            tokens_url=target,
            billing_url=billing_url,
            reason="upstream_unavailable",
        )

    # ------------------------------------------------------------------
    # 4. Account-level synced model providers (local-first + optional shared E2EE)
    # ------------------------------------------------------------------

    def _provider_view(self, row: UserModelProviderRow) -> UserProviderRecordView:
        if row.deleted:
            return UserProviderRecordView(
                id=row.provider_id,
                schema_version=row.schema_version,
                encrypted=False,
                deleted=True,
                updated_at=row.updated_at,
                hash=row.content_hash,
                device=row.device,
                has_key=False,
            )
        if row.encrypted:
            return UserProviderRecordView(
                id=row.provider_id,
                schema_version=row.schema_version,
                encrypted=True,
                deleted=False,
                updated_at=row.updated_at,
                hash=row.content_hash,
                device=row.device,
                has_key=False,
                key_version=row.key_version,
                dek_epoch=row.dek_epoch,
                nonce=row.nonce,
                ciphertext=row.ciphertext,
            )
        secret = self._tokens_secret()
        raw_api_key: str | None = None
        if row.api_key_enc:
            try:
                raw_api_key = decrypt_tokens_secret(secret, row.api_key_enc)
            except TokensDecryptError:
                raw_api_key = None

        endpoints: list[ProfileEndpointView] | None = None
        if row.endpoints_json:
            try:
                raw_eps = json.loads(row.endpoints_json)
            except Exception:
                raw_eps = []
            parsed_eps: list[ProfileEndpointView] = []
            for ep in raw_eps if isinstance(raw_eps, list) else []:
                if not isinstance(ep, dict):
                    continue
                fmt = ep.get("format")
                burl = ep.get("base_url")
                if not fmt or not burl:
                    continue
                ep_key: str | None = None
                ep_enc = ep.get("api_key_enc")
                if isinstance(ep_enc, str) and ep_enc:
                    try:
                        ep_key = decrypt_tokens_secret(secret, ep_enc)
                    except TokensDecryptError:
                        ep_key = None
                parsed_eps.append(
                    ProfileEndpointView(
                        format=fmt,
                        base_url=str(burl),
                        api_key=ep_key,
                        has_key=bool(ep_key or raw_api_key),
                    )
                )
            endpoints = parsed_eps
        elif row.base_url and row.api_format:
            endpoints = [
                ProfileEndpointView(
                    format=row.api_format,  # type: ignore[arg-type]
                    base_url=row.base_url,
                    api_key=None,
                    has_key=bool(raw_api_key),
                )
            ]

        models = json.loads(row.models_json) if row.models_json else []
        model_entries: list[ProfileModelEntryModel] | None = None
        if row.models_meta_json:
            try:
                raw_meta = json.loads(row.models_meta_json)
                if isinstance(raw_meta, list):
                    model_entries = [ProfileModelEntryModel.model_validate(item) for item in raw_meta]
            except Exception:
                model_entries = None
        if model_entries is None:
            model_entries = [
                ProfileModelEntryModel(id=str(m), enabled=True, source="manual")
                for m in models
                if isinstance(m, str) and m.strip()
            ]

        has_any_key = bool(raw_api_key) or any(e.has_key for e in (endpoints or []))
        return UserProviderRecordView(
            id=row.provider_id,
            schema_version=row.schema_version,
            encrypted=False,
            deleted=False,
            updated_at=row.updated_at,
            hash=row.content_hash,
            device=row.device,
            name=row.name,
            base_url=row.base_url,
            api_format=row.api_format,  # type: ignore[arg-type]
            api_key=raw_api_key,
            has_key=has_any_key,
            model=row.model,
            models=models,
            model_mode=row.model_mode or "manual",  # type: ignore[arg-type]
            endpoints=endpoints,
            model_entries=model_entries,
            models_fetched_at=row.models_fetched_at,
        )

    async def list_providers(self, user_id: str) -> ListUserProvidersResponse:
        rows = await self._repo.list_user_providers(user_id)
        return ListUserProvidersResponse(
            providers=[self._provider_view(r) for r in rows],
            max_providers=DEFAULT_MAX_USER_PROVIDERS,
        )

    async def put_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
        req: PutUserProviderRequest,
    ) -> UserProviderRecordView:
        pid = validate_provider_id(provider_id)
        envelope = await self._repo.get_assistant_key_envelope(user_id)

        schema_version = req.schema_version or (2 if (req.endpoints is not None or req.model_entries is not None) else 1)
        name: str | None = None
        base_url: str | None = None
        api_format: str | None = None
        api_key_enc: str | None = None
        model: str | None = None
        models_json: str | None = None
        model_mode: str | None = None
        endpoints_json: str | None = None
        models_meta_json: str | None = None
        models_fetched_at: int | None = None
        key_version: int | None = None
        dek_epoch: int | None = None
        nonce: str | None = None
        ciphertext: str | None = None

        if req.encrypted:
            if envelope is None:
                raise ValidationError(
                    "account encryption is not enabled for this account",
                    code="encryption_not_enabled",
                )
            if any(
                val is not None
                for val in (
                    req.name,
                    req.base_url,
                    req.api_format,
                    req.api_key,
                    req.model,
                    req.models,
                    req.model_mode,
                    req.endpoints,
                    req.model_entries,
                    req.models_fetched_at,
                )
            ):
                raise ValidationError(
                    "encrypted providers must not include plaintext fields",
                    code="plaintext_not_allowed",
                )
            if not req.nonce or not req.ciphertext:
                raise ValidationError("encrypted providers require nonce and ciphertext")
            if req.key_version is None:
                raise ValidationError("encrypted providers require key_version")
            if req.key_version > envelope.key_version:
                raise ValidationError(
                    f"key_version {req.key_version} exceeds active envelope key_version {envelope.key_version}"
                )
            resolved_epoch = req.dek_epoch if req.dek_epoch is not None else envelope.dek_epoch
            if resolved_epoch != envelope.dek_epoch:
                raise ConflictError(
                    f"dek_epoch mismatch (got {resolved_epoch}, active {envelope.dek_epoch}); refresh key envelope",
                    code="dek_epoch_mismatch",
                )
            nonce = validate_b64_token(req.nonce, field_name="nonce", min_len=12, max_len=64)
            ciphertext = validate_b64_token(
                req.ciphertext,
                field_name="ciphertext",
                min_len=16,
                max_len=DEFAULT_MAX_PROVIDER_CIPHERTEXT_BYTES,
            )
            key_version = req.key_version
            dek_epoch = resolved_epoch
        else:
            if envelope is not None:
                raise ConflictError(
                    "account encryption is enabled; plaintext provider uploads are rejected",
                    code="encryption_required",
                )
            if any(val is not None for val in (req.key_version, req.dek_epoch, req.nonce, req.ciphertext)):
                raise ValidationError("plaintext providers must not include encryption fields")
            cleaned_name = (req.name or "").strip()
            if not cleaned_name:
                raise ValidationError("provider name is required", code="provider_invalid")
            name = cleaned_name[:120]
            secret = self._tokens_secret()
            raw_key = (req.api_key or "").strip()
            if raw_key:
                api_key_enc = encrypt_tokens_secret(secret, raw_key)

            if req.endpoints is not None:
                if len(req.endpoints) == 0:
                    raise ValidationError("at least one endpoint is required", code="provider_invalid")
                seen_formats: set[str] = set()
                stored_eps: list[dict[str, Any]] = []
                for ep in req.endpoints:
                    if ep.format in seen_formats:
                        raise ValidationError(
                            f"duplicate endpoint format: {ep.format}",
                            code="provider_invalid",
                        )
                    seen_formats.add(ep.format)
                    ep_url = ep.base_url.strip()
                    if not (ep_url.startswith("http://") or ep_url.startswith("https://")):
                        raise ValidationError(
                            "endpoint base_url must start with http:// or https://",
                            code="provider_invalid",
                        )
                    ep_key_raw = (ep.api_key or "").strip()
                    ep_key_enc = encrypt_tokens_secret(secret, ep_key_raw) if ep_key_raw else None
                    stored_eps.append(
                        {
                            "format": ep.format,
                            "base_url": ep_url[:2048],
                            "api_key_enc": ep_key_enc,
                        }
                    )
                schema_version = 2
                endpoints_json = serialize_json_compact(stored_eps)
                # Back-fill legacy v1 columns from the primary endpoint for older clients
                base_url = str(stored_eps[0]["base_url"])
                api_format = str(stored_eps[0]["format"])
            else:
                cleaned_url = (req.base_url or "").strip()
                if not (cleaned_url.startswith("http://") or cleaned_url.startswith("https://")):
                    raise ValidationError(
                        "provider base_url must start with http:// or https://",
                        code="provider_invalid",
                    )
                if req.api_format is None:
                    raise ValidationError("provider api_format is required", code="provider_invalid")
                base_url = cleaned_url[:2048]
                api_format = req.api_format

            model_mode = req.model_mode or "manual"
            models_fetched_at = req.models_fetched_at

            if req.model_entries is not None:
                schema_version = 2
                stored_entries: list[dict[str, Any]] = []
                seen_entry_ids: set[str] = set()
                enabled_ids: list[str] = []
                for entry in req.model_entries:
                    cid = entry.id.strip()[:256]
                    if not cid or cid in seen_entry_ids:
                        continue
                    seen_entry_ids.add(cid)
                    item: dict[str, Any] = {
                        "id": cid,
                        "enabled": bool(entry.enabled),
                    }
                    if entry.name and entry.name.strip():
                        item["name"] = entry.name.strip()[:120]
                    if entry.formats:
                        item["formats"] = list(dict.fromkeys(entry.formats))
                    if entry.reasoning is not None:
                        item["reasoning"] = entry.reasoning
                    if entry.source is not None:
                        item["source"] = entry.source
                    stored_entries.append(item)
                    if entry.enabled:
                        enabled_ids.append(cid)
                models_meta_json = serialize_json_compact(stored_entries)
                models_json = serialize_json_compact(enabled_ids)
                model = enabled_ids[0] if enabled_ids else None
            else:
                cleaned_model = (req.model or "").strip()
                model = cleaned_model[:256] if cleaned_model else None
                deduped_models: list[str] = []
                seen: set[str] = set()
                if model:
                    seen.add(model)
                    deduped_models.append(model)
                for item_str in req.models or []:
                    trimmed = item_str.strip()[:256]
                    if trimmed and trimmed not in seen:
                        seen.add(trimmed)
                        deduped_models.append(trimmed)
                models_json = serialize_json_compact(deduped_models)

        saved = await self._repo.upsert_user_provider(
            user_id=user_id,
            provider_id=pid,
            schema_version=schema_version,
            encrypted=req.encrypted,
            updated_at=req.updated_at,
            content_hash=req.hash.strip(),
            device=req.device.strip()[:64],
            name=name,
            base_url=base_url,
            api_format=api_format,
            api_key_enc=api_key_enc,
            model=model,
            models_json=models_json,
            model_mode=model_mode,
            endpoints_json=endpoints_json,
            models_meta_json=models_meta_json,
            models_fetched_at=models_fetched_at,
            key_version=key_version,
            dek_epoch=dek_epoch,
            nonce=nonce,
            ciphertext=ciphertext,
            max_providers=DEFAULT_MAX_USER_PROVIDERS,
        )
        if saved is None:
            raise PayloadTooLargeError(
                f"account provider limit ({DEFAULT_MAX_USER_PROVIDERS}) reached",
                code="max_providers_exceeded",
            )

        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(
                event="providers",
                payload={
                    "provider_id": pid,
                    "hash": saved.content_hash,
                    "deleted": False,
                    "updated_at": saved.updated_at,
                    "device": saved.device,
                },
            ),
        )
        return self._provider_view(saved)

    async def delete_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
        device: str = "",
        updated_at: int | None = None,
    ) -> None:
        pid = validate_provider_id(provider_id)
        ts = updated_at if updated_at is not None and updated_at >= 0 else int(time.time() * 1000)
        row = await self._repo.tombstone_user_provider(
            user_id=user_id,
            provider_id=pid,
            updated_at=ts,
            device=device.strip()[:64],
        )
        await self._redis.publish_assistant_event(
            user_id,
            AssistantStreamEvent(
                event="providers",
                payload={
                    "provider_id": pid,
                    "hash": "deleted",
                    "deleted": True,
                    "updated_at": row.updated_at,
                    "device": row.device,
                },
            ),
        )
