"""Editable role prompts, loaded from the prompts/ folder of .txt files."""
from __future__ import annotations

import os
from pathlib import Path

PROMPTS_DIR = Path(os.environ.get("AICOURT_PROMPTS_DIR", Path(__file__).resolve().parent.parent / "prompts"))
ROLES = ["judge", "prosecutor", "defense", "accused", "complainant", "witness", "police"]


def load_prompts() -> dict[str, str]:
    prompts = {}
    for name in ["common"] + ROLES:
        path = PROMPTS_DIR / f"{name}.txt"
        if not path.exists():
            raise RuntimeError(f"Missing prompt file: {path}")
        prompts[name] = path.read_text(encoding="utf-8").strip()
    return prompts
