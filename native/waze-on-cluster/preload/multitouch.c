// SPDX-License-Identifier: MIT
// Copyright (c) 2026 MareXcodemaster and contributors
/* Adapted from MareXcodemaster's patch/multitouch.c (MIT). */
#include "multitouch.h"

#include <stdbool.h>
#include <stddef.h>
#include <string.h>

enum {
    CONTACTS = 2,
    SLOT_BYTES = 6,
    REPORT_BYTES = CONTACTS * SLOT_BYTES,
    FACTORY_DESCRIPTOR_BYTES = 62,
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
};

_Static_assert(sizeof(struct contact) == 12, "unexpected iDrive contact layout");
_Static_assert(offsetof(struct touch_event, begin) == 8, "unexpected iDrive event layout");

typedef int send_report_fn(void *, uint32_t, const uint8_t *, size_t);

struct slot {
    bool valid, active;
    uint8_t id;
    uint16_t x, y;
};

static register_hid_fn *register_hid;
static struct slot slots[CONTACTS];
static void *owner;
static uint16_t width = 1920;
static uint16_t height = 720;
static uint8_t previous[REPORT_BYTES];
static bool previous_valid;

void mt_set_register(register_hid_fn *registration)
{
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

static void emit(uint8_t *sink)
{
    uint8_t report[REPORT_BYTES];
    void *connection;

    for (unsigned i = 0; i < CONTACTS; ++i) {
        const struct slot *slot = &slots[i];
        uint8_t *out = report + i * SLOT_BYTES;

        out[0] = (uint8_t)(i + 1);
        out[1] = slot->valid && slot->active;
        put16(out + 2, slot->x);
        put16(out + 4, slot->y);
    }

    if (previous_valid && memcmp(previous, report, sizeof report) == 0) {
        return;
    }

    memcpy(&connection, sink + SINK_CONNECTION, sizeof connection);

    if (!connection) {
        return;
    }

    const uint8_t *vtable;
    send_report_fn *send;

    memcpy(&vtable, connection, sizeof vtable);
    memcpy(&send, vtable + SEND_REPORT_VTABLE_OFFSET, sizeof send);
    send(connection, TOUCH_DEVICE_INDEX, report, sizeof report);
    memcpy(previous, report, sizeof report);
    previous_valid = true;
}

static struct slot *slot_for(const struct contact *contact)
{
    struct slot *free_slot = NULL;

    for (unsigned i = 0; i < CONTACTS; ++i) {
        struct slot *slot = &slots[i];

        if (slot->valid && slot->id == contact->id) {
            return slot;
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

static void update_slot(struct slot *slot, const struct contact *contact, uint16_t origin_x, uint16_t origin_y)
{
    slot->x = coordinate(contact->x, origin_x, width);
    slot->y = coordinate(contact->y, origin_y, height);
    slot->active = contact->gesture != GESTURE_RELEASE;
}

void mt_report(void *target, const struct touch_event *event)
{
    if (!target || !event) {
        return;
    }

    uintptr_t begin = (uintptr_t)event->begin;
    uintptr_t end = (uintptr_t)event->end;
    size_t bytes = end - begin;
    size_t count = bytes / sizeof(struct contact);
    uint8_t *sink = target;

    if (end < begin || bytes % sizeof(struct contact) || count > MAX_FRAME_CONTACTS || (count && !begin)) {
        return;
    }

    if (owner != sink) {
        owner = sink;
        previous_valid = false;

        for (unsigned i = 0; i < CONTACTS; ++i) {
            slots[i].valid = false;
        }
    }

    bool released = false;
    uint16_t origin_x = get16(sink + SINK_ORIGIN_X);
    uint16_t origin_y = get16(sink + SINK_ORIGIN_Y);
    const struct contact *deferred[MAX_FRAME_CONTACTS];
    size_t deferred_count = 0;

    if (!count) {
        for (unsigned i = 0; i < CONTACTS; ++i) {
            if (slots[i].valid) {
                slots[i].active = false;
                released = true;
            }
        }
    }

    for (size_t i = 0; i < count; ++i) {
        const struct contact *contact = &event->begin[i];

        if (contact->gesture > GESTURE_MAX) {
            continue;
        }

        struct slot *slot = slot_for(contact);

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

        update_slot(slot, contact, origin_x, origin_y);
        released |= !slot->active;
    }

    emit(sink);

    if (released) {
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

            struct slot *slot = slot_for(deferred[i]);

            if (slot) {
                update_slot(slot, deferred[i], origin_x, origin_y);
            }
        }

        emit(sink);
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

/* The AI-box-tested upstream HID layout uses two fixed transducer slots. */
static const uint8_t finger[] = {
    0x05, 0x0d, 0x09, 0x22, 0xa1, 0x02, 0x05, 0x0d, 0x09, 0x38, 0x75, 0x08, 0x95, 0x01, 0x81, 0x02,
    0x09, 0x33, 0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x01, 0x81, 0x02, 0x75, 0x07, 0x95, 0x01,
    0x81, 0x01, 0x05, 0x01, 0x09, 0x30, 0x15, 0x00, 0x26, 0xff, 0x7f, 0x75, 0x10, 0x95, 0x01, 0x81,
    0x02, 0x09, 0x31, 0x15, 0x00, 0x26, 0xff, 0x7f, 0x75, 0x10, 0x95, 0x01, 0x81, 0x02, 0xc0,
};

void mt_register(void *control, const void *name, uint32_t country,
                 const struct descriptor_vector *original, uint32_t vid, uint32_t pid,
                 const void *device_name, uint32_t index)
{
    if (index != TOUCH_DEVICE_INDEX || !original || !original->begin ||
        (uintptr_t)original->end - (uintptr_t)original->begin != FACTORY_DESCRIPTOR_BYTES) {
        register_hid(control, name, country, original, vid, pid, device_name, index);

        return;
    }

    static const uint8_t header[] = {0x05, 0x0d, 0x09, 0x04, 0xa1, 0x01};
    uint8_t descriptor[sizeof header + CONTACTS * sizeof finger + 1];
    uint8_t *out = descriptor + sizeof header;

    width = get16(original->begin + 0x27);
    height = get16(original->begin + 0x34);
    memcpy(descriptor, header, sizeof header);

    for (unsigned i = 0; i < CONTACTS; ++i) {
        memcpy(out, finger, sizeof finger);
        put16(out + 41, width);
        put16(out + 54, height);
        out += sizeof finger;
    }

    *out = 0xc0;

    const struct descriptor_vector replacement = {descriptor, out + 1, out + 1};

    /* The upstream caller observed that factory registration copies the vector synchronously. */
    register_hid(control, name, country, &replacement, vid, pid, device_name, index);
}
