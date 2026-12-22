"""Privacy regression tests for the embedded header-update program.

Only the Python payload is executed; no Docker or ownership commands run.
"""
import contextlib
import io
import json
import os
import stat
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


def update(auth, headers):
    script = Path(__file__).with_name("set-ar-headers.sh").read_text(encoding="utf-8")
    payload = script.split("python3 -c '\n", 1)[1].split("\n' ", 1)[0]
    with patch.object(sys, "argv", ["header-helper", headers, str(auth)]):
        exec(compile(payload, "<header-helper>", "exec"), {})


class HeaderOutputPrivacyTests(unittest.TestCase):
    def test_failure_keeps_original_and_removes_staging_file(self):
        with tempfile.TemporaryDirectory() as directory:
            auth = Path(directory) / "plugin-auth.json"
            for note, error in [("\ud800", UnicodeEncodeError), ("valid", OSError)]:
                before = json.dumps({"agentrouter": {}, "other": {"note": note}}).encode()
                auth.write_bytes(before)
                with patch.object(os, "replace", side_effect=OSError("write failed")):
                    with self.assertRaises(error):
                        update(auth, "X-Test: offline")
                self.assertEqual(auth.read_bytes(), before)
                self.assertEqual(list(auth.parent.iterdir()), [auth])

    def run_update(self, headers):
        with tempfile.TemporaryDirectory() as directory:
            auth = Path(directory) / "plugin-auth.json"
            auth.write_text(json.dumps({"agentrouter": {
                "type": "api", "key": "synthetic-existing-key",
                "metadata": {"headers": "old-synthetic-header", "untouched": "keep"},
            }}), encoding="utf-8")
            stdout, stderr = io.StringIO(), io.StringIO()
            auth.chmod(0o600)
            before = auth.stat()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                update(auth, headers)
            after = auth.stat()
            self.assertEqual(stat.S_IMODE(after.st_mode), stat.S_IMODE(before.st_mode))
            self.assertEqual((after.st_uid, after.st_gid), (before.st_uid, before.st_gid))
            return json.loads(auth.read_text(encoding="utf-8")), stdout.getvalue(), stderr.getvalue()

    def test_setting_headers_does_not_log_sensitive_values(self):
        values = ["synthetic-token", "synthetic-cookie", "synthetic-api-secret", "synthetic-private-context"]
        headers = "\n".join([
            "Authorization: Bearer " + values[0], "Cookie: session=" + values[1],
            "X-API-Key: " + values[2], "X-Trace-Context: " + values[3],
        ])
        auth, stdout, stderr = self.run_update(headers)
        self.assertEqual(auth["agentrouter"]["metadata"]["headers"], headers)
        self.assertEqual(auth["agentrouter"]["metadata"]["untouched"], "keep")
        self.assertEqual(auth["agentrouter"]["key"], "synthetic-existing-key")
        self.assertTrue(stdout.strip())
        for value in values + ["synthetic-existing-key", "old-synthetic-header"]:
            self.assertNotIn(value, stdout + stderr)
        self.assertEqual(stderr, "")

    def test_clearing_headers_does_not_log_existing_auth(self):
        auth, stdout, stderr = self.run_update("")
        self.assertNotIn("headers", auth["agentrouter"]["metadata"])
        self.assertEqual(auth["agentrouter"]["key"], "synthetic-existing-key")
        self.assertEqual(auth["agentrouter"]["metadata"]["untouched"], "keep")
        self.assertTrue(stdout.strip())
        self.assertEqual(stderr, "")
        for value in ["old-synthetic-header", "synthetic-existing-key"]:
            self.assertNotIn(value, stdout + stderr)


if __name__ == "__main__":
    unittest.main()
