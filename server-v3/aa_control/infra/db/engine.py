from __future__ import annotations

import asyncio

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine


def normalize_async_database_url(url: str) -> str:
    if url.startswith("postgresql://"):
        return url.replace("postgresql://", "postgresql+asyncpg://", 1)
    if url.startswith("postgres://"):
        return url.replace("postgres://", "postgresql+asyncpg://", 1)
    return url


def create_engine(
    database_url: str,
    *,
    pool_size: int = 20,
    max_overflow: int = 30,
    pool_timeout: float = 15.0,
    pool_recycle: int = 1800,
) -> AsyncEngine:
    normalized = normalize_async_database_url(database_url)
    kwargs: dict = {"pool_pre_ping": True}
    if normalized.startswith("sqlite+"):
        kwargs.pop("pool_pre_ping", None)
    else:
        kwargs.update(
            {
                "pool_size": max(2, pool_size),
                "max_overflow": max(0, max_overflow),
                "pool_timeout": max(1.0, pool_timeout),
                "pool_recycle": max(60, pool_recycle),
                "connect_args": {"timeout": 5.0, "command_timeout": 30.0},
            }
        )
    return create_async_engine(normalized, **kwargs)


async def check_database_health(engine: AsyncEngine, *, timeout: float = 2.0) -> bool:
    async def _probe() -> None:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))

    try:
        await asyncio.wait_for(_probe(), timeout=timeout)
        return True
    except Exception:  # noqa: BLE001
        return False
