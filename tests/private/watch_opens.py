# Counts inotify open and read events on the files named in its arguments, from when it prints
# "ready" until its standard input closes, then prints the count. tests/private/ uses it to check that
# no process opened a statement or password.
import ctypes
import os
import struct
import sys

IN_ACCESS = 0x1
IN_OPEN = 0x20

libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
if fd < 0:
    sys.exit(f"inotify_init1: errno {ctypes.get_errno()}")
for path in sys.argv[1:]:
    if libc.inotify_add_watch(fd, os.fsencode(path), IN_OPEN | IN_ACCESS) < 0:
        sys.exit(f"inotify_add_watch: errno {ctypes.get_errno()}")
print("ready", flush=True)
sys.stdin.read()
events = 0
while True:
    try:
        data = os.read(fd, 65536)
    except BlockingIOError:
        break
    offset = 0
    while offset < len(data):
        _, _, _, length = struct.unpack_from("iIII", data, offset)
        events += 1
        offset += struct.calcsize("iIII") + length
print(events, flush=True)
