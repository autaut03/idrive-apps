/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "stage_times.h"

#include <time.h>

#include <algorithm>
#include <cstdio>

namespace crs {

const char *step_name(Step s)
{
    switch (s) {
    case Step::Take: return "take";
    case Step::Tiles: return "tiles";
    case Step::Trim: return "trim";
    case Step::Pack: return "pack";
    case Step::Map: return "map";
    case Step::Write: return "write";
    case Step::Stage: return "stage";
    case Step::Flush: return "flush";
    case Step::Count: break;
    }
    return "?";
}

static int64_t read_ns(clockid_t c)
{
    struct timespec ts;
    if (clock_gettime(c, &ts) != 0)
        return 0;
    return (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

StageTimes::Mark StageTimes::now()
{
    Mark m;
    m.wall_ns = read_ns(CLOCK_MONOTONIC);
    m.cpu_ns = read_ns(CLOCK_THREAD_CPUTIME_ID);
    return m;
}

int64_t StageTimes::thread_cpu_ns() { return read_ns(CLOCK_THREAD_CPUTIME_ID); }

void StageTimes::end(Step s, const Mark &m, uint64_t helpers_ns)
{
    const Mark e = now();
    const uint64_t cpu = (uint64_t)std::max<int64_t>(0, e.cpu_ns - m.cpu_ns);
    add(s, (uint64_t)std::max<int64_t>(0, e.wall_ns - m.wall_ns), cpu, cpu + helpers_ns);
}

void StageTimes::Series::add(uint64_t v)
{
    if (us.size() < kMaxSamples) {
        if (us.capacity() == 0)
            us.reserve(512);
        us.push_back((uint32_t)std::min<uint64_t>(v, UINT32_MAX));
    }
    n++;
    sum += v;
    max = std::max(max, v);
}

void StageTimes::Series::clear()
{
    us.clear();
    n = sum = max = 0;
}

void StageTimes::add(Step s, uint64_t wall_ns, uint64_t cpu_ns, uint64_t pool_ns)
{
    StepWindow &w = steps_[(int)s];
    w.wall.add(wall_ns / 1000);
    w.cpu.add(cpu_ns / 1000);
    if (s == Step::Pack)
        w.pool.add(pool_ns / 1000);
}

void StageTimes::wrote(size_t bytes, bool frame)
{
    writes_++;
    bytes_ += bytes;
    if (frame)
        frames_++;
}

StageTimes::Summary StageTimes::summarize(std::vector<uint32_t> *v, uint64_t n, uint64_t sum, uint64_t max)
{
    Summary s;
    s.n = n;
    s.max = max;
    if (!n)
        return s;
    s.mean = (sum + n / 2) / n;
    if (v->empty())
        return s;
    /* The nearest rank: the smallest sample at or above 95% of them. */
    const size_t k = std::min(v->size() - 1, (v->size() * 95 + 99) / 100 - 1);
    std::nth_element(v->begin(), v->begin() + (ptrdiff_t)k, v->end());
    s.p95 = (*v)[k];
    return s;
}

bool StageTimes::tick(int64_t now_ms, int64_t loop_cpu_ns, int64_t unix_s)
{
    if (start_ms_ < 0) {
        start_ms_ = now_ms;
        start_cpu_ns_ = loop_cpu_ns;
        return false;
    }
    if (now_ms - start_ms_ < kWindowMs)
        return false;
    bool any = writes_ > 0;
    for (const StepWindow &w : steps_)
        any = any || w.wall.n > 0;
    if (any) {
        char line[256];
        std::string text;
        std::snprintf(line, sizeof line, "window: unix=%lld ms=%lld frames=%llu writes=%llu bytes=%llu loop_cpu_ms=%lld\n",
                      (long long)unix_s, (long long)(now_ms - start_ms_), (unsigned long long)frames_,
                      (unsigned long long)writes_, (unsigned long long)bytes_,
                      (long long)(std::max<int64_t>(0, loop_cpu_ns - start_cpu_ns_) / 1000000));
        text += line;
        for (int i = 0; i < (int)Step::Count; i++) {
            StepWindow &w = steps_[i];
            if (!w.wall.n)
                continue;
            const Summary wall = summarize(&w.wall.us, w.wall.n, w.wall.sum, w.wall.max);
            const Summary cpu = summarize(&w.cpu.us, w.cpu.n, w.cpu.sum, w.cpu.max);
            int n = std::snprintf(line, sizeof line,
                                  "%s: n=%llu wall_mean=%llu wall_p95=%llu wall_max=%llu cpu_mean=%llu cpu_p95=%llu "
                                  "cpu_max=%llu",
                                  step_name((Step)i), (unsigned long long)wall.n, (unsigned long long)wall.mean,
                                  (unsigned long long)wall.p95, (unsigned long long)wall.max,
                                  (unsigned long long)cpu.mean, (unsigned long long)cpu.p95,
                                  (unsigned long long)cpu.max);
            if (w.pool.n) {
                const Summary pool = summarize(&w.pool.us, w.pool.n, w.pool.sum, w.pool.max);
                std::snprintf(line + n, sizeof line - (size_t)n, " pool_mean=%llu pool_p95=%llu pool_max=%llu",
                              (unsigned long long)pool.mean, (unsigned long long)pool.p95,
                              (unsigned long long)pool.max);
            }
            text += line;
            text += '\n';
        }
        windows_.push_back(std::move(text));
        if (windows_.size() > kKeep)
            windows_.pop_front();
        text_.clear();
        for (const std::string &w : windows_) {
            if (!text_.empty())
                text_ += '\n';
            text_ += w;
        }
    }
    for (StepWindow &w : steps_) {
        w.wall.clear();
        w.cpu.clear();
        w.pool.clear();
    }
    frames_ = writes_ = bytes_ = 0;
    start_ms_ = now_ms;
    start_cpu_ns_ = loop_cpu_ns;
    return any;
}

}  // namespace crs
