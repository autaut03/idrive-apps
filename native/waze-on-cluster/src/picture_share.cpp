// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
#include "picture_share.h"

#include <cerrno>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <grp.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include "log.h"

namespace woc {

namespace {

/* Mode and group of a path or descriptor made for the readers. */
bool give(const std::string &path, const std::string &group, mode_t mode)
{
    if (!group.empty()) {
        const struct group *g = getgrnam(group.c_str());
        if (!g || chown(path.c_str(), (uid_t)-1, g->gr_gid) != 0)
            return false;
    }
    return chmod(path.c_str(), mode) == 0;
}

/* Who a client is, for the log. */
std::string peer(int fd)
{
    struct ucred c;
    socklen_t n = sizeof c;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &c, &n) != 0)
        return "unknown";
    char name[64] = "?";
    if (FILE *f = std::fopen(("/proc/" + std::to_string(c.pid) + "/comm").c_str(), "r")) {
        if (std::fgets(name, sizeof name, f))
            name[std::strcspn(name, "\n")] = 0;
        std::fclose(f);
    }
    return std::string(name) + " (pid " + std::to_string(c.pid) + ", uid " + std::to_string(c.uid) + ")";
}

}  // namespace

PictureShare::~PictureShare()
{
    for (const Client &c : clients_)
        close(c.fd);
    close_ring();
    if (listen_fd_ >= 0) {
        close(listen_fd_);
        unlink((path_ + ".sock").c_str());
    }
}

bool PictureShare::listen(std::string *err)
{
    const std::string sock = path_ + ".sock";
    struct sockaddr_un addr;
    std::memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    if (sock.size() >= sizeof addr.sun_path) {
        *err = "socket path too long";
        return false;
    }
    std::strcpy(addr.sun_path, sock.c_str());
    unlink(sock.c_str());
    unlink(path_.c_str());   /* a run's that ended without removing it */
    const int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0 || bind(fd, (struct sockaddr *)&addr, sizeof addr) != 0 || !give(sock, group_, 0660) ||
        ::listen(fd, 16) != 0) {
        *err = sock + ": " + std::strerror(errno);
        if (fd >= 0) {
            close(fd);
            unlink(sock.c_str());
        }
        return false;
    }
    listen_fd_ = fd;
    return true;
}

void PictureShare::poll_fds(std::vector<pollfd> *fds) const
{
    /* a negative descriptor is passed over */
    fds->push_back(pollfd{full_ ? -1 : listen_fd_, POLLIN, 0});
    for (const Client &c : clients_)
        fds->push_back(pollfd{c.fd, 0, 0});   /* only its end: a client says nothing */
}

void PictureShare::poll(const std::vector<pollfd> &fds, size_t first)
{
    for (size_t i = clients_.size(); i-- > 0;)
        if (fds[first + 1 + i].revents & (POLLHUP | POLLERR))
            drop(i);
    if (fds[first].revents & POLLIN)
        accept_client();
}

void PictureShare::accept_client()
{
    const int fd = accept4(listen_fd_, nullptr, nullptr, SOCK_CLOEXEC | SOCK_NONBLOCK);
    if (fd < 0) {
        full_ = !clients_.empty() && (errno == EMFILE || errno == ENFILE);
        return;
    }
    std::string err;
    if (!ring_ && !open_ring(&err)) {
        log_warn("pictures: %s: %s", path_.c_str(), err.c_str());
        close(fd);
        return;
    }
    clients_.push_back(Client{fd, peer(fd)});
    log_info("pictures: read by %s", clients_.back().who.c_str());
    const std::string hello = "{\"ev\":\"hello\",\"version\":1,\"path\":\"" + path_ + "\",\"slots\":" +
                              std::to_string(kSlots) + ",\"slot_bytes\":" + std::to_string(kSlotBytes) +
                              ",\"pixels_at\":" + std::to_string(kPixelsAt) + "}\n";
    if (!send(fd, hello + map_line() + (shown_ ? picture_ : std::string())))
        drop(clients_.size() - 1);
}

bool PictureShare::open_ring(std::string *err)
{
    const size_t size = kSlots * kSlotBytes;
    unlink(path_.c_str());
    const int fd = open(path_.c_str(), O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    /* its memory taken now: a write to the mapping can't fail later */
    int e = fd < 0 ? errno : posix_fallocate(fd, 0, (off_t)size);
    void *p = MAP_FAILED;
    if (!e) {
        p = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
        if (p == MAP_FAILED || !give(path_, group_, 0640))
            e = errno;
    }
    if (fd >= 0)
        close(fd);
    if (e) {
        *err = std::strerror(e);
        if (p != MAP_FAILED)
            munmap(p, size);
        if (fd >= 0)
            unlink(path_.c_str());
        return false;
    }
    ring_ = static_cast<uint8_t *>(p);
    return true;
}

void PictureShare::close_ring()
{
    if (!ring_)
        return;
    munmap(ring_, kSlots * kSlotBytes);
    unlink(path_.c_str());
    ring_ = nullptr;
    seq_ = told_ = 0;
    picture_.clear();
    shown_ = false;
}

void PictureShare::put(const std::vector<uint8_t> &atlas, uint32_t w, uint32_t h, const OutputPart &part, uint64_t id,
                       int64_t now_ms)
{
    if (!ring_ || atlas.size() != (size_t)w * h * 3 / 2 || atlas.size() > kSlotBytes - kPixelsAt)
        return;
    const unsigned slot = (unsigned)(++seq_ % kSlots);
    uint8_t *at = ring_ + slot * kSlotBytes;
    uint64_t *seq = reinterpret_cast<uint64_t *>(at);
    /* The full fences order the number against memcpy's stores, whatever
     * kind of store it picks. */
    __atomic_store_n(seq, (uint64_t)0, __ATOMIC_RELAXED);
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
    std::memcpy(at + kPixelsAt, atlas.data(), atlas.size());
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
    __atomic_store_n(seq, seq_, __ATOMIC_RELEASE);

    char line[320];
    int n = std::snprintf(line, sizeof line,
                          "{\"ev\":\"picture\",\"seq\":%llu,\"slot\":%u,\"id\":%llu,\"time_ms\":%lld,"
                          "\"format\":\"yuv420\",\"w\":%u,\"h\":%u,\"stride\":%u,\"bytes\":%zu",
                          (unsigned long long)seq_, slot, (unsigned long long)id, (long long)now_ms, w, h, w,
                          atlas.size());
    if (part.set())
        n += std::snprintf(line + n, sizeof line - (size_t)n,
                           ",\"part_x\":%u,\"part_y\":%u,\"part_w\":%u,\"part_h\":%u", part.x, part.y, part.w, part.h);
    picture_.assign(line, (size_t)n);
    picture_ += "}\n";
}

std::string PictureShare::map_line() const
{
    return std::string("{\"ev\":\"map\",\"shown\":") + (shown_ ? "1" : "0") + "}\n";
}

void PictureShare::set_shown(bool shown)
{
    std::string lines;
    if (shown != shown_) {
        shown_ = shown;
        lines = map_line();
        if (!shown) {   /* what it showed is not the map's next picture */
            picture_.clear();
            told_ = seq_;
        }
    }
    if (shown_ && told_ != seq_) {
        told_ = seq_;
        lines += picture_;
    }
    if (!lines.empty())
        send_all(lines);
}

bool PictureShare::send(int fd, const std::string &line) const
{
    return ::send(fd, line.data(), line.size(), MSG_NOSIGNAL) == (ssize_t)line.size();
}

void PictureShare::send_all(const std::string &line)
{
    for (size_t i = clients_.size(); i-- > 0;)
        if (!send(clients_[i].fd, line))
            drop(i);
}

void PictureShare::drop(size_t i)
{
    log_info("pictures: %s left", clients_[i].who.c_str());
    close(clients_[i].fd);
    clients_.erase(clients_.begin() + (long)i);
    full_ = false;
    if (clients_.empty())
        close_ring();
}

}  // namespace woc
