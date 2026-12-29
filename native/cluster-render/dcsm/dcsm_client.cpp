/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "dcsm_client.h"

#include <time.h>

#include <chrono>
#include <set>

namespace dcsm {

namespace {

void put32(std::vector<uint8_t> &b, uint32_t v) {
    for (int s = 24; s >= 0; s -= 8) b.push_back(uint8_t(v >> s));
}
void put64(std::vector<uint8_t> &b, uint64_t v) {
    for (int s = 56; s >= 0; s -= 8) b.push_back(uint8_t(v >> s));
}

// Big-endian reader; bad turns true on the first read past the end.
struct Reader {
    const uint8_t *p;
    size_t n;
    bool bad = false;
    uint64_t take(size_t width) {
        if (bad || n < width) {
            bad = true;
            return 0;
        }
        uint64_t v = 0;
        for (size_t i = 0; i < width; i++) v = (v << 8) | p[i];
        p += width;
        n -= width;
        return v;
    }
    uint32_t u32() { return uint32_t(take(4)); }
    uint64_t u64() { return take(8); }
    ContentId2 content() {
        ContentId2 c;
        c.sceneId = u64();
        c.elementTag = u32();
        return c;
    }
    bool done() const { return !bad && n == 0; }
};

uint64_t monotonic_ns() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return uint64_t(ts.tv_sec) * 1000000000u + uint64_t(ts.tv_nsec);
}

int64_t steady_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

}  // namespace

std::string status_name(uint32_t status) {
    static const char *const names[] = {
        "E_DCSM_OK", "E_DCSM_HANDLE_UNKNOWN", "E_DCSM_REQUESTID_UNKNOWN", "E_DCSM_REQUESTID_INUSE",
        "E_DCSM_CONTENTID_UNKNOWN", "E_DCSM_SLOTID_UNKNOWN", "E_DCSM_PRIOTOOLOW",
        "E_DCSM_CONTENT_ALREADYMAPPED", "E_DCSM_CLIENT_ALREADYREGISTERED"};
    if (status < sizeof names / sizeof names[0]) return names[status];
    return "UNKNOWN(" + std::to_string(status) + ")";
}

namespace wire {

std::vector<uint8_t> content_request(uint64_t client, const ContentId2 &c) {
    std::vector<uint8_t> b;
    put64(b, client);
    put64(b, c.sceneId);
    put32(b, c.elementTag);
    return b;
}

std::vector<uint8_t> map_request(uint64_t client, const ContentId2 &c, uint32_t contentClass,
                                 uint64_t slotId) {
    std::vector<uint8_t> b = content_request(client, c);
    put32(b, contentClass);
    put64(b, slotId);
    return b;
}

std::vector<uint8_t> heartbeat(uint64_t client, uint32_t counter, uint64_t timestamp) {
    std::vector<uint8_t> b;
    put64(b, client);
    put32(b, counter);
    put64(b, timestamp);
    return b;
}

bool status_reply(vsomeip::message_type_e type, vsomeip::return_code_e code, const uint8_t *p, size_t n,
                  uint32_t &status, std::string &text) {
    if (type == vsomeip::message_type_e::MT_RESPONSE && code == vsomeip::return_code_e::E_OK) {
        Reader r{p, n};
        status = r.u32();
        if (r.done()) {
            text = status_name(status);
            return true;
        }
        text = "Dcsm2 status payload: expected 4 bytes, received " + std::to_string(n);
        return false;
    }
    static const char *const names[] = {
        "E_OK", "E_NOT_OK", "E_UNKNOWN_SERVICE", "E_UNKNOWN_METHOD", "E_NOT_READY", "E_NOT_REACHABLE",
        "E_TIMEOUT", "E_WRONG_PROTOCOL_VERSION", "E_WRONG_INTERFACE_VERSION", "E_MALFORMED_MESSAGE",
        "E_WRONG_MESSAGE_TYPE"};
    const unsigned value = unsigned(code);
    const std::string name = value < sizeof names / sizeof names[0] ? names[value]
                                                                   : "return code " + std::to_string(value);
    text = (type == vsomeip::message_type_e::MT_ERROR ? "SOME/IP MT_ERROR " : "SOME/IP MT_RESPONSE ") + name;
    return false;
}

bool fetch_status_change(const uint8_t *p, size_t n, ContentId2 &c, uint32_t &status) {
    Reader r{p, n};
    c = r.content();
    status = r.u32();
    return r.done();
}

bool map_status_change(const uint8_t *p, size_t n, ContentId2 &c, MapStatusTransition &t) {
    Reader r{p, n};
    c = r.content();
    t.initial = r.u32();
    t.final_ = r.u32();
    t.startTime = r.u64();
    t.endTime = r.u64();
    t.hint = r.u32();
    return r.done();
}

bool slot_status_change(const uint8_t *p, size_t n, std::vector<SlotStatus2> &slots) {
    const size_t kSlotSize = 32;  // slotId u64, slotStatus u32, MappingInfo (8+4+4+4)
    Reader r{p, n};
    uint32_t bytes = r.u32();
    if (r.bad || bytes != r.n || bytes % kSlotSize != 0 || bytes / kSlotSize > 1024) return false;
    slots.clear();
    while (r.n > 0) {
        SlotStatus2 s;
        s.slotId = r.u64();
        s.slotStatus = r.u32();
        s.mappingInfo.contentId = r.content();
        s.mappingInfo.contentClass = r.u32();
        s.mappingInfo.mapStatus = r.u32();
        slots.push_back(s);
    }
    return r.done();
}

}  // namespace wire

Client::Client(std::shared_ptr<vsomeip::application> app, uint64_t clientHandle,
               HeartbeatMode heartbeatMode)
    : app_(std::move(app)), clientHandle_(clientHandle), heartbeatMode_(heartbeatMode) {}

Client::~Client() { stop(); }

void Client::start() {
    if (running_.exchange(true)) return;
    app_->register_message_handler(
        kService, kInstance, vsomeip::ANY_METHOD,
        [this](const std::shared_ptr<vsomeip::message> &m) { onMessage(m); });
    app_->register_availability_handler(
        kService, kInstance,
        [this](vsomeip::service_t, vsomeip::instance_t, bool a) { onAvailable(a); }, kMajor,
        vsomeip::ANY_MINOR);
    for (vsomeip::event_t e : {kFetchStatusChange, kMapStatusChange, kSlotStatusChange}) {
        app_->request_event(kService, kInstance, e, std::set<vsomeip::eventgroup_t>{kEventgroup},
                            vsomeip::event_type_e::ET_EVENT,
                            vsomeip::reliability_type_e::RT_RELIABLE);
    }
    // Selective: refusals are reported too, not only acceptances.
    for (vsomeip::event_t e :
         {kFetchStatusChange, kMapStatusChange, kSlotStatusChange, vsomeip::ANY_EVENT}) {
        app_->register_subscription_status_handler(
            kService, kInstance, kEventgroup, e,
            [this](vsomeip::service_t, vsomeip::instance_t, vsomeip::eventgroup_t,
                   vsomeip::event_t event, uint16_t code) {
                if (onSubscription) onSubscription(event, code);
            },
            true);
    }
    app_->request_service(kService, kInstance, kMajor, vsomeip::ANY_MINOR);
    app_->subscribe(kService, kInstance, kEventgroup, kMajor);
    heartbeat_ = std::thread([this] { heartbeatLoop(); });
}

void Client::stop() {
    if (!running_.exchange(false)) return;
    heartbeat_.join();
    app_->unsubscribe(kService, kInstance, kEventgroup);
    for (vsomeip::event_t e :
         {kFetchStatusChange, kMapStatusChange, kSlotStatusChange, vsomeip::ANY_EVENT})
        app_->unregister_subscription_status_handler(kService, kInstance, kEventgroup, e);
    app_->release_service(kService, kInstance);
    app_->unregister_availability_handler(kService, kInstance, kMajor, vsomeip::ANY_MINOR);
    app_->unregister_message_handler(kService, kInstance, vsomeip::ANY_METHOD);
}

uint16_t Client::fetch(const ContentId2 &c) {
    return send(kReqFetchContent, wire::content_request(clientHandle_, c), true);
}

uint16_t Client::map(const ContentId2 &c, uint32_t contentClass, uint64_t slotId) {
    return send(kReqMapContent, wire::map_request(clientHandle_, c, contentClass, slotId), true);
}

uint16_t Client::unmap(const ContentId2 &c) {
    return send(kReqUnmapContent, wire::content_request(clientHandle_, c), true);
}

uint16_t Client::unmapAs(uint64_t clientHandle, const ContentId2 &c) {
    return send(kReqUnmapContent, wire::content_request(clientHandle, c), true);
}

uint16_t Client::unfetch(const ContentId2 &c) {
    return send(kReqUnfetchContent, wire::content_request(clientHandle_, c), true);
}

void Client::requestSlotStatus() { send(kReqSlotStatusUpdate, {}, false); }

uint16_t Client::send(vsomeip::method_t method, const uint8_t *data, size_t len, bool expectReply) {
    auto rt = vsomeip::runtime::get();
    std::shared_ptr<vsomeip::message> m = rt->create_request(true);
    m->set_service(kService);
    m->set_instance(kInstance);
    m->set_method(method);
    m->set_interface_version(kMajor);
    if (!expectReply) m->set_message_type(vsomeip::message_type_e::MT_REQUEST_NO_RETURN);
    std::shared_ptr<vsomeip::payload> body = rt->create_payload();
    body->set_data(data, static_cast<vsomeip::length_t>(len));
    m->set_payload(body);
    app_->send(m);
    // vsomeip gives a request its session as it sends it
    return m->get_session();
}

uint16_t Client::send(vsomeip::method_t method, const std::vector<uint8_t> &payload, bool expectReply) {
    return send(method, payload.data(), payload.size(), expectReply);
}

void Client::onAvailable(bool available) {
    if (available_.load() == available) return;
    if (available) {
        std::lock_guard<std::mutex> l(hbMutex_);
        hb_ = HeartbeatTracker();
    }
    available_ = available;
    if (onAvailability) onAvailability(available);
    if (available) requestSlotStatus();
}

void Client::onMessage(const std::shared_ptr<vsomeip::message> &m) {
    std::shared_ptr<vsomeip::payload> body = m->get_payload();
    const uint8_t *p = body ? body->get_data() : nullptr;
    size_t n = body ? body->get_length() : 0;
    ContentId2 c;

    switch (m->get_message_type()) {
    case vsomeip::message_type_e::MT_NOTIFICATION: {
        bool decoded = false;
        if (m->get_method() == kSlotStatusChange) {
            std::vector<SlotStatus2> slots;
            decoded = wire::slot_status_change(p, n, slots);
            if (decoded && onSlots) onSlots(slots);
        } else if (m->get_method() == kMapStatusChange) {
            MapStatusTransition t;
            decoded = wire::map_status_change(p, n, c, t);
            if (decoded && onMapStatus) onMapStatus(c, t);
        } else if (m->get_method() == kFetchStatusChange) {
            uint32_t s;
            decoded = wire::fetch_status_change(p, n, c, s);
            if (decoded && onFetchStatus) onFetchStatus(c, s);
        }
        if (!decoded && onUndecoded) onUndecoded(m->get_method(), p, n);
        break;
    }
    case vsomeip::message_type_e::MT_RESPONSE:
    case vsomeip::message_type_e::MT_ERROR: {
        if (m->get_method() == kHeartbeat) {
            onHeartbeatReply(m, n);
            break;
        }
        if (onReply) {
            uint32_t status = 0;
            std::string text;
            const bool ok = wire::status_reply(m->get_message_type(), m->get_return_code(), p, n, status, text);
            onReply(m->get_method(), m->get_session(), ok, status, text);
        }
        break;
    }
    default:
        break;
    }
}

// Sends heartbeat(clientID, counter, CLOCK_MONOTONIC ns) while Dcsm2 is
// available, the counter counting up from 0, as HmiMain3D does. The loop
// sleeps rather than waiting on a condition variable: on the iDrive 7 unit
// the system libstdc++ creates condition variables on CLOCK_MONOTONIC while
// a timed wait compiled from the build toolchain's headers passes a
// CLOCK_REALTIME deadline, so the wait would not return for decades.
void Client::heartbeatLoop() {
    uint32_t counter = 0;
    uint8_t buf[20];
    for (int i = 0; i < 8; i++)
        buf[i] = uint8_t(clientHandle_ >> (56 - 8 * i));
    while (running_) {
        if (available_) {
            bool request = false;
            int64_t sentMs = steady_ms();
            if (heartbeatMode_ == HeartbeatMode::kRequest) {
                std::lock_guard<std::mutex> l(hbMutex_);
                request = !hb_.refused();
                if (request) hb_.sent(sentMs);
            }
            const uint32_t c = counter++;
            const uint64_t ts = monotonic_ns();
            for (int i = 0; i < 4; i++)
                buf[8 + i] = uint8_t(c >> (24 - 8 * i));
            for (int i = 0; i < 8; i++)
                buf[12 + i] = uint8_t(ts >> (56 - 8 * i));
            const uint16_t session = send(kHeartbeat, buf, sizeof buf, request);
            if (request) {
                {
                    std::lock_guard<std::mutex> l(hbMutex_);
                    if (session) hb_.session(session, sentMs);
                }
                checkHeartbeatSilence();
            }
        }
        std::this_thread::sleep_for(kHeartbeatPeriod);
    }
}

int64_t Client::takeSlowestHeartbeatReplyMs() {
    std::lock_guard<std::mutex> l(hbMutex_);
    return hb_.takeSlowestReplyMs();
}

HeartbeatStats Client::heartbeatStats() const {
    std::lock_guard<std::mutex> l(hbMutex_);
    return hb_.stats(steady_ms());
}

void Client::onHeartbeatReply(const std::shared_ptr<vsomeip::message> &m, size_t length) {
    std::lock_guard<std::mutex> report(hbReportMutex_);
    HeartbeatReport r;
    bool tell;
    {
        std::lock_guard<std::mutex> l(hbMutex_);
        const int64_t now = steady_ms();
        tell = hb_.reply(now, uint8_t(m->get_message_type()), uint8_t(m->get_return_code()),
                         length, &r);
        if (m->get_session()) hb_.replied(m->get_session(), now);
    }
    if (tell && onHeartbeat) onHeartbeat(r);
}

void Client::checkHeartbeatSilence() {
    std::lock_guard<std::mutex> report(hbReportMutex_);
    HeartbeatReport r;
    bool tell;
    {
        std::lock_guard<std::mutex> l(hbMutex_);
        tell = hb_.check(steady_ms(), &r);
    }
    if (tell && onHeartbeat) onHeartbeat(r);
}

void HeartbeatTracker::sent(int64_t nowMs) {
    if (firstSentMs_ < 0) firstSentMs_ = nowMs;
    sent_++;
}

void HeartbeatTracker::took(int64_t ms) {
    if (ms > slowestMs_) slowestMs_ = ms;
}

void HeartbeatTracker::session(uint16_t session, int64_t sentMs) {
    // a reply slower than kReplyKeptMs is not timed; sessions wrap after 65535
    for (auto *m : {&pending_, &early_})
        for (auto it = m->begin(); it != m->end();)
            it = sentMs - it->second > kReplyKeptMs ? m->erase(it) : std::next(it);
    auto e = early_.find(session);
    if (e != early_.end()) {
        took(e->second - sentMs);
        early_.erase(e);
        return;
    }
    pending_[session] = sentMs;
}

void HeartbeatTracker::replied(uint16_t session, int64_t nowMs) {
    auto p = pending_.find(session);
    if (p == pending_.end()) {
        if (early_.size() < 64) early_[session] = nowMs;
        return;
    }
    took(nowMs - p->second);
    pending_.erase(p);
}

int64_t HeartbeatTracker::takeSlowestReplyMs() {
    const int64_t v = slowestMs_;
    slowestMs_ = -1;
    return v;
}

HeartbeatStats HeartbeatTracker::stats(int64_t nowMs) const {
    HeartbeatStats s;
    s.sent = sent_;
    s.replies = replies_;
    s.badReplies = badReplies_;
    s.sinceReplyMs = lastReplyMs_ < 0 ? -1 : nowMs - lastReplyMs_;
    return s;
}

// The KOMBI answers a heartbeat REQUEST with an empty E_OK RESPONSE. Any
// other return code, or an ERROR, means it did not take the heartbeat: more
// requests would starve its watchdog, so the stock form takes over.
bool HeartbeatTracker::reply(int64_t nowMs, uint8_t messageType, uint8_t returnCode,
                             size_t length, HeartbeatReport *r) {
    int64_t previous = lastReplyMs_;
    lastReplyMs_ = nowMs;
    replies_++;
    bool resumed = silent_;
    silent_ = false;
    bool taken = messageType == uint8_t(vsomeip::message_type_e::MT_RESPONSE) &&
                 returnCode == uint8_t(vsomeip::return_code_e::E_OK);
    if (taken && length != 0) badReplies_++;
    r->stats = stats(nowMs);
    r->stats.sinceReplyMs = previous < 0 ? -1 : nowMs - previous;
    r->messageType = messageType;
    r->returnCode = returnCode;
    r->length = uint32_t(length);
    if (!taken) {
        if (refused_) return false;
        refused_ = true;
        r->event = HeartbeatReport::kRefused;
        return true;
    }
    if (length != 0) {
        if (!badReported_) {
            badReported_ = true;
            r->event = HeartbeatReport::kBadReply;
            return true;
        }
    } else if (!answered_) {
        answered_ = true;
        r->event = HeartbeatReport::kFirstReply;
        return true;
    }
    if (!resumed) return false;
    r->event = HeartbeatReport::kResumed;
    return true;
}

bool HeartbeatTracker::check(int64_t nowMs, HeartbeatReport *r) {
    if (refused_ || silent_ || sent_ == 0) return false;
    int64_t from = lastReplyMs_ >= 0 ? lastReplyMs_ : firstSentMs_;
    if (nowMs - from < kHeartbeatSilence.count()) return false;
    silent_ = true;
    *r = HeartbeatReport();
    r->event = HeartbeatReport::kSilent;
    r->stats = stats(nowMs);
    return true;
}

}  // namespace dcsm
