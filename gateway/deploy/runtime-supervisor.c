/* Linux systemd supervisor for project Runtimes that share a Unix account. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static const int forwarded[] = {SIGTERM, SIGINT, SIGHUP, SIGQUIT};
static sigset_t watched;
static sigset_t inherited_mask;

struct launch {
  char **argv;
  int status_pipe[2];
};

static int failed(const char *operation) {
  perror(operation);
  return 125;
}

static int drop_capabilities(void) {
  for (int cap = 0; ; ++cap) {
    int present = prctl(PR_CAPBSET_READ, (unsigned long)cap, 0L, 0L, 0L);
    if (present < 0 && errno == EINVAL) break;
    if (present < 0 || (present && prctl(PR_CAPBSET_DROP, (unsigned long)cap, 0L, 0L, 0L) < 0)) return -1;
  }
  if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0L, 0L, 0L) < 0) return -1;
  struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
  struct __user_cap_data_struct empty[_LINUX_CAPABILITY_U32S_3] = {0};
  return (int)syscall(SYS_capset, &header, empty);
}

/* Namespace PID 1 accepts ancestor signals only if it has a handler. */
static void receive(int signal_number) { (void)signal_number; }

static int prepare_signals(void) {
  sigemptyset(&watched);
  sigaddset(&watched, SIGCHLD);
  for (size_t i = 0; i < sizeof(forwarded) / sizeof(*forwarded); ++i) sigaddset(&watched, forwarded[i]);
  if (sigprocmask(SIG_BLOCK, &watched, &inherited_mask) < 0) return -1;
  struct sigaction action = { .sa_handler = receive };
  sigemptyset(&action.sa_mask);
  for (size_t i = 0; i < sizeof(forwarded) / sizeof(*forwarded); ++i) {
    if (sigaction(forwarded[i], &action, NULL) < 0) return -1;
  }
  return 0;
}

/* Both supervisors wait for their exact direct child. Namespace init also reaps adopted descendants. */
static int supervise(pid_t main_child, int *status) {
  for (;;) {
    int child_status;
    pid_t child;
    while ((child = waitpid(-1, &child_status, WNOHANG)) > 0) {
      if (child == main_child) {
        *status = child_status;
        return 0;
      }
    }
    if (child < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    int signal_number = sigwaitinfo(&watched, NULL);
    if (signal_number < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (signal_number != SIGCHLD && kill(main_child, signal_number) < 0 && errno != ESRCH) return -1;
  }
}

static int start_namespace(void *data) {
  struct launch *launch = data;
  close(launch->status_pipe[0]);
  if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) < 0 ||
      mount("proc", "/proc", "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL) < 0) {
    return failed("project supervisor: mount private proc");
  }
  if (mount("tmpfs", "/dev/shm", "tmpfs", MS_NOSUID | MS_NODEV | MS_NOEXEC, "mode=1777") < 0) {
    return failed("project supervisor: mount private shared memory");
  }
  if (drop_capabilities() < 0) return failed("project supervisor: drop namespace capabilities");
  pid_t runtime = fork();
  if (runtime < 0) return failed("project supervisor: start Runtime");
  if (runtime == 0) {
    close(launch->status_pipe[1]);
    for (size_t i = 0; i < sizeof(forwarded) / sizeof(*forwarded); ++i) signal(forwarded[i], SIG_DFL);
    if (sigprocmask(SIG_SETMASK, &inherited_mask, NULL) < 0) _exit(failed("project supervisor: unblock Runtime signals"));
    execvp(launch->argv[0], launch->argv);
    _exit(failed("project supervisor: exec Runtime"));
  }
  int status;
  if (supervise(runtime, &status) < 0) return failed("project supervisor: wait for Runtime");
  if (write(launch->status_pipe[1], &status, sizeof(status)) != sizeof(status)) return failed("project supervisor: report Runtime exit");
  return 0;
}

static int exit_like_child(int status) {
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  int cause = WTERMSIG(status);
  sigset_t unblocked;
  sigemptyset(&unblocked);
  sigaddset(&unblocked, cause);
  signal(cause, SIG_DFL);
  sigprocmask(SIG_UNBLOCK, &unblocked, NULL);
  raise(cause);
  return 128 + cause;
}

int main(int argc, char **argv) {
  if (argc < 2 || getuid() == 0 || getuid() != geteuid() || prctl(PR_GET_NO_NEW_PRIVS, 0L, 0L, 0L, 0L) != 1) {
    fputs("project supervisor: requires a Runtime command, non-root UID and NoNewPrivileges\n", stderr);
    return 125;
  }
  if (prctl(PR_SET_DUMPABLE, 0L, 0L, 0L, 0L) < 0 || prepare_signals() < 0) return failed("project supervisor: protect process setup");
  struct launch launch = { .argv = argv + 1 };
  if (pipe2(launch.status_pipe, O_CLOEXEC) < 0) return failed("project supervisor: open exit channel");
  _Alignas(max_align_t) static char stack[64 * 1024];
  pid_t child = clone(start_namespace, stack + sizeof(stack), CLONE_NEWPID | CLONE_NEWNS | CLONE_NEWIPC | SIGCHLD, &launch);
  if (child < 0) return failed("project supervisor: create process, mount and IPC namespaces");
  close(launch.status_pipe[1]);
  if (drop_capabilities() < 0) {
    kill(child, SIGKILL);
    return failed("project supervisor: drop host capabilities");
  }
  int status;
  if (supervise(child, &status) < 0) {
    kill(child, SIGKILL);
    return failed("project supervisor: wait for namespace exit");
  }
  if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) return exit_like_child(status);
  ssize_t received;
  do { received = read(launch.status_pipe[0], &status, sizeof(status)); } while (received < 0 && errno == EINTR);
  if (received != sizeof(status)) {
    if (received >= 0) errno = EPROTO;
    return failed("project supervisor: read Runtime exit");
  }
  return exit_like_child(status);
}
