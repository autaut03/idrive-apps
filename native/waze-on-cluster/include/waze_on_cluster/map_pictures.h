// SPDX-License-Identifier: MPL-2.0
// Copyright (C) 2026 Robert Nisipeanu
/* The phone's map as Maps on cluster decodes it, for native tools
 * (README.md "The map's pictures"): copy this file into yours. C++11, no
 * dependencies, no copy of the pixels.
 *
 *   woc::MapPictures map;
 *   for (;;) {
 *       if (!map.connected() && !map.connect()) { sleep(2); continue; }
 *       pollfd p = {map.fd(), POLLIN, 0};
 *       poll(&p, 1, -1);
 *       woc::MapPicture pic;
 *       if (map.read(&pic)) {
 *           ... use pic ...
 *           if (!map.intact(pic)) { ... overwritten meanwhile: drop the result ... }
 *       } else if (!map.connected()) {
 *           sleep(2);
 *       }
 *   }
 *
 * The pixels stay for three more pictures, about 100 ms: use them or copy
 * them at once. */
#ifndef WAZE_ON_CLUSTER_MAP_PICTURES_H
#define WAZE_ON_CLUSTER_MAP_PICTURES_H

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <string>

namespace woc {

/* Full-range BT.601 4:2:0. Every plane's rows are stride bytes apart; y is
 * w x h, u and v are w/2 x h/2. */
struct MapPicture {
    uint64_t seq = 0, id = 0;
    int64_t time_ms = 0;               /* CLOCK_MONOTONIC */
    uint32_t w = 0, h = 0, stride = 0;
    const uint8_t *y = nullptr, *u = nullptr, *v = nullptr;
    /* part_w not 0: only this part of the map, scaled to w x h. */
    uint32_t part_x = 0, part_y = 0, part_w = 0, part_h = 0;
};

class MapPictures {
public:
    MapPictures() {}
    ~MapPictures() { close(); }
    MapPictures(const MapPictures &) = delete;
    MapPictures &operator=(const MapPictures &) = delete;

    /* False while Maps on cluster does not run. After that, and after
     * read() finds the connection ended, wait a few seconds to try again. */
    bool connect(const char *path = "/run/waze-on-cluster/pictures.sock")
    {
        close();
        struct sockaddr_un a;
        memset(&a, 0, sizeof a);
        a.sun_family = AF_UNIX;
        if (strlen(path) >= sizeof a.sun_path)
            return false;
        strcpy(a.sun_path, path);
        fd_ = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (fd_ >= 0 && ::connect(fd_, (struct sockaddr *)&a, sizeof a) == 0)
            return true;
        close();
        return false;
    }
    bool connected() const { return fd_ >= 0; }
    /* For poll(): POLLIN when read() has something. */
    int fd() const { return fd_; }
    /* The phone has a map to show. */
    bool shown() const { return shown_; }

    /* What has come since the last call, without waiting: true with the
     * newest picture, when there is a new one. */
    bool read(MapPicture *out)
    {
        bool got = false;
        char b[4096];
        while (fd_ >= 0) {
            const ssize_t n = recv(fd_, b, sizeof b, MSG_DONTWAIT);
            if (n < 0 && errno == EINTR)
                continue;
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK))
                break;
            if (n <= 0) {
                close();
                return false;
            }
            in_.append(b, (size_t)n);
            size_t nl;
            while ((nl = in_.find('\n')) != std::string::npos) {
                const std::string l = in_.substr(0, nl);
                in_.erase(0, nl + 1);
                if (l.find("\"ev\":\"hello\"") != std::string::npos) {
                    if (!open_ring(l)) {
                        close();
                        return false;
                    }
                } else if (l.find("\"ev\":\"map\"") != std::string::npos) {
                    shown_ = number(l, "shown") != 0;
                    got = got && shown_;   /* one from before the map went */
                } else if (l.find("\"ev\":\"picture\"") != std::string::npos) {
                    got = (shown_ && picture(l, out)) || got;
                }
            }
        }
        return got;
    }

    /* Whether the picture's pixels were still its own until now. */
    bool intact(const MapPicture &p) const
    {
        if (!ring_ || !p.y)
            return false;
        __atomic_thread_fence(__ATOMIC_ACQUIRE);
        return __atomic_load_n(reinterpret_cast<const uint64_t *>(p.y - pixels_at_), __ATOMIC_RELAXED) == p.seq;
    }

    void close()
    {
        if (ring_)
            munmap(const_cast<uint8_t *>(ring_), size_);
        if (fd_ >= 0)
            ::close(fd_);
        ring_ = nullptr;
        fd_ = -1;
        shown_ = false;
        in_.clear();
    }

private:
    static uint64_t number(const std::string &l, const char *key)
    {
        const std::string k = std::string("\"") + key + "\":";
        const size_t at = l.find(k);
        return at == std::string::npos ? 0 : strtoull(l.c_str() + at + k.size(), nullptr, 10);
    }

    bool open_ring(const std::string &l)
    {
        const std::string k = "\"path\":\"";
        const size_t at = l.find(k), end = at == std::string::npos ? at : l.find('"', at + k.size());
        slots_ = number(l, "slots");
        slot_bytes_ = number(l, "slot_bytes");
        pixels_at_ = number(l, "pixels_at");
        if (ring_ || number(l, "version") != 1 || end == std::string::npos || !slots_ || pixels_at_ < 8 ||
            slot_bytes_ <= pixels_at_)
            return false;
        size_ = slots_ * slot_bytes_;
        const int fd = open(l.substr(at + k.size(), end - at - k.size()).c_str(), O_RDONLY | O_CLOEXEC);
        struct stat st;
        void *p = MAP_FAILED;
        if (fd >= 0 && fstat(fd, &st) == 0 && (uint64_t)st.st_size >= size_)
            p = mmap(nullptr, size_, PROT_READ, MAP_SHARED, fd, 0);
        if (fd >= 0)
            ::close(fd);
        ring_ = p == MAP_FAILED ? nullptr : static_cast<const uint8_t *>(p);
        return ring_ != nullptr;
    }

    bool picture(const std::string &l, MapPicture *out) const
    {
        MapPicture p;
        const uint64_t slot = number(l, "slot"), bytes = number(l, "bytes");
        p.seq = number(l, "seq");
        p.id = number(l, "id");
        p.time_ms = (int64_t)number(l, "time_ms");
        p.w = (uint32_t)number(l, "w");
        p.h = (uint32_t)number(l, "h");
        p.stride = (uint32_t)number(l, "stride");
        p.part_x = (uint32_t)number(l, "part_x");
        p.part_y = (uint32_t)number(l, "part_y");
        p.part_w = (uint32_t)number(l, "part_w");
        p.part_h = (uint32_t)number(l, "part_h");
        if (!ring_ || l.find("\"format\":\"yuv420\"") == std::string::npos || slot >= slots_ ||
            bytes > slot_bytes_ - pixels_at_ || p.stride < p.w || (uint64_t)p.stride * p.h * 3 / 2 > bytes)
            return false;
        p.y = ring_ + slot * slot_bytes_ + pixels_at_;
        p.u = p.y + (size_t)p.stride * p.h;
        p.v = p.u + p.stride / 2;
        *out = p;
        return true;
    }

    int fd_ = -1;
    bool shown_ = false;
    std::string in_;
    const uint8_t *ring_ = nullptr;
    uint64_t slots_ = 0, slot_bytes_ = 0, pixels_at_ = 0, size_ = 0;
};

}  // namespace woc

#endif
