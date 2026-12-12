"""Cursor's installed CLI, launched through its hidden ``acp`` subcommand."""
from .definition import CURSOR
from .dialect import CursorDialect

__all__ = ["CURSOR", "CursorDialect"]
