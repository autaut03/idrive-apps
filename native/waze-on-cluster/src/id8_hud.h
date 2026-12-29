// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* iDrive 8: the cluster (an IC box) asks for CarPlay's cluster stream and
 * draws the map itself when CarPlay offers it (patch/PATCH.md
 * "carplay.conf"), so this service never draws on the cluster there. It
 * joins the same AVB stream as one more receiver, as on iDrive 7, decodes it
 * and shows the map on the HUD only. A receiver only listens: the stream is
 * started, sized and stopped by the cluster's requests alone.
 *
 * The high display's picture is 1920x900. On an M car
 * (/etc/carplay_bmw_m.conf) the phone draws in a part of it only, one for
 * the road layout and one for the sport layout, and leaves the rest black;
 * on any other car (/etc/carplay.conf) in all of it. The picture itself
 * says which (HighArea), and the HUD shows the part of it around that
 * area's safe area.
 *
 * The status's cluster part reads as the cluster's own map (state
 * "native", "Shown by the cluster", BMW's turn box not held); its HUD part
 * is the HUD feed's, as on iDrive 7. */
#ifndef WOC_ID8_HUD_H
#define WOC_ID8_HUD_H

#include <stdint.h>

#include <algorithm>

#include "map_feed.h"
#include "source_crop.h"

namespace woc {

/* The mid display's safe area is 504x456 at 708,153. Match the HUD's
 * aspect ratio while leaving the other stream sizes alone. */
inline LayoutCrop mid_hud()
{
    return LayoutCrop{SourceCrop{1920, 720, 560, 150, 800, 460}, 612, 352, HudPart()};
}

/* The area of the high display's pictures the phone draws in: an M car's
 * road or sport view area when all of the picture outside it is black, else
 * the whole picture. */
class HighArea {
public:
    /* A picture's luma, w x h, the whole 1920x900 scaled. The part of it the
     * HUD shows. An M layout counts at once, the whole picture after an M
     * layout only once kAgree pictures in a row show it: the phone may draw
     * outside both areas while it changes from one to the other. */
    HudPart part(const uint8_t *luma, uint32_t w, uint32_t h)
    {
        const bool road = black_outside(luma, w, h, 328, 148, 1544, 644), sport = black_outside(luma, w, h, 34, 204, 672, 526);
        if (road != sport) {
            area_ = road ? Road : Sport;
            whole_ = 0;
        } else if (!road && ++whole_ >= kAgree) {   /* both: nothing drawn, as it was */
            area_ = Whole;
        }
        switch (area_) {
        case Road: return scaled(w, h, 540, 148, 1120, 644);    /* safe area 612x526 at 794,192 */
        case Sport: return scaled(w, h, 34, 204, 672, 526);     /* 610x526 at 64,204: all of its view area */
        default: return scaled(w, h, 260, 132, 1120, 644);      /* 612x526 at 514,192 */
        }
    }

private:
    enum Area { Whole, Road, Sport };
    static const int kAgree = 5;
    static const int kFlat = 8, kDark = 48;   /* luma: black through the encoder */

    static uint32_t at(uint32_t v, uint32_t size, uint32_t of) { return (uint32_t)((uint64_t)v * size / of); }
    /* Whether the picture is black but for vx,vy,vw,vh of 1920x900 and 16 px around it. */
    static bool black_outside(const uint8_t *luma, uint32_t w, uint32_t h, uint32_t vx, uint32_t vy, uint32_t vw, uint32_t vh)
    {
        const uint32_t x0 = at(vx - 16, w, 1920), x1 = at(vx + vw + 16, w, 1920), y0 = at(vy - 16, h, 900), y1 = at(vy + vh + 16, h, 900);
        int lo = 255, hi = 0;
        for (uint32_t y = 0; y < h; y += 4)
            for (uint32_t x = 0; x < w; x += 4) {
                if (y >= y0 && y < y1 && x >= x0 && x < x1)
                    continue;
                lo = std::min<int>(lo, luma[(size_t)y * w + x]);
                hi = std::max<int>(hi, luma[(size_t)y * w + x]);
            }
        return hi - lo <= kFlat && hi <= kDark;
    }
    /* The even part of the picture inside x,y,pw,ph of 1920x900. */
    static HudPart scaled(uint32_t w, uint32_t h, uint32_t x, uint32_t y, uint32_t pw, uint32_t ph)
    {
        HudPart p;
        p.x = (at(x, w, 1920) + 2) & ~1u;
        p.y = (at(y, h, 900) + 2) & ~1u;
        p.w = (at(x + pw, w, 1920) - p.x) & ~1u;
        p.h = (at(y + ph, h, 900) - p.y) & ~1u;
        return p;
    }

    Area area_ = Whole;
    int whole_ = 0;   /* pictures in a row that show the whole */
};

/* s as the app reads it on iDrive 8: the cluster's part the cluster's own
 * map, the HUD's part left as it is but for its default and widest size,
 * iDrive 8's also while the renderer is not connected. */
inline void native_cluster(FeedStatus *s, bool live)
{
    s->state = "native";
    s->reason = live ? "Shown by the cluster" : "Waiting for the phone";
    s->stream_reason = false;
    s->target.clear();
    s->page.clear();
    s->cluster = true;
    s->guide_disabled = true;
    s->hosted = false;
    s->hud_standard_pct = kId8HudStandardPct;
    s->hud_max_pct = kId8HudMaxPct;
}

}  // namespace woc

#endif
