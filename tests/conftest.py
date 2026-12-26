import io
import os
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import tempfile
os.environ["AICOURT_DB_PATH"] = str(Path(tempfile.mkdtemp()) / "test.db")
os.environ["AICOURT_MIN_CALL_INTERVAL"] = "0"

SAMPLE = Path(__file__).resolve().parent.parent / "sample-case"


def make_zip(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, text in files.items():
            zf.writestr(name, text)
    return buf.getvalue()


def sample_files() -> dict[str, str]:
    return {p.name: p.read_text(encoding="utf-8") for p in sorted(SAMPLE.glob("*.txt"))}
