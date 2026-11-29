"""The plugin's control script reaches the loopback service directly."""

import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

from archreader.index import ROOT
from archreader.projects import Projects
from archreader.server import Handler

DEAD_PROXY = "http://127.0.0.1:9"


class ReaderctlTest(unittest.TestCase):
    def test_status_reaches_the_reader_without_a_proxy(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        projects = Projects(Path(tmp.name) / "projects")
        for name in ("client", "server"):
            home = projects.home(name)
            home.mkdir(parents=True)
            (home / "project.json").write_text(
                json.dumps(
                    {
                        "id": name,
                        "name": name,
                        "repos": [{"id": name, "name": name, "source": f"/repos/{name}", "branch": ""}],
                    }
                )
            )

        class Local(Handler):
            site = None

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Local)
        server.projects = projects
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        # Proxies that cannot be reached: the loopback service must still be contacted directly.
        proxies = {key: DEAD_PROXY for key in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy")}
        result = subprocess.run(
            [sys.executable, str(ROOT / "plugin" / "scripts" / "readerctl.py"), "status"],
            capture_output=True,
            text=True,
            timeout=60,
            env={**os.environ, "ARCHREADER_PORT": str(server.server_port), "no_proxy": "", "NO_PROXY": "", **proxies},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            [(row["project"], row["job"]) for row in json.loads(result.stdout)],
            [("client", "idle"), ("server", "idle")],
        )

    def test_versions_declared_in_each_manifest_agree(self):
        from archreader import VERSION

        for path in (ROOT / "package.json", ROOT / "plugin" / ".claude-plugin" / "plugin.json"):
            self.assertEqual(json.loads(path.read_text())["version"], VERSION, str(path))


if __name__ == "__main__":
    unittest.main()
