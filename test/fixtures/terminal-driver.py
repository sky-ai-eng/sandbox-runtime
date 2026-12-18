"""Plays a terminal for test/sandbox/macos-session.test.ts.

Usage: terminal-driver.py SCRIPT_DIR

SCRIPT_DIR holds one shell script per scenario, each running a command
through a wrap. The driver runs an interactive bash on a pseudo-terminal of
its own, types at it as a person would, and prints one line per check:
"ok <name>" or "FAIL <name>: <what it saw>".
"""

import fcntl
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

DIR = sys.argv[1]


def set_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def spawn(argv, env):
    """Start argv as the session leader of a new terminal, as a terminal
    emulator starts a shell."""
    master, slave = pty.openpty()
    set_size(master, 24, 80)
    pid = os.fork()
    if pid == 0:
        os.close(master)
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        if slave > 2:
            os.close(slave)
        os.execve(argv[0], argv, env)
    return pid, master, slave


class Terminal:
    def __init__(self, master):
        self.master = master
        self.buf = b""

    def send(self, data):
        os.write(self.master, data)

    def expect(self, pattern, timeout=15):
        deadline = time.time() + timeout
        while pattern not in self.buf:
            left = deadline - time.time()
            if left <= 0:
                raise TimeoutError(f"no {pattern!r} in {self.buf[-400:]!r}")
            ready, _, _ = select.select([self.master], [], [], left)
            if ready:
                try:
                    chunk = os.read(self.master, 4096)
                except OSError:
                    chunk = b""
                if not chunk:
                    raise EOFError(f"terminal closed; saw {self.buf[-400:]!r}")
                self.buf += chunk
        end = self.buf.index(pattern) + len(pattern)
        seen, self.buf = self.buf[:end], self.buf[end:]
        return seen

    def wait(self, pid, timeout=15):
        """Read until pid exits: a process that exits waits for its output
        to the terminal to be read."""
        deadline = time.time() + timeout
        while True:
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                return status
            if time.time() > deadline:
                raise TimeoutError(f"pid {pid} did not exit")
            ready, _, _ = select.select([self.master], [], [], 0.1)
            if ready:
                try:
                    self.buf += os.read(self.master, 4096)
                except OSError:
                    pass


def check(name, fn):
    try:
        fn()
        print(f"ok {name}", flush=True)
    except Exception as e:  # noqa: BLE001 - reported, not raised
        print(f"FAIL {name}: {e}", flush=True)


def script(name):
    return os.path.join(DIR, f"{name}.sh")


def cooked(fd):
    lflag = termios.tcgetattr(fd)[3]
    return bool(lflag & termios.ICANON) and bool(lflag & termios.ECHO)


env = dict(
    os.environ,
    PS1="PROMPT> ",
    TERM="dumb",
    BASH_SILENCE_DEPRECATION_WARNING="1",
)

shell, master, slave = spawn(["/bin/bash", "--noprofile", "--norc", "-i"], env)
term = Terminal(master)
term.expect(b"PROMPT> ")


def terminal_of_its_own():
    term.send(f"sh {script('tty')}\r".encode())
    term.expect(b"isatty True True")
    term.expect(b"size 80 24")
    term.expect(b"Password: ")
    term.send(b"hunter2\r")
    term.expect(b"secret length 7")
    term.expect(b"PROMPT> ")


def ctrl_c():
    term.send(f"sh {script('intr')}\r".encode())
    term.expect(b"ready")
    term.send(b"\x03")
    term.expect(b"got INT")
    term.expect(b"PROMPT> ")
    term.send(b"echo status=$?\r")
    term.expect(b"status=4")
    term.expect(b"PROMPT> ")


def ctrl_z_and_fg():
    term.send(f"sh {script('suspend')}\r".encode())
    term.expect(b"ready")
    term.send(b"\x1a")
    term.expect(b"Stopped")
    term.expect(b"PROMPT> ")
    term.send(b"fg\r")
    time.sleep(0.5)
    term.send(b"hello\r")
    term.expect(b"read: hello")
    term.expect(b"PROMPT> ")


def resize():
    term.send(f"sh {script('resize')}\r".encode())
    term.expect(b"ready")
    set_size(master, 40, 120)
    term.expect(b"resized 120 40")
    term.send(b"\x03")
    term.expect(b"PROMPT> ")
    set_size(master, 24, 80)


def pipeline_without_terminal():
    term.send(f"sh {script('pipe')} | cat\r".encode())
    term.expect(b"isatty True False")
    term.expect(b"PROMPT> ")


# The terminal, as standard input and output, without being the caller's
# controlling terminal: a child that left the shell's session, as Node's
# detached spawn does, keeps the terminal's descriptors.
LEAVE_SESSION = (
    "import os, sys; pid = os.fork(); "
    "(os.setsid(), os.execv('/bin/sh', ['sh', sys.argv[1]])) "
    "if pid == 0 else os.waitpid(pid, 0)"
)


def terminal_not_controlling():
    term.send(f"/usr/bin/python3 -c \"{LEAVE_SESSION}\" {script('notty')}\r".encode())
    term.expect(b"ready")
    term.send(b"typed line\r")
    term.expect(b"got: typed line")
    term.expect(b"PROMPT> ")


def raw_mode():
    term.send(f"sh {script('raw')}\r".encode())
    term.expect(b"raw ready")
    term.send(b"\x03q\x1a")
    term.expect(b"got b'\\x03q\\x1a'")
    term.expect(b"PROMPT> ")


check("terminal of its own", terminal_of_its_own)
check("Ctrl-C", ctrl_c)
check("Ctrl-Z and fg", ctrl_z_and_fg)
check("resize", resize)
check("pipeline without a terminal", pipeline_without_terminal)
check("a terminal that is not the controlling one", terminal_not_controlling)
# Only where the sandbox lets the command change its terminal's mode.
if os.path.exists(script("raw")):
    check("raw mode", raw_mode)

term.send(b"exit\r")
term.wait(shell)
os.close(master)
os.close(slave)


def run_alone(name):
    """Run a scenario as the terminal's only job, with no shell to reset the
    terminal after it, so what the wrap leaves behind is what is seen."""
    pid, m, s = spawn(["/bin/sh", script(name)], dict(os.environ, TERM="dumb"))
    return pid, Terminal(m), m, s


def mode_restored_on_exit():
    pid, t, m, s = run_alone("exit")
    t.expect(b"ready")
    if cooked(s):
        raise AssertionError("terminal was not raw while the command ran")
    t.send(b"\r")
    t.expect(b"AFTER")
    if not cooked(s):
        raise AssertionError("terminal left raw after the command exited")
    t.wait(pid)
    os.close(m)
    os.close(s)


def mode_restored_when_relay_killed():
    pid, t, m, s = run_alone("killrelay")
    line = t.expect(b"END").decode()
    fields = dict(f.split("=") for f in line.split() if "=" in f)
    monitor, cmd = int(fields["monitor"]), int(fields["cmd"])
    relay = int(
        subprocess.check_output(["/bin/ps", "-o", "ppid=", "-p", str(monitor)])
    )
    os.kill(relay, signal.SIGKILL)
    t.expect(b"AFTER")
    time.sleep(0.5)
    if not cooked(s):
        raise AssertionError("terminal left raw after the relay was killed")
    try:
        os.kill(cmd, 0)
        os.kill(cmd, signal.SIGKILL)
        raise AssertionError(f"command {cmd} outlived the relay")
    except ProcessLookupError:
        pass
    t.wait(pid)
    os.close(m)
    os.close(s)


check("terminal mode restored on exit", mode_restored_on_exit)
check("terminal mode restored when the relay is killed", mode_restored_when_relay_killed)
