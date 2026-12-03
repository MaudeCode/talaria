"""The image's npm installs survive a stalled registry download, and nothing else reruns."""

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
        self.assertEqual(dockerfile.count("sh scripts/lib/npm-ci.sh"), 3)


if __name__ == "__main__":
    unittest.main()
