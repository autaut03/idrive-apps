/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* Where a video layer's upload spends its time, step by step, in windows of
 * kWindowMs: for each step the samples' count and the mean, 95th percentile
 * and largest of their wall time and of the CPU time of the thread that ran
 * them (CLOCK_THREAD_CPUTIME_ID), and the frames, writes and bytes the
 * window's flushes carried. The packing's samples also have the CPU time of
 * every packing thread together. The last kKeep windows that had samples are
 * kept, oldest first; a window without any is not.
 *
 * The steps (README.md "Stage timing"): take, tiles, trim, pack, map, write
 * and stage of video layers, and every target's flush. All run on the
 * service's loop thread; the packing also on its pool. A sample costs two
 * clock reads at its start and two at its end. */
#ifndef CRS_STAGE_TIMES_H
#define CRS_STAGE_TIMES_H

#include <stddef.h>
#include <stdint.h>

#include <deque>
#include <string>
#include <vector>

namespace crs {

enum class Step { Take, Tiles, Trim, Pack, Map, Write, Stage, Flush, Count };

class StageTimes {
public:
    static const int64_t kWindowMs = 10000;
    static const size_t kKeep = 30;
    /* Samples a step keeps a window for its percentile; past them the
     * count, mean and largest still take every sample. */
    static const size_t kMaxSamples = 4096;

    /* The clocks at a step's start. */
    struct Mark {
        int64_t wall_ns = 0, cpu_ns = 0;
    };
    static Mark now();
    /* The calling thread's CPU time, in ns. */
    static int64_t thread_cpu_ns();

    /* The step that started at m on this thread ends now; helpers_ns: the
     * CPU time other threads spent on it (the packing's pool). */
    void end(Step s, const Mark &m, uint64_t helpers_ns = 0);
    /* One sample of step s, in ns; pool_ns: the CPU time of every thread it
     * ran on, kept for the packing. */
    void add(Step s, uint64_t wall_ns, uint64_t cpu_ns, uint64_t pool_ns = 0);
    /* A write that a flush carried: bytes, and whether it was a new frame. */
    void wrote(size_t bytes, bool frame);

    /* Called at least once a second on the loop thread: closes the window
     * once kWindowMs have passed since it started, given the loop thread's
     * CPU time (ns) and the time of day (Unix seconds). True when that
     * added a window to text(). */
    bool tick(int64_t now_ms, int64_t loop_cpu_ns, int64_t unix_s);
    /* The kept windows (README.md "Stage timing"). */
    const std::string &text() const { return text_; }

    struct Summary {
        uint64_t n = 0, mean = 0, p95 = 0, max = 0;
    };
    /* Of the samples (µs) whose count is n, sum and largest max: the
     * percentile from those kept (v, reordered). */
    static Summary summarize(std::vector<uint32_t> *v, uint64_t n, uint64_t sum, uint64_t max);

private:
    struct Series {
        std::vector<uint32_t> us;
        uint64_t n = 0, sum = 0, max = 0;
        void add(uint64_t us);
        void clear();
    };
    struct StepWindow {
        Series wall, cpu, pool;
    };
    StepWindow steps_[(int)Step::Count];
    uint64_t frames_ = 0, writes_ = 0, bytes_ = 0;
    int64_t start_ms_ = -1, start_cpu_ns_ = 0;
    std::deque<std::string> windows_;
    std::string text_;
};

const char *step_name(Step s);

}  // namespace crs

#endif
