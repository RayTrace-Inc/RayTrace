"""Exercise the snapshot reader with Git in a disposable directory, without Docker."""
import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from core import mechanics


class SnapshotPaths(unittest.TestCase):
    def test_file_diff_matches_literal_route_only(self):
        with tempfile.TemporaryDirectory() as folder:
            def git(*args):
                return subprocess.check_output(['git', *args], cwd=folder)

            git('init', '-q')
            for value in ['before', 'after']:
                for name in ['[id].ts', 'i.ts']:
                    (Path(folder) / name).write_text(value + '\n')
                git('add', '.')
                git('-c', 'user.email=test@example.org', '-c', 'user.name=Test', 'commit', '-qm', value)

            def diff(path):
                query = dict(op='diff', commit=git('rev-parse', 'HEAD^').decode().strip(),
                             to=git('rev-parse', 'HEAD').decode().strip(), path=path)
                data = io.TextIOWrapper(io.BytesIO(json.dumps(query).encode()))
                output = io.StringIO()
                with patch.object(mechanics, 'SNAPSHOTS', str(Path(folder) / '.git')), \
                     patch.object(mechanics, 'as_node', lambda project, *args: subprocess.check_output(args, cwd=folder)), \
                     patch('sys.stdin', data), contextlib.redirect_stdout(output):
                    mechanics.snapshot_read('test')
                return json.loads(output.getvalue())['diff']

            self.assertIn('b/i.ts', diff(None))
            selected = diff('[id].ts')
            self.assertIn('b/[id].ts', selected)
            self.assertNotIn('b/i.ts', selected)
