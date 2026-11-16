#!/usr/bin/env python3
"""Keep the profile's kernel lock in Chromium across exec and host failure."""

import errno
import fcntl
import os
import stat
import sys

MARKER = b"quiet-chromium-profile-lock-v1\n"


class ProfileError(Exception):
    """A fixed diagnostic reason that contains no paths or launch arguments."""


def main():
    profiles = [arg.split("=", 1)[1] for arg in sys.argv[1:] if arg.startswith("--user-data-dir=")]
    executable = os.environ.get("QUIET_CHROMIUM_EXECUTABLE")
    if len(profiles) != 1 or not profiles[0] or not executable:
        raise ProfileError("missing-configuration")
    descriptor = os.open(
        os.path.join(profiles[0], ".quiet-profile.lock"),
        os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
        0o600,
    )
    if not stat.S_ISREG(os.fstat(descriptor).st_mode):
        raise ProfileError("invalid-profile-lock")
    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    marker = os.read(descriptor, len(MARKER) + 1)
    stale = []
    for name in ("SingletonLock", "SingletonCookie", "SingletonSocket"):
        path = os.path.join(profiles[0], name)
        try:
            entry = os.lstat(path)
        except FileNotFoundError:
            continue
        if not stat.S_ISLNK(entry.st_mode):
            raise ProfileError("unexpected-singleton-entry")
        stale.append(path)
    if marker not in (b"", MARKER) or (stale and marker != MARKER):
        raise ProfileError("unrecognized-profile-owner")
    for path in stale:
        os.unlink(path)
    if not marker:
        os.write(descriptor, MARKER)
        os.fsync(descriptor)
    os.set_inheritable(descriptor, True)
    os.execv(executable, [executable, *sys.argv[1:]])


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        reason = "unexpected-error"
        if isinstance(error, ProfileError):
            reason = str(error)
        elif isinstance(error, OSError):
            reason = errno.errorcode.get(error.errno, "OS_ERROR")
        sys.stderr.write(
            f"Quiet browser profile is owned or could not be locked and launched. Reason: {reason}.\n"
        )
        sys.exit(73)
