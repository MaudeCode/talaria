#!/usr/bin/env python3
"""CI's sidecar shard matrix and its exactly-once join, on synthetic receipts; no Git, network or Agent."""

import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('release_checker', ROOT / 'scripts/check-release-agent.py')
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


class PullRequestShardTests(unittest.TestCase):
    """CI shards each listed release's sidecar suite (TAL-1776)."""

    def run_checker(self, *options):
        with patch('sys.argv', ['check-release-agent.py', *options]), patch('sys.stdout', new_callable=io.StringIO) as stdout:
            checker.main()
        return stdout.getvalue()

    def write_receipts(self, root, tag, changes=None, attempt=1):
        suite = sorted(f'tests/test_{name}.py::test_case' for name in 'abcdefg')
        digest = hashlib.sha256('\n'.join(suite).encode()).hexdigest()
        shards = json.loads(self.run_checker('--list-shards'))
        dealt = [suite[shard - 1::len(shards)] for shard in shards]
        for shard in shards:
            # PR CI uploads each shard's receipt directory as its own artifact; the join downloads them side by side.
            directory = root / f'agent-compatibility-{tag}-shard-{shard}-{attempt}'
            directory.mkdir(parents=True, exist_ok=True)
            (directory / f'{tag}.shard-{shard}.json').write_text(json.dumps({
                'kind': 'supported', 'releaseTag': tag, 'webRevision': 'a' * 40, 'imageVerified': False, 'result': 'success',
                'shard': {'shard': f'{shard}/{len(shards)}', 'suiteCases': len(suite), 'suiteDigest': digest, 'cases': dealt[shard - 1]},
                **(changes or {}).get(shard, {})}))

    def test_the_pr_join_requires_every_shard_to_pass_and_run_each_case_once(self):
        def verify(prepare):
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                for tag in ('v1', 'v2', 'v3'):
                    self.write_receipts(root, tag)
                prepare(root)
                return self.run_checker('--verify-pr-shards', '--receipts', str(root), '--releases', json.dumps(['v1', 'v2', 'v3']))

        self.assertIn('Agent v2: 5 shards ran every one of 7 sidecar test cases exactly once', verify(lambda root: None))
        # A rerun of a failed shard leaves the earlier attempt's failing receipt beside the passing one.
        verify(lambda root: [self.write_receipts(root, 'v1', changes={2: {'result': 'failure'}}),
                             self.write_receipts(root, 'v1', attempt=2)])

        def change_last(root, cases):
            path, = root.rglob('v2.shard-5.json')
            receipt = json.loads(path.read_text())
            receipt['shard']['cases'] = cases
            path.write_text(json.dumps(receipt))

        broken = {
            'ran 1 cases more than once': lambda root: change_last(root, ['tests/test_a.py::test_case']),
            'ran 6 of its 7': lambda root: change_last(root, []),
            'v2 shard 5/5 left no passing receipt': lambda root: [path.unlink() for path in root.rglob('v2.shard-5.json')],
            'v3 shard 3/5 left no passing receipt': lambda root: self.write_receipts(root, 'v3', changes={3: {'result': 'failure'}}),
            'v3 shard 1/5 left no passing receipt': lambda root: self.write_receipts(root, 'v3', changes={1: {'releaseTag': 'v2'}}),
        }
        for message, prepare in broken.items():
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                verify(prepare)
        with patch('sys.stderr', new_callable=io.StringIO), self.assertRaises(SystemExit):
            self.run_checker('--verify-pr-shards', '--receipts', '.', '--releases', '[]')


if __name__ == '__main__':
    unittest.main()
