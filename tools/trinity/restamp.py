#!/usr/bin/env python3
"""Sign published covers that predate the signature, in place.

    python3 tools/trinity/restamp.py assets/journal/2026-12-17-draft-9000.jpg ...

Page images (1600 px) and og cards (1200x630) each get the mark at their own
scale. A file that already carries the signature marker is skipped, so running
this twice changes nothing. Run it on a machine where you commit by hand, not
on the mini computer: publish.py refuses to commit when the tree has changes
it didn't make.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import images  # noqa: E402


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 2
    bad = 0
    for arg in argv:
        p = Path(arg)
        if p.suffix.lower() not in (".jpg", ".jpeg") or not p.is_file():
            print(f"skip (not a JPEG file): {p}")
            bad += 1
            continue
        print(("signed  " if images.stamp_file(p) else "already ") + str(p))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
