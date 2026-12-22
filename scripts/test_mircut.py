"""Exercise command selection without building for a foreign toolchain."""
import io
import os
from contextlib import redirect_stderr
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import mircut


class LauncherTests(unittest.TestCase):
    def test_mcp(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            mircut.parse_args(["mcp"], "Linux")
        args = mircut.parse_args(["mcp", "--root", ".", "--debug", "--desktop", "--dry-run"], "Windows")
        with patch("builtins.print") as output:
            self.assertEqual(mircut.start_mcp(args, "Windows"), 0)
            line = output.call_args.args[0]
            self.assertIn("debug/veditor-app.exe", line.replace(chr(92), "/"))
            self.assertIn("--desktop", line)
        steps = list(mircut.steps(mircut.parse_args(["test", "mcp"], "Linux")))
        self.assertEqual(steps[-1], ("pnpm", "test:mcp"))

    def test_native_packages(self):
        for system, bundles in (("Windows", "msi,nsis"), ("Darwin", "app,dmg"), ("Linux", "deb,appimage")):
            with self.subTest(system=system):
                args = mircut.parse_args(["package"], system)
                self.assertEqual(list(mircut.steps(args)),
                                 [("pnpm", "tauri", "build", "--bundles", bundles)])

    def test_reject_foreign_format(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
            mircut.parse_args(["package", "--format", "deb"], "Windows")
        self.assertEqual(error.exception.code, 2)

    def test_reuse_and_debug(self):
        args = mircut.parse_args(["package", "--format", "deb", "--debug", "--reuse"], "Linux")
        self.assertEqual(list(mircut.steps(args)),
                         [("pnpm", "tauri", "bundle", "--debug", "--bundles", "deb")])

    def test_custom_target_and_windows_executable(self):
        args = mircut.parse_args(["run", "--debug"], "Windows")
        with patch("subprocess.check_output", return_value=b'{"target_directory":"custom path"}'):
            self.assertEqual(mircut.output_location(args, "Windows"),
                             Path("custom path/debug/veditor-app.exe"))

    def test_mock_is_opt_in(self):
        with patch.dict(os.environ, VITE_MOCK_TAURI="1"):
            for args in (["dev"], ["package"], ["test"], ["web"]):
                env = mircut.environment(mircut.parse_args(args, "Linux"))
                self.assertEqual(env["VITE_MOCK_TAURI"], "0")
            self.assertEqual(mircut.environment(mircut.parse_args(["dev", "--mock"], "Linux"))
                             ["VITE_MOCK_TAURI"], "1")
            self.assertEqual(os.environ["VITE_MOCK_TAURI"], "1")

    def test_fail_fast_from_app_directory(self):
        with patch("shutil.which", return_value="pnpm.cmd"), patch("subprocess.run") as run:
            run.side_effect = subprocess.CalledProcessError(7, "pnpm")
            with self.assertRaises(subprocess.CalledProcessError):
                mircut.main(["test", "all"])
            run.assert_called_once()
            self.assertEqual(run.call_args.kwargs["cwd"], mircut.APP)
            self.assertEqual(run.call_args.args[0], ["pnpm.cmd", "test"])


if __name__ == "__main__":
    unittest.main()
