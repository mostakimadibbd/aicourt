"""Make sample-case.zip from the sample-case/ folder, ready to upload."""
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parent
out = root / "sample-case.zip"
with zipfile.ZipFile(out, "w") as zf:
    for path in sorted((root / "sample-case").glob("*.txt")):
        zf.write(path, path.name)
print(f"Wrote {out} — upload it on the AI Court page.")
