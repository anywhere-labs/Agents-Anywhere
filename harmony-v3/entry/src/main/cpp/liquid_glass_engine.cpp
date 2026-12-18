#include "liquid_glass_engine.h"

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <hilog/log.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <vector>

namespace aa_glass {

namespace {

constexpr unsigned int kLogDomain = 0xAA03;
constexpr const char* kLogTag = "AALiquidGlass";
constexpr int kMaxLinearTaps = 25;

inline float ClampF(float v, float lo, float hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

inline float MixF(float a, float b, float t) {
    return a + (b - a) * t;
}

inline uint8_t FloatToU8(float v) {
    const float c = ClampF(v * 255.0f + 0.5f, 0.0f, 255.0f);
    return static_cast<uint8_t>(c);
}

// Compute paired bilinear Gaussian taps for separable 1D blur at 1/8 resolution.
struct GaussianKernel {
    int count = 1;
    float offsets[kMaxLinearTaps] = {0.0f};
    float weights[kMaxLinearTaps] = {1.0f};
};

GaussianKernel BuildLinearGaussianKernel(float sigmaEighth) {
    GaussianKernel k;
    const float safeSigma = std::max(0.25f, sigmaEighth);
    const int radius = std::min((kMaxLinearTaps - 1) * 2, std::max(1, static_cast<int>(std::ceil(3.0f * safeSigma))));
    float raw[kMaxLinearTaps * 2 + 1];
    float sum = 1.0f;
    raw[0] = 1.0f;
    const float inv2s2 = 0.5f / (safeSigma * safeSigma);
    for (int i = 1; i <= radius; ++i) {
        const float w = std::exp(-static_cast<float>(i * i) * inv2s2);
        raw[i] = w;
        sum += 2.0f * w;
    }
    const float invSum = 1.0f / sum;
    for (int i = 0; i <= radius; ++i) {
        raw[i] *= invSum;
    }

    k.count = 0;
    k.offsets[k.count] = 0.0f;
    k.weights[k.count] = raw[0];
    ++k.count;

    for (int i = 1; i <= radius && k.count < kMaxLinearTaps; i += 2) {
        if (i + 1 <= radius) {
            const float w0 = raw[i];
            const float w1 = raw[i + 1];
            const float w = w0 + w1;
            const float off = (w > 1e-7f) ? ((static_cast<float>(i) * w0 + static_cast<float>(i + 1) * w1) / w) : static_cast<float>(i);
            k.offsets[k.count] = off;
            k.weights[k.count] = w;
        } else {
            k.offsets[k.count] = static_cast<float>(i);
            k.weights[k.count] = raw[i];
        }
        ++k.count;
    }
    return k;
}

// ============================================================================
// GLSL ES 3.00 Shaders (Exact 1:1 port of `liquid-glass.md` + `Interior.agsl`)
// ============================================================================

const char* kFullscreenVertSrc = R"(#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](
    vec2(-1.0, -1.0),
    vec2( 3.0, -1.0),
    vec2(-1.0,  3.0)
);
void main() {
    gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}
)";

// Exact 2x2 bilinear downsample preserving top-down pixel center alignment (even for odd dimensions).
const char* kDownsampleFragSrc = R"(#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uInvSrcSize;
uniform vec2 uMaxSrcUV;
out vec4 fragColor;
void main() {
    vec2 uv = clamp((gl_FragCoord.xy * 2.0) * uInvSrcSize, uInvSrcSize * 0.5, uMaxSrcUV);
    fragColor = texture(uSrc, uv);
}
)";

// Separable analytic Gaussian blur using hardware bilinear paired taps on 1/8 pyramid.
const char* kBlurFragSrc = R"(#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uInvSize;
uniform vec2 uAxis;
uniform vec2 uClampLo;
uniform vec2 uClampHi;
uniform int uTapCount;
uniform float uOffsets[25];
uniform float uWeights[25];
out vec4 fragColor;
void main() {
    vec2 uv = gl_FragCoord.xy * uInvSize;
    vec4 acc = texture(uSrc, clamp(uv, uClampLo, uClampHi)) * uWeights[0];
    for (int i = 1; i < 25; ++i) {
        if (i >= uTapCount) break;
        vec2 delta = uAxis * uOffsets[i];
        acc += (texture(uSrc, clamp(uv + delta, uClampLo, uClampHi)) +
                texture(uSrc, clamp(uv - delta, uClampLo, uClampHi))) * uWeights[i];
    }
    fragColor = acc;
}
)";

// Exact port of `Interior.agsl` + `liquid-glass.md` §§2–4 at full output pixel resolution.
const char* kInteriorFragSrc = R"(#version 300 es
precision highp float;

uniform sampler2D uTexSharp;
uniform sampler2D uTexWide;

uniform vec2 uSize;          // control output size in physical px
uniform vec2 uCtrlOrigin;    // exact fractional control top-left in full backdrop px
uniform vec4 uCornerRadii;   // (rTL, rTR, rBR, rBL) in physical px
uniform vec2 uLens;          // (bandPx, reachPx)
uniform vec2 uMode;          // (isDark, frost)
uniform vec4 uTone;          // (c0, c1, c2, saturation)
uniform vec2 uSharpScale;    // 1.0 / bgFullSize
uniform vec2 uSharpLo;       // 0.5 / sharpSize
uniform vec2 uSharpHi;       // 1.0 - 0.5 / sharpSize
uniform vec2 uWideScale;     // (sharpSize / bgFullSize) * 0.25 / eighthSize
uniform vec2 uWideLo;        // 0.5 / eighthSize
uniform vec2 uWideHi;        // (validEighthMax - 0.5) / eighthSize
uniform float uSwapOutRB;    // 1.0 if output PixelMap is BGRA_8888

out vec4 fragColor;

float radiusAt(vec2 p, vec4 radii) {
    if (p.x >= 0.0) {
        return (p.y <= 0.0) ? radii.y : radii.z;
    } else {
        return (p.y <= 0.0) ? radii.x : radii.w;
    }
}

float sdRoundedRect(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - (halfSize - vec2(r));
    float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
    if (r > 0.5) {
        float invR = 1.0 / r;
        vec2 qr = q * invR;
        vec2 ext = sqrt(clamp((halfSize - vec2(r)) * (1.5 * invR), 0.0, 1.0));
        vec2 t = (qr - vec2(0.14)) * 2.0833333;
        vec2 b = max(vec2(0.0), vec2(1.0) - t * t);
        b *= b;
        sd += r * 0.0155 * dot(b * ext, clamp(qr.yx, 0.0, 1.0));
    }
    return sd;
}

vec2 gradSdRoundedRect(vec2 p, vec2 halfSize, float r) {
    vec2 q = abs(p) - (halfSize - vec2(r));
    if (q.x >= 0.0 || q.y >= 0.0) {
        vec2 m = max(q, 0.0);
        float len = max(length(m), 1e-4);
        return sign(p) * (m / len);
    } else {
        float gx = step(q.y, q.x);
        return sign(p) * vec2(gx, 1.0 - gx);
    }
}

vec3 sampleOpaqueRgb(sampler2D tex, vec2 uv, float isDark) {
    vec4 s = texture(tex, uv);
    vec3 fallbackBg = vec3(isDark > 0.5 ? 0.0 : 1.0);
    if (s.a <= 0.001) {
        return fallbackBg;
    }
    if (s.a < 0.999) {
        // Composite over opaque theme canvas if snapshot edge had partial alpha
        vec3 straight = clamp(s.rgb / s.a, 0.0, 1.0);
        return mix(fallbackBg, straight, s.a);
    }
    return s.rgb;
}

vec3 mixGlass(vec3 sharp, vec3 wide, float t, float dark) {
    float k = max(0.10, 0.325 - 0.45 * t);
    vec3 base = (dark > 0.5) ? min(sharp, wide) : max(sharp, wide);
    return mix(mix(base, sharp, k), wide, t);
}

void main() {
    vec2 localXY = gl_FragCoord.xy;
    vec2 halfSize = uSize * 0.5;
    vec2 p = localXY - halfSize;
    float r = radiusAt(p, uCornerRadii);
    float sd = sdRoundedRect(p, halfSize, r);

    // Smooth anti-aliased alpha along the continuous-curvature contour
    float alpha = clamp(0.5 - sd, 0.0, 1.0);
    if (alpha <= 0.001) {
        fragColor = vec4(0.0);
        return;
    }

    float d = max(0.0, -sd);
    float isDark = uMode.x;
    float frost = clamp(uMode.y, 0.0, 1.0);

    // Exact fractional coordinate inside full-resolution backdrop
    vec2 bgXY = uCtrlOrigin + localXY;

    // Wide blurred layer ALWAYS reads unrefracted screen coordinate
    vec2 wideUV = clamp(bgXY * uWideScale, uWideLo, uWideHi);
    vec3 wide = sampleOpaqueRgb(uTexWide, wideUV, isDark);

    vec3 rgb;
    if (frost >= 0.999) {
        rgb = wide;
    } else {
        // Only detail layer `sharp` refracts inward along the bevel band
        vec2 uvSharp = bgXY;
        if (uLens.x > 0.0 && d < uLens.x) {
            float u = clamp(1.0 - d / uLens.x, 0.0, 1.0);
            float shift = (1.0 - sqrt(max(0.0, 1.0 - u * u))) * uLens.y;
            float nr = min(r * 1.25, min(halfSize.x, halfSize.y));
            uvSharp -= shift * gradSdRoundedRect(p, halfSize, nr);
        }
        vec2 sharpUV = clamp(uvSharp * uSharpScale, uSharpLo, uSharpHi);
        vec3 sharp = sampleOpaqueRgb(uTexSharp, sharpUV, isDark);
        rgb = mixGlass(sharp, wide, frost, isDark);
    }

    // Exact quadratic tone curve (liquid-glass.md §4)
    float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 sat = vec3(y) + uTone.w * (rgb - vec3(y));
    vec3 result = clamp(vec3(uTone.x) + (uTone.y + uTone.z * y) * sat, 0.0, 1.0);

    vec3 outRgb = result * alpha;
    if (uSwapOutRB > 0.5) {
        fragColor = vec4(outRgb.b, outRgb.g, outRgb.r, alpha);
    } else {
        fragColor = vec4(outRgb, alpha);
    }
}
)";

// Exact port of `android-v3/ui-kit/SoftEdge.kt` (`IOSSoftEdge` dual-scale progressive blur + breathing scrim).
const char* kSoftEdgeFragSrc = R"(#version 300 es
precision highp float;

uniform sampler2D uTexCore;    // 0.50x backdrop blurred at sigma_core = 2.5 vp
uniform sampler2D uTexHalo;    // 0.125x backdrop blurred at sigma_halo = 30.0 vp

uniform vec2 uOutSize;         // output pixelmap size (0.50x strip)
uniform vec2 uStripOrigin;     // strip top-left in full backdrop px
uniform vec2 uStripFullSize;   // strip full physical size in px
uniform float uSafeInsetPx;    // outer plateau inset in full physical px
uniform vec2 uFlags;           // (isDark, fromBottom)
uniform vec4 uScrim;           // (scrimR, scrimG, scrimB, visibilityAlpha)
uniform vec2 uCoreScale;       // 1.0 / bgFullSize
uniform vec2 uCoreLo;          // 0.5 / sharpSize
uniform vec2 uCoreHi;          // 1.0 - 0.5 / sharpSize
uniform vec2 uHaloScale;       // (sharpSize / bgFullSize) * 0.25 / eighthSize
uniform vec2 uHaloLo;          // 0.5 / eighthSize
uniform vec2 uHaloHi;          // (validEighthMax - 0.5) / eighthSize
uniform float uSwapOutRB;

out vec4 fragColor;

vec3 sampleOpaqueRgb(sampler2D tex, vec2 uv, vec3 fallbackBg) {
    vec4 s = texture(tex, uv);
    if (s.a <= 0.001) return fallbackBg;
    if (s.a < 0.999) {
        return mix(fallbackBg, clamp(s.rgb / s.a, 0.0, 1.0), s.a);
    }
    return s.rgb;
}

void main() {
    float vis = clamp(uScrim.a, 0.0, 1.0);
    if (vis <= 0.001) {
        fragColor = vec4(0.0);
        return;
    }

    vec2 fracXY = gl_FragCoord.xy / max(uOutSize, vec2(1.0));
    vec2 localFull = fracXY * uStripFullSize;
    float h = max(1.0, uStripFullSize.y);
    float safe = clamp(uSafeInsetPx, 0.0, max(0.0, h - 1.0));
    float distFromOuter = (uFlags.y > 0.5) ? (h - localFull.y) : localFull.y;
    float u = clamp((distFromOuter - safe) / max(1.0, h - safe), 0.0, 1.0);
    float c = 0.5 * (1.0 + cos(3.14159265 * u));
    if (c <= 0.001) {
        fragColor = vec4(0.0);
        return;
    }

    bool dark = uFlags.x > 0.5;
    float mCore = clamp(1.05 * pow(c, 0.90), 0.0, 1.0);
    float mHalo = clamp((dark ? 0.52 : 0.66) * pow(c, 1.15), 0.0, 1.0);
    float aScrim = clamp((dark ? 0.56 : 0.45) * pow(c, dark ? 0.90 : 0.86), 0.0, 1.0);

    vec2 bgXY = uStripOrigin + localFull;
    vec3 scrimColor = uScrim.rgb;
    vec3 coreRgb = sampleOpaqueRgb(uTexCore, clamp(bgXY * uCoreScale, uCoreLo, uCoreHi), scrimColor);
    vec3 haloRgb = sampleOpaqueRgb(uTexHalo, clamp(bgXY * uHaloScale, uHaloLo, uHaloHi), scrimColor);

    // Exact premultiplied SrcOver chain: core -> halo -> breathing scrim (`SoftEdge.kt:456-473`)
    vec3 accRgb = coreRgb * mCore;
    float accA = mCore;

    accRgb = haloRgb * mHalo + accRgb * (1.0 - mHalo);
    accA = mHalo + accA * (1.0 - mHalo);

    accRgb = scrimColor * aScrim + accRgb * (1.0 - aScrim);
    accA = aScrim + accA * (1.0 - aScrim);

    accRgb *= vis;
    accA *= vis;

    if (uSwapOutRB > 0.5) {
        fragColor = vec4(accRgb.b, accRgb.g, accRgb.r, accA);
    } else {
        fragColor = vec4(accRgb, accA);
    }
}
)";

// ============================================================================
// CPU Fallback Math (Bit-identical mirror of Interior.agsl when EGL unavailable)
// ============================================================================

inline float RadiusAtCpu(float px, float py, float rTL, float rTR, float rBR, float rBL) {
    if (px >= 0.0f) {
        return (py <= 0.0f) ? rTR : rBR;
    }
    return (py <= 0.0f) ? rTL : rBL;
}

inline float SdRoundedRectCpu(float px, float py, float hx, float hy, float r) {
    const float qx = std::fabs(px) - (hx - r);
    const float qy = std::fabs(py) - (hy - r);
    const float mx = qx > 0.0f ? qx : 0.0f;
    const float my = qy > 0.0f ? qy : 0.0f;
    float sd = std::sqrt(mx * mx + my * my) + std::min(std::max(qx, qy), 0.0f) - r;
    if (r > 0.5f) {
        const float invR = 1.0f / r;
        const float qrx = qx * invR;
        const float qry = qy * invR;
        const float extX = std::sqrt(ClampF((hx - r) * (1.5f * invR), 0.0f, 1.0f));
        const float extY = std::sqrt(ClampF((hy - r) * (1.5f * invR), 0.0f, 1.0f));
        const float tx = (qrx - 0.14f) * 2.0833333f;
        const float ty = (qry - 0.14f) * 2.0833333f;
        float bx = std::max(0.0f, 1.0f - tx * tx);
        bx *= bx;
        float by = std::max(0.0f, 1.0f - ty * ty);
        by *= by;
        sd += r * 0.0155f * (bx * extX * ClampF(qry, 0.0f, 1.0f) + by * extY * ClampF(qrx, 0.0f, 1.0f));
    }
    return sd;
}

inline void GradSdRoundedRectCpu(float px, float py, float hx, float hy, float r, float& nx, float& ny) {
    const float qx = std::fabs(px) - (hx - r);
    const float qy = std::fabs(py) - (hy - r);
    const float sx = px < 0.0f ? -1.0f : (px > 0.0f ? 1.0f : 0.0f);
    const float sy = py < 0.0f ? -1.0f : (py > 0.0f ? 1.0f : 0.0f);
    if (qx >= 0.0f || qy >= 0.0f) {
        const float mx = qx > 0.0f ? qx : 0.0f;
        const float my = qy > 0.0f ? qy : 0.0f;
        const float len = std::max(std::sqrt(mx * mx + my * my), 1e-4f);
        nx = sx * (mx / len);
        ny = sy * (my / len);
    } else {
        const float gx = (qx >= qy) ? 1.0f : 0.0f;
        nx = sx * gx;
        ny = sy * (1.0f - gx);
    }
}

struct CpuImage {
    uint32_t w = 0;
    uint32_t h = 0;
    std::vector<float> rgba;  // tightly packed 4 floats per pixel in [0, 1]
};

inline void SampleBilinearCpu(const CpuImage& img, float fx, float fy, float maxX, float maxY, float out[4]) {
    const float cx = ClampF(fx, 0.5f, std::max(0.5f, maxX - 0.5f)) - 0.5f;
    const float cy = ClampF(fy, 0.5f, std::max(0.5f, maxY - 0.5f)) - 0.5f;
    const int x0 = std::max(0, std::min(static_cast<int>(img.w) - 1, static_cast<int>(std::floor(cx))));
    const int y0 = std::max(0, std::min(static_cast<int>(img.h) - 1, static_cast<int>(std::floor(cy))));
    const int x1 = std::min(static_cast<int>(img.w) - 1, x0 + 1);
    const int y1 = std::min(static_cast<int>(img.h) - 1, y0 + 1);
    const float tx = ClampF(cx - static_cast<float>(x0), 0.0f, 1.0f);
    const float ty = ClampF(cy - static_cast<float>(y0), 0.0f, 1.0f);

    const float* p00 = &img.rgba[(static_cast<size_t>(y0) * img.w + x0) * 4];
    const float* p10 = &img.rgba[(static_cast<size_t>(y0) * img.w + x1) * 4];
    const float* p01 = &img.rgba[(static_cast<size_t>(y1) * img.w + x0) * 4];
    const float* p11 = &img.rgba[(static_cast<size_t>(y1) * img.w + x1) * 4];

    for (int c = 0; c < 4; ++c) {
        const float top = p00[c] + (p10[c] - p00[c]) * tx;
        const float bot = p01[c] + (p11[c] - p01[c]) * tx;
        out[c] = top + (bot - top) * ty;
    }
}

void Downsample2xCpu(const CpuImage& src, CpuImage& dst) {
    dst.w = std::max(1u, (src.w + 1u) / 2u);
    dst.h = std::max(1u, (src.h + 1u) / 2u);
    dst.rgba.resize(static_cast<size_t>(dst.w) * dst.h * 4);
    for (uint32_t y = 0; y < dst.h; ++y) {
        const uint32_t sy0 = std::min(src.h - 1, y * 2);
        const uint32_t sy1 = std::min(src.h - 1, y * 2 + 1);
        for (uint32_t x = 0; x < dst.w; ++x) {
            const uint32_t sx0 = std::min(src.w - 1, x * 2);
            const uint32_t sx1 = std::min(src.w - 1, x * 2 + 1);
            const float* a = &src.rgba[(static_cast<size_t>(sy0) * src.w + sx0) * 4];
            const float* b = &src.rgba[(static_cast<size_t>(sy0) * src.w + sx1) * 4];
            const float* c = &src.rgba[(static_cast<size_t>(sy1) * src.w + sx0) * 4];
            const float* d = &src.rgba[(static_cast<size_t>(sy1) * src.w + sx1) * 4];
            float* o = &dst.rgba[(static_cast<size_t>(y) * dst.w + x) * 4];
            for (int k = 0; k < 4; ++k) {
                o[k] = 0.25f * (a[k] + b[k] + c[k] + d[k]);
            }
        }
    }
}

void GaussianBlurCpu(const CpuImage& src, CpuImage& tmp, CpuImage& dst, float sigmaEighth) {
    const float safeSigma = std::max(0.25f, sigmaEighth);
    const int radius = std::min(48, std::max(1, static_cast<int>(std::ceil(3.0f * safeSigma))));
    std::vector<float> w(radius + 1);
    float sum = 1.0f;
    w[0] = 1.0f;
    const float inv2s2 = 0.5f / (safeSigma * safeSigma);
    for (int i = 1; i <= radius; ++i) {
        w[i] = std::exp(-static_cast<float>(i * i) * inv2s2);
        sum += 2.0f * w[i];
    }
    const float invSum = 1.0f / sum;
    for (int i = 0; i <= radius; ++i) {
        w[i] *= invSum;
    }

    tmp.w = src.w;
    tmp.h = src.h;
    tmp.rgba.resize(src.rgba.size());
    for (uint32_t y = 0; y < src.h; ++y) {
        const size_t rowBase = static_cast<size_t>(y) * src.w;
        for (uint32_t x = 0; x < src.w; ++x) {
            float acc[4] = {0, 0, 0, 0};
            const float* center = &src.rgba[(rowBase + x) * 4];
            for (int c = 0; c < 4; ++c) acc[c] = center[c] * w[0];
            for (int i = 1; i <= radius; ++i) {
                const int xl = std::max(0, static_cast<int>(x) - i);
                const int xr = std::min(static_cast<int>(src.w) - 1, static_cast<int>(x) + i);
                const float* pl = &src.rgba[(rowBase + xl) * 4];
                const float* pr = &src.rgba[(rowBase + xr) * 4];
                const float wi = w[i];
                for (int c = 0; c < 4; ++c) acc[c] += (pl[c] + pr[c]) * wi;
            }
            float* o = &tmp.rgba[(rowBase + x) * 4];
            for (int c = 0; c < 4; ++c) o[c] = acc[c];
        }
    }

    dst.w = src.w;
    dst.h = src.h;
    dst.rgba.resize(src.rgba.size());
    for (uint32_t y = 0; y < src.h; ++y) {
        for (uint32_t x = 0; x < src.w; ++x) {
            float acc[4] = {0, 0, 0, 0};
            const float* center = &tmp.rgba[(static_cast<size_t>(y) * src.w + x) * 4];
            for (int c = 0; c < 4; ++c) acc[c] = center[c] * w[0];
            for (int i = 1; i <= radius; ++i) {
                const int yt = std::max(0, static_cast<int>(y) - i);
                const int yb = std::min(static_cast<int>(src.h) - 1, static_cast<int>(y) + i);
                const float* pt = &tmp.rgba[(static_cast<size_t>(yt) * src.w + x) * 4];
                const float* pb = &tmp.rgba[(static_cast<size_t>(yb) * src.w + x) * 4];
                const float wi = w[i];
                for (int c = 0; c < 4; ++c) acc[c] += (pt[c] + pb[c]) * wi;
            }
            float* o = &dst.rgba[(static_cast<size_t>(y) * src.w + x) * 4];
            for (int c = 0; c < 4; ++c) o[c] = acc[c];
        }
    }
}

struct GlTextureFbo {
    GLuint tex = 0;
    GLuint fbo = 0;
    uint32_t w = 0;
    uint32_t h = 0;

    void Destroy() {
        if (fbo != 0) {
            glDeleteFramebuffers(1, &fbo);
            fbo = 0;
        }
        if (tex != 0) {
            glDeleteTextures(1, &tex);
            tex = 0;
        }
        w = 0;
        h = 0;
    }

    bool Ensure(uint32_t needW, uint32_t needH, bool exactSize) {
        if (needW == 0 || needH == 0) return false;
        const bool ok = exactSize ? (tex != 0 && w == needW && h == needH) : (tex != 0 && w >= needW && h >= needH);
        if (ok) return true;
        if (tex == 0) glGenTextures(1, &tex);
        if (fbo == 0) glGenFramebuffers(1, &fbo);
        w = exactSize ? needW : std::max(w, needW);
        h = exactSize ? needH : std::max(h, needH);
        glBindTexture(GL_TEXTURE_2D, tex);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, static_cast<GLsizei>(w), static_cast<GLsizei>(h), 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
        glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
        const GLenum status = glCheckFramebufferStatus(GL_FRAMEBUFFER);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return status == GL_FRAMEBUFFER_COMPLETE;
    }
};

struct BackdropSlot {
    uint32_t sharpW = 0;
    uint32_t sharpH = 0;
    uint32_t qW = 0;
    uint32_t qH = 0;
    uint32_t eW = 0;
    uint32_t eH = 0;
    uint64_t generation = 0;

    // GPU textures
    GLuint texSharp = 0;
    uint32_t texSharpW = 0;
    uint32_t texSharpH = 0;
    GlTextureFbo quarter;
    GlTextureFbo eighth;
    GlTextureFbo blurTemp;
    GlTextureFbo coreBlurTemp;
    GlTextureFbo coreBlur;
    uint64_t coreBlurGeneration = 0;
    int coreBlurSigmaKey = -1;
    struct WideEntry {
        GlTextureFbo fbo;
        uint64_t generation = 0;
    };
    std::unordered_map<int, WideEntry> wideBySigmaKey;

    // CPU fallback images
    CpuImage cpuSharp;
    CpuImage cpuQuarter;
    CpuImage cpuEighth;
    CpuImage cpuBlurTmp;
    CpuImage cpuCoreBlurTmp;
    CpuImage cpuCoreBlur;
    uint64_t cpuCoreBlurGeneration = 0;
    int cpuCoreBlurSigmaKey = -1;
    struct CpuWideEntry {
        CpuImage img;
        uint64_t generation = 0;
    };
    std::unordered_map<int, CpuWideEntry> cpuWideBySigmaKey;

    void DestroyGl() {
        if (texSharp != 0) {
            glDeleteTextures(1, &texSharp);
            texSharp = 0;
        }
        texSharpW = 0;
        texSharpH = 0;
        quarter.Destroy();
        eighth.Destroy();
        blurTemp.Destroy();
        coreBlurTemp.Destroy();
        coreBlur.Destroy();
        coreBlurGeneration = 0;
        coreBlurSigmaKey = -1;
        for (auto& kv : wideBySigmaKey) {
            kv.second.fbo.Destroy();
        }
        wideBySigmaKey.clear();
    }
};

}  // namespace

struct LiquidGlassEngine::Impl {
    std::mutex qMu;
    std::condition_variable qCv;
    std::deque<std::function<void()>> tasks;
    bool stopping = false;
    std::thread glThread;

    bool initialized = false;
    bool useGl = false;
    std::string backendInfo = "uninitialized";
    std::string lastPerfStats = "none";
    std::mutex infoMu;

    EGLDisplay eglDisplay = EGL_NO_DISPLAY;
    EGLContext eglContext = EGL_NO_CONTEXT;
    EGLSurface eglSurface = EGL_NO_SURFACE;

    GLuint vao = 0;
    GLuint progDownsample = 0;
    GLuint progBlur = 0;
    GLuint progInterior = 0;
    GLuint progSoftEdge = 0;

    // Cached uniform locations
    GLint locDsSrc = -1, locDsInvSize = -1, locDsMaxUV = -1;
    GLint locBlSrc = -1, locBlInvSize = -1, locBlAxis = -1, locBlLo = -1, locBlHi = -1;
    GLint locBlTapCount = -1, locBlOffsets = -1, locBlWeights = -1;
    GLint locInSharp = -1, locInWide = -1, locInSize = -1, locInOrigin = -1, locInRadii = -1;
    GLint locInLens = -1, locInMode = -1, locInTone = -1;
    GLint locInSharpScale = -1, locInSharpLo = -1, locInSharpHi = -1;
    GLint locInWideScale = -1, locInWideLo = -1, locInWideHi = -1, locInSwapOutRB = -1;
    GLint locSeCore = -1, locSeHalo = -1, locSeOutSize = -1, locSeOrigin = -1, locSeFullSize = -1;
    GLint locSeSafe = -1, locSeFlags = -1, locSeScrim = -1;
    GLint locSeCoreScale = -1, locSeCoreLo = -1, locSeCoreHi = -1;
    GLint locSeHaloScale = -1, locSeHaloLo = -1, locSeHaloHi = -1, locSeSwapOutRB = -1;

    GlTextureFbo outputFbo;
    std::vector<uint8_t> scratchPack;
    std::vector<uint8_t> scratchRead;

    std::unordered_map<std::string, BackdropSlot> slots;

    Impl() {
        glThread = std::thread([this]() { WorkerLoop(); });
    }

    ~Impl() {
        {
            std::lock_guard<std::mutex> lock(qMu);
            stopping = true;
        }
        qCv.notify_all();
        if (glThread.joinable()) {
            glThread.join();
        }
    }

    void WorkerLoop() {
        while (true) {
            std::function<void()> fn;
            {
                std::unique_lock<std::mutex> lock(qMu);
                qCv.wait(lock, [this]() { return stopping || !tasks.empty(); });
                if (stopping && tasks.empty()) {
                    break;
                }
                fn = std::move(tasks.front());
                tasks.pop_front();
            }
            if (fn) {
                fn();
            }
        }
        ShutdownGlOnWorker();
    }

    void RunSyncOnGlThread(std::function<void()> fn) {
        std::mutex doneMu;
        std::condition_variable doneCv;
        bool done = false;
        {
            std::lock_guard<std::mutex> lock(qMu);
            if (stopping) return;
            tasks.push_back([&]() {
                fn();
                {
                    std::lock_guard<std::mutex> dLock(doneMu);
                    done = true;
                }
                doneCv.notify_one();
            });
        }
        qCv.notify_one();
        std::unique_lock<std::mutex> dLock(doneMu);
        doneCv.wait(dLock, [&]() { return done; });
    }

    void ShutdownGlOnWorker() {
        if (useGl && MakeCurrent()) {
            for (auto& kv : slots) {
                kv.second.DestroyGl();
            }
            outputFbo.Destroy();
            if (progDownsample) glDeleteProgram(progDownsample);
            if (progBlur) glDeleteProgram(progBlur);
            if (progInterior) glDeleteProgram(progInterior);
            if (progSoftEdge) glDeleteProgram(progSoftEdge);
            if (vao) glDeleteVertexArrays(1, &vao);
            eglMakeCurrent(eglDisplay, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        }
        if (eglSurface != EGL_NO_SURFACE) eglDestroySurface(eglDisplay, eglSurface);
        if (eglContext != EGL_NO_CONTEXT) eglDestroyContext(eglDisplay, eglContext);
        if (eglDisplay != EGL_NO_DISPLAY) eglTerminate(eglDisplay);
    }

    bool MakeCurrent() {
        if (!useGl) return false;
        if (eglGetCurrentContext() == eglContext) return true;
        return eglMakeCurrent(eglDisplay, eglSurface, eglSurface, eglContext) == EGL_TRUE;
    }

    static GLuint CompileShader(GLenum type, const char* src) {
        GLuint sh = glCreateShader(type);
        if (!sh) return 0;
        glShaderSource(sh, 1, &src, nullptr);
        glCompileShader(sh);
        GLint ok = 0;
        glGetShaderiv(sh, GL_COMPILE_STATUS, &ok);
        if (!ok) {
            char buf[512];
            glGetShaderInfoLog(sh, sizeof(buf), nullptr, buf);
            OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag, "GL shader compile failed: %{public}s", buf);
            glDeleteShader(sh);
            return 0;
        }
        return sh;
    }

    static GLuint LinkProgram(GLuint vs, const char* fsSrc) {
        GLuint fs = CompileShader(GL_FRAGMENT_SHADER, fsSrc);
        if (!fs) return 0;
        GLuint prog = glCreateProgram();
        glAttachShader(prog, vs);
        glAttachShader(prog, fs);
        glLinkProgram(prog);
        glDeleteShader(fs);
        GLint ok = 0;
        glGetProgramiv(prog, GL_LINK_STATUS, &ok);
        if (!ok) {
            char buf[512];
            glGetProgramInfoLog(prog, sizeof(buf), nullptr, buf);
            OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag, "GL program link failed: %{public}s", buf);
            glDeleteProgram(prog);
            return 0;
        }
        return prog;
    }

    void InitOnce() {
        if (initialized) return;
        initialized = true;

        eglDisplay = eglGetDisplay(EGL_DEFAULT_DISPLAY);
        if (eglDisplay == EGL_NO_DISPLAY) {
            FallbackCpu("eglGetDisplay failed");
            return;
        }
        EGLint major = 0, minor = 0;
        if (eglInitialize(eglDisplay, &major, &minor) != EGL_TRUE) {
            FallbackCpu("eglInitialize failed");
            return;
        }

        const EGLint cfgAttribs[] = {
            EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
            EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
            EGL_RED_SIZE, 8,
            EGL_GREEN_SIZE, 8,
            EGL_BLUE_SIZE, 8,
            EGL_ALPHA_SIZE, 8,
            EGL_NONE
        };
        EGLConfig config = nullptr;
        EGLint numCfg = 0;
        if (eglChooseConfig(eglDisplay, cfgAttribs, &config, 1, &numCfg) != EGL_TRUE || numCfg < 1) {
            FallbackCpu("eglChooseConfig failed");
            return;
        }

        const EGLint ctxAttribs[] = { EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE };
        eglContext = eglCreateContext(eglDisplay, config, EGL_NO_CONTEXT, ctxAttribs);
        if (eglContext == EGL_NO_CONTEXT) {
            FallbackCpu("eglCreateContext failed");
            return;
        }

        const EGLint pbAttribs[] = { EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE };
        eglSurface = eglCreatePbufferSurface(eglDisplay, config, pbAttribs);
        if (eglSurface == EGL_NO_SURFACE) {
            // Try surfaceless context if pbuffer failed
            if (eglMakeCurrent(eglDisplay, EGL_NO_SURFACE, EGL_NO_SURFACE, eglContext) != EGL_TRUE) {
                FallbackCpu("eglCreatePbufferSurface & surfaceless failed");
                return;
            }
        } else {
            if (eglMakeCurrent(eglDisplay, eglSurface, eglSurface, eglContext) != EGL_TRUE) {
                FallbackCpu("eglMakeCurrent failed");
                return;
            }
        }

        GLuint vs = CompileShader(GL_VERTEX_SHADER, kFullscreenVertSrc);
        if (!vs) {
            FallbackCpu("vertex shader failed");
            return;
        }
        progDownsample = LinkProgram(vs, kDownsampleFragSrc);
        progBlur = LinkProgram(vs, kBlurFragSrc);
        progInterior = LinkProgram(vs, kInteriorFragSrc);
        progSoftEdge = LinkProgram(vs, kSoftEdgeFragSrc);
        glDeleteShader(vs);
        if (!progDownsample || !progBlur || !progInterior || !progSoftEdge) {
            FallbackCpu("shader link failed");
            return;
        }

        glGenVertexArrays(1, &vao);
        glDisable(GL_DEPTH_TEST);
        glDisable(GL_STENCIL_TEST);
        glDisable(GL_BLEND);
        glDisable(GL_CULL_FACE);
        glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
        glPixelStorei(GL_PACK_ALIGNMENT, 1);

        locDsSrc = glGetUniformLocation(progDownsample, "uSrc");
        locDsInvSize = glGetUniformLocation(progDownsample, "uInvSrcSize");
        locDsMaxUV = glGetUniformLocation(progDownsample, "uMaxSrcUV");

        locBlSrc = glGetUniformLocation(progBlur, "uSrc");
        locBlInvSize = glGetUniformLocation(progBlur, "uInvSize");
        locBlAxis = glGetUniformLocation(progBlur, "uAxis");
        locBlLo = glGetUniformLocation(progBlur, "uClampLo");
        locBlHi = glGetUniformLocation(progBlur, "uClampHi");
        locBlTapCount = glGetUniformLocation(progBlur, "uTapCount");
        locBlOffsets = glGetUniformLocation(progBlur, "uOffsets");
        locBlWeights = glGetUniformLocation(progBlur, "uWeights");

        locInSharp = glGetUniformLocation(progInterior, "uTexSharp");
        locInWide = glGetUniformLocation(progInterior, "uTexWide");
        locInSize = glGetUniformLocation(progInterior, "uSize");
        locInOrigin = glGetUniformLocation(progInterior, "uCtrlOrigin");
        locInRadii = glGetUniformLocation(progInterior, "uCornerRadii");
        locInLens = glGetUniformLocation(progInterior, "uLens");
        locInMode = glGetUniformLocation(progInterior, "uMode");
        locInTone = glGetUniformLocation(progInterior, "uTone");
        locInSharpScale = glGetUniformLocation(progInterior, "uSharpScale");
        locInSharpLo = glGetUniformLocation(progInterior, "uSharpLo");
        locInSharpHi = glGetUniformLocation(progInterior, "uSharpHi");
        locInWideScale = glGetUniformLocation(progInterior, "uWideScale");
        locInWideLo = glGetUniformLocation(progInterior, "uWideLo");
        locInWideHi = glGetUniformLocation(progInterior, "uWideHi");
        locInSwapOutRB = glGetUniformLocation(progInterior, "uSwapOutRB");

        locSeCore = glGetUniformLocation(progSoftEdge, "uTexCore");
        locSeHalo = glGetUniformLocation(progSoftEdge, "uTexHalo");
        locSeOutSize = glGetUniformLocation(progSoftEdge, "uOutSize");
        locSeOrigin = glGetUniformLocation(progSoftEdge, "uStripOrigin");
        locSeFullSize = glGetUniformLocation(progSoftEdge, "uStripFullSize");
        locSeSafe = glGetUniformLocation(progSoftEdge, "uSafeInsetPx");
        locSeFlags = glGetUniformLocation(progSoftEdge, "uFlags");
        locSeScrim = glGetUniformLocation(progSoftEdge, "uScrim");
        locSeCoreScale = glGetUniformLocation(progSoftEdge, "uCoreScale");
        locSeCoreLo = glGetUniformLocation(progSoftEdge, "uCoreLo");
        locSeCoreHi = glGetUniformLocation(progSoftEdge, "uCoreHi");
        locSeHaloScale = glGetUniformLocation(progSoftEdge, "uHaloScale");
        locSeHaloLo = glGetUniformLocation(progSoftEdge, "uHaloLo");
        locSeHaloHi = glGetUniformLocation(progSoftEdge, "uHaloHi");
        locSeSwapOutRB = glGetUniformLocation(progSoftEdge, "uSwapOutRB");

        const char* renderer = reinterpret_cast<const char*>(glGetString(GL_RENDERER));
        const char* version = reinterpret_cast<const char*>(glGetString(GL_VERSION));
        {
            std::lock_guard<std::mutex> lock(infoMu);
            backendInfo = std::string("gles3:") + (renderer ? renderer : "unknown") + "|" + (version ? version : "unknown");
        }
        useGl = true;
        OH_LOG_Print(LOG_APP, LOG_INFO, kLogDomain, kLogTag, "LiquidGlassEngine GL worker ready: %{public}s", backendInfo.c_str());
    }

    void FallbackCpu(const char* reason) {
        useGl = false;
        {
            std::lock_guard<std::mutex> lock(infoMu);
            backendInfo = std::string("cpu:") + reason;
        }
        OH_LOG_Print(LOG_APP, LOG_WARN, kLogDomain, kLogTag, "LiquidGlassEngine falling back to CPU: %{public}s", reason);
    }

    void DrawFullscreen() {
        glBindVertexArray(vao);
        glDrawArrays(GL_TRIANGLES, 0, 3);
    }

    void RunGlDownsample(GLuint srcTex, uint32_t srcW, uint32_t srcH, GlTextureFbo& dst) {
        glBindFramebuffer(GL_FRAMEBUFFER, dst.fbo);
        glViewport(0, 0, static_cast<GLsizei>(dst.w), static_cast<GLsizei>(dst.h));
        glUseProgram(progDownsample);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, srcTex);
        glUniform1i(locDsSrc, 0);
        glUniform2f(locDsInvSize, 1.0f / static_cast<float>(srcW), 1.0f / static_cast<float>(srcH));
        glUniform2f(locDsMaxUV, (static_cast<float>(srcW) - 0.5f) / static_cast<float>(srcW),
                    (static_cast<float>(srcH) - 0.5f) / static_cast<float>(srcH));
        DrawFullscreen();
    }

    GlTextureFbo* EnsureGlWide(BackdropSlot& slot, float sigmaDp, float density) {
        const float sigmaFullPx = std::max(0.5f, sigmaDp * std::max(1.0f, density));
        const float sigmaEighth = std::sqrt(std::max(0.10f, (sigmaFullPx / 8.0f) * (sigmaFullPx / 8.0f) - 0.25f));
        const int key = static_cast<int>(std::lround(sigmaEighth * 20.0f));

        auto& entry = slot.wideBySigmaKey[key];
        if (entry.generation == slot.generation && entry.fbo.tex != 0) {
            return &entry.fbo;
        }
        if (!slot.blurTemp.Ensure(slot.eW, slot.eH, true) || !entry.fbo.Ensure(slot.eW, slot.eH, true)) {
            return nullptr;
        }

        const GaussianKernel kernel = BuildLinearGaussianKernel(sigmaEighth);
        const float invW = 1.0f / static_cast<float>(slot.eW);
        const float invH = 1.0f / static_cast<float>(slot.eH);
        const float validMaxX = std::min(static_cast<float>(slot.eW), static_cast<float>(slot.sharpW) * 0.25f);
        const float validMaxY = std::min(static_cast<float>(slot.eH), static_cast<float>(slot.sharpH) * 0.25f);
        const float loX = 0.5f * invW;
        const float loY = 0.5f * invH;
        const float hiX = std::max(loX, (validMaxX - 0.5f) * invW);
        const float hiY = std::max(loY, (validMaxY - 0.5f) * invH);

        glUseProgram(progBlur);
        glUniform1i(locBlSrc, 0);
        glUniform2f(locBlInvSize, invW, invH);
        glUniform2f(locBlLo, loX, loY);
        glUniform2f(locBlHi, hiX, hiY);
        glUniform1i(locBlTapCount, kernel.count);
        glUniform1fv(locBlOffsets, kMaxLinearTaps, kernel.offsets);
        glUniform1fv(locBlWeights, kMaxLinearTaps, kernel.weights);

        // Pass H: eighth -> blurTemp
        glBindFramebuffer(GL_FRAMEBUFFER, slot.blurTemp.fbo);
        glViewport(0, 0, static_cast<GLsizei>(slot.eW), static_cast<GLsizei>(slot.eH));
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.eighth.tex);
        glUniform2f(locBlAxis, invW, 0.0f);
        DrawFullscreen();

        // Pass V: blurTemp -> wide
        glBindFramebuffer(GL_FRAMEBUFFER, entry.fbo.fbo);
        glViewport(0, 0, static_cast<GLsizei>(slot.eW), static_cast<GLsizei>(slot.eH));
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.blurTemp.tex);
        glUniform2f(locBlAxis, 0.0f, invH);
        DrawFullscreen();

        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        entry.generation = slot.generation;
        return &entry.fbo;
    }

    CpuImage* EnsureCpuWide(BackdropSlot& slot, float sigmaDp, float density) {
        const float sigmaFullPx = std::max(0.5f, sigmaDp * std::max(1.0f, density));
        const float sigmaEighth = std::sqrt(std::max(0.10f, (sigmaFullPx / 8.0f) * (sigmaFullPx / 8.0f) - 0.25f));
        const int key = static_cast<int>(std::lround(sigmaEighth * 20.0f));
        auto& entry = slot.cpuWideBySigmaKey[key];
        if (entry.generation == slot.generation && entry.img.w == slot.eW && entry.img.h == slot.eH) {
            return &entry.img;
        }
        GaussianBlurCpu(slot.cpuEighth, slot.cpuBlurTmp, entry.img, sigmaEighth);
        entry.generation = slot.generation;
        return &entry.img;
    }

    GlTextureFbo* EnsureGlCoreBlur(BackdropSlot& slot, float coreSigmaDp, float density) {
        const float sigmaHalf = std::max(0.25f, coreSigmaDp * std::max(1.0f, density) * 0.5f);
        const int key = static_cast<int>(std::lround(sigmaHalf * 20.0f));
        if (slot.coreBlurGeneration == slot.generation && slot.coreBlurSigmaKey == key && slot.coreBlur.tex != 0) {
            return &slot.coreBlur;
        }
        if (!slot.coreBlurTemp.Ensure(slot.sharpW, slot.sharpH, true) || !slot.coreBlur.Ensure(slot.sharpW, slot.sharpH, true)) {
            return nullptr;
        }
        const GaussianKernel kernel = BuildLinearGaussianKernel(sigmaHalf);
        const float invW = 1.0f / static_cast<float>(slot.sharpW);
        const float invH = 1.0f / static_cast<float>(slot.sharpH);
        const float loX = 0.5f * invW;
        const float loY = 0.5f * invH;
        const float hiX = std::max(loX, 1.0f - loX);
        const float hiY = std::max(loY, 1.0f - loY);

        glUseProgram(progBlur);
        glUniform1i(locBlSrc, 0);
        glUniform2f(locBlInvSize, invW, invH);
        glUniform2f(locBlLo, loX, loY);
        glUniform2f(locBlHi, hiX, hiY);
        glUniform1i(locBlTapCount, kernel.count);
        glUniform1fv(locBlOffsets, kMaxLinearTaps, kernel.offsets);
        glUniform1fv(locBlWeights, kMaxLinearTaps, kernel.weights);

        glBindFramebuffer(GL_FRAMEBUFFER, slot.coreBlurTemp.fbo);
        glViewport(0, 0, static_cast<GLsizei>(slot.sharpW), static_cast<GLsizei>(slot.sharpH));
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.texSharp);
        glUniform2f(locBlAxis, invW, 0.0f);
        DrawFullscreen();

        glBindFramebuffer(GL_FRAMEBUFFER, slot.coreBlur.fbo);
        glViewport(0, 0, static_cast<GLsizei>(slot.sharpW), static_cast<GLsizei>(slot.sharpH));
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.coreBlurTemp.tex);
        glUniform2f(locBlAxis, 0.0f, invH);
        DrawFullscreen();

        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        slot.coreBlurGeneration = slot.generation;
        slot.coreBlurSigmaKey = key;
        return &slot.coreBlur;
    }

    CpuImage* EnsureCpuCoreBlur(BackdropSlot& slot, float coreSigmaDp, float density) {
        const float sigmaHalf = std::max(0.25f, coreSigmaDp * std::max(1.0f, density) * 0.5f);
        const int key = static_cast<int>(std::lround(sigmaHalf * 20.0f));
        if (slot.cpuCoreBlurGeneration == slot.generation && slot.cpuCoreBlurSigmaKey == key && slot.cpuCoreBlur.w == slot.sharpW) {
            return &slot.cpuCoreBlur;
        }
        GaussianBlurCpu(slot.cpuSharp, slot.cpuCoreBlurTmp, slot.cpuCoreBlur, sigmaHalf);
        slot.cpuCoreBlurGeneration = slot.generation;
        slot.cpuCoreBlurSigmaKey = key;
        return &slot.cpuCoreBlur;
    }

    bool UpdateBackdropOnWorker(
        const std::string& slotId,
        const RawImageView& sharpHalf,
        float defaultSigmaDp,
        float density);

    bool RenderInteriorOnWorker(
        const std::string& slotId,
        const RawImageMutView& out,
        const GlassRenderParams& params);

    bool RenderSoftEdgeOnWorker(
        const std::string& slotId,
        const RawImageMutView& out,
        const SoftEdgeRenderParams& params);
};

LiquidGlassEngine& LiquidGlassEngine::Instance() {
    static LiquidGlassEngine inst;
    return inst;
}

LiquidGlassEngine::LiquidGlassEngine() : impl_(new Impl()) {}
LiquidGlassEngine::~LiquidGlassEngine() { delete impl_; }

std::string LiquidGlassEngine::GetBackendInfo() {
    impl_->RunSyncOnGlThread([this]() { impl_->InitOnce(); });
    std::lock_guard<std::mutex> lock(impl_->infoMu);
    return impl_->backendInfo;
}

std::string LiquidGlassEngine::GetLastPerfStats() {
    std::lock_guard<std::mutex> lock(impl_->infoMu);
    return impl_->lastPerfStats;
}

void LiquidGlassEngine::ReleaseBackdrop(const std::string& slotId) {
    impl_->RunSyncOnGlThread([this, &slotId]() {
        auto it = impl_->slots.find(slotId);
        if (it == impl_->slots.end()) return;
        if (impl_->useGl && impl_->MakeCurrent()) {
            it->second.DestroyGl();
        }
        impl_->slots.erase(it);
    });
}

bool LiquidGlassEngine::ExecuteBatchOnWorker(FrameBatchRequest& req, FrameBatchTiming* outTiming) {
    bool allOk = false;
    FrameBatchTiming timing;
    impl_->RunSyncOnGlThread([&]() {
        using Clock = std::chrono::steady_clock;
        const auto t0 = Clock::now();
        impl_->InitOnce();

        bool bgOk = true;
        if (req.hasBackdrop) {
            bgOk = impl_->UpdateBackdropOnWorker(req.slotId, req.sharpHalf, req.defaultSigmaDp, req.density);
        }
        const auto t1 = Clock::now();

        bool anyRendered = bgOk;
        for (auto& job : req.interiors) {
            job.ok = impl_->RenderInteriorOnWorker(req.slotId, job.out, job.params);
            if (job.ok) anyRendered = true;
        }
        const auto t2 = Clock::now();

        for (auto& job : req.softEdges) {
            job.ok = impl_->RenderSoftEdgeOnWorker(req.slotId, job.out, job.params);
            if (job.ok) anyRendered = true;
        }
        const auto t3 = Clock::now();

        timing.uploadPyramidMs = std::chrono::duration<float, std::milli>(t1 - t0).count();
        timing.interiorsMs = std::chrono::duration<float, std::milli>(t2 - t1).count();
        timing.softEdgesMs = std::chrono::duration<float, std::milli>(t3 - t2).count();
        timing.totalMs = std::chrono::duration<float, std::milli>(t3 - t0).count();

        char buf[160];
        std::snprintf(buf, sizeof(buf), "bg=%d pyr=%.2fms int(%zu)=%.2fms edge(%zu)=%.2fms tot=%.2fms",
                      req.hasBackdrop ? 1 : 0, timing.uploadPyramidMs,
                      req.interiors.size(), timing.interiorsMs,
                      req.softEdges.size(), timing.softEdgesMs, timing.totalMs);
        {
            std::lock_guard<std::mutex> lock(impl_->infoMu);
            impl_->lastPerfStats = buf;
        }
        allOk = bgOk && anyRendered;
    });
    if (outTiming) {
        *outTiming = timing;
    }
    return allOk;
}

bool LiquidGlassEngine::Impl::UpdateBackdropOnWorker(
    const std::string& slotId,
    const RawImageView& sharpHalf,
    float defaultSigmaDp,
    float density) {
    if (!sharpHalf.data || sharpHalf.width < 2 || sharpHalf.height < 2) {
        return false;
    }

    BackdropSlot& slot = slots[slotId];
    slot.sharpW = sharpHalf.width;
    slot.sharpH = sharpHalf.height;
    slot.qW = std::max(1u, (slot.sharpW + 1u) / 2u);
    slot.qH = std::max(1u, (slot.sharpH + 1u) / 2u);
    slot.eW = std::max(1u, (slot.qW + 1u) / 2u);
    slot.eH = std::max(1u, (slot.qH + 1u) / 2u);
    slot.generation += 1;

    if (useGl && MakeCurrent()) {
        if (slot.texSharp == 0) {
            glGenTextures(1, &slot.texSharp);
        }
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.texSharp);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_R, sharpHalf.isBgra ? GL_BLUE : GL_RED);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_G, GL_GREEN);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_B, sharpHalf.isBgra ? GL_RED : GL_BLUE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_A, GL_ALPHA);

        const uint32_t tightBytes = sharpHalf.width * 4;
        const uint8_t* uploadPtr = sharpHalf.data;
        if (sharpHalf.rowStride == tightBytes) {
            glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
        } else if ((sharpHalf.rowStride % 4) == 0) {
            glPixelStorei(GL_UNPACK_ROW_LENGTH, static_cast<GLint>(sharpHalf.rowStride / 4));
        } else {
            scratchPack.resize(static_cast<size_t>(tightBytes) * sharpHalf.height);
            for (uint32_t y = 0; y < sharpHalf.height; ++y) {
                std::memcpy(
                    scratchPack.data() + static_cast<size_t>(y) * tightBytes,
                    sharpHalf.data + static_cast<size_t>(y) * sharpHalf.rowStride,
                    tightBytes);
            }
            glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
            uploadPtr = scratchPack.data();
        }

        if (slot.texSharpW != slot.sharpW || slot.texSharpH != slot.sharpH) {
            glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, static_cast<GLsizei>(slot.sharpW),
                         static_cast<GLsizei>(slot.sharpH), 0, GL_RGBA, GL_UNSIGNED_BYTE, uploadPtr);
            slot.texSharpW = slot.sharpW;
            slot.texSharpH = slot.sharpH;
        } else {
            glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, static_cast<GLsizei>(slot.sharpW),
                            static_cast<GLsizei>(slot.sharpH), GL_RGBA, GL_UNSIGNED_BYTE, uploadPtr);
        }
        glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);

        if (!slot.quarter.Ensure(slot.qW, slot.qH, true) || !slot.eighth.Ensure(slot.eW, slot.eH, true)) {
            return false;
        }

        RunGlDownsample(slot.texSharp, slot.sharpW, slot.sharpH, slot.quarter);
        RunGlDownsample(slot.quarter.tex, slot.qW, slot.qH, slot.eighth);

        if (defaultSigmaDp > 0.1f) {
            EnsureGlWide(slot, defaultSigmaDp, density);
        }
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return true;
    }

    slot.cpuSharp.w = slot.sharpW;
    slot.cpuSharp.h = slot.sharpH;
    slot.cpuSharp.rgba.resize(static_cast<size_t>(slot.sharpW) * slot.sharpH * 4);
    constexpr float kInv255 = 1.0f / 255.0f;
    for (uint32_t y = 0; y < slot.sharpH; ++y) {
        const uint8_t* row = sharpHalf.data + static_cast<size_t>(y) * sharpHalf.rowStride;
        float* dst = &slot.cpuSharp.rgba[static_cast<size_t>(y) * slot.sharpW * 4];
        for (uint32_t x = 0; x < slot.sharpW; ++x) {
            const uint8_t b0 = row[x * 4 + 0];
            const uint8_t b1 = row[x * 4 + 1];
            const uint8_t b2 = row[x * 4 + 2];
            const uint8_t b3 = row[x * 4 + 3];
            dst[x * 4 + 0] = (sharpHalf.isBgra ? b2 : b0) * kInv255;
            dst[x * 4 + 1] = b1 * kInv255;
            dst[x * 4 + 2] = (sharpHalf.isBgra ? b0 : b2) * kInv255;
            dst[x * 4 + 3] = b3 * kInv255;
        }
    }
    Downsample2xCpu(slot.cpuSharp, slot.cpuQuarter);
    Downsample2xCpu(slot.cpuQuarter, slot.cpuEighth);
    if (defaultSigmaDp > 0.1f) {
        EnsureCpuWide(slot, defaultSigmaDp, density);
    }
    return true;
}

bool LiquidGlassEngine::Impl::RenderInteriorOnWorker(
    const std::string& slotId,
    const RawImageMutView& out,
    const GlassRenderParams& params) {
    if (!out.data || out.width < 2 || out.height < 2) {
        return false;
    }

    auto it = slots.find(slotId);
    if (it == slots.end() || it->second.generation == 0) {
        return false;
    }
    BackdropSlot& slot = it->second;

    const float density = std::max(1.0f, params.density);
    const float bgFullW = std::max(2.0f, params.bgFullWidth);
    const float bgFullH = std::max(2.0f, params.bgFullHeight);
    const float minHalfPx = std::min(static_cast<float>(out.width), static_cast<float>(out.height)) * 0.5f;
    const float bandPx = std::min(std::max(0.0f, params.lensBandDp * density), minHalfPx * 0.92f);
    const float reachPx = std::max(0.0f, params.lensReachDp * density);

    if (useGl && MakeCurrent()) {
        GlTextureFbo* wideFbo = EnsureGlWide(slot, params.wideSigmaDp, density);
        if (!wideFbo) return false;
        const bool useSoftDetail = params.detailSigmaDp > 0.35f;
        GlTextureFbo* detailFbo = useSoftDetail ? EnsureGlWide(slot, params.detailSigmaDp, density) : nullptr;
        if (useSoftDetail && !detailFbo) return false;
        if (!outputFbo.Ensure(out.width, out.height, false)) return false;

        glBindFramebuffer(GL_FRAMEBUFFER, outputFbo.fbo);
        glViewport(0, 0, static_cast<GLsizei>(out.width), static_cast<GLsizei>(out.height));
        glUseProgram(progInterior);

        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, useSoftDetail ? detailFbo->tex : slot.texSharp);
        glUniform1i(locInSharp, 0);

        glActiveTexture(GL_TEXTURE1);
        glBindTexture(GL_TEXTURE_2D, wideFbo->tex);
        glUniform1i(locInWide, 1);

        glUniform2f(locInSize, static_cast<float>(out.width), static_cast<float>(out.height));
        glUniform2f(locInOrigin, params.ctrlOriginX, params.ctrlOriginY);
        glUniform4f(locInRadii, params.rTL, params.rTR, params.rBR, params.rBL);
        glUniform2f(locInLens, bandPx, reachPx);
        glUniform2f(locInMode, params.isDark, ClampF(params.frost, 0.0f, 1.0f));
        glUniform4f(locInTone, params.toneC0, params.toneC1, params.toneC2, params.toneSat);

        const float invBgW = 1.0f / bgFullW;
        const float invBgH = 1.0f / bgFullH;
        const float wideScaleX = (static_cast<float>(slot.sharpW) * invBgW * 0.25f) / static_cast<float>(slot.eW);
        const float wideScaleY = (static_cast<float>(slot.sharpH) * invBgH * 0.25f) / static_cast<float>(slot.eH);
        const float wideLoX = 0.5f / static_cast<float>(slot.eW);
        const float wideLoY = 0.5f / static_cast<float>(slot.eH);
        const float validMaxX = std::min(static_cast<float>(slot.eW), static_cast<float>(slot.sharpW) * 0.25f);
        const float validMaxY = std::min(static_cast<float>(slot.eH), static_cast<float>(slot.sharpH) * 0.25f);
        const float wideHiX = std::max(wideLoX, (validMaxX - 0.5f) / static_cast<float>(slot.eW));
        const float wideHiY = std::max(wideLoY, (validMaxY - 0.5f) / static_cast<float>(slot.eH));

        if (useSoftDetail) {
            glUniform2f(locInSharpScale, wideScaleX, wideScaleY);
            glUniform2f(locInSharpLo, wideLoX, wideLoY);
            glUniform2f(locInSharpHi, wideHiX, wideHiY);
        } else {
            const float sharpLoX = 0.5f / static_cast<float>(slot.sharpW);
            const float sharpLoY = 0.5f / static_cast<float>(slot.sharpH);
            glUniform2f(locInSharpScale, invBgW, invBgH);
            glUniform2f(locInSharpLo, sharpLoX, sharpLoY);
            glUniform2f(locInSharpHi, 1.0f - sharpLoX, 1.0f - sharpLoY);
        }
        glUniform2f(locInWideScale, wideScaleX, wideScaleY);
        glUniform2f(locInWideLo, wideLoX, wideLoY);
        glUniform2f(locInWideHi, wideHiX, wideHiY);
        glUniform1f(locInSwapOutRB, out.isBgra ? 1.0f : 0.0f);

        DrawFullscreen();

        const uint32_t tightRowBytes = out.width * 4;
        if (out.rowStride == tightRowBytes) {
            glReadPixels(0, 0, static_cast<GLsizei>(out.width), static_cast<GLsizei>(out.height),
                         GL_RGBA, GL_UNSIGNED_BYTE, out.data);
        } else {
            scratchRead.resize(static_cast<size_t>(tightRowBytes) * out.height);
            glReadPixels(0, 0, static_cast<GLsizei>(out.width), static_cast<GLsizei>(out.height),
                         GL_RGBA, GL_UNSIGNED_BYTE, scratchRead.data());
            for (uint32_t y = 0; y < out.height; ++y) {
                std::memcpy(
                    out.data + static_cast<size_t>(y) * out.rowStride,
                    scratchRead.data() + static_cast<size_t>(y) * tightRowBytes,
                    tightRowBytes);
            }
        }
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return true;
    }

    CpuImage* wideImg = EnsureCpuWide(slot, params.wideSigmaDp, density);
    if (!wideImg) return false;
    const bool useSoftDetailCpu = params.detailSigmaDp > 0.35f;
    CpuImage* detailImg = useSoftDetailCpu ? EnsureCpuWide(slot, params.detailSigmaDp, density) : &slot.cpuSharp;
    if (!detailImg) return false;

    const float halfW = static_cast<float>(out.width) * 0.5f;
    const float halfH = static_cast<float>(out.height) * 0.5f;
    const float frost = ClampF(params.frost, 0.0f, 1.0f);
    const float k = std::max(0.10f, 0.325f - 0.45f * frost);
    const bool dark = params.isDark > 0.5f;
    const float fallbackBg = dark ? 0.0f : 1.0f;

    const float sharpRatioX = static_cast<float>(slot.sharpW) / bgFullW;
    const float sharpRatioY = static_cast<float>(slot.sharpH) / bgFullH;
    const float wideRatioX = sharpRatioX * 0.25f;
    const float wideRatioY = sharpRatioY * 0.25f;
    const float wideMaxX = std::min(static_cast<float>(wideImg->w), static_cast<float>(slot.sharpW) * 0.25f);
    const float wideMaxY = std::min(static_cast<float>(wideImg->h), static_cast<float>(slot.sharpH) * 0.25f);

    for (uint32_t y = 0; y < out.height; ++y) {
        uint8_t* row = out.data + static_cast<size_t>(y) * out.rowStride;
        const float ly = static_cast<float>(y) + 0.5f;
        const float py = ly - halfH;
        for (uint32_t x = 0; x < out.width; ++x) {
            const float lx = static_cast<float>(x) + 0.5f;
            const float px = lx - halfW;
            const float r = RadiusAtCpu(px, py, params.rTL, params.rTR, params.rBR, params.rBL);
            const float sd = SdRoundedRectCpu(px, py, halfW, halfH, r);
            const float alpha = ClampF(0.5f - sd, 0.0f, 1.0f);
            if (alpha <= 0.001f) {
                row[x * 4 + 0] = 0;
                row[x * 4 + 1] = 0;
                row[x * 4 + 2] = 0;
                row[x * 4 + 3] = 0;
                continue;
            }

            const float bgX = params.ctrlOriginX + lx;
            const float bgY = params.ctrlOriginY + ly;
            float wS[4];
            SampleBilinearCpu(*wideImg, bgX * wideRatioX, bgY * wideRatioY, wideMaxX, wideMaxY, wS);
            float wRgb[3];
            for (int c = 0; c < 3; ++c) {
                if (wS[3] <= 0.001f) wRgb[c] = fallbackBg;
                else if (wS[3] < 0.999f) wRgb[c] = MixF(fallbackBg, ClampF(wS[c] / wS[3], 0.0f, 1.0f), wS[3]);
                else wRgb[c] = wS[c];
            }

            float rgb[3];
            if (frost >= 0.999f) {
                rgb[0] = wRgb[0]; rgb[1] = wRgb[1]; rgb[2] = wRgb[2];
            } else {
                const float d = std::max(0.0f, -sd);
                float uvX = bgX;
                float uvY = bgY;
                if (bandPx > 0.0f && d < bandPx) {
                    const float u = ClampF(1.0f - d / bandPx, 0.0f, 1.0f);
                    const float shift = (1.0f - std::sqrt(std::max(0.0f, 1.0f - u * u))) * reachPx;
                    const float nr = std::min(r * 1.25f, std::min(halfW, halfH));
                    float nx = 0.0f, ny = 0.0f;
                    GradSdRoundedRectCpu(px, py, halfW, halfH, nr, nx, ny);
                    uvX -= shift * nx;
                    uvY -= shift * ny;
                }
                float sS[4];
                if (useSoftDetailCpu) {
                    SampleBilinearCpu(*detailImg, uvX * wideRatioX, uvY * wideRatioY, wideMaxX, wideMaxY, sS);
                } else {
                    SampleBilinearCpu(slot.cpuSharp, uvX * sharpRatioX, uvY * sharpRatioY,
                                      static_cast<float>(slot.sharpW), static_cast<float>(slot.sharpH), sS);
                }
                for (int c = 0; c < 3; ++c) {
                    float sRgb = sS[c];
                    if (sS[3] <= 0.001f) sRgb = fallbackBg;
                    else if (sS[3] < 0.999f) sRgb = MixF(fallbackBg, ClampF(sS[c] / sS[3], 0.0f, 1.0f), sS[3]);
                    const float base = dark ? std::min(sRgb, wRgb[c]) : std::max(sRgb, wRgb[c]);
                    rgb[c] = MixF(MixF(base, sRgb, k), wRgb[c], frost);
                }
            }

            const float luma = rgb[0] * 0.2126f + rgb[1] * 0.7152f + rgb[2] * 0.0722f;
            float res[3];
            for (int c = 0; c < 3; ++c) {
                const float sat = luma + params.toneSat * (rgb[c] - luma);
                res[c] = ClampF(params.toneC0 + (params.toneC1 + params.toneC2 * luma) * sat, 0.0f, 1.0f) * alpha;
            }
            row[x * 4 + 0] = FloatToU8(out.isBgra ? res[2] : res[0]);
            row[x * 4 + 1] = FloatToU8(res[1]);
            row[x * 4 + 2] = FloatToU8(out.isBgra ? res[0] : res[2]);
            row[x * 4 + 3] = FloatToU8(alpha);
        }
    }
    return true;
}

bool LiquidGlassEngine::Impl::RenderSoftEdgeOnWorker(
    const std::string& slotId,
    const RawImageMutView& out,
    const SoftEdgeRenderParams& params) {
    if (!out.data || out.width < 2 || out.height < 2) {
        return false;
    }

    auto it = slots.find(slotId);
    if (it == slots.end() || it->second.generation == 0) {
        return false;
    }
    BackdropSlot& slot = it->second;

    const float density = std::max(1.0f, params.density);
    const float bgFullW = std::max(2.0f, params.bgFullWidth);
    const float bgFullH = std::max(2.0f, params.bgFullHeight);
    constexpr float kCoreSigmaDp = 2.5f;
    constexpr float kHaloSigmaDp = 30.0f;

    if (useGl && MakeCurrent()) {
        GlTextureFbo* coreFbo = EnsureGlCoreBlur(slot, kCoreSigmaDp, density);
        GlTextureFbo* haloFbo = EnsureGlWide(slot, kHaloSigmaDp, density);
        if (!coreFbo || !haloFbo) return false;
        if (!outputFbo.Ensure(out.width, out.height, false)) return false;

        glBindFramebuffer(GL_FRAMEBUFFER, outputFbo.fbo);
        glViewport(0, 0, static_cast<GLsizei>(out.width), static_cast<GLsizei>(out.height));
        glUseProgram(progSoftEdge);

        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, coreFbo->tex);
        glUniform1i(locSeCore, 0);

        glActiveTexture(GL_TEXTURE1);
        glBindTexture(GL_TEXTURE_2D, haloFbo->tex);
        glUniform1i(locSeHalo, 1);

        glUniform2f(locSeOutSize, static_cast<float>(out.width), static_cast<float>(out.height));
        glUniform2f(locSeOrigin, params.stripOriginX, params.stripOriginY);
        glUniform2f(locSeFullSize, std::max(1.0f, params.stripFullWidth), std::max(1.0f, params.stripFullHeight));
        glUniform1f(locSeSafe, params.safeInsetPx);
        glUniform2f(locSeFlags, params.isDark, params.fromBottom);
        glUniform4f(locSeScrim, params.scrimR, params.scrimG, params.scrimB, params.visibilityAlpha);

        const float invBgW = 1.0f / bgFullW;
        const float invBgH = 1.0f / bgFullH;
        const float coreLoX = 0.5f / static_cast<float>(slot.sharpW);
        const float coreLoY = 0.5f / static_cast<float>(slot.sharpH);
        glUniform2f(locSeCoreScale, invBgW, invBgH);
        glUniform2f(locSeCoreLo, coreLoX, coreLoY);
        glUniform2f(locSeCoreHi, 1.0f - coreLoX, 1.0f - coreLoY);

        const float haloScaleX = (static_cast<float>(slot.sharpW) * invBgW * 0.25f) / static_cast<float>(slot.eW);
        const float haloScaleY = (static_cast<float>(slot.sharpH) * invBgH * 0.25f) / static_cast<float>(slot.eH);
        const float haloLoX = 0.5f / static_cast<float>(slot.eW);
        const float haloLoY = 0.5f / static_cast<float>(slot.eH);
        const float validMaxX = std::min(static_cast<float>(slot.eW), static_cast<float>(slot.sharpW) * 0.25f);
        const float validMaxY = std::min(static_cast<float>(slot.eH), static_cast<float>(slot.sharpH) * 0.25f);
        glUniform2f(locSeHaloScale, haloScaleX, haloScaleY);
        glUniform2f(locSeHaloLo, haloLoX, haloLoY);
        glUniform2f(locSeHaloHi, std::max(haloLoX, (validMaxX - 0.5f) / static_cast<float>(slot.eW)),
                    std::max(haloLoY, (validMaxY - 0.5f) / static_cast<float>(slot.eH)));
        glUniform1f(locSeSwapOutRB, out.isBgra ? 1.0f : 0.0f);

        DrawFullscreen();

        const uint32_t tightRowBytes = out.width * 4;
        if (out.rowStride == tightRowBytes) {
            glReadPixels(0, 0, static_cast<GLsizei>(out.width), static_cast<GLsizei>(out.height),
                         GL_RGBA, GL_UNSIGNED_BYTE, out.data);
        } else {
            scratchRead.resize(static_cast<size_t>(tightRowBytes) * out.height);
            glReadPixels(0, 0, static_cast<GLsizei>(out.width), static_cast<GLsizei>(out.height),
                         GL_RGBA, GL_UNSIGNED_BYTE, scratchRead.data());
            for (uint32_t y = 0; y < out.height; ++y) {
                std::memcpy(
                    out.data + static_cast<size_t>(y) * out.rowStride,
                    scratchRead.data() + static_cast<size_t>(y) * tightRowBytes,
                    tightRowBytes);
            }
        }
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return true;
    }

    CpuImage* coreImg = EnsureCpuCoreBlur(slot, kCoreSigmaDp, density);
    CpuImage* haloImg = EnsureCpuWide(slot, kHaloSigmaDp, density);
    if (!coreImg || !haloImg) return false;

    const bool dark = params.isDark > 0.5f;
    const bool fromBottom = params.fromBottom > 0.5f;
    const float vis = ClampF(params.visibilityAlpha, 0.0f, 1.0f);
    const float stripW = std::max(1.0f, params.stripFullWidth);
    const float stripH = std::max(1.0f, params.stripFullHeight);
    const float safe = ClampF(params.safeInsetPx, 0.0f, std::max(0.0f, stripH - 1.0f));
    const float coreRatioX = static_cast<float>(slot.sharpW) / bgFullW;
    const float coreRatioY = static_cast<float>(slot.sharpH) / bgFullH;
    const float haloRatioX = coreRatioX * 0.25f;
    const float haloRatioY = coreRatioY * 0.25f;
    const float haloMaxX = std::min(static_cast<float>(haloImg->w), static_cast<float>(slot.sharpW) * 0.25f);
    const float haloMaxY = std::min(static_cast<float>(haloImg->h), static_cast<float>(slot.sharpH) * 0.25f);
    const float scrimCol[3] = { params.scrimR, params.scrimG, params.scrimB };

    for (uint32_t y = 0; y < out.height; ++y) {
        uint8_t* row = out.data + static_cast<size_t>(y) * out.rowStride;
        const float localY = ((static_cast<float>(y) + 0.5f) / static_cast<float>(out.height)) * stripH;
        const float distFromOuter = fromBottom ? (stripH - localY) : localY;
        const float u = ClampF((distFromOuter - safe) / std::max(1.0f, stripH - safe), 0.0f, 1.0f);
        const float c = 0.5f * (1.0f + std::cos(3.14159265f * u));
        if (vis <= 0.001f || c <= 0.001f) {
            std::memset(row, 0, static_cast<size_t>(out.width) * 4);
            continue;
        }
        const float mCore = ClampF(1.05f * std::pow(c, 0.90f), 0.0f, 1.0f);
        const float mHalo = ClampF((dark ? 0.52f : 0.66f) * std::pow(c, 1.15f), 0.0f, 1.0f);
        const float aScrim = ClampF((dark ? 0.56f : 0.45f) * std::pow(c, dark ? 0.90f : 0.86f), 0.0f, 1.0f);
        const float bgY = params.stripOriginY + localY;

        for (uint32_t x = 0; x < out.width; ++x) {
            const float localX = ((static_cast<float>(x) + 0.5f) / static_cast<float>(out.width)) * stripW;
            const float bgX = params.stripOriginX + localX;
            float cS[4], hS[4];
            SampleBilinearCpu(*coreImg, bgX * coreRatioX, bgY * coreRatioY,
                              static_cast<float>(slot.sharpW), static_cast<float>(slot.sharpH), cS);
            SampleBilinearCpu(*haloImg, bgX * haloRatioX, bgY * haloRatioY, haloMaxX, haloMaxY, hS);

            float outRgb[3];
            float accA = mCore;
            accA = mHalo + accA * (1.0f - mHalo);
            accA = aScrim + accA * (1.0f - aScrim);
            for (int ch = 0; ch < 3; ++ch) {
                float cr = cS[3] <= 0.001f ? scrimCol[ch] : (cS[3] < 0.999f ? MixF(scrimCol[ch], ClampF(cS[ch] / cS[3], 0.0f, 1.0f), cS[3]) : cS[ch]);
                float hr = hS[3] <= 0.001f ? scrimCol[ch] : (hS[3] < 0.999f ? MixF(scrimCol[ch], ClampF(hS[ch] / hS[3], 0.0f, 1.0f), hS[3]) : hS[ch]);
                float acc = cr * mCore;
                acc = hr * mHalo + acc * (1.0f - mHalo);
                acc = scrimCol[ch] * aScrim + acc * (1.0f - aScrim);
                outRgb[ch] = acc * vis;
            }
            row[x * 4 + 0] = FloatToU8(out.isBgra ? outRgb[2] : outRgb[0]);
            row[x * 4 + 1] = FloatToU8(outRgb[1]);
            row[x * 4 + 2] = FloatToU8(out.isBgra ? outRgb[0] : outRgb[2]);
            row[x * 4 + 3] = FloatToU8(accA * vis);
        }
    }
    return true;
}

}  // namespace aa_glass
