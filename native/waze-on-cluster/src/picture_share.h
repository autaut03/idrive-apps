// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* PictureShare: the map's decoded pictures for other tools and apps
 * (README.md "The map's pictures"), so none decodes the stream again.
 *
 * Each picture is copied once into a ring of kSlots slots in a file in RAM,
 * however many read it. A client connects to the socket, is told the file's
 * path, and gets one line of JSON for each picture. The file and the copies
 * exist only while a client is connected.
 *
 * No reader is waited for. A slot starts with the sequence number of its
 * picture, 0 while one is written: a reader that finds its picture's number
 * there after using the pixels had them whole. A client that leaves its
 * socket full is dropped.
 *
 * Only pictures made for the map are shared: a client never makes the
 * decoder do more. Main thread only. */
#ifndef WOC_PICTURE_SHARE_H
#define WOC_PICTURE_SHARE_H

#include <poll.h>
#include <stddef.h>
#include <stdint.h>

#include <string>
#include <vector>

#include "map_rect.h"

namespace woc {

class PictureShare {
public:
    static const unsigned kSlots = 4;
    static const size_t kPixelsAt = 64;
    /* The largest picture is a 1920x720 layout's; whole pages a slot. */
    static const size_t kSlotBytes = (kPixelsAt + 1920u * 720 * 3 / 2 + 4095) / 4096 * 4096;

    /* The socket <base>.sock and the file <base>, for group. */
    PictureShare(const std::string &base, const std::string &group) : path_(base), group_(group) {}
    ~PictureShare();
    PictureShare(const PictureShare &) = delete;
    PictureShare &operator=(const PictureShare &) = delete;

    bool listen(std::string *err);

    /* For poll(): the listening socket and each client's, appended; then
     * what came on them, from fds[first..]. */
    void poll_fds(std::vector<pollfd> *fds) const;
    void poll(const std::vector<pollfd> &fds, size_t first);

    /* Someone reads: pictures are to be put. */
    bool wanted() const { return !clients_.empty(); }
    /* No picture yet since the first client came or the map went. */
    bool empty() const { return picture_.empty(); }
    /* The newest picture, a w x h atlas (yuv_atlas.h), copied; told to the
     * clients by the next set_shown(true). part: the part of the frame it is
     * (unset: all of it). */
    void put(const std::vector<uint8_t> &atlas, uint32_t w, uint32_t h, const OutputPart &part, uint64_t id,
             int64_t now_ms);
    /* The stream has a map to show, or not. */
    void set_shown(bool shown);

private:
    void accept_client();
    bool open_ring(std::string *err);
    void close_ring();
    std::string map_line() const;
    void drop(size_t i);
    bool send(int fd, const std::string &line) const;
    void send_all(const std::string &line);

    std::string path_, group_;
    int listen_fd_ = -1;
    bool full_ = false;          /* no descriptor for another client, until one leaves */
    struct Client {
        int fd;
        std::string who;   /* for the log */
    };
    std::vector<Client> clients_;
    uint8_t *ring_ = nullptr;
    uint64_t seq_ = 0;           /* the newest picture's; 0: none */
    uint64_t told_ = 0;          /* the last one the clients were told of */
    std::string picture_;        /* the newest picture's line; empty: none */
    bool shown_ = false;
};

}  // namespace woc

#endif
