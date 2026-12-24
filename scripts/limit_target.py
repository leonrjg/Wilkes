#!/usr/bin/env python3
"""Hold Cargo's target directory under a size limit.

Cargo never deletes anything from `target/`, and it keeps no record of which
artifacts a build used. Access times are no substitute: this is run on volumes
that do not update them on read, which is why `cargo sweep` is not what does
this job -- it would evict in creation order and take the live dependency tree
first.

What is in there falls into two kinds, and they are limited differently.

Incremental caches are the one thing with a trustworthy last-use time: rustc
rewrites a crate's cache every time it compiles that crate, so the cache
directory's mtime says when it was last of use. They are evicted least recently
compiled first, and losing one costs a single cold compile of that crate.

Everything else in a profile directory -- dependencies, build script output,
binaries -- cannot be told apart, live from stale. It only ever goes all at
once, and losing it costs a cold build of that profile. The caches survive it:
the rebuilt dependencies are the same ones, so the caches still apply.

Left to themselves the stale dependency builds would pile up until the caches
had no room at all, and every commit would throw away the caches the last build
wrote. So the caches are owed a share of the limit. When the rest has grown into
that share, the profile holding the most of it is cleared -- and only then are
caches evicted, as far as it takes to fit.

A profile directory is only touched while holding Cargo's own build lock on it,
so a build in another session is never pulled out from under itself. A profile
that is busy is skipped, and said to be.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import time
from pathlib import Path

WINDOWS = os.name == "nt"
if WINDOWS:
    import msvcrt
else:
    import fcntl

LIMIT_GB = 20

# The part of the limit that incremental caches are owed.
CACHE_SHARE = 0.25

# Cargo locks this file exclusively for the length of a build: with flock, and
# on Windows with LockFileEx over the whole of it.
BUILD_LOCK = ".cargo-lock"
INCREMENTAL = "incremental"


def disk_usage(root: Path) -> int:
    """Bytes allocated under `root`, counting a hard-linked file once, as `du` does."""
    total = 0
    seen = set()
    stack = [root]
    while stack:
        with os.scandir(stack.pop()) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    stack.append(entry.path)
                    continue
                stat = file_stat(entry)
                if stat.st_nlink > 1:
                    inode = (stat.st_dev, stat.st_ino)
                    if inode in seen:
                        continue
                    seen.add(inode)
                total += allocated(stat)
    return total


def file_stat(entry: os.DirEntry) -> os.stat_result:
    """`entry`'s stat, with the link count and the identity a hard link is known by.

    A directory listing carries those everywhere but on Windows, which leaves
    all three zero there: every file would look like the only name for its
    contents, and what Cargo hard-links between deps/, the profile directory
    and the caches would be counted once per name. So there each file is asked
    about by name.
    """
    if WINDOWS:
        return os.stat(entry.path, follow_symlinks=False)
    return entry.stat(follow_symlinks=False)


def allocated(stat: os.stat_result) -> int:
    """Bytes the file takes on disk. Windows reports no block count, so there it is the file's length."""
    return stat.st_size if WINDOWS else stat.st_blocks * 512


def profile_dirs(target: Path) -> list[Path]:
    """Every directory Cargo builds into: `debug`, `release`, `<triple>/release`, ..."""
    # Globbed to the depths Cargo uses rather than searched for: a recursive
    # walk would descend into every build script's output on every commit.
    depths = (f"{'*/' * depth}{BUILD_LOCK}" for depth in (1, 2, 3))
    return sorted(lock.parent for pattern in depths for lock in target.glob(pattern))


def try_lock(profile: Path) -> int | None:
    """Take Cargo's build lock on `profile` without waiting; None if a build holds it."""
    fd = os.open(profile / BUILD_LOCK, os.O_RDWR)
    try:
        if WINDOWS:
            # The first byte: any part of the file collides with Cargo's lock
            # over all of it, and holds a build off in turn.
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    # What each refusal looks like: EWOULDBLOCK from flock, EACCES from Windows.
    except (PermissionError if WINDOWS else BlockingIOError):
        os.close(fd)
        return None
    return fd


def release(fd: int) -> None:
    """Give back a lock `try_lock` took."""
    if WINDOWS:
        # Closing the file would release it too, but Windows does not say when.
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    os.close(fd)


def incremental_caches(profile: Path) -> list[Path]:
    incremental = profile / INCREMENTAL
    if not incremental.is_dir():
        return []
    return [cache for cache in incremental.iterdir() if cache.is_dir()]


def clear_profile(profile: Path) -> None:
    """Empty a profile directory of all but its caches and the lock this process holds."""
    for child in profile.iterdir():
        if child.name in (BUILD_LOCK, INCREMENTAL):
            continue
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child)
        else:
            child.unlink()


def gb(size: int) -> str:
    return f"{size / 2**30:.1f} GB" if size >= 2**30 else f"{size / 2**20:.0f} MB"


def age(mtime: float) -> str:
    hours = (time.time() - mtime) / 3600
    return f"{hours / 24:.0f} d ago" if hours >= 48 else f"{hours:.0f} h ago"


def limit(target: Path, limit_bytes: int, dry_run: bool) -> bool:
    """Evict until `target` fits. Returns whether it does."""
    total = disk_usage(target)
    if total <= limit_bytes:
        if dry_run:
            print(f"{target}: {gb(total)}, within the {gb(limit_bytes)} limit")
        return True
    print(f"{target}: {gb(total)}, over the {gb(limit_bytes)} limit")
    verb = "would remove" if dry_run else "removed"

    locks = {}
    for profile in profile_dirs(target):
        fd = try_lock(profile)
        if fd is None:
            print(f"  skipped {profile.relative_to(target)}: a cargo build holds its lock")
        else:
            locks[profile] = fd

    caches = {cache: disk_usage(cache) for profile in locks for cache in incremental_caches(profile)}
    # What each profile holds besides its caches.
    rest = {
        profile: disk_usage(profile) - sum(size for cache, size in caches.items()
                                           if cache.parent.parent == profile)
        for profile in locks
    }

    # The caches' share first. What is not a cache is everything outside them,
    # busy profiles and stray files included, so that is what is measured.
    rest_limit = limit_bytes * (1 - CACHE_SHARE)
    not_caches = total - sum(caches.values())
    for profile in sorted(locks, key=rest.get, reverse=True):
        if not_caches <= rest_limit or not rest[profile]:
            break
        if not dry_run:
            clear_profile(profile)
        total -= rest[profile]
        not_caches -= rest[profile]
        print(f"  {verb} everything but the caches in {profile.relative_to(target)} "
              f"({gb(rest[profile])})")

    oldest_first = sorted(caches, key=lambda cache: cache.stat().st_mtime, reverse=True)
    while total > limit_bytes and oldest_first:
        while total > limit_bytes and oldest_first:
            cache = oldest_first.pop()
            last_compiled = cache.stat().st_mtime
            if not dry_run:
                shutil.rmtree(cache)
            total -= caches[cache]
            print(f"  {verb} incremental cache {cache.relative_to(target)} "
                  f"({gb(caches[cache])}, last compiled {age(last_compiled)})")
        if not dry_run:
            # Measured again rather than trusted, and evicted further if it
            # comes up short: a cache shares hard links with the objects rustc
            # leaves in deps/, so removing it gives back less than its own size.
            total = disk_usage(target)

    for fd in locks.values():
        release(fd)

    if total > limit_bytes:
        print(f"{target}: still {gb(total)} after evicting everything no running build holds",
              file=sys.stderr)
        return False
    print(f"{target}: {gb(total)}")
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("target", nargs="?", type=Path,
                        default=Path(__file__).resolve().parent.parent / "target")
    parser.add_argument("--limit-gb", type=float, default=LIMIT_GB)
    parser.add_argument("--dry-run", action="store_true",
                        help="report what would be evicted without deleting it")
    args = parser.parse_args()
    if not args.target.is_dir():
        return 0
    fits = limit(args.target, int(args.limit_gb * 2**30), args.dry_run)
    return 0 if fits else 1


if __name__ == "__main__":
    sys.exit(main())
