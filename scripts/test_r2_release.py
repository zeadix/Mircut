"""Offline release rehearsals. No Cloudflare or GitHub credentials required."""
import base64
import subprocess
import tempfile
from pathlib import Path
import hashlib
import io
import json
import os
import unittest
from unittest.mock import patch

import r2_release as r2


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.old, self.live = "v0.9.9", "v0.10.0"
        self.objects = {key: key.encode() for key in r2.keys(self.old)}
        self.keep = {"latest.json", "latest.json.sig", "packs.json", "v0.9.9/user.txt",
                     "v0.9.9/mircut-v0.10.0-linux-amd64.deb",
                     "v0.9.9/mircut-v0.9.9-linux-amd64.deb.bak",
                     "v0.10.1/mircut-v0.10.1-linux-amd64.deb",
                     "v0.9.9-beta/mircut-v0.9.9-beta-linux-amd64.deb"}
        self.objects.update({key: b"untouched" for key in self.keep})
        self.keep.update(r2.keys(self.live))
        self.objects.update({key: key.encode() for key in r2.keys(self.live)})
        self.pages = {}
        feed = dict(version=self.live[1:], updater_pubkey="public", files={}, platforms={})
        links = []
        for name, system, slot, target in r2.packages(self.live):
            key = f"{self.live}/{name}"
            url = f"{r2.ORIGIN}/{key}"
            sha = hashlib.sha256(self.objects[key]).hexdigest()
            if slot:
                fields = feed["files"].setdefault(system, {})
                fields[slot] = url
                fields["sha256" if slot == "installer" else "sha256_portable"] = sha
                links.append(f'<a href="{url}"></a><code>{sha}</code>')
            if target:
                feed["platforms"][target] = dict(url=url, sha256=sha, signature=key + ".sig")
        for lang in ("zh", "en"):
            self.pages[f"https://mircut.zeadix.com/{lang}/download/"] = "".join(links).encode()
        self.objects["latest.json"] = json.dumps(feed).encode()
        self.archives = {tag: {k.split("/")[-1]: "sha256:" + hashlib.sha256(v).hexdigest()
                              for k, v in self.objects.items() if k.startswith(tag + "/") or k in r2.FEEDS}
                         for tag in (self.live, self.old)}

    def public(self, url):
        if url in self.pages:
            return self.pages[url]
        return self.objects[url.removeprefix(r2.ORIGIN + "/")]

    def delete(self, command, check):
        self.assertTrue(check)
        self.assertEqual(command[:4], ["wrangler", "r2", "object", "delete"])
        self.assertEqual(command[-1], "--remote")
        self.assertTrue(command[4].startswith("mircut-ci/"))
        del self.objects[command[4].split("/", 1)[1]]

    def run_prune(self, apply=True, **kwargs):
        with patch.object(r2, "r2_read", side_effect=self.objects.__getitem__), \
             patch.object(r2, "public", side_effect=self.public), \
             patch.object(r2, "archive", side_effect=self.archives.__getitem__), \
             patch.object(r2, "inventory", side_effect=lambda: {k: len(v) for k,v in self.objects.items()}), \
             patch.object(r2, "verify_signature"), patch("builtins.print"), \
             patch.object(r2.subprocess, "run", side_effect=self.delete):
            r2.prune(apply, **kwargs)

    def test_preview_apply_and_repeat(self):
        before = self.objects.copy()
        self.run_prune(False)
        self.assertEqual(before, self.objects)
        self.run_prune()
        self.run_prune()
        self.assertEqual(self.objects, {k: before[k] for k in self.keep})

    def test_old_archive_incomplete_prevents_every_deletion(self):
        self.archives[self.old].pop(list(r2.keys(self.old))[-1].split("/")[1])
        before = self.objects.copy()
        with self.assertRaises(ValueError):
            self.run_prune()
        self.assertEqual(before, self.objects)

    def test_corrupt_new_download(self):
        self.objects[next(r2.keys(self.live))] = b"broken"
        before = self.objects.copy()
        with self.assertRaises(ValueError):
            self.run_prune()
        self.assertEqual(before, self.objects)

    def test_stale_english_site(self):
        self.pages["https://mircut.zeadix.com/en/download/"] = b"stale"
        before = self.objects.copy()
        with self.assertRaises(RuntimeError):
            self.run_prune()
        self.assertEqual(before, self.objects)

    def test_changed_live_version_blocks_cleanup(self):
        before = self.objects.copy()
        with self.assertRaises(ValueError):
            self.run_prune(expected_tag="v0.8.0")
        self.assertEqual(before, self.objects)

    def test_feed_changes_during_verification(self):
        before = self.objects.copy()
        with patch.object(r2, "check_live", side_effect=[None, ValueError("changed")]):
            with self.assertRaises(ValueError):
                self.run_prune()
        self.assertEqual(before, self.objects)

    def test_inventory_paginates(self):
        pages = [io.BytesIO(json.dumps(dict(success=True, result=[dict(key=k, size=1)],
                                           result_info=meta)).encode())
                 for k, meta in [("first", {"cursor": "next"}), ("last", {"is_truncated": False})]]
        with patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID="test", CLOUDFLARE_API_TOKEN="mock"), \
             patch.object(r2, "urlopen", side_effect=pages) as fetch:
            self.assertEqual(r2.inventory(), {"first": 1, "last": 1})
            self.assertIn("cursor=next", fetch.call_args.args[0].full_url)

    def test_missing_current_signature_fails_before_upload(self):
        with patch.object(r2, "inventory", return_value={"latest.json": 1}), \
             patch.object(r2, "r2_read", side_effect=[b"{}", RuntimeError("missing")]):
            with self.assertRaisesRegex(RuntimeError, "missing"):
                r2.previous()

    def test_real_signature_and_tamper_rejection(self):
        with tempfile.TemporaryDirectory() as tmp:
            key = Path(tmp, "private.pem")
            data = Path(tmp, "feed")
            data.write_bytes(self.objects["latest.json"])
            subprocess.run(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", key], check=True)
            public = subprocess.check_output(["openssl", "pkey", "-in", key, "-pubout",
                                              "-outform", "DER"])[-32:]
            signature = base64.b64encode(subprocess.check_output(
                ["openssl", "pkeyutl", "-sign", "-inkey", key, "-rawin", "-in", data]))
            src = "const MANIFEST_SIGNING_PUBKEY: [u8; 32] = [" + ",".join(
                f"0x{byte:02x}" for byte in public) + "];"
            with patch.object(Path, "read_text", return_value=src):
                r2.verify_signature(data.read_bytes(), signature)
                with self.assertRaises(subprocess.CalledProcessError):
                    r2.verify_signature(data.read_bytes() + b" ", signature)
