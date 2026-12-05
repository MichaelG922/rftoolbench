#!/usr/bin/env python3
"""Builds rftoolbench-<version>.vsix without Node/npm, laid out as `vsce package` lays it out: [Content_Types].xml,
extension.vsixmanifest and the extension under extension/, with
- only what the extension runs or the Marketplace shows (package.json, readme.md, changelog.md, LICENSE.txt, src/, media/, docs/),
- every packed file given an extension (LICENSE -> LICENSE.txt), since [Content_Types].xml maps file types by extension,
- relative links in the README rewritten to the GitHub repository (the Marketplace page has no files to link to),
- the manifest's links, license, icon, changelog and tags filled in from package.json.

    python3 tools/package_vsix.py            # -> dist/rftoolbench-<version>.vsix
    code --install-extension dist/rftoolbench-<version>.vsix

`npx @vscode/vsce package` / `vsce publish` (which honour .vscodeignore) do the same job where Node and npm are installed.
"""
import json
import re
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape, quoteattr

ROOT = Path(__file__).resolve().parent.parent
DIRS = ["src", "media", "docs"]
CONTENT_TYPES = {".json": "application/json", ".js": "application/javascript", ".css": "text/css", ".md": "text/markdown",
                 ".txt": "text/plain", ".png": "image/png", ".vsixmanifest": "text/xml"}


def repo_web(pkg):
    """https://github.com/<owner>/<repo> from package.json's repository, or None."""
    repo = pkg.get("repository")
    url = repo.get("url") if isinstance(repo, dict) else repo
    if not url:
        return None
    return re.sub(r"\.git$", "", re.sub(r"^git\+", "", url))


def readme(pkg):
    """The README with relative links and images pointed at the repository's main branch."""
    text = (ROOT / "README.md").read_text()
    web = repo_web(pkg)
    if not web:
        return text

    def fix(m):
        bang, label, target = m.group(1), m.group(2), m.group(3)
        if re.match(r"^(#|[a-z][a-z0-9+.-]*:)", target, re.I):
            return m.group(0)
        kind = "raw" if bang else "blob"
        return f"{bang}[{label}]({web}/{kind}/HEAD/{target.lstrip('./')})"

    return re.sub(r"(!?)\[([^\]]*)\]\(([^)\s]+)\)", fix, text)


def manifest(pkg):
    a = lambda v: quoteattr(str(v))  # noqa: E731
    web = repo_web(pkg)
    props = [
        ("Microsoft.VisualStudio.Code.Engine", pkg["engines"]["vscode"]),
        ("Microsoft.VisualStudio.Code.ExtensionDependencies", ",".join(pkg.get("extensionDependencies", []))),
        ("Microsoft.VisualStudio.Code.ExtensionPack", ",".join(pkg.get("extensionPack", []))),
        ("Microsoft.VisualStudio.Code.ExtensionKind", ",".join(pkg.get("extensionKind", ["workspace"]))),
        ("Microsoft.VisualStudio.Code.LocalizedLanguages", ""),
        ("Microsoft.VisualStudio.Code.EnabledApiProposals", ""),
        ("Microsoft.VisualStudio.Code.ExecutesCode", "true"),
    ]
    if web:
        props += [
            ("Microsoft.VisualStudio.Services.Links.Source", pkg["repository"]["url"]),
            ("Microsoft.VisualStudio.Services.Links.Getstarted", pkg["repository"]["url"]),
            ("Microsoft.VisualStudio.Services.Links.GitHub", pkg["repository"]["url"]),
        ]
    if pkg.get("bugs", {}).get("url"):
        props.append(("Microsoft.VisualStudio.Services.Links.Support", pkg["bugs"]["url"]))
    if pkg.get("homepage"):
        props.append(("Microsoft.VisualStudio.Services.Links.Learn", pkg["homepage"]))
    props += [
        ("Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown", "true"),
        ("Microsoft.VisualStudio.Services.Content.Pricing", "Free"),
    ]
    tags = ",".join(dict.fromkeys(pkg.get("keywords", [])))
    icon = pkg.get("icon")
    props_xml = "\n".join(f"      <Property Id={a(k)} Value={a(v)} />" for k, v in props)
    assets = [
        ("Microsoft.VisualStudio.Code.Manifest", "extension/package.json"),
        ("Microsoft.VisualStudio.Services.Content.Details", "extension/readme.md"),
        ("Microsoft.VisualStudio.Services.Content.Changelog", "extension/changelog.md"),
        ("Microsoft.VisualStudio.Services.Content.License", "extension/LICENSE.txt"),
    ] + ([("Microsoft.VisualStudio.Services.Icons.Default", f"extension/{icon}")] if icon else [])
    assets_xml = "\n".join(f"    <Asset Type={a(t)} Path={a(p)} Addressable=\"true\" />" for t, p in assets)
    return f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id={a(pkg['name'])} Version={a(pkg['version'])} Publisher={a(pkg['publisher'])} />
    <DisplayName>{escape(pkg['displayName'])}</DisplayName>
    <Description xml:space="preserve">{escape(pkg['description'])}</Description>
    <Tags>{escape(tags)}</Tags>
    <Categories>{escape(','.join(pkg.get('categories', [])))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
{props_xml}
    </Properties>
    <License>extension/LICENSE.txt</License>{f'''
    <Icon>extension/{escape(icon)}</Icon>''' if icon else ''}
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
{assets_xml}
  </Assets>
</PackageManifest>
"""


def main():
    pkg = json.loads((ROOT / "package.json").read_text())
    entries = {  # path in the package -> bytes
        "extension/package.json": (ROOT / "package.json").read_bytes(),
        "extension/readme.md": readme(pkg).encode(),
        "extension/changelog.md": (ROOT / "CHANGELOG.md").read_bytes(),
        "extension/LICENSE.txt": (ROOT / "LICENSE").read_bytes(),
    }
    for d in DIRS:
        for p in sorted((ROOT / d).rglob("*")):
            if p.is_file() and "__pycache__" not in p.parts:
                entries["extension/" + p.relative_to(ROOT).as_posix()] = p.read_bytes()
    missing = sorted(n for n in entries if not Path(n).suffix)
    if missing:
        raise SystemExit(f"files without an extension cannot be typed in [Content_Types].xml: {missing}")
    exts = {Path(name).suffix.lower() for name in entries} | {".vsixmanifest"}
    content_types = ('<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                     + "".join(f'<Default Extension="{t}" ContentType="{CONTENT_TYPES.get(t, "application/octet-stream")}"/>' for t in sorted(exts))
                     + "</Types>")
    out = ROOT / "dist" / f"{pkg['name']}-{pkg['version']}.vsix"
    out.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("extension.vsixmanifest", manifest(pkg))
        z.writestr("[Content_Types].xml", content_types)
        for name, data in entries.items():
            z.writestr(name, data)
    print(f"{out} ({len(entries)} files, {out.stat().st_size // 1024} KiB)")


if __name__ == "__main__":
    main()
