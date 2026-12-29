// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A stand-in for glib's default main context, as carplay's Qt iterates it
 * on its main thread (keyframe.c drives it):
 *
 *   g_io_channel_unix_new(fd)        a channel of fd
 *   g_io_add_watch(channel, cond, func, data)
 *                                    func(channel, G_IO_IN, data) while fd
 *                                    is readable, until it returns 0
 *   g_timeout_add(ms, func, data)    func(data) every ms, until it returns 0
 *   test_loop_run(ms)                runs them for ms on the thread that
 *                                    calls it
 *
 * Every other function of glib's is missing. */
#include <poll.h>
#include <stdlib.h>
#include <time.h>

#define EXPORT __attribute__((visibility("default")))
#define SOURCES 32

struct source { int fd; void *chan; int (*io)(void *, int, void *); int (*timer)(void *); void *data; long every, due; };
static struct source sources[SOURCES];
static int nsources;

static long now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static unsigned add(struct source s) {
    if (nsources >= SOURCES) return 0;
    sources[nsources++] = s;
    return (unsigned)nsources;
}

EXPORT void *g_io_channel_unix_new(int fd) {
    int *c = malloc(sizeof *c);
    if (c) *c = fd;
    return c;
}

EXPORT unsigned g_io_add_watch(void *chan, int cond, int (*func)(void *, int, void *), void *data) {
    struct source s = { *(int *)chan, chan, func, NULL, data, 0, 0 };
    (void)cond;
    return add(s);
}

EXPORT unsigned g_timeout_add(unsigned ms, int (*func)(void *), void *data) {
    struct source s = { -1, NULL, NULL, func, data, (long)ms, now_ms() + (long)ms };
    return add(s);
}

EXPORT void test_loop_run(long ms) {
    for (long end = now_ms() + ms, t; (t = now_ms()) < end;) {
        struct pollfd p[SOURCES];
        int at[SOURCES], n = 0;
        long wait = end - t;
        for (int i = 0; i < nsources; i++) {
            if (sources[i].io) { p[n].fd = sources[i].fd; p[n].events = POLLIN; p[n].revents = 0; at[n++] = i; }
            if (sources[i].timer && sources[i].due - t < wait) wait = sources[i].due - t;
        }
        if (poll(p, (nfds_t)n, (int)(wait > 0 ? wait : 0)) < 0) continue;
        /* WOC_TEST_LOOP_LAST_FIRST: the sources ready at once run last
         * registered first (glib promises no order among them) */
        int back = getenv("WOC_TEST_LOOP_LAST_FIRST") != NULL;
        for (int j = 0; j < n; j++) {
            int k = back ? n - 1 - j : j;
            struct source *s = &sources[at[k]];
            if ((p[k].revents & POLLIN) && s->io && !s->io(s->chan, 1, s->data)) s->io = NULL;
        }
        t = now_ms();
        for (int i = 0; i < nsources; i++) {
            struct source *s = &sources[i];
            if (!s->timer || s->due > t) continue;
            s->due = t + s->every;
            if (!s->timer(s->data)) s->timer = NULL;
        }
    }
}
