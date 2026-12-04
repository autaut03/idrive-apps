// SPDX-License-Identifier: MIT
// Copyright (c) 2026 MareXcodemaster and contributors
#ifndef MGU_MULTITOUCH_TOUCH_H
#define MGU_MULTITOUCH_TOUCH_H

#include <stdint.h>

struct contact {
    uint8_t id, pad;
    uint16_t x, y, pressure;
    uint32_t gesture;
};

struct touch_event {
    uint32_t time, pad;
    const struct contact *begin, *end, *capacity;
    uint32_t source;
};

struct descriptor_vector {
    const uint8_t *begin, *end, *capacity;
};

typedef void register_hid_fn(void *, const void *, uint32_t, const struct descriptor_vector *,
                             uint32_t, uint32_t, const void *, uint32_t);

void mt_set_register(register_hid_fn *registration);
void mt_report(void *sink, const struct touch_event *event);
register_hid_fn mt_register;

#endif
