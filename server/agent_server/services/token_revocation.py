"""Token revocation state for user access tokens.

Every token carries the credential epoch it was minted in. Disabling a user,
rotating their password, or deleting them bumps the user's epoch; any token
whose epoch is smaller is rejected on its very next use. The lookup is a
primary-key read on an indexed column sharing the request's connection pool,
so revocation is checked live with no staleness window.
"""

from __future__ import annotations


class TokenRevokedError(Exception):
    """Raised by :func:`require_live_epoch` when a token predates its user.

    The transport layer translates this into HTTP 401 / WS close, keeping the
    service layer free of framework imports.
    """


class TokenRevocationService:
    """Compares a token's credential epoch against its user's current one."""

    def __init__(self, store) -> None:
        self._store = store

    async def current_epoch(self, user_id: str) -> int:
        """The user's current credential epoch; deleted users keep theirs in revoked_users."""
        try:
            return int(await self._store.user_auth_epoch(user_id))
        except KeyError:
            try:
                return int(await self._store.revoked_user_auth_epoch(user_id))
            except KeyError:
                # Unknown user with no revocation record. Route handlers turn
                # the missing user into 401/404 as they already do today.
                return 0

    def token_is_revoked(self, token_epoch: int, user_epoch: int) -> bool:
        """Tokens from a smaller epoch are dead.

        ``token_epoch == -1`` marks tokens minted before epochs existed: they
        predate every possible user epoch and are always revocable.
        """
        return token_epoch < user_epoch


async def require_live_epoch(store, user_id: str, token_epoch: int) -> None:
    """Raise :class:`TokenRevokedError` when the token predates its user's epoch."""
    service = getattr(store, "token_revocation", None)
    if service is None:
        service = TokenRevocationService(store)
        try:
            store.token_revocation = service
        except (AttributeError, TypeError):
            service = TokenRevocationService(store)
    user_epoch = await service.current_epoch(user_id)
    if service.token_is_revoked(token_epoch, user_epoch):
        raise TokenRevokedError("user access token was revoked")
