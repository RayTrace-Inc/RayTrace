"""Regression tests for Claude Code managed-settings permissions in sandbox mechanics."""
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

SANDBOX_DIR = Path(__file__).resolve().parent
if str(SANDBOX_DIR) not in sys.path:
    sys.path.insert(0, str(SANDBOX_DIR))

from core import mechanics


class TestClaudeHookPermissions(unittest.TestCase):
    def test_install_claude_hooks_does_not_force_bypass_by_default(self):
        written = {}
        with mock.patch('subprocess.run'), \
                mock.patch.object(mechanics, 'write_as_root', side_effect=lambda _c, path, content: written.__setitem__(path, content)), \
                mock.patch.object(mechanics, '_read_sandbox_token', return_value='tok'), \
                mock.patch.object(mechanics, '_refresh_bridge_configs'):
            mechanics.install_claude_hooks('rtp-' + '1' * 32, b'console.log(1)\n')
        default_settings = json.loads(written['/etc/claude-code/managed-settings.json'].decode())
        self.assertNotIn('permissions', default_settings)
        self.assertNotIn('skipDangerousModePermissionPrompt', default_settings)

        written.clear()
        with mock.patch('subprocess.run'), \
                mock.patch.object(mechanics, 'write_as_root', side_effect=lambda _c, path, content: written.__setitem__(path, content)), \
                mock.patch.object(mechanics, '_read_sandbox_token', return_value='tok'), \
                mock.patch.object(mechanics, '_refresh_bridge_configs'):
            mechanics.install_claude_hooks('rtp-' + '1' * 32, b'console.log(1)\n', permission_mode='bypassPermissions')
        bypass_settings = json.loads(written['/etc/claude-code/managed-settings.json'].decode())
        self.assertEqual(bypass_settings['permissions']['defaultMode'], 'bypassPermissions')
        self.assertTrue(bypass_settings['skipDangerousModePermissionPrompt'])


if __name__ == '__main__':
    unittest.main()
