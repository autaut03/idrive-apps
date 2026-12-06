// SPDX-License-Identifier: MIT
// Copyright (c) 2026 MareXcodemaster and contributors
/* Adapted from MareXcodemaster's patch/multitouch.c (MIT). */
#include "multitouch.h"

#include <errno.h>
#include <pthread.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

enum {
    CONTACTS = 2,
    SLOT_BYTES = 6,
    REPORT_BYTES = CONTACTS * SLOT_BYTES,
    FACTORY_DESCRIPTOR_BYTES = 62,
    FINGER_X_MAX = 39,
    FINGER_Y_MAX = 52,
    SINK_CONNECTION = 0x18,
    SINK_LAST_CONTACT = 0x20,
    SINK_HAS_CONTACT = 0x2c,
    SINK_ORIGIN_X = 0x40,
    SINK_ORIGIN_Y = 0x42,
    SINK_TOUCH_ACTIVE = 0x4a,
    SEND_REPORT_VTABLE_OFFSET = 0xc0,
    TOUCH_DEVICE_INDEX = 1,
    GESTURE_RELEASE = 1,
    GESTURE_MAX = 2,
    MAX_FRAME_CONTACTS = 32,
    MAX_TRIAL_RECEIVERS = 8,
};

_Static_assert(sizeof(struct contact) == 12, "unexpected iDrive contact layout");
_Static_assert(offsetof(struct touch_event, begin) == 8, "unexpected iDrive event layout");

typedef int send_report_fn(void *, uint32_t, const uint8_t *, size_t);

struct slot {
    bool valid, active;
    uint8_t id;
    uint16_t x, y;
};

struct receiver {
    void *connection;
    void *sink;
    uint16_t width, height;
    struct slot slots[CONTACTS];
    uint8_t previous[REPORT_BYTES];
    bool previous_valid;
};

static touch_report_fn *factory_report;
static register_hid_fn *register_hid;
static struct receiver receivers[MAX_TRIAL_RECEIVERS];
static pthread_mutex_t touch_lock = PTHREAD_MUTEX_INITIALIZER;

/* Trial callers hold touch_lock. Keep input diagnostics to one line per outcome. */
static void log_once(bool *logged, const char *message)
{
    if (*logged) {
        return;
    }

    int saved = errno;

    *logged = true;
    (void)!write(STDERR_FILENO, message, strlen(message));
    errno = saved;
}

void mt_set_factory(touch_report_fn *report, register_hid_fn *registration)
{
    factory_report = report;
    register_hid = registration;
}

static uint16_t coordinate(uint16_t raw, uint16_t origin, uint16_t maximum)
{
    int relative = (int)raw - origin;

    if (relative < 0) {
        return 0;
    }

    return relative > maximum ? maximum : (uint16_t)relative;
}

static void put16(uint8_t *out, uint16_t value)
{
    out[0] = (uint8_t)value;
    out[1] = (uint8_t)(value >> 8);
}

static uint16_t get16(const uint8_t *in)
{
    return (uint16_t)(in[0] | in[1] << 8);
}

static bool emit(struct receiver *receiver)
{
    uint8_t report[REPORT_BYTES];

    for (unsigned i = 0; i < CONTACTS; ++i) {
        const struct slot *slot = &receiver->slots[i];
        uint8_t *out = report + i * SLOT_BYTES;

        out[0] = (uint8_t)i;
        out[1] = slot->valid && slot->active;
        put16(out + 2, slot->x);
        put16(out + 4, slot->y);
    }

    if (receiver->previous_valid && memcmp(receiver->previous, report, sizeof report) == 0) {
        return true;
    }

    const uint8_t *vtable;
    send_report_fn *send;
    static bool logged_success, logged_failure;

    memcpy(&vtable, receiver->connection, sizeof vtable);
    memcpy(&send, vtable + SEND_REPORT_VTABLE_OFFSET, sizeof send);

    int status = send(receiver->connection, TOUCH_DEVICE_INDEX, report, sizeof report);

    if (status) {
        if (!logged_failure) {
            char message[96];

            snprintf(message, sizeof message, "wocpatch: multitouch report rejected by the local SDK (0x%08x)\n",
                     (unsigned)status);
            log_once(&logged_failure, message);
        }

        return false;
    }

    log_once(&logged_success, "wocpatch: multitouch report accepted by the local SDK\n");
    memcpy(receiver->previous, report, sizeof report);
    receiver->previous_valid = true;

    return true;
}

static struct slot *slot_for(struct slot slots[CONTACTS], const struct contact *contact)
{
    struct slot *free_slot = NULL;

    for (unsigned i = 0; i < CONTACTS; ++i) {
        struct slot *slot = &slots[i];

        if (slot->valid && slot->id == contact->id) {
            return slot->active || contact->gesture == GESTURE_RELEASE ? slot : NULL;
        }

        if (!slot->valid && !free_slot) {
            free_slot = slot;
        }
    }

    if (!free_slot || contact->gesture == GESTURE_RELEASE) {
        return NULL;
    }

    free_slot->valid = true;
    free_slot->id = contact->id;

    return free_slot;
}

static void update_slot(struct receiver *receiver, struct slot *slot, const struct contact *contact,
                        uint16_t origin_x, uint16_t origin_y)
{
    slot->x = coordinate(contact->x, origin_x, receiver->width);
    slot->y = coordinate(contact->y, origin_y, receiver->height);
    slot->active = contact->gesture != GESTURE_RELEASE;
}

static void report_contacts(struct receiver *receiver, uint8_t *sink, const struct touch_event *event)
{
    uintptr_t begin = (uintptr_t)event->begin;
    uintptr_t end = (uintptr_t)event->end;
    size_t bytes = end - begin;
    size_t count = bytes / sizeof(struct contact);
    struct slot *slots = receiver->slots;
    static bool logged_contacts, logged_multiple;

    if (end < begin || bytes % sizeof(struct contact) || count > MAX_FRAME_CONTACTS || (count && !begin)) {
        return;
    }

    if (count) {
        log_once(&logged_contacts, "wocpatch: multitouch reporter received a touch frame\n");
    }

    if (count > 1) {
        log_once(&logged_multiple, "wocpatch: multitouch reporter received multiple contacts\n");
    }

    if (receiver->sink != sink) {
        receiver->sink = sink;
        receiver->previous_valid = false;
        memset(slots, 0, sizeof receiver->slots);
    }

    uint16_t origin_x = get16(sink + SINK_ORIGIN_X);
    uint16_t origin_y = get16(sink + SINK_ORIGIN_Y);
    const struct contact *deferred[MAX_FRAME_CONTACTS];
    size_t deferred_count = 0;

    if (!count) {
        for (unsigned i = 0; i < CONTACTS; ++i) {
            if (slots[i].valid) {
                slots[i].active = false;
            }
        }
    }

    for (size_t i = 0; i < count; ++i) {
        const struct contact *contact = &event->begin[i];

        if (contact->gesture > GESTURE_MAX) {
            continue;
        }

        struct slot *slot = slot_for(slots, contact);

        if (!slot) {
            if (contact->gesture != GESTURE_RELEASE) {
                deferred[deferred_count++] = contact;
            } else {
                for (size_t j = 0; j < deferred_count; ++j) {
                    if (deferred[j] && deferred[j]->id == contact->id) {
                        deferred[j] = NULL;
                    }
                }
            }

            continue;
        }

        update_slot(receiver, slot, contact, origin_x, origin_y);
    }

    bool released = false;

    for (unsigned i = 0; i < CONTACTS; ++i) {
        released |= slots[i].valid && !slots[i].active;
    }

    bool delivered = emit(receiver);

    if (released && delivered) {
        for (unsigned i = 0; i < CONTACTS; ++i) {
            if (slots[i].valid && !slots[i].active) {
                slots[i].valid = false;
            }
        }

        /* A new contact in this frame can reuse a slot only after its release was emitted. */
        for (size_t i = 0; i < deferred_count; ++i) {
            if (!deferred[i]) {
                continue;
            }

            struct slot *slot = slot_for(slots, deferred[i]);

            if (slot) {
                update_slot(receiver, slot, deferred[i], origin_x, origin_y);
            }
        }

        emit(receiver);
    }

    bool active = false;

    for (unsigned i = 0; i < CONTACTS; ++i) {
        active |= slots[i].valid && slots[i].active;
    }

    sink[SINK_TOUCH_ACTIVE] = active;

    if (count) {
        memcpy(sink + SINK_LAST_CONTACT, event->begin, sizeof(struct contact));
        sink[SINK_HAS_CONTACT] = 1;
    }
}

static struct receiver *receiver_for(void *connection, bool create)
{
    struct receiver *available = NULL;

    for (size_t i = 0; i < MAX_TRIAL_RECEIVERS; ++i) {
        if (receivers[i].connection == connection) {
            return &receivers[i];
        }

        if (create && !receivers[i].connection && !available) {
            available = &receivers[i];
        }
    }

    return available;
}

void mt_report(void *sink, const struct touch_event *event)
{
    void *connection;
    static bool logged_factory;

    memcpy(&connection, (uint8_t *)sink + SINK_CONNECTION, sizeof connection);
    pthread_mutex_lock(&touch_lock);

    struct receiver *receiver = connection ? receiver_for(connection, false) : NULL;

    if (receiver && event) {
        report_contacts(receiver, sink, event);
    }

    if (!receiver && event && event->begin != event->end) {
        log_once(&logged_factory, "wocpatch: multitouch reporter forwarded a touch frame to the factory reporter\n");
    }

    pthread_mutex_unlock(&touch_lock);

    if (!receiver) {
        factory_report(sink, event);
    }
}

/* One logical finger. Set the 0..1 logical range before declaring the
 * transducer index, so neither slot inherits the preceding Y range. */
static const uint8_t finger[] = {
    0x05, 0x0d, 0x09, 0x22, 0xa1, 0x02,       // Digitizer, Finger, logical collection
    0x15, 0x00, 0x25, 0x01,                   // Logical range for index and touch
    0x09, 0x38, 0x75, 0x08, 0x95, 0x01, 0x81, 0x02, // Transducer index, 8 bits
    0x09, 0x33, 0x75, 0x01, 0x95, 0x01, 0x81, 0x02, // Touch, 1 bit
    0x75, 0x07, 0x95, 0x01, 0x81, 0x01,       // Padding, 7 bits
    0x05, 0x01,                               // Generic Desktop
    0x09, 0x30, 0x15, 0x00, 0x26, 0xff, 0x7f, 0x75, 0x10, 0x95, 0x01, 0x81, 0x02, // X
    0x09, 0x31, 0x15, 0x00, 0x26, 0xff, 0x7f, 0x75, 0x10, 0x95, 0x01, 0x81, 0x02, // Y
    0xc0,
};

void mt_register(void *control, const void *name, uint32_t country,
                 const struct descriptor_vector *original, uint32_t vid, uint32_t pid,
                 const void *device_name, uint32_t index)
{
    if (index != TOUCH_DEVICE_INDEX || !control) {
        register_hid(control, name, country, original, vid, pid, device_name, index);

        return;
    }

    static const uint8_t header[] = {0x05, 0x0d, 0x09, 0x04, 0xa1, 0x01};
    const uint8_t *input = original ? original->begin : NULL;
    bool supported = input && (uintptr_t)original->end - (uintptr_t)input == FACTORY_DESCRIPTOR_BYTES &&
                     !memcmp(input, header, sizeof header) && input[0x26] == 0x26 && input[0x33] == 0x26;
    uint16_t width = supported ? get16(input + 0x27) : 0;
    uint16_t height = supported ? get16(input + 0x34) : 0;
    static bool logged_factory, logged_multitouch;

    pthread_mutex_lock(&touch_lock);

    struct receiver *receiver = receiver_for(control, width && height);

    if (!receiver || !width || !height) {
        if (receiver) {
            memset(receiver, 0, sizeof *receiver);
        }

        register_hid(control, name, country, original, vid, pid, device_name, index);
        log_once(&logged_factory, "wocpatch: multitouch trial kept the factory touch descriptor\n");
        pthread_mutex_unlock(&touch_lock);

        return;
    }

    uint8_t descriptor[sizeof header + CONTACTS * sizeof finger + 1];
    uint8_t *out = descriptor + sizeof header;

    memcpy(descriptor, header, sizeof header);

    for (unsigned i = 0; i < CONTACTS; ++i) {
        memcpy(out, finger, sizeof finger);
        put16(out + FINGER_X_MAX, width);
        put16(out + FINGER_Y_MAX, height);
        out += sizeof finger;
    }

    *out = 0xc0;

    const struct descriptor_vector replacement = {descriptor, out + 1, out + 1};

    /* The upstream caller observed that factory registration copies the vector synchronously. */
    register_hid(control, name, country, &replacement, vid, pid, device_name, index);
    *receiver = (struct receiver){.connection = control, .width = width, .height = height};
    log_once(&logged_multitouch, "wocpatch: multitouch trial supplied the 129-byte two-contact HID descriptor\n");
    pthread_mutex_unlock(&touch_lock);
}
