/*
 * process-tools.c - ps, pgrep, pkill, and killall for a command in a macOS
 * sandbox.
 *
 * macOS's own copies do not run there: ps and top are setuid root, which
 * Seatbelt refuses to execute; pgrep and pkill read the process list from
 * sysmond, which the profile does not allow; and killall reads a sysctl the
 * profile does not allow. Allowing either would list every process on the
 * machine.
 *
 * This program reads the process table through the kern.proc.all sysctl,
 * which the profile allows, and keeps the processes kill(pid, 0) succeeds
 * on. The profile allows a signal only to a process in the same sandbox, so
 * the tools list and signal the processes of the sandboxed command and no
 * other. Outside a sandbox the same test keeps every process of the user.
 * The filter is what these tools show, not a protection: the command can
 * read kern.proc.all itself, and the profile is what refuses its signals.
 *
 * One binary is installed under four names, and the name it is run under
 * picks the tool. Each supports the options agents and scripts commonly use,
 * and refuses any other with a message that names it.
 */

#include <ctype.h>
#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach_time.h>
#include <pwd.h>
#include <grp.h>
#include <regex.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static const char *progname = "ps";

/* ---------------------------------------------------------------- */
/* Utilities                                                        */
/* ---------------------------------------------------------------- */

static void die(int status, const char *fmt, ...) {
    va_list ap;
    fprintf(stderr, "%s: ", progname);
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    exit(status);
}

static void *xmalloc(size_t n) {
    void *p = malloc(n ? n : 1);
    if (!p) die(3, "out of memory");
    return p;
}

static void *xrealloc(void *p, size_t n) {
    p = realloc(p, n ? n : 1);
    if (!p) die(3, "out of memory");
    return p;
}

static char *xstrdup(const char *s) {
    char *d = strdup(s);
    if (!d) die(3, "out of memory");
    return d;
}

/* A growable string. */
struct buf {
    char *s;
    size_t len, cap;
};

static void buf_add(struct buf *b, const char *s, size_t n) {
    if (b->len + n + 1 > b->cap) {
        b->cap = (b->len + n + 1) * 2;
        b->s = xrealloc(b->s, b->cap);
    }
    memcpy(b->s + b->len, s, n);
    b->len += n;
    b->s[b->len] = '\0';
}

static void buf_str(struct buf *b, const char *s) { buf_add(b, s, strlen(s)); }

/* ---------------------------------------------------------------- */
/* The process table                                                */
/* ---------------------------------------------------------------- */

struct proc {
    pid_t pid, ppid, pgid, tpgid, sid;
    uid_t uid, ruid;
    gid_t rgid;
    dev_t tdev;
    int stat;
    int nice;
    int jobc;
    struct timeval start;
    char comm[MAXCOMLEN + 1];

    /* Loaded on first use. */
    int task_loaded, have_task;
    uint64_t cpu_ns, rss, vsz;
    int32_t pri, running;
    int args_loaded;
    char *args;  /* argv joined with spaces, or NULL */
    char *argv0; /* argv[0], or NULL */
};

static struct proc *procs;
static size_t nprocs;
static struct timeval now;

static int signalable(pid_t pid) {
    /* pid 0 would name this process's group, not a process. */
    if (pid <= 0) return 0;
    return kill(pid, 0) == 0;
}

static void load_procs(void) {
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0};
    struct kinfo_proc *kp = NULL;
    size_t size = 0;
    for (int attempt = 0; attempt < 8; attempt++) {
        if (sysctl(mib, 3, NULL, &size, NULL, 0) < 0)
            die(3, "cannot read the process table: %s", strerror(errno));
        size += size / 8 + 16 * sizeof(struct kinfo_proc);
        kp = xrealloc(kp, size);
        if (sysctl(mib, 3, kp, &size, NULL, 0) == 0) break;
        if (errno != ENOMEM)
            die(3, "cannot read the process table: %s", strerror(errno));
        size = 0;
    }
    size_t n = size / sizeof(struct kinfo_proc);
    procs = xmalloc(n * sizeof(struct proc));
    nprocs = 0;
    for (size_t i = 0; i < n; i++) {
        struct kinfo_proc *k = &kp[i];
        pid_t pid = k->kp_proc.p_pid;
        if (!signalable(pid)) continue;
        struct proc *p = &procs[nprocs++];
        memset(p, 0, sizeof *p);
        p->pid = pid;
        p->ppid = k->kp_eproc.e_ppid;
        p->pgid = k->kp_eproc.e_pgid;
        p->tpgid = k->kp_eproc.e_tpgid;
        p->uid = k->kp_eproc.e_ucred.cr_uid;
        p->ruid = k->kp_eproc.e_pcred.p_ruid;
        p->rgid = k->kp_eproc.e_pcred.p_rgid;
        p->tdev = k->kp_eproc.e_tdev;
        p->jobc = k->kp_eproc.e_jobc;
        p->stat = k->kp_proc.p_stat;
        p->nice = k->kp_proc.p_nice;
        p->start = k->kp_proc.p_starttime;
        p->sid = getsid(pid);
        memcpy(p->comm, k->kp_proc.p_comm, MAXCOMLEN);
        p->comm[MAXCOMLEN] = '\0';
    }
    free(kp);
}

static struct proc *find_proc(pid_t pid) {
    for (size_t i = 0; i < nprocs; i++)
        if (procs[i].pid == pid) return &procs[i];
    return NULL;
}

static void load_task(struct proc *p) {
    if (p->task_loaded) return;
    p->task_loaded = 1;
    struct proc_taskinfo ti;
    if (proc_pidinfo(p->pid, PROC_PIDTASKINFO, 0, &ti, sizeof ti) != (int)sizeof ti)
        return;
    static mach_timebase_info_data_t tb;
    if (tb.denom == 0) mach_timebase_info(&tb);
    uint64_t t = ti.pti_total_user + ti.pti_total_system;
    p->cpu_ns = tb.denom ? t * tb.numer / tb.denom : t;
    p->rss = ti.pti_resident_size;
    p->vsz = ti.pti_virtual_size;
    p->running = ti.pti_numrunning;
    p->have_task = 1;
    /* macOS ps prints a thread's base priority, which nice does not move;
     * the task's own priority does move with it. */
    uint64_t threads[256];
    int n = proc_pidinfo(p->pid, PROC_PIDLISTTHREADS, 0, threads, sizeof threads);
    p->pri = ti.pti_priority;
    for (int i = 0; n > 0 && i < n / (int)sizeof threads[0]; i++) {
        struct proc_threadinfo th;
        if (proc_pidinfo(p->pid, PROC_PIDTHREADINFO, threads[i], &th, sizeof th) != (int)sizeof th)
            continue;
        if (i == 0 || th.pth_priority > p->pri) p->pri = th.pth_priority;
    }
}

static void load_args(struct proc *p) {
    if (p->args_loaded) return;
    p->args_loaded = 1;
    static int argmax;
    if (argmax == 0) {
        size_t sz = sizeof argmax;
        int mib[2] = {CTL_KERN, KERN_ARGMAX};
        if (sysctl(mib, 2, &argmax, &sz, NULL, 0) < 0 || argmax <= 0) argmax = 1 << 20;
    }
    char *raw = xmalloc((size_t)argmax);
    size_t size = (size_t)argmax;
    int mib[3] = {CTL_KERN, KERN_PROCARGS2, p->pid};
    if (sysctl(mib, 3, raw, &size, NULL, 0) < 0 || size < sizeof(int)) {
        free(raw);
        return;
    }
    int argc;
    memcpy(&argc, raw, sizeof argc);
    char *cp = raw + sizeof argc, *end = raw + size;
    /* The executable's path, then padding. */
    while (cp < end && *cp) cp++;
    while (cp < end && !*cp) cp++;
    struct buf b = {0};
    for (int i = 0; i < argc && cp < end; i++) {
        char *arg = cp;
        while (cp < end && *cp) cp++;
        if (i == 0) p->argv0 = xstrdup(arg);
        if (i > 0) buf_add(&b, " ", 1);
        buf_add(&b, arg, (size_t)(cp - arg));
        cp++;
    }
    free(raw);
    p->args = b.s;
}

/* The command line, or the accounting name in parentheses when the
 * arguments cannot be read, as BSD ps prints a zombie. */
static const char *command_of(struct proc *p) {
    load_args(p);
    if (p->args && *p->args) return p->args;
    static char tmp[MAXCOMLEN + 3];
    snprintf(tmp, sizeof tmp, "(%s)", p->comm);
    return tmp;
}

static const char *user_name(uid_t uid) {
    static struct {
        uid_t uid;
        char *name;
    } cache[16];
    static int ncache;
    for (int i = 0; i < ncache; i++)
        if (cache[i].uid == uid) return cache[i].name;
    struct passwd *pw = getpwuid(uid);
    char numeric[16];
    snprintf(numeric, sizeof numeric, "%u", (unsigned)uid);
    char *name = xstrdup(pw ? pw->pw_name : numeric);
    if (ncache < 16) {
        cache[ncache].uid = uid;
        cache[ncache].name = name;
        ncache++;
    }
    return name;
}

static int parse_uid(const char *s, uid_t *out) {
    struct passwd *pw = getpwnam(s);
    if (pw) {
        *out = pw->pw_uid;
        return 1;
    }
    char *e;
    long v = strtol(s, &e, 10);
    if (*s && !*e && v >= 0) {
        *out = (uid_t)v;
        return 1;
    }
    return 0;
}

static int parse_gid(const char *s, gid_t *out) {
    struct group *gr = getgrnam(s);
    if (gr) {
        *out = gr->gr_gid;
        return 1;
    }
    char *e;
    long v = strtol(s, &e, 10);
    if (*s && !*e && v >= 0) {
        *out = (gid_t)v;
        return 1;
    }
    return 0;
}

static int parse_pid(const char *s, pid_t *out) {
    char *e;
    long v = strtol(s, &e, 10);
    if (!*s || *e || v < 0 || v > INT_MAX) return 0;
    *out = (pid_t)v;
    return 1;
}

/* "ttys001" for a terminal, NULL for none. */
static const char *tty_name(dev_t dev) {
    if (dev == NODEV || dev == 0) return NULL;
    return devname(dev, S_IFCHR);
}

/* A terminal named as ps -t and pgrep -t accept it: "ttys001", "s001", or
 * "/dev/ttys001". */
static int parse_tty(const char *s, dev_t *out) {
    char path[PATH_MAX];
    struct stat st;
    if (strcmp(s, "-") == 0 || strcmp(s, "??") == 0) {
        *out = NODEV;
        return 1;
    }
    if (s[0] == '/')
        snprintf(path, sizeof path, "%s", s);
    else if (strncmp(s, "tty", 3) == 0 || strcmp(s, "console") == 0)
        snprintf(path, sizeof path, "/dev/%s", s);
    else
        snprintf(path, sizeof path, "/dev/tty%s", s);
    if (stat(path, &st) < 0 || !S_ISCHR(st.st_mode)) return 0;
    *out = st.st_rdev;
    return 1;
}

/* Whole seconds, as macOS ps counts them. */
static long elapsed_seconds(struct proc *p) {
    long s = (long)(now.tv_sec - p->start.tv_sec);
    return s > 0 ? s : 0;
}

/* CPU time over the process's lifetime, counted from at least a second so
 * that a process a few milliseconds old does not read as several CPUs. */
static double pct_cpu(struct proc *p) {
    load_task(p);
    if (!p->have_task) return 0;
    double e = (double)(now.tv_sec - p->start.tv_sec) +
               (double)(now.tv_usec - p->start.tv_usec) / 1e6;
    if (e < 1) e = 1;
    return (double)p->cpu_ns / 1e9 / e * 100;
}

static double pct_mem(struct proc *p) {
    static uint64_t memsize;
    if (memsize == 0) {
        size_t sz = sizeof memsize;
        if (sysctlbyname("hw.memsize", &memsize, &sz, NULL, 0) < 0) memsize = 1;
    }
    load_task(p);
    return p->have_task ? (double)p->rss / (double)memsize * 100 : 0;
}

static int proc_has_tty(struct proc *p) { return tty_name(p->tdev) != NULL; }

/* ---------------------------------------------------------------- */
/* Signals                                                          */
/* ---------------------------------------------------------------- */

static const char *const signames[] = {
    NULL,   "HUP",  "INT",    "QUIT", "ILL",   "TRAP", "ABRT", "EMT",  "FPE",  "KILL", "BUS",
    "SEGV", "SYS",  "PIPE",   "ALRM", "TERM",  "URG",  "STOP", "TSTP", "CONT", "CHLD", "TTIN",
    "TTOU", "IO",   "XCPU",   "XFSZ", "VTALRM", "PROF", "WINCH", "INFO", "USR1", "USR2",
};
#define NSIGNAMES ((int)(sizeof signames / sizeof signames[0]))

/* A signal named by number or by name, with or without "SIG", in any case. */
static int parse_signal(const char *s) {
    char *e;
    long v = strtol(s, &e, 10);
    if (*s && !*e) return (v >= 0 && v < NSIGNAMES) ? (int)v : -1;
    if (strncasecmp(s, "SIG", 3) == 0) s += 3;
    for (int i = 1; i < NSIGNAMES; i++)
        if (strcasecmp(s, signames[i]) == 0) return i;
    return -1;
}

static const char *signal_name(int sig) {
    static char tmp[16];
    if (sig > 0 && sig < NSIGNAMES) return signames[sig];
    snprintf(tmp, sizeof tmp, "%d", sig);
    return tmp;
}

/* ---------------------------------------------------------------- */
/* ps                                                               */
/* ---------------------------------------------------------------- */

enum kw {
    K_PID, K_PPID, K_PGID, K_SESS, K_JOBC, K_UID, K_RUID, K_USER, K_RUSER, K_COMM, K_UCOMM,
    K_COMMAND, K_ARGS, K_STAT, K_ETIME, K_TIME, K_PCPU, K_PMEM, K_RSS, K_VSZ, K_TTY, K_TT,
    K_START, K_LSTART, K_NICE, K_PRI, K_TPGID,
    /* Columns of the -f format that have no keyword of their own here. */
    K_C, K_STIME,
};

struct keyword {
    const char *name;
    enum kw id;
    const char *header;
    int right; /* right-aligned */
    int minwidth;
};

static const struct keyword keywords[] = {
    {"%cpu", K_PCPU, "%CPU", 1, 5},       {"%mem", K_PMEM, "%MEM", 1, 4},
    {"args", K_ARGS, "ARGS", 0, 0},       {"comm", K_COMM, "COMM", 0, 0},
    {"command", K_COMMAND, "COMMAND", 0, 0}, {"cputime", K_TIME, "TIME", 1, 9},
    {"etime", K_ETIME, "ELAPSED", 1, 7},  {"jobc", K_JOBC, "JOBC", 1, 4},
    {"lstart", K_LSTART, "STARTED", 0, 28}, {"ni", K_NICE, "NI", 1, 2},
    {"nice", K_NICE, "NI", 1, 2},         {"pcpu", K_PCPU, "%CPU", 1, 5},
    {"pgid", K_PGID, "PGID", 1, 5},       {"pid", K_PID, "PID", 1, 5},
    {"pmem", K_PMEM, "%MEM", 1, 4},       {"ppid", K_PPID, "PPID", 1, 5},
    {"pri", K_PRI, "PRI", 1, 3},          {"rss", K_RSS, "RSS", 1, 6},
    {"ruid", K_RUID, "RUID", 1, 5},       {"ruser", K_RUSER, "RUSER", 0, 0},
    {"sess", K_SESS, "SESS", 1, 6},       {"start", K_START, "STARTED", 1, 7},
    {"stat", K_STAT, "STAT", 0, 4},       {"state", K_STAT, "STAT", 0, 4},
    {"time", K_TIME, "TIME", 1, 9},       {"tpgid", K_TPGID, "TPGID", 1, 5},
    {"tt", K_TT, "TT", 1, 4},             {"tty", K_TTY, "TTY", 0, 8},
    {"ucomm", K_UCOMM, "UCOMM", 0, 16},   {"uid", K_UID, "UID", 1, 5},
    {"user", K_USER, "USER", 0, 0},       {"vsize", K_VSZ, "VSZ", 1, 8},
    {"vsz", K_VSZ, "VSZ", 1, 8},
};
#define NKEYWORDS ((int)(sizeof keywords / sizeof keywords[0]))

static const struct keyword kw_c = {"c", K_C, "C", 1, 3};
static const struct keyword kw_stime = {"stime", K_STIME, "STIME", 1, 5};

struct column {
    const struct keyword *kw;
    char *header;
    int width;
};

static struct column *columns;
static int ncolumns;
static int comm_only; /* -c */

static void add_column(const struct keyword *kw, const char *header) {
    columns = xrealloc(columns, (size_t)(ncolumns + 1) * sizeof *columns);
    columns[ncolumns].kw = kw;
    columns[ncolumns].header = xstrdup(header ? header : kw->header);
    columns[ncolumns].width = 0;
    ncolumns++;
}

static const struct keyword *find_keyword(const char *name) {
    for (int i = 0; i < NKEYWORDS; i++)
        if (strcmp(keywords[i].name, name) == 0) return &keywords[i];
    return NULL;
}

static void list_keywords(FILE *f) {
    for (int i = 0; i < NKEYWORDS; i++) fprintf(f, "%s%s", i ? " " : "", keywords[i].name);
    fputc('\n', f);
}

/* An -o or -O argument: keywords separated by commas or spaces, where
 * "kw=HEADER" takes the rest of the argument as its header. */
static void add_format(const char *arg, int *bad) {
    char *copy = xstrdup(arg), *cp = copy;
    while (*cp) {
        while (*cp == ',' || *cp == ' ' || *cp == '\t') cp++;
        if (!*cp) break;
        char *word = cp;
        while (*cp && *cp != ',' && *cp != ' ' && *cp != '\t' && *cp != '=') cp++;
        char *header = NULL;
        if (*cp == '=') {
            /* As in macOS ps, a header ends where the next keyword starts:
             * at a comma, space, or tab. */
            *cp++ = '\0';
            header = cp;
            while (*cp && *cp != ',' && *cp != ' ' && *cp != '\t') cp++;
        }
        if (*cp) *cp++ = '\0';
        const struct keyword *kw = find_keyword(word);
        if (!kw) {
            fprintf(stderr, "%s: %s: keyword not found\n", progname, word);
            (*bad)++;
            continue;
        }
        add_column(kw, header);
    }
    free(copy);
}

static void fmt_time(char *out, size_t n, uint64_t ns) {
    uint64_t cs = ns / 10000000;
    snprintf(out, n, "%llu:%02llu.%02llu", (unsigned long long)(cs / 6000),
             (unsigned long long)(cs / 100 % 60), (unsigned long long)(cs % 100));
}

static void fmt_etime(char *out, size_t n, long s) {
    long d = s / 86400, h = s / 3600 % 24, m = s / 60 % 60, sec = s % 60;
    if (d)
        snprintf(out, n, "%ld-%02ld:%02ld:%02ld", d, h, m, sec);
    else if (h)
        snprintf(out, n, "%02ld:%02ld:%02ld", h, m, sec);
    else
        snprintf(out, n, "%02ld:%02ld", m, sec);
}

/* BSD ps's start time: the time of day within a day, the weekday and hour
 * within a week, and the date before that. */
static void fmt_start(char *out, size_t n, struct proc *p) {
    time_t t = p->start.tv_sec;
    struct tm tm;
    localtime_r(&t, &tm);
    const char *f;
    if (now.tv_sec - t < 24 * 3600)
        f = "%l:%M%p";
    else if (now.tv_sec - t < 7 * 24 * 3600)
        f = "%a%I%p";
    else
        f = "%e%b%y";
    char tmp[64];
    strftime(tmp, sizeof tmp, f, &tm);
    const char *s = tmp;
    while (*s == ' ') s++;
    snprintf(out, n, "%s", s);
}

static void fmt_stat(char *out, size_t n, struct proc *p) {
    load_task(p);
    char s[8];
    int i = 0;
    if (p->stat == SZOMB)
        s[i++] = 'Z';
    else if (p->stat == SSTOP)
        s[i++] = 'T';
    else if (p->have_task && p->running > 0)
        s[i++] = 'R';
    else
        s[i++] = 'S';
    if (p->nice < 0) s[i++] = '<';
    if (p->nice > 0) s[i++] = 'N';
    if (p->sid == p->pid) s[i++] = 's';
    if (proc_has_tty(p) && p->pgid == p->tpgid) s[i++] = '+';
    s[i] = '\0';
    snprintf(out, n, "%s", s);
}

/* The text of one cell. The returned pointer is valid until the next call. */
static const char *cell(struct proc *p, const struct keyword *kw) {
    static char tmp[64];
    const char *t;
    switch (kw->id) {
    case K_PID: snprintf(tmp, sizeof tmp, "%d", p->pid); return tmp;
    case K_PPID: snprintf(tmp, sizeof tmp, "%d", p->ppid); return tmp;
    case K_PGID: snprintf(tmp, sizeof tmp, "%d", p->pgid); return tmp;
    case K_TPGID: snprintf(tmp, sizeof tmp, "%d", p->tpgid); return tmp;
    /* The kernel gives no session address, so macOS ps prints 0. */
    case K_SESS: return "0";
    case K_JOBC: snprintf(tmp, sizeof tmp, "%d", p->jobc); return tmp;
    case K_UID: snprintf(tmp, sizeof tmp, "%u", (unsigned)p->uid); return tmp;
    case K_RUID: snprintf(tmp, sizeof tmp, "%u", (unsigned)p->ruid); return tmp;
    case K_USER: return user_name(p->uid);
    case K_RUSER: return user_name(p->ruid);
    case K_UCOMM: return p->comm;
    case K_COMM:
        if (comm_only) return p->comm;
        load_args(p);
        return p->argv0 ? p->argv0 : p->comm;
    case K_COMMAND: case K_ARGS:
        return comm_only ? p->comm : command_of(p);
    case K_STAT: fmt_stat(tmp, sizeof tmp, p); return tmp;
    case K_ETIME: fmt_etime(tmp, sizeof tmp, elapsed_seconds(p)); return tmp;
    case K_TIME: load_task(p); fmt_time(tmp, sizeof tmp, p->cpu_ns); return tmp;
    case K_PCPU: snprintf(tmp, sizeof tmp, "%.1f", pct_cpu(p)); return tmp;
    case K_PMEM: snprintf(tmp, sizeof tmp, "%.1f", pct_mem(p)); return tmp;
    case K_C: {
        double c = pct_cpu(p);
        snprintf(tmp, sizeof tmp, "%d", c > 99 ? 99 : (int)c);
        return tmp;
    }
    case K_RSS: load_task(p); snprintf(tmp, sizeof tmp, "%llu", (unsigned long long)(p->rss / 1024)); return tmp;
    case K_VSZ: load_task(p); snprintf(tmp, sizeof tmp, "%llu", (unsigned long long)(p->vsz / 1024)); return tmp;
    case K_TTY: t = tty_name(p->tdev); return t ? t : "??";
    case K_TT:
        t = tty_name(p->tdev);
        if (!t) return "??";
        return strncmp(t, "tty", 3) == 0 ? t + 3 : t;
    case K_START: case K_STIME: fmt_start(tmp, sizeof tmp, p); return tmp;
    case K_LSTART: {
        time_t st = p->start.tv_sec;
        struct tm tm;
        localtime_r(&st, &tm);
        strftime(tmp, sizeof tmp, "%a %b %e %T %Y", &tm);
        return tmp;
    }
    case K_NICE: snprintf(tmp, sizeof tmp, "%d", p->nice); return tmp;
    case K_PRI: load_task(p); snprintf(tmp, sizeof tmp, "%d", p->pri); return tmp;
    }
    return "";
}

static int cmp_pid(const void *a, const void *b) {
    const struct proc *x = *(struct proc *const *)a, *y = *(struct proc *const *)b;
    return (x->pid > y->pid) - (x->pid < y->pid);
}

static int cmp_cpu(const void *a, const void *b) {
    struct proc *x = *(struct proc *const *)a, *y = *(struct proc *const *)b;
    double cx = pct_cpu(x), cy = pct_cpu(y);
    return (cx < cy) - (cx > cy);
}

static int cmp_mem(const void *a, const void *b) {
    struct proc *x = *(struct proc *const *)a, *y = *(struct proc *const *)b;
    load_task(x);
    load_task(y);
    return (x->rss < y->rss) - (x->rss > y->rss);
}

struct idlist {
    long *v;
    int n;
};

static void idlist_add(struct idlist *l, long v) {
    l->v = xrealloc(l->v, (size_t)(l->n + 1) * sizeof *l->v);
    l->v[l->n++] = v;
}

static int idlist_has(const struct idlist *l, long v) {
    for (int i = 0; i < l->n; i++)
        if (l->v[i] == v) return 1;
    return 0;
}

/* A list of items separated by commas or spaces, each parsed by fn. */
static void parse_list(const char *arg, struct idlist *l, int (*fn)(const char *, long *),
                       const char *what) {
    char *copy = xstrdup(arg), *save = NULL;
    for (char *tok = strtok_r(copy, ", \t", &save); tok; tok = strtok_r(NULL, ", \t", &save)) {
        long v;
        if (!fn(tok, &v)) die(1, "%s: %s", what, tok);
        idlist_add(l, v);
    }
    free(copy);
}

static int pid_item(const char *s, long *v) {
    pid_t p;
    if (!parse_pid(s, &p)) return 0;
    *v = p;
    return 1;
}

static int uid_item(const char *s, long *v) {
    uid_t u;
    if (!parse_uid(s, &u)) return 0;
    *v = (long)u;
    return 1;
}

static int gid_item(const char *s, long *v) {
    gid_t g;
    if (!parse_gid(s, &g)) return 0;
    *v = (long)g;
    return 1;
}

static int tty_item(const char *s, long *v) {
    dev_t d;
    if (!parse_tty(s, &d)) return 0;
    *v = (long)d;
    return 1;
}

static void ps_usage(int status) {
    fprintf(stderr,
            "usage: ps [-AaceEfjmrwx] [-O fmt | -o fmt] [-G gid[,gid...]] [-p pid[,pid...]]\n"
            "          [-t tty[,tty...]] [-U user[,user...]] [-u user[,user...]]\n"
            "       ps -L\n"
            "This ps lists the processes of its own sandbox.\n");
    exit(status);
}

static int ps_main(int argc, char **argv) {
    int all = 0, a = 0, x = 0, fmt_f = 0, fmt_j = 0, fmt_u = 0, sort = 0, wide = 0;
    int bad_kw = 0, have_fmt = 0;
    struct idlist pids = {0}, uids = {0}, ruids = {0}, gids = {0}, ttys = {0};
    int select_own_tty = 0;
    char *oformat_extra = NULL;

    /* "ps aux": an old-style first argument with no dash, where "u" asks
     * for the user-oriented format rather than taking a list. */
    int argi = 1;
    if (argc > 1 && argv[1][0] != '-' && argv[1][0] != '\0') {
        const char *f = argv[1];
        argi = 2;
        for (; *f; f++) {
            switch (*f) {
            case 'a': a = 1; break;
            case 'x': x = 1; break;
            case 'u': fmt_u = 1; break;
            case 'A': case 'e': all = 1; break;
            case 'c': comm_only = 1; break;
            case 'w': wide++; break;
            case 'j': fmt_j = 1; break;
            case 'r': sort = 'r'; break;
            case 'm': sort = 'm'; break;
            case 'o': case 'O': case 'p': case 't': {
                if (argi >= argc) die(1, "option requires an argument -- %c", *f);
                const char *v = argv[argi++];
                if (*f == 'o') { add_format(v, &bad_kw); have_fmt = 1; }
                else if (*f == 'O') oformat_extra = xstrdup(v);
                else if (*f == 'p') parse_list(v, &pids, pid_item, "invalid process id");
                else parse_list(v, &ttys, tty_item, "no such terminal");
                break;
            }
            default:
                fprintf(stderr, "%s: option %c is not supported in this sandbox\n", progname, *f);
                ps_usage(1);
            }
        }
    }

    for (; argi < argc; argi++) {
        char *arg = argv[argi];
        if (strcmp(arg, "--") == 0) { argi++; break; }
        if (arg[0] != '-' || arg[1] == '\0') {
            fprintf(stderr, "%s: %s: arguments other than options are not supported\n", progname, arg);
            ps_usage(1);
        }
        for (char *f = arg + 1; *f; f++) {
            switch (*f) {
            case 'A': case 'e': all = 1; break;
            case 'a': a = 1; break;
            case 'x': x = 1; break;
            case 'c': comm_only = 1; break;
            case 'f': fmt_f = 1; break;
            case 'j': fmt_j = 1; break;
            case 'w': wide++; break;
            case 'r': sort = 'r'; break;
            case 'm': sort = 'm'; break;
            case 'T': select_own_tty = 1; break;
            case 'L': list_keywords(stdout); return 0;
            case 'o': case 'O': case 'p': case 't': case 'u': case 'U': case 'G': {
                const char *v;
                if (f[1]) {
                    v = f + 1;
                } else {
                    if (argi + 1 >= argc) {
                        fprintf(stderr, "%s: option requires an argument -- %c\n", progname, *f);
                        ps_usage(1);
                    }
                    v = argv[++argi];
                }
                switch (*f) {
                case 'o': add_format(v, &bad_kw); have_fmt = 1; break;
                case 'O': oformat_extra = xstrdup(v); break;
                case 'p': parse_list(v, &pids, pid_item, "invalid process id"); break;
                case 't': parse_list(v, &ttys, tty_item, "no such terminal"); break;
                case 'u': parse_list(v, &uids, uid_item, "No user named"); break;
                case 'U': parse_list(v, &ruids, uid_item, "No user named"); break;
                case 'G': parse_list(v, &gids, gid_item, "No group named"); break;
                }
                goto next_arg;
            }
            default:
                fprintf(stderr, "%s: option -%c is not supported in this sandbox\n", progname, *f);
                ps_usage(1);
            }
        }
    next_arg:;
    }
    if (argi < argc) ps_usage(1);

    if (have_fmt && ncolumns == 0) {
        fprintf(stderr, "%s: no valid keywords; valid keywords:\n", progname);
        list_keywords(stderr);
        return 1;
    }
    if (bad_kw && ncolumns == 0) return 1;

    if (!have_fmt) {
        if (oformat_extra) {
            add_column(find_keyword("pid"), NULL);
            add_format(oformat_extra, &bad_kw);
            add_column(find_keyword("tt"), NULL);
            add_column(find_keyword("stat"), NULL);
            add_column(find_keyword("time"), NULL);
            add_column(find_keyword("command"), NULL);
        } else if (fmt_u) {
            add_format("user,pid,%cpu,%mem,vsz,rss,tt,stat,start,time,command", &bad_kw);
        } else if (fmt_j) {
            add_format("user,pid,ppid,pgid,sess,jobc,stat,tt,time,command", &bad_kw);
        } else if (fmt_f) {
            add_column(find_keyword("uid"), NULL);
            add_column(find_keyword("pid"), NULL);
            add_column(find_keyword("ppid"), NULL);
            add_column(&kw_c, NULL);
            add_column(&kw_stime, NULL);
            add_column(find_keyword("tty"), NULL);
            add_column(find_keyword("time"), NULL);
            add_column(find_keyword("command"), "CMD");
        } else {
            add_column(find_keyword("pid"), NULL);
            add_column(find_keyword("tty"), NULL);
            add_column(find_keyword("time"), NULL);
            add_column(find_keyword("command"), "CMD");
        }
    }

    gettimeofday(&now, NULL);
    load_procs();

    struct proc *self = find_proc(getpid());
    dev_t own_tty = self ? self->tdev : NODEV;
    if (select_own_tty) {
        if (!tty_name(own_tty)) die(1, "no controlling terminal");
        idlist_add(&ttys, (long)own_tty);
    }
    int explicit = pids.n || uids.n || ruids.n || gids.n || ttys.n;

    struct proc **sel = xmalloc(nprocs * sizeof *sel);
    size_t nsel = 0;
    for (size_t i = 0; i < nprocs; i++) {
        struct proc *p = &procs[i];
        int keep;
        if (all || (a && x)) {
            keep = 1;
        } else if (explicit) {
            keep = idlist_has(&pids, p->pid) || idlist_has(&uids, (long)p->uid) ||
                   idlist_has(&ruids, (long)p->ruid) || idlist_has(&gids, (long)p->rgid) ||
                   idlist_has(&ttys, (long)p->tdev);
        } else if (a) {
            keep = proc_has_tty(p);
        } else if (x) {
            keep = p->uid == getuid();
        } else {
            /* A command in a sandbox seldom has a terminal, so with none of
             * its own ps shows the processes that have none either. */
            keep = p->uid == getuid() &&
                   (tty_name(own_tty) ? p->tdev == own_tty : !proc_has_tty(p));
        }
        if (keep) sel[nsel++] = p;
    }
    qsort(sel, nsel, sizeof *sel, sort == 'r' ? cmp_cpu : sort == 'm' ? cmp_mem : cmp_pid);

    /* Widths: the widest of the header, the keyword's minimum, and every
     * cell; the last column is not padded. */
    int any_header = 0;
    for (int c = 0; c < ncolumns; c++) {
        int w = (int)strlen(columns[c].header);
        if (w) any_header = 1;
        if (columns[c].kw->minwidth > w) w = columns[c].kw->minwidth;
        for (size_t i = 0; i < nsel; i++) {
            int cw = (int)strlen(cell(sel[i], columns[c].kw));
            if (cw > w) w = cw;
        }
        columns[c].width = w;
    }

    size_t limit = 0; /* 0: no limit */
    if (wide < 2 && isatty(STDOUT_FILENO)) {
        struct winsize ws;
        const char *cols = getenv("COLUMNS");
        if (cols && atoi(cols) > 0)
            limit = (size_t)atoi(cols);
        else if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &ws) == 0 && ws.ws_col > 0)
            limit = ws.ws_col;
        else
            limit = 79;
        if (wide == 1 && limit < 131) limit = 131;
    }

    struct buf line = {0};
    for (long r = any_header ? -1 : 0; r < (long)nsel; r++) {
        line.len = 0;
        if (line.s) line.s[0] = '\0';
        for (int c = 0; c < ncolumns; c++) {
            const char *text = r < 0 ? columns[c].header : cell(sel[r], columns[c].kw);
            int pad = columns[c].width - (int)strlen(text);
            int last = c == ncolumns - 1;
            if (c) buf_add(&line, " ", 1);
            if (columns[c].kw->right)
                for (int i = 0; i < pad; i++) buf_add(&line, " ", 1);
            buf_str(&line, text);
            if (!columns[c].kw->right && !last)
                for (int i = 0; i < pad; i++) buf_add(&line, " ", 1);
        }
        if (limit && line.len > limit) line.len = limit;
        fwrite(line.s ? line.s : "", 1, line.len, stdout);
        fputc('\n', stdout);
    }
    /* Like macOS ps, a selection that matches nothing exits 1. */
    return nsel && !bad_kw ? 0 : 1;
}

/* ---------------------------------------------------------------- */
/* pgrep, pkill, and killall                                        */
/* ---------------------------------------------------------------- */

/* The processes pgrep, pkill, and killall leave out: this one, and, unless
 * asked otherwise, its ancestors, so that "pkill -f name" run from a shell
 * whose own command line holds the name does not stop that shell. */
static int excluded(struct proc *p, int include_ancestors) {
    pid_t me = getpid();
    if (p->pid == me) return 1;
    if (include_ancestors) return 0;
    pid_t cur = getppid();
    for (int depth = 0; cur > 1 && depth < 4096; depth++) {
        if (p->pid == cur) return 1;
        struct proc *q = find_proc(cur);
        if (!q) break;
        cur = q->ppid;
    }
    return 0;
}

/* Whether re matches all of s, for -x. */
static int whole_match(regex_t *re, const char *s) {
    regmatch_t m;
    if (regexec(re, s, 1, &m, 0) != 0) return 0;
    return m.rm_so == 0 && (size_t)m.rm_eo == strlen(s);
}

static void pgrep_usage(int pkill) {
    if (pkill)
        fprintf(stderr, "usage: pkill [-signal] [-Lfilnovx] [-F pidfile] [-G gid]\n"
                        "             [-P ppid] [-U uid] [-g pgrp] [-t tty] [-u euid]\n"
                        "             pattern ...\n");
    else
        fprintf(stderr, "usage: pgrep [-Lfilnoqvx] [-d delim] [-F pidfile] [-G gid]\n"
                        "             [-P ppid] [-U uid] [-g pgrp] [-t tty] [-u euid]\n"
                        "             pattern ...\n");
    exit(2);
}

static int read_pidfile(const char *path, pid_t *out) {
    FILE *f = fopen(path, "r");
    if (!f) die(3, "Cannot open pidfile `%s': %s", path, strerror(errno));
    char line[64];
    int ok = fgets(line, sizeof line, f) != NULL;
    fclose(f);
    if (!ok) die(3, "Cannot read pidfile `%s'", path);
    line[strcspn(line, "\r\n")] = '\0';
    if (!parse_pid(line, out) || *out <= 0) die(3, "Invalid pidfile `%s'", path);
    return 1;
}

static int pgrep_main(int argc, char **argv, int pkill) {
    int full = 0, longfmt = 0, exact = 0, icase = 0, newest = 0, oldest = 0, invert = 0;
    int quiet = 0, ancestors = 0, sig = SIGTERM;
    const char *delim = "\n";
    struct idlist ppids = {0}, pgrps = {0}, euids = {0}, ruids = {0}, rgids = {0}, ttys = {0};
    pid_t pidfile_pid = 0;
    int have_pidfile = 0;

    int argi = 1;
    /* pkill's first argument may name the signal, as -9, -KILL, or -SIGKILL;
     * one that names none is an option. */
    if (pkill && argi < argc && argv[argi][0] == '-' && argv[argi][1]) {
        int s = parse_signal(argv[argi] + 1);
        if (s >= 0) {
            sig = s;
            argi++;
        } else if (isdigit((unsigned char)argv[argi][1])) {
            die(2, "unknown signal %s", argv[argi] + 1);
        }
    }

    for (; argi < argc; argi++) {
        char *arg = argv[argi];
        if (strcmp(arg, "--") == 0) { argi++; break; }
        if (arg[0] != '-' || arg[1] == '\0') break;
        for (char *f = arg + 1; *f; f++) {
            switch (*f) {
            case 'f': full = 1; break;
            case 'l': longfmt = 1; break;
            case 'x': exact = 1; break;
            case 'i': icase = 1; break;
            case 'n': newest = 1; break;
            case 'o': oldest = 1; break;
            case 'v': invert = 1; break;
            case 'a': ancestors = 1; break;
            case 'q': if (pkill) goto unsupported; quiet = 1; break;
            case 'd': case 'F': case 'G': case 'P': case 'U': case 'g': case 't': case 'u': {
                const char *v;
                if (*f == 'd' && pkill) goto unsupported;
                if (f[1]) {
                    v = f + 1;
                } else {
                    if (argi + 1 >= argc) {
                        fprintf(stderr, "%s: option requires an argument -- %c\n", progname, *f);
                        pgrep_usage(pkill);
                    }
                    v = argv[++argi];
                }
                switch (*f) {
                case 'd': delim = v; break;
                case 'F': read_pidfile(v, &pidfile_pid); have_pidfile = 1; break;
                case 'G': parse_list(v, &rgids, gid_item, "Unknown group"); break;
                case 'P': parse_list(v, &ppids, pid_item, "Invalid parent process id"); break;
                case 'U': parse_list(v, &ruids, uid_item, "Unknown user"); break;
                case 'g': parse_list(v, &pgrps, pid_item, "Invalid process group"); break;
                case 't': parse_list(v, &ttys, tty_item, "Unknown terminal"); break;
                case 'u': parse_list(v, &euids, uid_item, "Unknown user"); break;
                }
                goto next_arg;
            }
            default:
            unsupported:
                fprintf(stderr, "%s: option -%c is not supported in this sandbox\n", progname, *f);
                pgrep_usage(pkill);
            }
        }
    next_arg:;
    }
    if (newest && oldest) die(2, "-n and -o are mutually exclusive");

    int npat = argc - argi;
    int criteria = ppids.n || pgrps.n || euids.n || ruids.n || rgids.n || ttys.n || have_pidfile;
    if (npat == 0 && !criteria) {
        fprintf(stderr, "%s: No matching criteria specified\n", progname);
        pgrep_usage(pkill);
    }
    regex_t *res = xmalloc((size_t)(npat ? npat : 1) * sizeof *res);
    for (int i = 0; i < npat; i++) {
        int rc = regcomp(&res[i], argv[argi + i], REG_EXTENDED | (icase ? REG_ICASE : 0));
        if (rc) {
            char msg[256];
            regerror(rc, &res[i], msg, sizeof msg);
            die(2, "Cannot compile regular expression `%s' (%s)", argv[argi + i], msg);
        }
    }

    gettimeofday(&now, NULL);
    load_procs();

    struct proc **match = xmalloc((nprocs ? nprocs : 1) * sizeof *match);
    size_t nmatch = 0;
    for (size_t i = 0; i < nprocs; i++) {
        struct proc *p = &procs[i];
        if (p->stat == SZOMB) continue;
        if (excluded(p, ancestors)) continue;
        int ok = 1;
        if (ppids.n && !idlist_has(&ppids, p->ppid)) ok = 0;
        /* -g 0 names this process's own group. */
        if (pgrps.n && !idlist_has(&pgrps, p->pgid) &&
            !(idlist_has(&pgrps, 0) && p->pgid == getpgrp()))
            ok = 0;
        if (euids.n && !idlist_has(&euids, (long)p->uid)) ok = 0;
        if (ruids.n && !idlist_has(&ruids, (long)p->ruid)) ok = 0;
        if (rgids.n && !idlist_has(&rgids, (long)p->rgid)) ok = 0;
        if (ttys.n && !idlist_has(&ttys, (long)p->tdev)) ok = 0;
        if (have_pidfile && p->pid != pidfile_pid) ok = 0;
        if (ok && npat) {
            const char *subject = p->comm;
            if (full) {
                load_args(p);
                if (p->args && *p->args) subject = p->args;
            }
            int any = 0;
            for (int k = 0; k < npat && !any; k++)
                any = exact ? whole_match(&res[k], subject) : regexec(&res[k], subject, 0, NULL, 0) == 0;
            ok = any;
        }
        if (invert) ok = !ok;
        if (ok) match[nmatch++] = p;
    }

    if ((newest || oldest) && nmatch > 1) {
        struct proc *best = match[0];
        for (size_t i = 1; i < nmatch; i++) {
            struct proc *p = match[i];
            int later = timercmp(&p->start, &best->start, >);
            if (newest ? later : !later) best = p;
        }
        match[0] = best;
        nmatch = 1;
    } else {
        qsort(match, nmatch, sizeof *match, cmp_pid);
    }

    int status = nmatch ? 0 : 1;
    int printed = 0;
    for (size_t i = 0; i < nmatch; i++) {
        struct proc *p = match[i];
        if (pkill) {
            if (kill(p->pid, sig) < 0) {
                if (errno == ESRCH) continue;
                fprintf(stderr, "%s: signalling pid %d: %s\n", progname, p->pid, strerror(errno));
                status = 3;
                continue;
            }
            if (longfmt) printf("kill -%d %d\n", sig, p->pid);
            continue;
        }
        if (quiet) continue;
        if (printed++) fputs(delim, stdout);
        if (longfmt) {
            const char *name = p->comm;
            if (full) {
                load_args(p);
                if (p->args && *p->args) name = p->args;
            }
            printf("%d %s", p->pid, name);
        } else {
            printf("%d", p->pid);
        }
    }
    if (printed) fputc('\n', stdout);
    return status;
}

static void killall_usage(void) {
    fprintf(stderr, "usage: killall [-lmqsvz] [-help]\n"
                    "               [-u user] [-t tty] [-c cmd] [-SIGNAL] [cmd]...\n");
    exit(1);
}

static int killall_main(int argc, char **argv) {
    int regex = 0, show = 0, verbose = 0, quiet = 0, zombies = 0, sig = SIGTERM;
    const char *cmd_filter = NULL;
    struct idlist uids = {0}, ttys = {0};

    int argi = 1;
    for (; argi < argc; argi++) {
        char *arg = argv[argi];
        if (strcmp(arg, "--") == 0) { argi++; break; }
        if (arg[0] != '-' || arg[1] == '\0') break;
        if (strcmp(arg, "-help") == 0) killall_usage();
        if (strcmp(arg, "-l") == 0) {
            for (int i = 1; i < NSIGNAMES; i++) {
                char lower[16];
                size_t j;
                for (j = 0; signames[i][j] && j < sizeof lower - 1; j++)
                    lower[j] = (char)tolower((unsigned char)signames[i][j]);
                lower[j] = '\0';
                printf("%s%s", lower, i % 17 == 0 || i == NSIGNAMES - 1 ? " \n" : " ");
            }
            return 0;
        }
        if (strcmp(arg, "-u") == 0 || strcmp(arg, "-t") == 0 || strcmp(arg, "-c") == 0) {
            if (argi + 1 >= argc) killall_usage();
            const char *v = argv[++argi];
            if (arg[1] == 'u') parse_list(v, &uids, uid_item, "Unknown user");
            else if (arg[1] == 't') parse_list(v, &ttys, tty_item, "Unknown terminal");
            else cmd_filter = v;
            continue;
        }
        int s = parse_signal(arg + 1);
        if (s > 0) {
            sig = s;
            continue;
        }
        if (isdigit((unsigned char)arg[1]) || isupper((unsigned char)arg[1])) {
            fprintf(stderr, "%s: unknown signal %s\n", progname, arg + 1);
            killall_usage();
        }
        for (char *f = arg + 1; *f; f++) {
            switch (*f) {
            case 'm': regex = 1; break;
            case 's': show = 1; break;
            case 'v': verbose = 1; break;
            case 'q': quiet = 1; break;
            case 'z': zombies = 1; break;
            default:
                fprintf(stderr, "%s: option -%c is not supported in this sandbox\n", progname, *f);
                killall_usage();
            }
        }
    }
    int nnames = argc - argi;
    if (nnames == 0 && !uids.n && !ttys.n && !cmd_filter) killall_usage();

    regex_t *res = NULL;
    if (regex) {
        res = xmalloc((size_t)nnames * sizeof *res);
        for (int i = 0; i < nnames; i++)
            if (regcomp(&res[i], argv[argi + i], REG_EXTENDED))
                die(1, "%s: illegal regexp", argv[argi + i]);
    }

    gettimeofday(&now, NULL);
    load_procs();

    int matched = 0, status = 0;
    for (size_t i = 0; i < nprocs; i++) {
        struct proc *p = &procs[i];
        if (p->stat == SZOMB && !zombies) continue;
        if (excluded(p, 1)) continue;
        if (uids.n && !idlist_has(&uids, (long)p->uid)) continue;
        if (ttys.n && !idlist_has(&ttys, (long)p->tdev)) continue;
        if (cmd_filter && strcmp(p->comm, cmd_filter) != 0) continue;
        if (nnames) {
            int any = 0;
            for (int k = 0; k < nnames && !any; k++)
                any = regex ? regexec(&res[k], p->comm, 0, NULL, 0) == 0
                            : strncmp(p->comm, argv[argi + k], MAXCOMLEN) == 0;
            if (!any) continue;
        }
        matched++;
        if (show || verbose) printf("kill -%s %d\n", signal_name(sig), p->pid);
        if (show) continue;
        if (kill(p->pid, sig) < 0 && errno != ESRCH) {
            fprintf(stderr, "%s: kill %d: %s\n", progname, p->pid, strerror(errno));
            status = 1;
        }
    }
    if (!matched) {
        if (!quiet) fprintf(stderr, "No matching processes belonging to you were found\n");
        return 1;
    }
    return status;
}

int main(int argc, char **argv) {
    const char *base = strrchr(argv[0], '/');
    base = base ? base + 1 : argv[0];
    progname = base;
    if (strcmp(base, "ps") == 0) return ps_main(argc, argv);
    if (strcmp(base, "pgrep") == 0) return pgrep_main(argc, argv, 0);
    if (strcmp(base, "pkill") == 0) return pgrep_main(argc, argv, 1);
    if (strcmp(base, "killall") == 0) return killall_main(argc, argv);
    fprintf(stderr, "%s: run this as ps, pgrep, pkill, or killall\n", base);
    return 2;
}
