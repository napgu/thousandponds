"""Only invoked inside Linux. Join a private guest cgroup before any untrusted code."""
import os
import sys

group, uid, terminal, *args = sys.argv[1:]
with open(group + "/cgroup.procs", "w") as handle:
    handle.write(str(os.getpid()))
os.setsid()
if terminal == "pty":
    import fcntl
    import termios
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
os.umask(0o077)
os.setgroups([])
os.setgid(int(uid))
os.setuid(int(uid))
os.execv(args[0], args)
