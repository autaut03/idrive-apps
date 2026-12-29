# SPDX-License-Identifier: GPL-3.0-or-later
# Read after the shared renderer's Makefile (make -f Makefile -f kit.mk): its
# kit's tests built and run by one make, in the job pool of the make that
# starts it. Its test-kit starts its own pool instead.
ifeq ($(strip $(KIT_RUNS)),)
$(error The renderer Makefile must define KIT_RUNS)
endif
.PHONY: woc-kit-runs
woc-kit-runs: $(KIT_RUNS)
