#!/usr/bin/env python3
"""Runs resolve-sync-conflicts.py on real merge conflicts in a throwaway repository."""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

RESOLVER = pathlib.Path(__file__).resolve().with_name("resolve-sync-conflicts.py")
CATALOGS = "apps/web/src/i18n/translations"


class ResolveSyncConflicts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.git("init", "-q", "-b", "base")

    def git(self, *args, check=True):
        identity = {f"GIT_{who}_{what}": "test" for who in ("AUTHOR", "COMMITTER") for what in ("NAME", "EMAIL")}
        env = {**os.environ, **identity, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        return subprocess.run(["git", *args], cwd=self.root, env=env, check=check, capture_output=True, text=True)

    def commit(self, branch, files):
        self.git("checkout", "-q", "-B", branch, *([] if branch == "base" else ["base"]))
        for name, entries in files.items():
            path = self.root / CATALOGS / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", branch)

    def merge(self, base, fork, upstream):
        for branch, files in (("base", base), ("upstream", upstream), ("fork", fork)):
            self.commit(branch, files)
        self.assertNotEqual(self.git("merge", "upstream", check=False).returncode, 0)
        subprocess.run([sys.executable, "-I", str(RESOLVER)], cwd=self.root, check=True, capture_output=True)
        return {
            name: json.loads((self.root / CATALOGS / name).read_text(encoding="utf-8")) for name in base
        }

    def test_each_side_keeps_what_it_added_changed_and_removed(self):
        base = {"changed-by-fork": "a", "gone-in-fork": "b", "gone-upstream": "c", "last": "d"}
        fork = {"changed-by-fork": "A", "gone-upstream": "c", "last": "d", "new-in-fork": "f"}
        upstream = {"changed-by-fork": "a", "gone-in-fork": "b", "last": "d", "new-upstream": "u"}
        both = lambda entries: {"en.json": entries, "de.json": entries}
        merged = self.merge(both(base), both(fork), both(upstream))
        expected = {"changed-by-fork": "A", "last": "d", "new-in-fork": "f", "new-upstream": "u"}
        self.assertEqual(merged, both(expected))

    def test_a_removed_text_upstream_changed_stays(self):
        merged = self.merge(
            {"en.json": {"text": "a", "last": "d"}, "de.json": {"text": "x", "last": "d"}},
            {"en.json": {"last": "d"}, "de.json": {"last": "d"}},
            {"en.json": {"text": "b", "last": "d"}, "de.json": {"text": "x", "new": "n", "last": "D"}},
        )
        self.assertEqual(merged["en.json"], {"text": "b", "last": "d"})
        self.assertEqual(merged["de.json"], {"text": "x", "last": "D"})


if __name__ == "__main__":
    unittest.main()
