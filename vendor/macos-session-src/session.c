/*
 * srt-session PROGRAM [ARGUMENT ...]
 *
 * Runs PROGRAM, the sandbox-exec of a macOS wrap, in a session of its own.
 *
 * THREAT: macOS lets a process read the arguments and environment of the
 * processes of its own process group, and a process can move itself into
 * any other process group of its session with setpgid. A sandboxed command
 * left in its caller's session can therefore read every process of that
 * session: srt, whose environment holds the real value of every withheld
 * or masked credential, the program that started it, and the other jobs of
 * the terminal it runs in. setpgid refuses a group of another session, so
 * a session of its own puts all of them out of its reach.
 *
 * Three processes:
 *   - the relay, this process, stays where the caller started it, so the
 *     caller's signals, job control, and wait see it as they would see the
 *     command;
 *   - the monitor, the relay's child, leads the new session and stays
 *     outside the sandbox;
 *   - the command, the monitor's child, leads a process group of that
 *     session and execs PROGRAM. Its group has a parent in its own session,
 *     the monitor, so a terminal's stop signals reach it.
 *
 * When standard input and standard output are both a terminal, the command
 * gets a terminal of its own as its controlling terminal, and the relay
 * copies bytes between it and the caller's terminal, which it keeps in raw
 * mode while it is the terminal's foreground job. Ctrl-C, Ctrl-Z, a window
 * resize, and a prompt read from /dev/tty then reach the command as they
 * would on the caller's terminal. Otherwise, as in a pipeline, the command
 * has no controlling terminal and keeps the caller's descriptors.
 *
 * The relay passes the signals it receives to the command's process group
 * and exits as the command did. When the relay's parent exits, or the relay
 * itself is killed, the command's process group is killed, as bubblewrap's
 * --die-with-parent does on Linux.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <util.h>

/* Messages between the relay and the monitor, over a socket pair. */
enum {
  MSG_STARTED = 1, /* monitor to relay: value is the command's pid */
  MSG_STOPPED,     /* monitor to relay: value is the signal that stopped it */
  MSG_EXITED,      /* monitor to relay: value is its wait status */
  MSG_SIGNAL,      /* relay to monitor: send value to the command's group */
  MSG_CONTINUE,    /* relay to monitor: give back the terminal, continue */
  MSG_RAW,         /* relay to monitor: value is 1 while the caller's
                      terminal is in raw mode */
};

struct msg {
  int32_t type;
  int32_t value;
};

/* The signals the relay or the monitor change. The command gets the
 * dispositions the caller gave them back, so a signal the caller ignores
 * (as a shell does for a background job's SIGINT) stays ignored. */
static const int touched[] = {SIGINT,  SIGQUIT, SIGTERM,  SIGHUP,  SIGUSR1,
                              SIGUSR2, SIGTSTP, SIGCONT,  SIGWINCH, SIGCHLD,
                              SIGPIPE, SIGTTIN, SIGTTOU};
#define NTOUCHED (sizeof touched / sizeof touched[0])
static struct sigaction callers[NTOUCHED];

/* Signals the relay passes to the command's group. */
static const int passed[] = {SIGINT, SIGQUIT, SIGTERM, SIGHUP, SIGUSR1,
                             SIGUSR2};

static int sig_rd = -1, sig_wr = -1;
static int use_pty;
static struct termios cooked; /* the caller's terminal mode to restore */
static int raw;               /* the relay put the caller's terminal raw */

static void on_signal(int sig) {
  int saved = errno;
  unsigned char b = (unsigned char)sig;
  (void)!write(sig_wr, &b, 1);
  errno = saved;
}

static void fail(const char *what) {
  fprintf(stderr, "srt-session: %s: %s\n", what, strerror(errno));
  exit(125);
}

static void cloexec(int fd) {
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) fail("fcntl");
}

static void nonblock(int fd) {
  int fl = fcntl(fd, F_GETFL);
  if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) fail("fcntl");
}

static void self_pipe(void) {
  int p[2];
  if (pipe(p) < 0) fail("pipe");
  cloexec(p[0]);
  cloexec(p[1]);
  nonblock(p[0]);
  nonblock(p[1]);
  sig_rd = p[0];
  sig_wr = p[1];
}

static void catch(int sig) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_signal;
  sa.sa_flags = SA_RESTART;
  sigemptyset(&sa.sa_mask);
  sigaction(sig, &sa, NULL);
}

static void set_disposition(int sig, void (*handler)(int)) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = handler;
  sigemptyset(&sa.sa_mask);
  sigaction(sig, &sa, NULL);
}

static void restore_callers_dispositions(void) {
  for (size_t i = 0; i < NTOUCHED; i++) sigaction(touched[i], &callers[i], NULL);
}

static int send_msg(int sock, int type, int value) {
  struct msg m = {type, value};
  const char *p = (const char *)&m;
  size_t left = sizeof m;
  while (left > 0) {
    ssize_t n = write(sock, p, left);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    p += n;
    left -= (size_t)n;
  }
  return 0;
}

/* 1 for a message, 0 when the other end is gone. */
static int recv_msg(int sock, struct msg *m) {
  char *p = (char *)m;
  size_t got = 0;
  while (got < sizeof *m) {
    ssize_t n = read(sock, p + got, sizeof *m - got);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return 0;
    got += (size_t)n;
  }
  return 1;
}

/* The caller's terminal is non-blocking when a process that shares its open
 * file description made it so. A write that would block then fails with
 * EAGAIN: wait for room rather than drop what is left. */
static void write_all(int fd, const char *p, size_t len) {
  while (len > 0) {
    ssize_t n = write(fd, p, len);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) {
      struct pollfd w = {fd, POLLOUT, 0};
      if (poll(&w, 1, -1) < 0 && errno != EINTR) return;
      continue;
    }
    if (n <= 0) return;
    p += n;
    len -= (size_t)n;
  }
}

/* ---------------------------------------------------------------- monitor */

static void run_monitor(int sock, char **argv, int slave) {
  if (setsid() < 0) fail("setsid");
  if (use_pty && ioctl(slave, TIOCSCTTY, 0) < 0) fail("TIOCSCTTY");

  restore_callers_dispositions();
  /* The monitor leads the session: a hangup of the command's terminal, or
   * a terminal operation from outside its foreground group, must not stop
   * or end it before it has ended the command. */
  set_disposition(SIGHUP, SIG_IGN);
  set_disposition(SIGTTOU, SIG_IGN);
  set_disposition(SIGTTIN, SIG_IGN);
  set_disposition(SIGTSTP, SIG_IGN);
  set_disposition(SIGPIPE, SIG_IGN);
  self_pipe();
  catch(SIGCHLD);

  int go[2];
  if (pipe(go) < 0) fail("pipe");
  cloexec(go[0]);
  cloexec(go[1]);

  pid_t cmd = fork();
  if (cmd < 0) fail("fork");
  if (cmd == 0) {
    setpgid(0, 0);
    if (use_pty) {
      dup2(slave, 0);
      dup2(slave, 1);
      if (isatty(2)) dup2(slave, 2);
    }
    restore_callers_dispositions();
    /* Wait until the monitor has made this group the terminal's
     * foreground, so the command's first read does not stop it. */
    char b;
    while (read(go[0], &b, 1) < 0 && errno == EINTR) {
    }
    execvp(argv[0], argv);
    int e = errno;
    fprintf(stderr, "srt-session: %s: %s\n", argv[0], strerror(e));
    _exit(e == ENOENT ? 127 : 126);
  }
  setpgid(cmd, cmd);
  if (use_pty) tcsetpgrp(slave, cmd);
  (void)!write(go[1], "g", 1);
  close(go[0]);
  close(go[1]);
  if (send_msg(sock, MSG_STARTED, cmd) < 0) {
    kill(-cmd, SIGKILL);
    _exit(0);
  }

  pid_t foreground = cmd;
  int relays_raw = 0;
  for (;;) {
    struct pollfd p[2] = {{sig_rd, POLLIN, 0}, {sock, POLLIN, 0}};
    if (poll(p, 2, -1) < 0) {
      if (errno == EINTR) continue;
      fail("poll");
    }
    if (p[0].revents) {
      unsigned char drain[64];
      while (read(sig_rd, drain, sizeof drain) > 0) {
      }
      int st;
      pid_t w;
      while ((w = waitpid(cmd, &st, WNOHANG | WUNTRACED)) > 0) {
        if (WIFSTOPPED(st)) {
          if (use_pty) {
            pid_t fg = tcgetpgrp(slave);
            if (fg > 0) foreground = fg;
          }
          send_msg(sock, MSG_STOPPED, WSTOPSIG(st));
        } else {
          send_msg(sock, MSG_EXITED, st);
          _exit(0);
        }
      }
    }
    if (p[1].revents) {
      struct msg m;
      if (!recv_msg(sock, &m)) {
        /* The relay is gone: killed, or its parent exited. Leave the
         * caller's terminal as it found it, then end the command. */
        if (relays_raw) tcsetattr(0, TCSADRAIN, &cooked);
        kill(-cmd, SIGKILL);
        waitpid(cmd, NULL, 0);
        _exit(0);
      }
      switch (m.type) {
        case MSG_SIGNAL:
          kill(-cmd, m.value);
          break;
        case MSG_CONTINUE:
          if (use_pty) tcsetpgrp(slave, foreground);
          kill(-cmd, SIGCONT);
          break;
        case MSG_RAW:
          relays_raw = m.value;
          break;
      }
    }
  }
}

/* ------------------------------------------------------------------ relay */

static int relay_sock = -1;

static void tell_raw(int value) {
  if (relay_sock >= 0) send_msg(relay_sock, MSG_RAW, value);
}

static void leave_raw(void) {
  if (raw) {
    tcsetattr(0, TCSADRAIN, &cooked);
    raw = 0;
    tell_raw(0);
  }
}

static int foreground_job(void) { return tcgetpgrp(0) == getpgrp(); }

/* Raw while the relay is the terminal's foreground job, so every byte the
 * person types, Ctrl-C and Ctrl-Z included, reaches the command's terminal;
 * the caller's mode otherwise, so a background job leaves it alone. */
static void match_terminal(int master) {
  if (!use_pty) return;
  int fg = foreground_job();
  if (fg && !raw) {
    if (tcgetattr(0, &cooked) == 0) {
      struct termios r = cooked;
      cfmakeraw(&r);
      if (tcsetattr(0, TCSADRAIN, &r) == 0) {
        raw = 1;
        tell_raw(1);
      }
    }
  } else if (!fg && raw) {
    leave_raw();
  }
  struct winsize ws;
  if (ioctl(0, TIOCGWINSZ, &ws) == 0) ioctl(master, TIOCSWINSZ, &ws);
}

/* Whether stopping the relay's own process group stops anything: the
 * kernel discards a stop signal sent to an orphaned group, one with no
 * member whose parent is in another group of its session. */
static int group_can_stop(void) {
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()};
  struct kinfo_proc kp;
  size_t len = sizeof kp;
  if (sysctl(mib, 4, &kp, &len, NULL, 0) < 0 || len == 0) return 0;
  return kp.kp_eproc.e_jobc > 0;
}

/* The command stopped: stop the relay too, so the caller sees it stop as
 * the command did. A Ctrl-Z the relay passed on from the terminal it holds
 * raw stops the relay's whole group, the caller's job, as the terminal
 * would have; a stop sent to the relay stops only the relay, since its
 * group can hold the program that sent it. */
static void stop_with_command(int whole_job) {
  leave_raw();
  struct sigaction dfl, mine;
  memset(&dfl, 0, sizeof dfl);
  dfl.sa_handler = SIG_DFL;
  sigemptyset(&dfl.sa_mask);
  sigaction(SIGTSTP, &dfl, &mine);
  kill(whole_job ? 0 : getpid(), SIGTSTP);
  sigaction(SIGTSTP, &mine, NULL);
  /* The SIGCONT that resumes the relay arrives as an ordinary signal. */
}

static void exit_as(int st) {
  if (WIFEXITED(st)) exit(WEXITSTATUS(st));
  if (WIFSIGNALED(st)) {
    int s = WTERMSIG(st);
    struct rlimit none = {0, 0};
    setrlimit(RLIMIT_CORE, &none);
    set_disposition(s, SIG_DFL);
    sigset_t m;
    sigemptyset(&m);
    sigaddset(&m, s);
    sigprocmask(SIG_UNBLOCK, &m, NULL);
    kill(getpid(), s);
    exit(128 + s);
  }
  exit(125);
}

#define BUFSZ 65536
struct buf {
  char d[BUFSZ];
  size_t len;
};
static struct buf to_cmd, to_caller;

int main(int argc, char **argv) {
  int argi = 1;
  if (argi < argc && strcmp(argv[argi], "--") == 0) argi++;
  if (argi >= argc) {
    fprintf(stderr, "usage: srt-session [--] program [argument ...]\n");
    return 2;
  }
  char **cmd_argv = argv + argi;

  for (size_t i = 0; i < NTOUCHED; i++) sigaction(touched[i], NULL, &callers[i]);

  int master = -1, slave = -1;
  /* Only on the relay's controlling terminal: the relay passes typing on
   * while it is the terminal's foreground job, which it can tell of no
   * other terminal. Elsewhere the command keeps the caller's descriptors. */
  use_pty = isatty(0) && isatty(1) && tcgetpgrp(0) != -1 &&
            tcgetattr(0, &cooked) == 0;
  if (use_pty) {
    struct winsize ws;
    memset(&ws, 0, sizeof ws);
    ioctl(0, TIOCGWINSZ, &ws);
    if (openpty(&master, &slave, NULL, &cooked, &ws) < 0) fail("openpty");
    cloexec(master);
    cloexec(slave);
    nonblock(master);
  }

  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) < 0) fail("socketpair");
  cloexec(sv[0]);
  cloexec(sv[1]);

  /* Watch the parent for --die-with-parent. A parent of 1 is launchd,
   * which started the relay itself and does not exit. */
  int kq = -1;
  pid_t parent = getppid();
  if (parent > 1) {
    kq = kqueue();
    if (kq < 0) fail("kqueue");
    cloexec(kq);
    struct kevent ev;
    EV_SET(&ev, parent, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
      if (errno == ESRCH) {
        fprintf(stderr, "srt-session: the program that started it exited\n");
        return 125;
      }
      fail("kevent");
    }
  }

  /* Catch before forking, so a signal sent between the fork and the loop
   * is not lost; the monitor and the command set their own. */
  self_pipe();
  for (size_t i = 0; i < sizeof passed / sizeof passed[0]; i++) catch(passed[i]);
  catch(SIGTSTP);
  catch(SIGCONT);
  catch(SIGWINCH);
  catch(SIGCHLD);
  set_disposition(SIGPIPE, SIG_IGN);

  pid_t monitor = fork();
  if (monitor < 0) fail("fork");
  if (monitor == 0) {
    close(sv[0]);
    close(sig_rd);
    close(sig_wr);
    if (kq >= 0) close(kq);
    if (master >= 0) close(master);
    run_monitor(sv[1], cmd_argv, slave);
  }
  close(sv[1]);
  if (slave >= 0) close(slave);
  relay_sock = sv[0];
  atexit(leave_raw);

  pid_t cmd = 0;
  int stop_asked = 0;
  int read_caller = use_pty, master_open = use_pty, caller_out_open = use_pty;
  match_terminal(master);

  for (;;) {
    struct pollfd p[6];
    int n = 0, i_sig, i_sock, i_kq = -1, i_in = -1, i_master = -1, i_out = -1;
    p[i_sig = n++] = (struct pollfd){sig_rd, POLLIN, 0};
    p[i_sock = n++] = (struct pollfd){relay_sock, POLLIN, 0};
    if (kq >= 0) p[i_kq = n++] = (struct pollfd){kq, POLLIN, 0};
    if (use_pty) {
      if (read_caller && raw && to_cmd.len < BUFSZ)
        p[i_in = n++] = (struct pollfd){0, POLLIN, 0};
      short ev = 0;
      if (master_open && to_caller.len < BUFSZ) ev |= POLLIN;
      if (master_open && to_cmd.len > 0) ev |= POLLOUT;
      if (ev) p[i_master = n++] = (struct pollfd){master, ev, 0};
      if (to_caller.len > 0) p[i_out = n++] = (struct pollfd){1, POLLOUT, 0};
    }
    if (poll(p, (nfds_t)n, -1) < 0) {
      if (errno == EINTR) continue;
      fail("poll");
    }

    if (p[i_sig].revents) {
      unsigned char sigs[64];
      ssize_t k;
      while ((k = read(sig_rd, sigs, sizeof sigs)) > 0) {
        for (ssize_t j = 0; j < k; j++) {
          int s = sigs[j];
          if (s == SIGCHLD) {
            /* Reap the monitor; its socket's end says what happened. */
            waitpid(monitor, NULL, WNOHANG);
          } else if (s == SIGWINCH) {
            if (use_pty) {
              struct winsize ws;
              if (ioctl(0, TIOCGWINSZ, &ws) == 0) ioctl(master, TIOCSWINSZ, &ws);
            } else {
              send_msg(relay_sock, MSG_SIGNAL, SIGWINCH);
            }
          } else if (s == SIGCONT) {
            match_terminal(master);
            send_msg(relay_sock, MSG_CONTINUE, 0);
          } else if (s == SIGTSTP) {
            stop_asked = 1;
            send_msg(relay_sock, MSG_SIGNAL, SIGTSTP);
          } else {
            send_msg(relay_sock, MSG_SIGNAL, s);
          }
        }
      }
    }

    if (i_kq >= 0 && p[i_kq].revents) {
      struct kevent ev;
      struct timespec zero = {0, 0};
      if (kevent(kq, NULL, 0, &ev, 1, &zero) > 0) {
        /* The parent exited: end the command, then exit as it did. */
        close(kq);
        kq = -1;
        send_msg(relay_sock, MSG_SIGNAL, SIGKILL);
      }
    }

    if (p[i_sock].revents) {
      struct msg m;
      if (!recv_msg(relay_sock, &m)) {
        if (cmd > 0) kill(-cmd, SIGKILL);
        leave_raw();
        fprintf(stderr, "srt-session: the session's monitor ended\n");
        exit(125);
      }
      if (m.type == MSG_STARTED) {
        cmd = m.value;
      } else if (m.type == MSG_STOPPED) {
        /* Stop with the command when the stop came through the caller: a
         * SIGTSTP the relay passed on, or Ctrl-Z typed at the terminal it
         * relays. A group that cannot stop continues the command instead,
         * as the kernel would have discarded the stop. */
        int asked = stop_asked;
        stop_asked = 0;
        if (asked || (use_pty && raw)) {
          if (group_can_stop()) {
            stop_with_command(!asked);
            /* Resumed. What poll reported before the stop is stale: the
             * shell may have read the terminal meanwhile, and a read of it
             * now would block. Poll again, which handles the SIGCONT. */
            continue;
          }
          send_msg(relay_sock, MSG_CONTINUE, 0);
        }
      } else if (m.type == MSG_EXITED) {
        if (use_pty) {
          if (caller_out_open) write_all(1, to_caller.d, to_caller.len);
          char tail[BUFSZ];
          ssize_t k;
          while ((k = read(master, tail, sizeof tail)) > 0)
            if (caller_out_open) write_all(1, tail, (size_t)k);
        }
        leave_raw();
        waitpid(monitor, NULL, 0);
        exit_as(m.value);
      }
    }

    if (i_in >= 0 && p[i_in].revents) {
      ssize_t k = read(0, to_cmd.d + to_cmd.len, BUFSZ - to_cmd.len);
      if (k > 0) {
        to_cmd.len += (size_t)k;
      } else if (k == 0 || (errno != EINTR && errno != EAGAIN)) {
        read_caller = 0;
      }
    }

    if (i_master >= 0 && p[i_master].revents) {
      if (p[i_master].revents & (POLLIN | POLLHUP | POLLERR)) {
        ssize_t k = read(master, to_caller.d + to_caller.len, BUFSZ - to_caller.len);
        if (k > 0) {
          if (caller_out_open) {
            to_caller.len += (size_t)k;
          }
        } else if (k == 0 || (errno != EINTR && errno != EAGAIN)) {
          master_open = 0;
        }
      }
      if (master_open && to_cmd.len > 0 && (p[i_master].revents & POLLOUT)) {
        ssize_t k = write(master, to_cmd.d, to_cmd.len);
        if (k > 0) {
          memmove(to_cmd.d, to_cmd.d + k, to_cmd.len - (size_t)k);
          to_cmd.len -= (size_t)k;
        }
      }
    }

    if (i_out >= 0 && p[i_out].revents) {
      ssize_t k = write(1, to_caller.d, to_caller.len);
      if (k > 0) {
        memmove(to_caller.d, to_caller.d + k, to_caller.len - (size_t)k);
        to_caller.len -= (size_t)k;
      } else if (k < 0 && errno != EINTR && errno != EAGAIN) {
        caller_out_open = 0;
        to_caller.len = 0;
      }
    }
  }
}
