"""Verify MirCut downloads before switching feeds or pruning old R2 packages."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from prepare_update import PACKAGES

BUCKET = "mircut-ci"
ORIGIN = "https://mircut.download.zeadix.com"
FEEDS = ("latest.json", "latest.json.sig")


def version(tag):
    if not re.fullmatch(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", tag):
        raise ValueError(f"Invalid stable tag: {tag!r}")
    return tuple(map(int, tag[1:].split(".")))


def packages(tag):
    version(tag)
    for system, suffix, slot, target in PACKAGES:
        yield f"mircut-{tag}-{system}-{suffix}", system, slot, target


def keys(tag):
    for name, _, _, target in packages(tag):
        yield f"{tag}/{name}"
        if target:
            yield f"{tag}/{name}.sig"


def obsolete(objects, live):
    current = version(live)
    result = []
    for tag in sorted({key.partition("/")[0] for key in objects}):
        try:
            older = version(tag) < current
        except ValueError:
            continue
        if older:
            result.extend(key for key in keys(tag) if key in objects)
    return result


def inventory():
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    endpoint = f"https://api.cloudflare.com/client/v4/accounts/{account}/r2/buckets/{BUCKET}/objects"
    params = {"per_page": 1000}
    objects, seen = {}, set()
    while True:
        query = urlencode(params)
        if query in seen:
            raise RuntimeError("Repeated R2 pagination marker")
        seen.add(query)
        req = Request(endpoint + "?" + query, headers={
            "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]})
        with urlopen(req, timeout=60) as response:
            data = json.load(response)
        if not data["success"]:
            raise RuntimeError(data.get("errors"))
        page = data["result"]
        objects.update({item["key"]: int(item["size"]) for item in page})
        info = data.get("result_info") or {}
        if info.get("is_truncated") is False:
            return objects
        if info.get("cursor"):
            params = {"per_page": 1000, "cursor": info["cursor"]}
        elif not info.get("is_truncated") and len(page) < 1000:
            return objects
        elif page:
            params = {"per_page": 1000, "start_after": page[-1]["key"]}
        else:
            raise RuntimeError("Incomplete R2 inventory")


def r2_read(key):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "object"
        subprocess.run(["wrangler", "r2", "object", "get", f"{BUCKET}/{key}",
                        "--remote", "--file", str(path)], check=True, stdout=subprocess.DEVNULL)
        return path.read_bytes()


def public(url):
    with urlopen(Request(url, headers={"Cache-Control": "no-cache"}), timeout=180) as response:
        if response.status != 200 or response.url != url:
            raise ValueError(f"Unexpected download response for {url}")
        return response.read()


def archive(tag):
    version(tag)
    release = json.loads(subprocess.check_output([
        "gh", "api", f"repos/zeadix/Mircut/releases/tags/{tag}"]))
    if release["tag_name"] != tag or release["draft"] or release["prerelease"]:
        raise ValueError(f"Missing public stable release {tag}")
    return {asset["name"]: asset["digest"] for asset in release["assets"]
            if asset["state"] == "uploaded" and asset["size"] > 0}


def verify_asset(name, payload, assets):
    digest = hashlib.sha256(payload).hexdigest()
    if not payload or assets.get(name) != "sha256:" + digest:
        raise ValueError(f"Missing or mismatched GitHub archive: {name}")
    return digest


def verify_signature(content, signature):
    src = Path("app/src-tauri/src/main.rs").read_text()
    pin = src.split("const MANIFEST_SIGNING_PUBKEY:", 1)[1].split("];", 1)[0]
    key = bytes(int(x, 16) for x in re.findall(r"0x[0-9a-f]{2}", pin))
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        # SubjectPublicKeyInfo header for an Ed25519 public key.
        (root / "public.der").write_bytes(bytes.fromhex("302a300506032b6570032100") + key)
        (root / "feed").write_bytes(content)
        (root / "sig").write_bytes(base64.b64decode(signature.strip(), validate=True))
        subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER",
                        "-inkey", "public.der", "-in", "feed", "-sigfile", "sig"],
                       cwd=root, check=True)


def verify_packages(feed, sig, tag, fetch=None):
    fetch = fetch or public
    verify_signature(feed, sig)
    manifest = json.loads(feed)
    if tag != "v" + manifest["version"] or not manifest["updater_pubkey"]:
        raise ValueError("Unexpected release manifest")
    assets = archive(tag)
    verify_asset("latest.json", feed, assets)
    verify_asset("latest.json.sig", sig, assets)
    website = []
    for name, system, slot, target in packages(tag):
        url = f"{ORIGIN}/{tag}/{name}"
        sha = verify_asset(name, fetch(url), assets)
        if slot:
            fields = manifest["files"][system]
            if fields[slot] != url or fields["sha256" if slot == "installer" else "sha256_portable"] != sha:
                raise ValueError(f"Invalid website entry: {name}")
            website.append((url, sha))
        if target:
            entry = manifest["platforms"][target]
            signature = fetch(url + ".sig")
            verify_asset(name + ".sig", signature, assets)
            if (entry["url"] != url or entry["sha256"] != sha
                    or not signature.strip() or signature.decode().strip() != entry["signature"]):
                raise ValueError(f"Invalid updater entry: {name}")
    return website


def stage(tag):
    number = version(tag)
    if Path("previous.json").exists():
        old = json.loads(Path("previous.json").read_bytes())
        if version("v" + old["version"]) >= number:
            raise ValueError("Only newer releases can be activated")
    with tempfile.TemporaryDirectory(dir=".") as tmp:
        subprocess.run(["gh", "release", "download", tag, "--repo", "zeadix/Mircut",
                        "--dir", tmp], check=True)
        source = Path(tmp)
        feed, sig = ((source / name).read_bytes() for name in FEEDS)
        verify_packages(feed, sig, tag, lambda url: (source / url.split("/")[-1]).read_bytes())
        Path("staged").mkdir()
        for key in keys(tag):
            name = key.split("/")[1]
            (source / name).replace(Path("staged") / name)
        for name in FEEDS:
            (source / name).replace(name)


def verify_site(website, attempts):
    for attempt in range(attempts):
        for lang in ("zh", "en"):
            html = public(f"https://mircut.zeadix.com/{lang}/download/").decode()
            if not all(f'href="{url}"' in html and sha in html for url, sha in website):
                break
        else:
            return
        if attempt + 1 < attempts:
            time.sleep(10)
    raise RuntimeError("Website downloads not refreshed. Rebuild Pages and retry cleanup.")


def check_live(feed, sig):
    for name, expected in zip(FEEDS, (feed, sig)):
        if r2_read(name) != expected or public(f"{ORIGIN}/{name}") != expected:
            raise ValueError(f"R2 or public feed changed: {name}")


def previous():
    # A CDN 404 alone cannot establish that this is the first release.
    objects = inventory()
    if FEEDS[0] not in objects:
        if Path("previous.json").exists():
            raise RuntimeError("Unexpected local manifest")
        return
    feed, sig = (r2_read(key) for key in FEEDS)
    verify_signature(feed, sig)
    check_live(feed, sig)
    Path("previous.json").write_bytes(feed)
    Path("previous.json.sig").write_bytes(sig)
    Path("previous.sig").write_bytes(base64.b64decode(sig.strip(), validate=True))


def prune(apply=False, attempts=1, expected_tag=None):
    feed, sig = (r2_read(name) for name in FEEDS)
    tag = "v" + json.loads(feed)["version"]
    version(tag)
    if expected_tag and expected_tag != tag:
        raise ValueError("Live version changed since publish")
    check_live(feed, sig)
    website = verify_packages(feed, sig, tag)
    verify_site(website, attempts)
    objects = inventory()
    required = set(keys(tag)).union(FEEDS)
    if not required.issubset(objects):
        raise RuntimeError("Incomplete active release")
    candidates = obsolete(objects, tag)
    archives = {}
    for key in candidates:
        old, name = key.split("/")
        if old not in archives:
            archives[old] = archive(old)
        verify_asset(name, r2_read(key), archives[old])
        print("Verified old package", key, objects[key])
    size = sum(objects[k] for k in candidates)
    if apply and candidates:
        # Do not start deleting until every candidate has a verified backup.
        check_live(feed, sig)
        for key in candidates:
            subprocess.run(["wrangler", "r2", "object", "delete", f"{BUCKET}/{key}",
                            "--remote"], check=True)
        remaining = inventory()
        if not required.issubset(remaining) or set(candidates).intersection(remaining):
            raise RuntimeError("R2 cleanup incomplete")
    summary = f"R2 {tag} · {'已删除' if apply else '预览可删除'} {len(candidates)} 个旧文件，共 {size} 字节"
    print(summary)
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as out:
            print(summary, file=out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("previous", "stage", "verify", "prune"))
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--tag")
    parser.add_argument("--wait-site", action="store_true")
    args = parser.parse_args()
    if args.command == "previous":
        previous()
    elif args.command == "stage":
        stage(args.tag)
    elif args.command == "verify":
        verify_packages(*(Path(name).read_bytes() for name in FEEDS), args.tag)
    else:
        prune(args.apply, 30 if args.wait_site else 1, args.tag)
