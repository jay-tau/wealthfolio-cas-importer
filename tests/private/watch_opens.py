# Counts inotify open and read events on the files named in its arguments, from when it prints
# "ready" until its standard input closes, then prints a count per file. The tests check that
# no process opened a statement or password.
import ctypes
import json
import os
import struct
import sys

IN_ACCESS = 0x1
IN_OPEN = 0x20

libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
if fd < 0:
    sys.exit(f"inotify_init1: errno {ctypes.get_errno()}")
watches = {}
for index, path in enumerate(sys.argv[1:]):
    watch = libc.inotify_add_watch(fd, os.fsencode(path), IN_OPEN | IN_ACCESS)
    if watch < 0:
        sys.exit(f"inotify_add_watch: errno {ctypes.get_errno()}")
    watches[watch] = index
print("ready", flush=True)
sys.stdin.read()
events = [0] * len(watches)
while True:
    try:
        data = os.read(fd, 65536)
    except BlockingIOError:
        break
    offset = 0
    while offset < len(data):
        watch, _, _, length = struct.unpack_from("iIII", data, offset)
        events[watches[watch]] += 1
        offset += struct.calcsize("iIII") + length
print(json.dumps(events), flush=True)
