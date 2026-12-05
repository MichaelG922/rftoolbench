#!/usr/bin/env python3
"""Builds rftoolbench-<version>.vsix without Node/npm/vsce: a .vsix is a zip holding [Content_Types].xml, extension.vsixmanifest
and the extension under extension/. Only what the extension runs is packed (package.json, README.md, LICENSE, CHANGELOG.md, src/, media/, docs/).
For the Marketplace, `npx @vscode/vsce package` / `vsce publish` (which honour .vscodeignore) do the same job.

    python3 tools/package_vsix.py            # -> dist/rftoolbench-<version>.vsix
    code --install-extension dist/rftoolbench-<version>.vsix
"""
import json
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parent.parent
INCLUDE = ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "src", "media", "docs"]
CONTENT_TYPES = {".json": "application/json", ".js": "application/javascript", ".css": "text/css", ".md": "text/markdown",
                 ".vsixmanifest": "text/xml", ".png": "image/png", ".py": "text/x-python"}


def manifest(pkg):
    kinds = ",".join(pkg.get("extensionKind", []))
    return f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{escape(pkg['name'])}" Version="{escape(pkg['version'])}" Publisher="{escape(pkg['publisher'])}" />
    <DisplayName>{escape(pkg['displayName'])}</DisplayName>
    <Description xml:space="preserve">{escape(pkg['description'])}</Description>
    <Categories>{escape(','.join(pkg.get('categories', [])))}</Categories>
    <GalleryFlags>Public</GalleryFlags>{f'''
    <Icon>extension/{escape(pkg['icon'])}</Icon>''' if pkg.get('icon') else ''}
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{escape(pkg['engines']['vscode'])}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="{escape(kinds)}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />{f'''
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/{escape(pkg['icon'])}" Addressable="true" />''' if pkg.get('icon') else ''}
  </Assets>
</PackageManifest>
"""


def main():
    pkg = json.loads((ROOT / "package.json").read_text())
    files = []
    for entry in INCLUDE:
        path = ROOT / entry
        files += [path] if path.is_file() else sorted(p for p in path.rglob("*") if p.is_file() and "__pycache__" not in p.parts)
    types = sorted({p.suffix for p in files} | {".vsixmanifest"})
    content_types = '<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' + "".join(
        f'<Default Extension="{t}" ContentType="{CONTENT_TYPES.get(t, "application/octet-stream")}" />' for t in types) + "</Types>\n"
    out = ROOT / "dist" / f"{pkg['name']}-{pkg['version']}.vsix"
    out.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("extension.vsixmanifest", manifest(pkg))
        for p in files:
            z.write(p, "extension/" + p.relative_to(ROOT).as_posix())
    print(f"{out} ({len(files)} files, {out.stat().st_size // 1024} KiB)")


if __name__ == "__main__":
    main()
