"""Generate the shared website and desktop manifest from release artifacts."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

# Directory, suffix, website slot, Tauri target
PACKAGES = [
    ("linux", "x86_64.AppImage", "portable", "linux-x86_64-appimage"),
    ("linux", "amd64.deb", "installer", "linux-x86_64-deb"),
    ("windows", "x64.msi", "installer", "windows-x86_64-msi"),
    ("windows", "x64-setup.exe", "portable", "windows-x86_64-nsis"),
    ("macos", "aarch64.dmg", "installer", None),
    ("macos", "aarch64.app.zip", "portable", None),
    ("macos", "aarch64.app.tar.gz", None, "darwin-aarch64-app"),
]


def check_tag(tag):
    if not re.fullmatch(r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", tag):
        raise ValueError("Expected vMAJOR.MINOR.PATCH")
    for path, pattern in [
        ("Cargo.toml", r'^version\s*=\s*"([^"]+)"'),
        ("app/src/version.ts", r'APP_VERSION\s*=\s*"([^"]+)"'),
        ("app/src-tauri/tauri.conf.json", r'"version":\s*"([^"]+)"'),
        ("app/package.json", r'"version":\s*"([^"]+)"'),
    ]:
        match = re.search(pattern, Path(path).read_text(encoding="utf8"), re.M)
        if not match or match[1] != tag[1:]:
            raise ValueError(f"{path} disagrees with {tag}")


def prepare(directory, tag, origin, cli="tauri"):
    files, platforms = {}, {}
    with tempfile.TemporaryDirectory() as temp:
        key = Path(temp) / "installer.key"

        def signer(*args):
            subprocess.run([cli, "signer", *args], check=True, stdout=subprocess.DEVNULL)

        signer("generate", "--ci", "-p", "", "-w", key)
        public = Path(str(key) + ".pub").read_text().strip()
        for system, suffix, slot, target in PACKAGES:
            name = f"mircut-{tag}-{system}-{suffix}"
            path = directory / f"{system}-build" / name
            if not path.stat().st_size:
                raise ValueError(f"Empty package {path}")
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            sha = digest.hexdigest()
            Path(str(path) + ".sha256").write_text(sha + "\n")
            url = f"{origin}/{tag}/{name}"
            if slot:
                fields = files.setdefault(system, {})
                fields[slot] = url
                fields["sha256" if slot == "installer" else "sha256_portable"] = sha
            if target:
                signer("sign", "-f", key, "-p", "", path)
                signature = Path(str(path) + ".sig").read_text().strip()
                if not signature or not public:
                    raise ValueError("Missing package signature")
                platforms[target] = dict(url=url, sha256=sha, signature=signature)
    return dict(files=files, platforms=platforms, updater_pubkey=public)


def build():
    tag = os.environ["GITHUB_REF_NAME"]
    check_tag(tag)
    history = []
    previous = Path("previous.json")
    if previous.exists():
        old = json.loads(previous.read_bytes())
        if tuple(map(int, old["version"].split("."))) >= tuple(map(int, tag[1:].split("."))):
            raise ValueError("Use a newer tag. Retry cleanup separately for a published release.")
        history = [row for row in old.get("history", []) if row["version"] != tag[1:]]
    entry = dict(version=tag[1:], date=datetime.date.today().isoformat(),
                 changes=json.loads(os.environ.get("CHANGES_JSON") or "[]"),
                 changes_en=json.loads(os.environ.get("CHANGES_EN_JSON") or "[]"))
    metadata = prepare(Path("artifacts"), tag, os.environ["R2_PUBLIC_URL"])
    manifest = dict(**metadata, **entry, download_url=os.environ["SITE_DOWNLOAD_URL"],
                    history=[entry] + history[:99])
    Path("latest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf8")


if __name__ == "__main__":
    build()
