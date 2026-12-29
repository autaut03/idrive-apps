/* SPDX-License-Identifier: MPL-2.0
 * Copyright (C) 2026 Robert Nisipeanu */
#ifndef CRK_BLOCK_SHADER_H
#define CRK_BLOCK_SHADER_H

#define CRK_BLOCK_DECODE_GLSL \
    "float byte_of(float s) { return floor(s * 255.0 + 0.5); }\n" \
    "vec3 rgb565(float lo, float hi) {\n" \
    "    float r = floor(hi * 0.125);\n" \
    "    float g_hi = hi - r * 8.0;\n" \
    "    float g_lo = floor(lo * 0.03125);\n" \
    "    float b = lo - g_lo * 32.0;\n" \
    "    float g = g_hi * 8.0 + g_lo;\n" \
    "    return vec3(r * (1.0 / 31.0), g * (1.0 / 63.0), b * (1.0 / 31.0));\n" \
    "}\n"

#endif
