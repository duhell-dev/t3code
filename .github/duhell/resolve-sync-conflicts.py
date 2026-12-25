#!/usr/bin/env python3
"""Resolve the merge conflicts that every upstream sync of the duhell fork runs into.

Called by sync-upstream.yml (and the temporary local release script) while
`git merge` of main into duhell has stopped with conflicts. Only data files
that both sides append to are resolved. They are resolved even when other
files conflict too (that leaves only the code conflicts for a manual merge);
any other conflicted file still exits 1 and the caller aborts the merge.

- apps/*/src/i18n/translations/*.json: three-way merge per key. Upstream order
  and upstream values win; keys only the fork changed keep the fork value;
  keys only the fork added are appended at the end. A key one side dropped is
  gone unless the other side changed its text: i18n:check fails on an entry
  that nothing uses.
  Afterwards a locale catalog keeps only the keys of its app's en.json (the
  source catalog, resolved first when it conflicts), because i18n:check fails
  on any extra key. Each entry keeps the exact text of the file it came from,
  so the formatter's output stays untouched.
- apps/server/src/provider/agentContextBudget.json: measured byte counts.
  Each value becomes fork + (upstream - base), i.e. both growths add up.
  Only a test reads this file; the next measurement corrects it.
- Files listed in .github/duhell/fork-removed.txt: the fork deleted them on
  purpose. When upstream changes one, the conflict is resolved by keeping it
  deleted. A listed file that the fork has again is left as a conflict.

Standard library only. It reads git index stages and writes the resolved
files; it never runs code from the repository.
"""

import fnmatch
import json
import re
import subprocess
import sys

TRANSLATIONS = "apps/*/src/i18n/translations/*.json"
BUDGET = "apps/server/src/provider/agentContextBudget.json"
REMOVED_LIST = ".github/duhell/fork-removed.txt"
MISSING = object()


def git(*args: str) -> str:
    return subprocess.run(["git", *args], capture_output=True, text=True, check=True).stdout


def stage(n: int, path: str) -> str | None:
    r = subprocess.run(["git", "show", f":{n}:{path}"], capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else None


def raw_entries(text: str) -> dict[str, str]:
    """Top-level entries of a formatted JSON object with their original text."""
    lines = text.split("\n")
    if lines[0] != "{":
        raise ValueError("not a top-level object")
    out: dict[str, list[str]] = {}
    current = None
    for line in lines[1:]:
        m = re.match(r'^  "((?:[^"\\]|\\.)*)": ', line)
        if m:
            current = json.loads(f'"{m.group(1)}"')
            out[current] = [line]
        elif line == "}":
            break
        elif current is None:
            raise ValueError("unexpected line before the first key")
        else:
            out[current].append(line)
    result = {}
    for key, parts in out.items():
        entry = "\n".join(parts)
        result[key] = entry[:-1] if entry.endswith(",") else entry
    if set(result) != set(json.loads(text)):
        raise ValueError("keys do not match the parsed JSON")
    return result


def source_keys(path: str) -> set[str] | None:
    """Keys of the app's en.json in the working tree, or None for en.json itself."""
    source = path.rsplit("/", 1)[0] + "/en.json"
    if source == path:
        return None
    with open(source, encoding="utf-8") as f:
        text = f.read()
    if re.search(r"^(<<<<<<<|>>>>>>>)", text, re.M):
        raise ValueError(f"{source} is still conflicted")
    return set(json.loads(text))


def merge_translations(base: str, ours: str, theirs: str, keep: set[str] | None = None) -> str:
    b, o, t = json.loads(base), json.loads(ours), json.loads(theirs)
    ro, rt = raw_entries(ours), raw_entries(theirs)
    parts = []
    for key in t:
        if keep is not None and key not in keep:
            continue  # gone from en.json
        fork_changed = key in o and o[key] != b.get(key, MISSING)
        upstream_changed = t[key] != b.get(key, MISSING)
        if keep is None and key not in o and not upstream_changed:
            continue  # dropped by the fork; the other catalogs follow en.json
        parts.append(ro[key] if fork_changed and not upstream_changed else rt[key])
    for key in o:
        if key not in t and key not in b and (keep is None or key in keep):
            parts.append(ro[key])  # fork-only key
    text = "{\n" + ",\n".join(parts) + "\n}\n"
    json.loads(text)
    return text


def merge_budget(base: str, ours: str, theirs: str) -> str:
    b, o, t = json.loads(base), json.loads(ours), json.loads(theirs)
    out = {}
    for key in list(t) + [k for k in o if k not in t]:
        if key in o and key in t and key in b:
            out[key] = o[key] + (t[key] - b[key])
        else:
            out[key] = max(v for v in (o.get(key), t.get(key)) if v is not None)
    return json.dumps(out, indent=2) + "\n"


def fork_removed() -> set[str]:
    try:
        with open(REMOVED_LIST, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return set()
    return {line.strip() for line in lines if line.strip() and not line.startswith("#")}


def main() -> int:
    conflicted = [p for p in git("diff", "--name-only", "--diff-filter=U").splitlines() if p]
    if not conflicted:
        print("no conflicts")
        return 0
    removed = fork_removed()
    for path in [p for p in conflicted if p in removed and stage(2, p) is None]:
        git("rm", "--quiet", "--", path)
        conflicted.remove(path)
        print(f"kept deleted {path}")
    other = [p for p in conflicted if p != BUDGET and not fnmatch.fnmatch(p, TRANSLATIONS)]
    data = [p for p in conflicted if p not in other]
    # en.json first: the locale catalogs of the same app are trimmed to its keys.
    data.sort(key=lambda p: not p.endswith("/en.json"))
    for path in data:
        base, ours, theirs = stage(1, path), stage(2, path), stage(3, path)
        if base is None or ours is None or theirs is None:
            print(f"{path}: added or deleted on one side, not resolved")
            return 1
        try:
            if path == BUDGET:
                merged = merge_budget(base, ours, theirs)
            else:
                merged = merge_translations(base, ours, theirs, source_keys(path))
        except (OSError, ValueError, json.JSONDecodeError) as error:
            print(f"{path}: {error}")
            return 1
        with open(path, "w", encoding="utf-8") as f:
            f.write(merged)
        git("add", "--", path)
        print(f"resolved {path}")
    if other:
        # The data files are resolved anyway, so a manual merge only has these left.
        print("cannot resolve automatically: " + " ".join(other))
        return 1
    left = [p for p in git("diff", "--name-only", "--diff-filter=U").splitlines() if p]
    if left:
        print("still conflicted: " + " ".join(left))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
