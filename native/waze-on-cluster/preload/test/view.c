// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The program preload_test.sh drives libwocpatch.so's cluster view hooks
 * with: it plays carplay and the phone against the Cinemo CarPlay stand-in
 * (cinemo_cp.c). `view facts` prints the stand-in's cp-view facts. `view
 * <step>...` makes the ICinemoCarPlay (CinemoCreateCarPlay) and runs each
 * step in turn:
 *   night0, night1   BMW's SetNightMode (slot 9) with day or night
 *   state<n>         the session's state n (2: a session runs)
 *   info             the phone's GET /info: "info cluster nightMode <n>
 *                    keys <n>", then a "panel ..." line a display panel
 *   wait             0.8 s, for the hooks' thread to look
 *   commands         a line for each command sent since the last
 *   auto|day|night[+panels]
 *                    the settings file ($WOC_TEST_CONF) with those colours,
 *                    and panels 1 with +panels, written by rename
 *   newstate         the state file ($WOC_TEST_STATE) made again, empty, as
 *                    patchd makes it
 *   hooked           "night hooked|stock": whether its vtable is a copy on
 *                    the heap (in no loaded object)
 *   slots            "slots 7 <who> 9 <who> 11 <who>": for ForceKeyframe,
 *                    SetNightMode and ShowUI, "ours" when the slot is a
 *                    function of libwocpatch.so, else "stock" */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

int CinemoCreateCarPlay(void **out);
void cp_test_state(int state);
void cp_test_commands(void);
void cp_test_info(void);
void cp_test_facts(void);

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "facts") == 0) { cp_test_facts(); return 0; }
    void **obj = NULL;
    if (CinemoCreateCarPlay((void **)&obj) != 0 || !obj) { printf("no object\n"); return 1; }
    for (int i = 1; i < argc; i++) {
        const char *s = argv[i];
        if (strcmp(s, "night0") == 0 || strcmp(s, "night1") == 0) {
            int (*f)(void *, int) = (int (*)(void *, int))(*(void ***)obj)[9];
            printf("night %d -> %d\n", s[5] - '0', f(obj, s[5] - '0'));
        } else if (strncmp(s, "state", 5) == 0) cp_test_state(atoi(s + 5));
        else if (strcmp(s, "info") == 0) cp_test_info();
        else if (strcmp(s, "wait") == 0) { struct timespec t = { 0, 800000000 }; nanosleep(&t, NULL); }
        else if (strcmp(s, "commands") == 0) cp_test_commands();
        else if (strcmp(s, "newstate") == 0) {
            const char *st = getenv("WOC_TEST_STATE");
            unlink(st);
            FILE *f = fopen(st, "w");
            if (f) fclose(f);
        }
        else if (strncmp(s, "auto", 4) == 0 || strncmp(s, "day", 3) == 0 || strncmp(s, "night", 5) == 0) {
            const char *conf = getenv("WOC_TEST_CONF");
            char tmp[300];
            size_t n = strcspn(s, "+");
            snprintf(tmp, sizeof tmp, "%s.tmp", conf);
            FILE *f = fopen(tmp, "w");
            if (!f) return 1;
            fprintf(f, "wocview 1\ncolours %.*s\npanels %d\nend\n", (int)n, s, s[n] == '+');
            fclose(f);
            rename(tmp, conf);
        }
        else if (strcmp(s, "slots") == 0) {
            printf("slots");
            for (int k = 7; k <= 11; k += 2) {
                Dl_info d;
                void *f = (*(void ***)obj)[k];
                printf(" %d %s", k, dladdr(f, &d) && d.dli_fname && strstr(d.dli_fname, "libwocpatch") ? "ours" : "stock");
            }
            printf("\n");
        } else if (strcmp(s, "hooked") == 0) {
            Dl_info d;
            printf("night %s\n", dladdr(*(void ***)obj, &d) ? "stock" : "hooked");
        }
        fflush(stdout);
    }
    return 0;
}
