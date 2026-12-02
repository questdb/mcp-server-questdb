"""Package the standalone bridge and its notices for the ChatGPT desktop app."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[2]
source = root / "chatgpt"
out = root / "out"
version = json.loads((root / "package.json").read_text())["version"]
manifest = json.loads((source / "plugin.json").read_text())
manifest["version"] = version
target = out / f"questdb-chatgpt-{version}.zip"

with TemporaryDirectory(dir=out) as staging:
    archive = Path(staging) / target.name
    with ZipFile(archive, "w", compression=ZIP_DEFLATED) as plugin:
        plugin.writestr("plugin.json", json.dumps(manifest, indent=2) + "\n")
        plugin.write(source / "mcp.json", "mcp.json")
        plugin.write(source / "PRIVACY.md", "PRIVACY.md")
        plugin.write(root / "LICENSE", "LICENSE")
        plugin.write(out / "THIRD_PARTY_NOTICES.txt", "THIRD_PARTY_NOTICES.txt")
        plugin.write(out / f"mcp-server-questdb-{version}.mjs", "server/bridge.mjs")
    archive.replace(target)
print(target)
