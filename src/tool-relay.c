/* Forward a single CLI's stdio to its private Unix socket. Neither direction may block the other. */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

struct buffer {
  unsigned char data[16384];
  size_t start, end;
};

static int nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL);
  return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

static int retry(void) {
  return errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK;
}

static int forward(struct buffer *b, struct pollfd *input, struct pollfd *output) {
  if (input->revents) {
    ssize_t n = read(input->fd, b->data, sizeof(b->data));
    if (n < 0) return retry() ? 1 : -1;
    if (!n) return 0;
    b->start = 0;
    b->end = (size_t)n;
  }
  if (output->revents) {
    ssize_t n = write(output->fd, b->data + b->start, b->end - b->start);
    if (n < 0) return retry() ? 1 : -1;
    if (!n) return -1;
    b->start += (size_t)n;
  }
  return 1;
}

int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "--check")) return 0;
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  if (argc != 2 || argv[1][0] != '/' || strlen(argv[1]) >= sizeof(addr.sun_path)) return 2;
  memcpy(addr.sun_path, argv[1], strlen(argv[1]) + 1);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0 || connect(fd, (struct sockaddr *)&addr, sizeof(addr))) return 3;
  if (!nonblocking(fd) || !nonblocking(0) || !nonblocking(1)) return 4;
  signal(SIGPIPE, SIG_IGN);
  struct buffer in = {0}, out = {0};
  for (;;) {
    int send = in.start != in.end, receive = out.start != out.end;
    struct pollfd p[] = {
      {send ? -1 : 0, POLLIN, 0}, {send ? fd : -1, POLLOUT, 0},
      {receive ? -1 : fd, POLLIN, 0}, {receive ? 1 : -1, POLLOUT, 0}
    };
    if (poll(p, 4, -1) < 0) {
      if (errno == EINTR) continue;
      return 5;
    }
    int a = forward(&in, &p[0], &p[1]), b = forward(&out, &p[2], &p[3]);
    if (a < 0 || b < 0) return 6;
    if (!a || !b) return 0;
  }
}
