// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A stand-in for Cinemo's CarPlay library as libwocpatch.so's cluster view
 * hooks meet it (wocpatch.c "The cluster's map colours and view"): a small
 * CoreFoundation of its own (objects with a 0x56 header byte and a type
 * byte; strings, numbers, booleans, dictionaries keyed by a string's text,
 * arrays), CinemoCreateCarPlay making an object of a class CinemoCarPlay
 * (RTTI as the unit's library has it) whose vtable's slot 9 is SetNightMode,
 * 7 ForceKeyframe and 11 ShowUI (each loading its log text, for the keyframe
 * hook, and doing nothing else), and whose implementation (at IMPL) holds a mutex, the
 * session's state, its holder and the car's mode, SendCommand recording each
 * command it is handed, and AirPlayCopyServerInfo, reached from one call
 * instruction in serve_info, answering two displays (a centre screen and a
 * cluster, which declares nightMode 1). cp_test_facts prints a cp-view
 * line's facts for it (cinemo_view_locate.js FACTS' order). */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "rtti.h"

#define EXPORT __attribute__((visibility("default")))
#define NOINLINE __attribute__((noinline, noclone, used))

enum { T_BOOL = 2, T_NUM = 3, T_DICT = 4, T_ARRAY = 5, T_STR = 7 };
struct cf { unsigned char magic, type, f1, f2; int rc; };
struct str { struct cf h; char *s; };
struct num { struct cf h; int64_t v; };
struct dict { struct cf h; int n; struct str *k[32]; void *v[32]; };
struct arr { struct cf h; int n; void *v[16]; };

static struct cf true_obj = { 0x56, T_BOOL, 1, 0, 0x7fffffff }, false_obj = { 0x56, T_BOOL, 1, 0, 0x7fffffff };
void *cp_true_slot = &true_obj, *cp_false_slot = &false_obj;
static const int keycb = 1, valcb = 2, arraycb = 3;

static void *retain(void *o) { struct cf *h = o; if (h && h->rc != 0x7fffffff) __atomic_add_fetch(&h->rc, 1, __ATOMIC_ACQ_REL); return o; }
NOINLINE static void cf_release(const void *o) {
    struct cf *h = (struct cf *)o;
    if (!h || h->rc == 0x7fffffff || __atomic_sub_fetch(&h->rc, 1, __ATOMIC_ACQ_REL) > 0) return;
    if (h->type == T_DICT) { struct dict *d = (struct dict *)h; for (int i = 0; i < d->n; i++) { cf_release(d->k[i]); cf_release(d->v[i]); } }
    if (h->type == T_ARRAY) { struct arr *a = (struct arr *)h; for (int i = 0; i < a->n; i++) cf_release(a->v[i]); }
    if (h->type == T_STR) free(((struct str *)h)->s);
    free(h);
}
static void *made(size_t n, int type) { struct cf *h = calloc(1, n); if (h) { h->magic = 0x56; h->type = (unsigned char)type; h->f1 = 1; h->rc = 1; } return h; }
NOINLINE static void *cf_cstr(void *alloc, const char *s, unsigned enc) {
    (void)alloc;
    if (enc != 0x8000100) return NULL;
    struct str *o = made(sizeof *o, T_STR);
    if (o) o->s = strdup(s);
    return o;
}
NOINLINE static const char *cf_cptr(const void *o, unsigned enc) { const struct cf *h = o; return h && h->type == T_STR && enc == 0x8000100 ? ((const struct str *)o)->s : NULL; }
NOINLINE static void *cf_dict(void *alloc, long cap, const void *k, const void *v) { (void)alloc; (void)cap; return k == &keycb && v == &valcb ? made(sizeof(struct dict), T_DICT) : NULL; }
NOINLINE static void *cf_array(void *alloc, long cap, const void *cb) { (void)alloc; (void)cap; return cb == &arraycb ? made(sizeof(struct arr), T_ARRAY) : NULL; }
static int at(const struct dict *d, const void *k) {
    for (int i = 0; i < d->n; i++) if (strcmp(d->k[i]->s, ((const struct str *)k)->s) == 0) return i;
    return -1;
}
NOINLINE static void cf_set(void *dv, const void *k, const void *v) {
    struct dict *d = dv;
    int i = at(d, k);
    retain((void *)v);
    if (i >= 0) { cf_release(d->v[i]); d->v[i] = (void *)v; return; }
    if (d->n == 32) { cf_release(v); return; }
    d->k[d->n] = retain((void *)k);
    d->v[d->n++] = (void *)v;
}
NOINLINE static int cf_setint(void *d, const void *k, int64_t v) {
    struct num *n = made(sizeof *n, T_NUM);
    if (!n) return -6728;
    n->v = v;
    cf_set(d, k, n);
    cf_release(n);
    return 0;
}
NOINLINE static void cf_append(void *av, const void *v) { struct arr *a = av; if (a->n < 16) a->v[a->n++] = retain((void *)v); }
NOINLINE static void *cf_get(const void *d, const void *k) { int i = at(d, k); return i < 0 ? NULL : ((const struct dict *)d)->v[i]; }
NOINLINE static unsigned long cf_arraytype(void) { return T_ARRAY; }
NOINLINE static unsigned long cf_dicttype(void) { return T_DICT; }
NOINLINE static void *cf_typed(const void *d, const void *k, unsigned long type, int *err) {
    struct cf *v = cf_get(d, k);
    if (!v || v->type != type) { if (err) *err = -6727; return NULL; }
    return v;
}
NOINLINE static long cf_count(const void *a) { return ((const struct arr *)a)->n; }
NOINLINE static void *cf_typedat(const void *av, long i, unsigned long type, int *err) {
    const struct arr *a = av;
    struct cf *v = i >= 0 && i < a->n ? a->v[i] : NULL;
    if (!v || v->type != type) { if (err) *err = -6727; return NULL; }
    return v;
}
NOINLINE static int64_t cf_getint(const void *d, const void *k, int *err) {
    struct cf *v = cf_get(d, k);
    if (!v || v->type != T_NUM) { if (err) *err = -6727; return 0; }
    return ((struct num *)v)->v;
}

/* the object and its implementation */
#define IMPL 0x48
struct impl { char pad[0x10]; pthread_mutex_t mx; char pad2[0x40 - 0x10 - sizeof(pthread_mutex_t)]; int state; int pad3; void **holder; unsigned char valid, mode; };
struct car { void **vt; char pad[IMPL - 8]; struct impl impl; };
#define SLOTS 35
static void *vtable[2 + SLOTS + 1];
static const struct ti_class unknown_ti = { TI_CLASS, "14ICinemoUnknown" };
static const struct ti_si iface_ti = { TI_SI, "14ICinemoCarPlay", &unknown_ti };
static const struct ti_class nme_ti = { TI_CLASS, "10NmeUnknown" };
static const struct ti_vmi2 cp_ti = { TI_VMI, "13CinemoCarPlay", 1, 2, { { &iface_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };
static const char *volatile logged;
NOINLINE static void note(const char *text) { logged = text; }
static int force(void *self, const char *uuid) { (void)self; (void)uuid; note("[0x%p]->ForceKeyframe(%s)"); return 0; }
static int show(void *self, const char *url, const char *uuid) { (void)self; (void)url; (void)uuid; note("[0x%p]->ShowUI()"); return 0; }
static struct car *the;
static void *session_obj[1] = { (void *)0x5e55 };

static char commands[16][200];
static int ncommands;
NOINLINE static int cf_command(void *session, void *cmd, void *a, void *b) {
    if (session != (void *)0x5e55 || a || b) return -1;
    if (pthread_mutex_trylock(&the->impl.mx) == 0) { pthread_mutex_unlock(&the->impl.mx); return -2; }   /* sent under the mutex */
    struct str *k = cf_cstr(NULL, "type", 0x8000100), *pk = cf_cstr(NULL, "params", 0x8000100), *nk = cf_cstr(NULL, "nightMode", 0x8000100),
               *uk = cf_cstr(NULL, "uuid", 0x8000100);
    struct str *t = cf_get(cmd, k);
    void *p = cf_get(cmd, pk);
    struct cf *n = p ? cf_get(p, nk) : NULL;
    struct str *u = p ? cf_get(p, uk) : NULL;
    if (ncommands < 16)
        snprintf(commands[ncommands++], sizeof commands[0], "command %s nightMode %s uuid %s", t ? t->s : "-",
                 n == &true_obj ? "true" : n == &false_obj ? "false" : "-", u ? u->s : "-");
    cf_release(k); cf_release(pk); cf_release(nk); cf_release(uk);
    return 0;
}
static long slot_n(void *self) { (void)self; return -1; }
NOINLINE static int set_night(void *self, int mode) {
    struct car *c = self;
    pthread_mutex_lock(&c->impl.mx);
    c->impl.valid = mode == 0 || mode == 1;
    c->impl.mode = mode == 1;
    pthread_mutex_unlock(&c->impl.mx);
    return 0;
}

static struct dict *display(const char *uuid, int64_t w, int64_t h, int64_t wmm, int64_t hmm, int night) {
    struct dict *d = cf_dict(NULL, 0, &keycb, &valcb);
    const char *keys[4] = { "widthPixels", "heightPixels", "widthPhysical", "heightPhysical" };
    int64_t v[4] = { w, h, wmm, hmm };
    for (int i = 0; i < 4; i++) { void *k = cf_cstr(NULL, keys[i], 0x8000100); cf_setint(d, k, v[i]); cf_release(k); }
    void *k = cf_cstr(NULL, "uuid", 0x8000100), *u = cf_cstr(NULL, uuid, 0x8000100);
    cf_set(d, k, u);
    cf_release(k); cf_release(u);
    if (night >= 0) { k = cf_cstr(NULL, "nightMode", 0x8000100); cf_setint(d, k, night); cf_release(k); }
    return d;
}
NOINLINE static void *server_info(void *a, void *b, void *c) {
    (void)b; (void)c;
    if (a != (void *)0x1f0) return NULL;
    struct dict *info = cf_dict(NULL, 0, &keycb, &valcb);
    struct arr *list = cf_array(NULL, 0, &arraycb);
    const char *n = getenv("WOC_TEST_DISPLAYS");
    struct dict *m = display("13997179-6b5c-4b0c-b182-4de0b4b3ff43", 1920, 720, 290, 109, -1);
    struct dict *cl = display("dd44b566-fa53-4893-b573-b6344b262958", 1088, 480, 138, 61, 1);
    cf_append(list, m);
    if (!n || strcmp(n, "1") != 0) cf_append(list, cl);
    cf_release(m); cf_release(cl);
    void *k = cf_cstr(NULL, "displays", 0x8000100);
    cf_set(info, k, list);
    cf_release(k); cf_release(list);
    return info;
}
static void *volatile keep;
NOINLINE static void *serve_info(void) {
    void *r = server_info((void *)0x1f0, NULL, NULL);
    keep = r;
    return r;
}

EXPORT int CinemoCreateCarPlay(void **out) {
    if (!vtable[2]) {
        vtable[1] = (void *)&cp_ti;
        for (int i = 0; i < SLOTS; i++) vtable[2 + i] = (void *)slot_n;
        vtable[2 + 7] = (void *)force;
        vtable[2 + 9] = (void *)set_night;
        vtable[2 + 11] = (void *)show;
    }
    struct car *c = calloc(1, sizeof *c);
    if (!c) return -1;
    pthread_mutex_init(&c->impl.mx, NULL);
    c->vt = vtable + 2;
    c->impl.holder = session_obj;
    the = c;
    *out = c;
    return 0;
}

/* ---- for the test program ---- */
EXPORT void cp_test_state(int state) { pthread_mutex_lock(&the->impl.mx); the->impl.state = state; pthread_mutex_unlock(&the->impl.mx); }
EXPORT void cp_test_commands(void) {
    pthread_mutex_lock(&the->impl.mx);
    for (int i = 0; i < ncommands; i++) printf("%s\n", commands[i]);
    ncommands = 0;
    pthread_mutex_unlock(&the->impl.mx);
}
static void dump_panel(void *p) {
    void *k;
    printf("panel");
    const char *keys[4] = { "widthPixels", "heightPixels", "widthPhysical", "heightPhysical" };
    k = cf_cstr(NULL, "uid", 0x8000100); printf(" uid %s", cf_cptr(cf_get(p, k), 0x8000100)); cf_release(k);
    for (int i = 0; i < 4; i++) { int e = 0; k = cf_cstr(NULL, keys[i], 0x8000100); printf(" %lld", (long long)cf_getint(p, k, &e)); cf_release(k); }
    k = cf_cstr(NULL, "properties", 0x8000100);
    struct arr *a = cf_get(p, k);
    cf_release(k);
    printf(" properties [");
    for (int i = 0; a && i < a->n; i++) printf("%s%s", i ? "," : "", cf_cptr(a->v[i], 0x8000100));
    k = cf_cstr(NULL, "initialVideoStreams", 0x8000100);
    struct arr *s = cf_get(p, k);
    cf_release(k);
    printf("] streams %d", s ? s->n : -1);
    if (s && s->n) {
        const char *sk[4] = { "originXPixels", "originYPixels", "zIndex", "uuid" };
        for (int i = 0; i < 3; i++) { int e = 0; k = cf_cstr(NULL, sk[i], 0x8000100); printf(" %s %lld", sk[i], (long long)cf_getint(s->v[0], k, &e)); cf_release(k); }
        k = cf_cstr(NULL, sk[3], 0x8000100); printf(" uuid %s", cf_cptr(cf_get(s->v[0], k), 0x8000100)); cf_release(k);
    }
    printf("\n");
}
/* GET /info: the cluster's nightMode and the panels, each a line */
EXPORT void cp_test_info(void) {
    struct dict *info = serve_info();
    void *k = cf_cstr(NULL, "displays", 0x8000100), *nk = cf_cstr(NULL, "nightMode", 0x8000100), *pk = cf_cstr(NULL, "displayPanels", 0x8000100);
    struct arr *list = cf_get(info, k);
    int e = 0;
    int64_t nm = list->n > 1 ? cf_getint(list->v[1], nk, &e) : -1;
    printf("info cluster nightMode %lld keys %d\n", e ? -1LL : (long long)nm, info->n);
    struct arr *panels = cf_get(info, pk);
    for (int i = 0; panels && i < panels->n; i++) dump_panel(panels->v[i]);
    cf_release(k); cf_release(nk); cf_release(pk);
    cf_release(info);
}
/* the facts, in cinemo_view_locate.js FACTS' order */
EXPORT void cp_test_facts(void) {
    Dl_info di;
    if (!dladdr((void *)cp_test_facts, &di)) return;
    uintptr_t b = (uintptr_t)di.dli_fbase, site = 0;
    for (const unsigned char *p = (const unsigned char *)serve_info; p < (const unsigned char *)serve_info + 64; p++) {
        int32_t r;
        memcpy(&r, p + 1, 4);
        if (*p == 0xe8 && (uintptr_t)(p + 5 + r) == (uintptr_t)server_info) { site = (uintptr_t)p; break; }
    }
    uintptr_t f[30] = { (uintptr_t)set_night - b, IMPL, offsetof(struct impl, mx), offsetof(struct impl, state), offsetof(struct impl, holder),
        offsetof(struct impl, valid), offsetof(struct impl, mode), (uintptr_t)cf_command - b, (uintptr_t)cf_dict - b, (uintptr_t)&keycb - b,
        (uintptr_t)&valcb - b, (uintptr_t)cf_set - b, (uintptr_t)cf_release - b, (uintptr_t)&cp_true_slot - b, (uintptr_t)&cp_false_slot - b,
        (uintptr_t)server_info - b, site ? site - b : 0, (uintptr_t)cf_get - b, (uintptr_t)cf_cstr - b, (uintptr_t)cf_cptr - b,
        (uintptr_t)cf_setint - b, (uintptr_t)cf_array - b, (uintptr_t)&arraycb - b, (uintptr_t)cf_append - b, (uintptr_t)cf_typed - b,
        (uintptr_t)cf_count - b, (uintptr_t)cf_typedat - b, (uintptr_t)cf_getint - b, (uintptr_t)cf_arraytype - b, (uintptr_t)cf_dicttype - b };
    for (int i = 0; i < 30; i++) printf("%s%lx", i ? " " : "", (unsigned long)f[i]);
    printf("\n");
}
