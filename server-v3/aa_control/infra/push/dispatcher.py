from __future__ import annotations

from loguru import logger

from aa_control.core.config import IosPushProviderChoice, PushConfig
from aa_control.infra.push.apns import ApnsSender
from aa_control.infra.push.base import LoggingPushProvider, PushDeliveryEnvelope, PushProvider
from aa_control.infra.push.jpush import JPushSender
from aa_control.infra.push.webpush import WebPushSender


class PlatformPushProvider:
    """Routes deliveries by client platform:
    - ``android`` → JPush
    - ``ios`` → configurable via ``ios_provider`` (``auto``: direct APNs if configured else JPush;
      or explicitly ``apns`` / ``jpush``)
    - ``web`` → Web Push (VAPID)

    Platforms without a configured sender (``desktop``, or mobile/web when
    credentials are absent) keep the pre-sender behaviour: the notice is logged and dropped.
    """

    def __init__(
        self,
        *,
        jpush: JPushSender | None = None,
        apns: ApnsSender | None = None,
        web_push: WebPushSender | None = None,
        ios_provider: IosPushProviderChoice = "auto",
        fallback: PushProvider | None = None,
    ) -> None:
        self._jpush = jpush
        self._apns = apns
        self._web_push = web_push
        self._ios_provider = ios_provider
        self._fallback: PushProvider = fallback or LoggingPushProvider()

    @property
    def jpush_enabled(self) -> bool:
        return self._jpush is not None

    @property
    def apns_enabled(self) -> bool:
        return self._apns is not None

    @property
    def web_push_enabled(self) -> bool:
        return self._web_push is not None

    @property
    def web_push_public_key(self) -> str | None:
        return self._web_push.public_key if self._web_push is not None else None

    @property
    def ios_route(self) -> str:
        if self._ios_provider == "apns":
            return "apns" if self._apns is not None else "disabled"
        if self._ios_provider == "jpush":
            return "jpush" if self._jpush is not None else "disabled"
        # "auto": explicit APNs credentials win for direct iOS delivery; otherwise JPush covers both Android & iOS.
        if self._apns is not None:
            return "apns"
        if self._jpush is not None:
            return "jpush"
        return "disabled"

    def status(self) -> dict[str, str]:
        return {
            "jpush": "configured" if self._jpush is not None else "disabled",
            "apns": "configured" if self._apns is not None else "disabled",
            "web_push": "configured" if self._web_push is not None else "disabled",
            "ios_route": self.ios_route,
        }

    async def send(self, envelope: PushDeliveryEnvelope) -> None:
        if envelope.platform == "ios_live_activity":
            if self._apns is not None:
                await self._apns.send(envelope)
                return
            await self._fallback.send(envelope)
            return
        if envelope.platform == "android" and self._jpush is not None:
            await self._jpush.send(envelope)
            return
        if envelope.platform == "ios":
            route = self.ios_route
            if route == "apns" and self._apns is not None:
                await self._apns.send(envelope)
                return
            if route == "jpush" and self._jpush is not None:
                await self._jpush.send(envelope)
                return
        if envelope.platform == "web" and self._web_push is not None:
            await self._web_push.send(envelope)
            return
        await self._fallback.send(envelope)

    async def close(self) -> None:
        if self._jpush is not None:
            await self._jpush.close()
        if self._apns is not None:
            await self._apns.close()
        if self._web_push is not None:
            await self._web_push.close()


def build_push_provider(config: PushConfig) -> PlatformPushProvider:
    """Create platform senders from configuration and log which ones are active."""
    jpush = JPushSender(config.jpush) if config.jpush is not None else None
    apns = ApnsSender(config.apns) if config.apns is not None else None
    web_push = WebPushSender(config.web_push) if config.web_push is not None else None
    provider = PlatformPushProvider(
        jpush=jpush,
        apns=apns,
        web_push=web_push,
        ios_provider=config.ios_provider,
    )
    if jpush is None:
        logger.info("push: JPush not configured (AA_CONTROL_JPUSH_*); Android/iOS JPush notices disabled")
    else:
        assert config.jpush is not None
        logger.info(
            "push: JPush sender enabled (apns_production={}, ios_route={})",
            config.jpush.apns_production,
            provider.ios_route,
        )
    if apns is None:
        if jpush is None:
            logger.info("push: APNs not configured (AA_CONTROL_APNS_*); iOS notices are logged only")
    else:
        assert config.apns is not None
        logger.info("push: APNs sender enabled environment={} ios_route={}", config.apns.environment, provider.ios_route)
    if web_push is None:
        logger.info("push: Web Push not configured (AA_CONTROL_WEB_PUSH_*); Web notices are logged only")
    else:
        logger.info("push: Web Push sender enabled (VAPID)")
    return provider
