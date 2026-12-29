/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "link_probe.h"

#include <algorithm>

#include "log.h"

namespace crs {

bool LinkProbe::take(const std::vector<TcpRow> &rows, TcpRow *out)
{
    const TcpRow *mine = nullptr;
    for (const TcpRow &r : rows) {
        if (locked_.empty()) {
            held_[r.key] += r.queue;
            peers_[r.key] = r.peer;
        } else if (r.key == locked_) {
            mine = &r;
        }
    }
    if (!locked_.empty() && !mine) {
        log_info("upload: the TCP connection to %s is gone", peer_.c_str());
        locked_.clear();
        peer_.clear();
    }
    if (!mine)
        return false;
    *out = *mine;
    return true;
}

void LinkProbe::read(const std::vector<TcpRow> &rows, int64_t now_ms, LinkTrace::Second *s)
{
    /* the time since the last read, when reads went on; else not seen in between */
    const int64_t gap = read_ms_ >= 0 && now_ms - read_ms_ <= kGapMs ? now_ms - read_ms_ : -1;
    read_ms_ = now_ms;
    if (gap < 0)
        undrained_since_ms_ = -1;
    TcpRow r;
    if (!take(rows, &r)) {
        undrained_since_ms_ = -1;
        return;
    }
    const int64_t kb = (int64_t)(r.queue / 1024);
    s->low_kb = s->low_kb < 0 || kb < s->low_kb ? kb : s->low_kb;
    if (kb <= LinkTrace::kDrainedKb)
        undrained_since_ms_ = -1;
    else if (undrained_since_ms_ < 0)
        undrained_since_ms_ = now_ms;
    const int64_t undrained = undrained_since_ms_ < 0 ? 0 : now_ms - undrained_since_ms_;
    s->undrained_ms = undrained > s->undrained_ms ? undrained : s->undrained_ms;
    s->timeouts = (int64_t)r.timeouts > s->timeouts ? (int64_t)r.timeouts : s->timeouts;
    s->probe_ms = (s->probe_ms > 0 ? s->probe_ms : 0) + (r.timer == 4 && gap > 0 ? std::min(gap, kProbeReadMs) : 0);
    if (r.cwnd >= 0)
        s->cwnd = s->cwnd < 0 || r.cwnd < s->cwnd ? r.cwnd : s->cwnd;
}

void LinkProbe::second(uint64_t written)
{
    std::string best;
    uint64_t most = 0;
    for (const auto &kv : held_)
        if (kv.second > most) {
            most = kv.second;
            best = kv.first;
        }
    const std::string peer = best.empty() ? "" : peers_[best];
    held_.clear();
    peers_.clear();
    if (written < kMinWritten || most < kMinHeld || !locked_.empty())
        return;
    locked_ = best;
    peer_ = peer;
    log_info("upload: the writes go over the TCP connection to %s", peer_.c_str());
}

}  // namespace crs
