// SPDX-License-Identifier: GPL-3.0-or-later
/* Which manoeuvre the turn card shows: the app's example while it lasts,
 * the navigation's (guidance_link.h) otherwise.
 *
 * The app ends its example itself after 10 s ({"cmd":"maneuver","kind":
 * "none"}), but from a timer of its page, which does not fire while the
 * page is in the background (CarPlay full screen on the CID). So an
 * example ends here too, kExampleMs after it came, whatever the app
 * sends. */
#ifndef WOC_CARD_CHOICE_H
#define WOC_CARD_CHOICE_H

#include <stdint.h>

#include "turn_card.h"

namespace woc {

class CardChoice {
public:
    /* A little past the app's own 10 s, so its end comes first. */
    static const int64_t kExampleMs = 12000;

    /* The app's example at now; kind none ends it. if_idle (the size
     * slider's): only while the navigation does not guide, and it ends once
     * the navigation does. */
    void set_example(const Maneuver &m, int64_t now, bool if_idle = false)
    {
        if (if_idle && guides())
            return;
        example_ = m;
        automatic_ = if_idle;
        until_ = now + kExampleMs;
    }
    /* The navigation's manoeuvre; none while it does not guide. */
    void set_guided(const Maneuver &m)
    {
        guided_ = m;
        yield();
    }
    /* Whether the navigation guides, with a manoeuvre or between them:
     * true when that ended an example (the card changes). */
    bool set_guiding(bool guiding)
    {
        guiding_ = guiding;
        return yield();
    }
    /* Ends an example past its time: true when it ended now (the card
     * changes). */
    bool expire(int64_t now)
    {
        if (example_.kind == Maneuver::None || now < until_)
            return false;
        example_ = Maneuver();
        return true;
    }
    bool example() const { return example_.kind != Maneuver::None; }
    const Maneuver &shown() const { return example() ? example_ : guided_; }

private:
    bool guides() const { return guiding_ || guided_.kind != Maneuver::None; }
    bool yield()
    {
        if (!automatic_ || !example() || !guides())
            return false;
        example_ = Maneuver();
        return true;
    }

    Maneuver example_, guided_;
    bool automatic_ = false, guiding_ = false;
    int64_t until_ = 0;
};

}  // namespace woc

#endif
