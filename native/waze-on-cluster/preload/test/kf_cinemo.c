// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A stand-in for Cinemo's CarPlay library as carplay meets it, for the
 * keyframe request (keyframe.c drives it): CinemoCreateCarPlay
 * (ICinemoCarPlay **) makes an object of a class CinemoCarPlay (RTTI:
 * ICinemoCarPlay a public base at 0, NmeUnknown at 8) with 35 slots, as the
 * unit's library has them:
 *
 *    7 ForceKeyframe(uuid)       logs "[0x%p]->ForceKeyframe(%s)", counts
 *                                the call, keeps the uuid, returns 0
 *   11 ShowUI(url, uuid)         logs "[0x%p]->ShowUI()", counts the call,
 *                                keeps both, returns 0
 *
 * every other slot returning -1. WOC_TEST_KF picks a library that does not
 * check or misbehaves: "other" another class with the same vtable, "twice"
 * ShowUI in slot 12 too, "error" ForceKeyframe returning
 * 0x80004005. Built with -DKF_BARE, ForceKeyframe logs
 * "[0x%p]->ForceKeyframe()", as some of Cinemo's builds word it. test_kf
 * reads what was called. */
#include <stdlib.h>
#include <string.h>

#include "rtti.h"

#define EXPORT __attribute__((visibility("default")))
#define SLOTS 35

static const struct ti_class unknown_ti = { TI_CLASS, "14ICinemoUnknown" };
static const struct ti_si iface_ti = { TI_SI, "14ICinemoCarPlay", &unknown_ti };
static const struct ti_class nme_ti = { TI_CLASS, "10NmeUnknown" };
static const struct ti_vmi2 cp_ti = { TI_VMI, "13CinemoCarPlay", 1, 2, { { &iface_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };
static const struct ti_vmi2 other_ti = { TI_VMI, "11CinemoOther", 1, 2, { { &iface_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };

static void *vtable[2 + SLOTS + 1];
static int forces, shows, force_result;
static char force_uuid[256], show_url[256], show_uuid[256];

/* The log call: kept out of line, so each slot loads its text itself. */
static const char *volatile logged;
__attribute__((noinline, noclone)) static void note(const char *text) { logged = text; }

static void keep(char *out, const char *s) { strncpy(out, s ? s : "(null)", 255); }

static long slot_n(void) { return -1; }
static int force(void *self, const char *uuid) {
    (void)self;
#ifdef KF_BARE
    note("[0x%p]->ForceKeyframe()");
#else
    note("[0x%p]->ForceKeyframe(%s)");
#endif
    keep(force_uuid, uuid);
    __atomic_fetch_add(&forces, 1, __ATOMIC_ACQ_REL);
    return force_result;
}
static int show(void *self, const char *url, const char *uuid) {
    (void)self;
    note("[0x%p]->ShowUI()");
    keep(show_url, url);
    keep(show_uuid, uuid);
    __atomic_fetch_add(&shows, 1, __ATOMIC_ACQ_REL);
    return 0;
}

EXPORT int CinemoCreateCarPlay(void **out) {
    if (!vtable[2]) {
        const char *kind = getenv("WOC_TEST_KF");
        vtable[1] = kind && strcmp(kind, "other") == 0 ? (void *)&other_ti : (void *)&cp_ti;
        for (int i = 0; i < SLOTS; i++) vtable[2 + i] = (void *)slot_n;
        vtable[2 + 7] = (void *)force;
        vtable[2 + 11] = (void *)show;
        if (kind && strcmp(kind, "twice") == 0) vtable[2 + 12] = (void *)show;
        force_result = kind && strcmp(kind, "error") == 0 ? (int)0x80004005 : 0;
    }
    void **obj = calloc(1, 0x80);
    if (!obj) return -1;
    obj[0] = vtable + 2;
    *out = obj;
    return 0;
}

/* ForceKeyframe's and ShowUI's calls, the last uuid of each and ShowUI's
 * last URL. */
EXPORT void test_kf(int *f, int *s, const char **fuuid, const char **url, const char **suuid) {
    *f = __atomic_load_n(&forces, __ATOMIC_ACQUIRE);
    *s = __atomic_load_n(&shows, __ATOMIC_ACQUIRE);
    *fuuid = force_uuid;
    *url = show_url;
    *suuid = show_uuid;
}
