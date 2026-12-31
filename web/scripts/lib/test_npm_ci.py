"""Toolchain selection and registry retries for the image's npm installs."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

WEB = Path(__file__).resolve().parents[2]
HELPER = WEB / "scripts/lib/npm-ci.sh"

# A fake npm: each call takes the next scripted outcome, "ok" or an npm error code.
FAKE_NPM = """#!/bin/sh
n=$(($(cat "$CALLS" 2>/dev/null || echo 0) + 1))
echo "$n" > "$CALLS"
echo "$*" >> "$CALLS.args"
outcome=$(sed -n "${n}p" "$OUTCOMES")
[ "$outcome" = ok ] && exit 0
echo "npm error code $outcome"
exit 1
"""


class NpmCiTests(unittest.TestCase):
    def test_amd64_install_on_arm64_uses_debian_package_and_gnu_compiler_names(self):
        # Hosted CI cross-builds in the opposite direction. Run the toolchain layer with
        # only recording tools on PATH and its compiler settings in a disposable directory.
        dockerfile = (WEB / "Dockerfile").read_text().replace("\\\n", " ")
        stage = dockerfile.split(" AS node-build\n", 1)[1].split("\nFROM ", 1)[0]
        install = next(line[4:] for line in stage.splitlines() if line.startswith("RUN ") and "apt-get" in line)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for tool, command in {"dpkg": "echo arm64", "apt-get": 'echo "$@"', "rm": ":"}.items():
                (root / tool).write_text("#!/bin/sh\n" + command + "\n")
                (root / tool).chmod(0o755)
            script = install.replace("/tmp/cross-env", "./cross-env") + '\n. ./cross-env\necho "$CC $CXX"'
            output = subprocess.check_output(["/bin/sh", "-c", script], cwd=root, text=True,
                                             env={"PATH": temporary, "TARGETARCH": "amd64"})
            self.assertIn("g++-x86-64-linux-gnu", output.split())
            self.assertIn("x86_64-linux-gnu-gcc x86_64-linux-gnu-g++", output.splitlines())

    def install(self, *outcomes):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "npm").write_text(FAKE_NPM)
            (root / "npm").chmod(0o755)
            (root / "outcomes").write_text("\n".join(outcomes) + "\n")
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}",
                   "CALLS": str(root / "calls"), "OUTCOMES": str(root / "outcomes")}
            result = subprocess.run(["sh", str(HELPER), "--workspace", "packages/server"], env=env,
                                    capture_output=True, text=True, timeout=30)
            calls = (root / "calls.args").read_text().splitlines()
            return result.returncode, calls

    def test_a_stalled_download_reruns_the_install(self):
        status, calls = self.install("EIDLETIMEOUT", "ok")
        self.assertEqual(status, 0)
        self.assertEqual(calls, ["ci --fetch-timeout=60000 --workspace packages/server"] * 2)

    def test_other_failures_and_a_persistent_stall_fail(self):
        for outcomes, expected_calls in ((["ERESOLVE", "ok"], 1), (["ETIMEDOUT"] * 4, 3)):
            with self.subTest(outcomes=outcomes):
                status, calls = self.install(*outcomes)
                self.assertNotEqual(status, 0)
                self.assertEqual(len(calls), expected_calls)

    def test_every_image_install_goes_through_the_helper(self):
        dockerfile = (WEB / "Dockerfile").read_text()
        self.assertEqual(dockerfile.count("npm ci"), 0)
        self.assertIn("sh scripts/lib/npm-ci.sh", dockerfile)


if __name__ == "__main__":
    unittest.main()
