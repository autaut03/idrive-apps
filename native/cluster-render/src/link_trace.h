/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* What the upload looked like second by second, for the log (README.md
 * "Upload budget"): the bytes the layers wrote, their budget holds, the
 * average time from a frame's offer to its flush, and the deepest TCP send
 * queue among the head unit's connections with the peer it goes to. On a
 * removal, and when the display service goes away with a target shown, the
 * last kSeconds go to the log in one line; once a minute, a summary. With
 * them, the TCP connection the writes go over (link_probe.h), read every
 * 100 ms while writes go: how low its queue came, how long it went without
 * draining, its retransmission timeouts, window probes and congestion
 * window; the head unit's TCP segments retransmitted; and the slowest
 * reply to a heartbeat.
 * link_slow() reads a second for the governor. */
#ifndef CRS_LINK_TRACE_H
#define CRS_LINK_TRACE_H

#include <stdint.h>

#include <deque>
#include <string>
#include <vector>

namespace crs {

/* The deepest send queue (tx_queue, bytes) among the established
 * connections of a /proc/net/tcp or tcp6 table, loopback left out, and its
 * peer ("a.b.c.d:port", or the table's hex for IPv6); -1 when none. */
int64_t deepest_send_queue(const std::string &table, std::string *peer);

/* RetransSegs of a /proc/net/snmp text; -1 when it is not there. */
int64_t retrans_segs(const std::string &snmp);

class LinkTrace {
public:
    static const int kSeconds = 30;
    /* A queue this low has drained: what the cluster had, it took. */
    static const int64_t kDrainedKb = 16;

    struct Second {
        uint64_t kb = 0;          /* written */
        uint64_t holds = 0;       /* budget holds */
        int64_t flush_ms = -1;    /* offer to flush on average; -1: no frame */
        int64_t queue_kb = -1;    /* the deepest send queue; -1: not read */
        std::string peer;
        /* The connection's reads, -1: none */
        int64_t low_kb = -1;       /* its queue at the lowest */
        int64_t undrained_ms = -1; /* the longest its queue stayed above kDrainedKb */
        int64_t timeouts = -1;     /* retransmission timeouts in a row, the most read */
        int64_t probe_ms = -1;     /* reads with a window probe pending, in ms */
        int64_t cwnd = -1;         /* congestion window, the least read */
        /* The head unit's, -1: not read */
        int64_t retrans = -1;      /* TCP segments retransmitted */
        int64_t heartbeat_ms = -1; /* the slowest heartbeat reply */
    };

    void add(const Second &s);
    /* The last kSeconds, oldest first, in one line. */
    std::string recent_text() const;
    /* The seconds since the last call, in one line; "" when nothing was
     * written. */
    std::string minute_text();

private:
    std::deque<Second> recent_;
    std::vector<Second> minute_;
};

/* Why the second s shows the link to the display falling behind, for the
 * governor (Evidence::LinkSlow); "" when it does not. Each sign is one a
 * healthy link does not show: a heartbeat reply kSlowReplyMs or slower
 * (14-40 ms on a test unit at full upload) but under kSilentReplyMs: a
 * silence (2 s without a reply) ends with a reply of 1750 ms or more, as
 * requests go every 250 ms, and is counted as the silence; a retransmission
 * timeout on the writes'
 * connection (a wired link loses nothing), or a window probe pending
 * kSlowProbeMs or longer (the display not taking data for that long). */
const int64_t kSlowReplyMs = 500;
const int64_t kSilentReplyMs = 1500;
const int64_t kSlowProbeMs = 500;
std::string link_slow(const LinkTrace::Second &s);

}  // namespace crs

#endif
