#include "liquid_glass_engine.h"

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <GLES2/gl2ext.h>
#include <hilog/log.h>
#include <native_window/external_window.h>
#include <poll.h>
#include <unistd.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <utility>
#include <vector>

namespace aa_glass {

namespace {

constexpr unsigned int kLogDomain = 0xAA03;
constexpr const char* kLogTag = "AALiquidGlass";
constexpr int kMaxLinearTaps = 25;
constexpr int kNccBands = 3;
constexpr int kNccColsPerBand = 12;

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

struct GaussianKernel {
    int count = 1;
    float offsets[kMaxLinearTaps] = {0.0f};
    float weights[kMaxLinearTaps] = {1.0f};
};

GaussianKernel BuildLinearGaussianKernel(float sigmaPx) {
    GaussianKernel k;
    const float safeSigma = std::max(0.25f, sigmaPx);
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
            const float off = (w > 1e-7f)
                ? ((static_cast<float>(i) * w0 + static_cast<float>(i + 1) * w1) / w)
                : static_cast<float>(i);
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
// Compact 1D Vertical Gradient NCC Optical Displacement Matcher
// Extracts 3 vertical horizontal-gradient signature strips directly from the
// locked CPU sharpHalf snapshot (~0.08ms, zero GPU readback!) and aligns
// consecutive snapshots to eliminate 1-frame componentSnapshot phase jitter.
// ============================================================================

struct OpticalSignature {
    uint32_t sharpW = 0;
    uint32_t sharpH = 0;
    uint32_t yStart = 0;
    uint32_t rowStep = 2;
    uint32_t rowCount = 0;
    std::vector<float> grad[kNccBands];
};

void ExtractOpticalSignature(const RawImageView& img, OpticalSignature& out) {
    out.sharpW = img.width;
    out.sharpH = img.height;
    out.rowCount = 0;
    if (!img.data || img.width < 32 || img.height < 64) {
        for (int b = 0; b < kNccBands; ++b) out.grad[b].clear();
        return;
    }
    // Exclude top 14% and bottom 14% so floating chrome / streaming bottom line never biases NCC.
    const uint32_t yStart = img.height * 14u / 100u;
    const uint32_t yEnd = img.height * 86u / 100u;
    const uint32_t rowStep = img.height > 900 ? 2u : 1u;
    if (yEnd <= yStart + rowStep * 16u) {
        for (int b = 0; b < kNccBands; ++b) out.grad[b].clear();
        return;
    }
    const uint32_t rows = (yEnd - yStart) / rowStep;
    out.yStart = yStart;
    out.rowStep = rowStep;
    out.rowCount = rows;

    // 3 horizontal bands: [12%..36%], [38%..62%], [64%..88%]
    const float bandStartFrac[kNccBands] = { 0.12f, 0.38f, 0.64f };
    const float bandEndFrac[kNccBands] = { 0.36f, 0.62f, 0.88f };
    uint32_t cols[kNccBands][kNccColsPerBand];
    for (int b = 0; b < kNccBands; ++b) {
        out.grad[b].resize(rows);
        const float x0 = bandStartFrac[b] * static_cast<float>(img.width);
        const float x1 = bandEndFrac[b] * static_cast<float>(img.width);
        const float dx = (x1 - x0) / static_cast<float>(kNccColsPerBand);
        for (int c = 0; c < kNccColsPerBand; ++c) {
            uint32_t cx = static_cast<uint32_t>(x0 + (static_cast<float>(c) + 0.5f) * dx);
            if (cx + 2u >= img.width) cx = img.width - 3u;
            cols[b][c] = cx;
        }
    }

    constexpr float kInvNorm = 1.0f / (255.0f * static_cast<float>(kNccColsPerBand));
    for (uint32_t r = 0; r < rows; ++r) {
        const uint32_t y = yStart + r * rowStep;
        const uint8_t* rowPtr = img.data + static_cast<size_t>(y) * img.rowStride;
        for (int b = 0; b < kNccBands; ++b) {
            float acc = 0.0f;
            for (int c = 0; c < kNccColsPerBand; ++c) {
                const uint32_t xA = cols[b][c] * 4u;
                const uint32_t xB = (cols[b][c] + 2u) * 4u;
                // Fast approximate luma: (R + 2*G + B) * 0.25 (channel-swap invariant!)
                const float lA = static_cast<float>(rowPtr[xA] + 2u * rowPtr[xA + 1] + rowPtr[xA + 2]) * 0.25f;
                const float lB = static_cast<float>(rowPtr[xB] + 2u * rowPtr[xB + 1] + rowPtr[xB + 2]) * 0.25f;
                acc += std::fabs(lB - lA);
            }
            out.grad[b][r] = acc * kInvNorm;
        }
    }
}

struct OpticalMatchResult {
    bool aligned = false;
    float shiftFullPx = 0.0f;
    float confidence = 0.0f;
};

OpticalMatchResult MatchOpticalShiftY(
    const OpticalSignature& prev,
    const OpticalSignature& curr,
    float sharpScaleY,
    float predictedShiftFullPx) {
    OpticalMatchResult res;
    if (prev.rowCount < 32 || curr.rowCount < 32 ||
        prev.sharpW != curr.sharpW || prev.sharpH != curr.sharpH ||
        prev.rowStep != curr.rowStep || prev.rowCount != curr.rowCount ||
        sharpScaleY <= 0.05f) {
        return res;
    }

    const int n = static_cast<int>(curr.rowCount);
    const float featPerFullPx = sharpScaleY / static_cast<float>(curr.rowStep);
    const int predLag = static_cast<int>(std::lround(predictedShiftFullPx * featPerFullPx));
    const int maxAbsLag = std::min(n * 45 / 100, 96);
    const int searchHalf = 48;
    const int lagLo = std::max(-maxAbsLag, predLag - searchHalf);
    const int lagHi = std::min(maxAbsLag, predLag + searchHalf);
    const int minOverlap = std::max(28, n * 42 / 100);

    float bandShift[kNccBands];
    float bandConf[kNccBands];
    int validBands = 0;

    auto evalNcc = [&](int b, int lag) -> float {
        const int rStart = std::max(0, -lag);
        const int rEnd = std::min(n, n - lag);
        const int count = rEnd - rStart;
        if (count < minOverlap) return -2.0f;
        const float* gCurr = curr.grad[b].data();
        const float* gPrev = prev.grad[b].data();
        double sumA = 0.0, sumB = 0.0;
        for (int r = rStart; r < rEnd; ++r) {
            sumA += gCurr[r];
            sumB += gPrev[r + lag];
        }
        const double meanA = sumA / static_cast<double>(count);
        const double meanB = sumB / static_cast<double>(count);
        double num = 0.0, denA = 0.0, denB = 0.0;
        for (int r = rStart; r < rEnd; ++r) {
            const double da = static_cast<double>(gCurr[r]) - meanA;
            const double db = static_cast<double>(gPrev[r + lag]) - meanB;
            num += da * db;
            denA += da * da;
            denB += db * db;
        }
        // Require real text/edge texture variance so flat black/white surfaces never lock falsely
        const double minEnergy = static_cast<double>(count) * 1.2e-5;
        if (denA < minEnergy || denB < minEnergy) return -2.0f;
        return static_cast<float>(num / std::sqrt(denA * denB));
    };

    for (int b = 0; b < kNccBands; ++b) {
        float bestNcc = -2.0f;
        int bestLag = predLag;
        for (int lag = lagLo; lag <= lagHi; ++lag) {
            const float c = evalNcc(b, lag);
            if (c > bestNcc) {
                bestNcc = c;
                bestLag = lag;
            }
        }
        // Always include lag=0 check in case scroll abruptly stopped or bounced
        if (0 < lagLo || 0 > lagHi) {
            const float c0 = evalNcc(b, 0);
            if (c0 > bestNcc) {
                bestNcc = c0;
                bestLag = 0;
            }
        }
        if (bestNcc >= 0.72f) {
            float refined = static_cast<float>(bestLag);
            if (bestLag > lagLo && bestLag < lagHi) {
                const float cL = evalNcc(b, bestLag - 1);
                const float cR = evalNcc(b, bestLag + 1);
                if (cL > -1.0f && cR > -1.0f) {
                    const float denom = cL - 2.0f * bestNcc + cR;
                    if (denom < -1e-5f) {
                        refined += ClampF(0.5f * (cL - cR) / denom, -0.5f, 0.5f);
                    }
                }
            }
            bandShift[validBands] = refined;
            bandConf[validBands] = bestNcc;
            ++validBands;
        }
    }

    if (validBands == 0) {
        return res;
    }

    float chosenFeatShift = 0.0f;
    float chosenConf = 0.0f;
    if (validBands == 1) {
        if (bandConf[0] < 0.84f) return res;
        chosenFeatShift = bandShift[0];
        chosenConf = bandConf[0];
    } else if (validBands == 2) {
        if (std::fabs(bandShift[0] - bandShift[1]) > 2.5f) {
            if (bandConf[0] >= 0.88f && bandConf[0] > bandConf[1] + 0.08f) {
                chosenFeatShift = bandShift[0];
                chosenConf = bandConf[0];
            } else if (bandConf[1] >= 0.88f && bandConf[1] > bandConf[0] + 0.08f) {
                chosenFeatShift = bandShift[1];
                chosenConf = bandConf[1];
            } else {
                return res;
            }
        } else {
            chosenFeatShift = 0.5f * (bandShift[0] + bandShift[1]);
            chosenConf = 0.5f * (bandConf[0] + bandConf[1]);
        }
    } else {
        // 3 valid bands: sort and require at least 2 bands within 2.5 feature rows
        float s[3] = { bandShift[0], bandShift[1], bandShift[2] };
        std::sort(s, s + 3);
        const float d01 = std::fabs(s[1] - s[0]);
        const float d12 = std::fabs(s[2] - s[1]);
        if (d01 > 2.5f && d12 > 2.5f) return res;
        chosenFeatShift = s[1];
        chosenConf = (bandConf[0] + bandConf[1] + bandConf[2]) / 3.0f;
    }

    res.aligned = true;
    res.shiftFullPx = chosenFeatShift / featPerFullPx;
    res.confidence = chosenConf;
    return res;
}

// ============================================================================
// GLSL ES 3.00 Shaders (Exact 1:1 port of `liquid-glass.md`, `Interior.agsl`,
// `Rim.agsl`, and `android-v3/ui-kit/SoftEdge.kt`)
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

// Screen-aligned quad vertex shader for direct EGLWindowSurface composition (top-down px -> NDC).
const char* kSurfaceQuadVertSrc = R"(#version 300 es
precision highp float;
uniform vec2 uSurfaceSize;   // (surfaceW, surfaceH) in physical px
uniform vec4 uQuadBounds;    // (x0, y0, x1, y1) in top-down surface px
const vec2 CORNERS[4] = vec2[4](
    vec2(0.0, 0.0),
    vec2(1.0, 0.0),
    vec2(0.0, 1.0),
    vec2(1.0, 1.0)
);
void main() {
    vec2 c = CORNERS[gl_VertexID];
    vec2 px = mix(uQuadBounds.xy, uQuadBounds.zw, c);
    vec2 ndc = vec2(
        (px.x / max(1.0, uSurfaceSize.x)) * 2.0 - 1.0,
        1.0 - (px.y / max(1.0, uSurfaceSize.y)) * 2.0
    );
    gl_Position = vec4(ndc, 0.0, 1.0);
}
)";

// Exact 2x2 bilinear downsample preserving top-down pixel center alignment.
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

// Optional OES external texture -> 2D half-res blit shader (compiled only when driver supports EGLImage external).
// Note: `uTexMatrix` from `OH_NativeWindow_GetLastFlushedBufferV2` maps OpenGL bottom-up UV to top-down buffer
// coordinates (Y-flip already baked into `uTexMatrix`), so feeding top-down `uv.y` directly preserves exact
// top-to-bottom screen orientation in `sharpFbo`!
const char* kExternalBlitFragSrc = R"(#version 300 es
#extension GL_OES_EGL_image_external_essl3 : require
precision highp float;
uniform samplerExternalOES uExtSrc;
uniform vec2 uInvDstSize;
uniform mat4 uTexMatrix;
out vec4 fragColor;
void main() {
    vec2 uv = gl_FragCoord.xy * uInvDstSize;
    vec4 tc = uTexMatrix * vec4(uv.x, uv.y, 0.0, 1.0);
    fragColor = texture(uExtSrc, clamp(tc.xy, vec2(0.0), vec2(1.0)));
}
)";

// 1:1 full-resolution opaque ArkWeb external texture draw directly onto EGLWindowSurface (Draw 0 of unified pass!).
// Converts OpenGL bottom-up gl_FragCoord to top-down UV so `uTexMatrix` maps pixel-for-pixel onto screen!
const char* kExternalWindowBlitFragSrc = R"(#version 300 es
#extension GL_OES_EGL_image_external_essl3 : require
precision highp float;
uniform samplerExternalOES uExtSrc;
uniform vec2 uSurfaceSize;
uniform mat4 uTexMatrix;
out vec4 fragColor;
void main() {
    vec2 topDownUV = vec2(gl_FragCoord.x / max(1.0, uSurfaceSize.x),
                          (uSurfaceSize.y - gl_FragCoord.y) / max(1.0, uSurfaceSize.y));
    vec4 tc = uTexMatrix * vec4(topDownUV.x, topDownUV.y, 0.0, 1.0);
    vec3 rgb = texture(uExtSrc, clamp(tc.xy, vec2(0.0), vec2(1.0))).rgb;
    fragColor = vec4(rgb, 1.0);
}
)";

// Ultra-fast 1-fetch bilinear blit for 0.25x SoftEdge FBO -> EGLWindowSurface (16x less SoftEdge shading!).
const char* kLinearQuadBlitFragSrc = R"(#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uSurfaceSize;
uniform vec4 uRect;  // (x0, y0, w, h) top-down inside surface
out vec4 fragColor;
void main() {
    vec2 surfXY = vec2(gl_FragCoord.x, uSurfaceSize.y - gl_FragCoord.y);
    vec2 uv = clamp((surfXY - uRect.xy) / max(uRect.zw, vec2(1.0)), vec2(0.0), vec2(1.0));
    fragColor = texture(uSrc, uv);
}
)";

// Separable analytic Gaussian blur using hardware bilinear paired taps.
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

// PixelMap fallback interior shader (exact port of `Interior.agsl` + `liquid-glass.md` §§2–4).
const char* kInteriorFragSrc = R"(#version 300 es
precision highp float;

uniform sampler2D uTexSharp;
uniform sampler2D uTexWide;

uniform vec2 uSize;
uniform vec2 uCtrlOrigin;
uniform vec4 uCornerRadii;
uniform vec2 uLens;
uniform vec2 uMode;
uniform vec4 uTone;
uniform vec2 uSharpScale;
uniform vec2 uSharpLo;
uniform vec2 uSharpHi;
uniform vec2 uWideScale;
uniform vec2 uWideLo;
uniform vec2 uWideHi;
uniform float uSwapOutRB;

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
    if (s.a <= 0.001) return fallbackBg;
    if (s.a < 0.999) {
        return mix(fallbackBg, clamp(s.rgb / s.a, 0.0, 1.0), s.a);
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

    float alpha = clamp(0.5 - sd, 0.0, 1.0);
    if (alpha <= 0.001) {
        fragColor = vec4(0.0);
        return;
    }

    float d = max(0.0, -sd);
    float isDark = uMode.x;
    float frost = clamp(uMode.y, 0.0, 1.0);
    vec2 bgXY = uCtrlOrigin + localXY;

    vec2 wideUV = clamp(bgXY * uWideScale, uWideLo, uWideHi);
    vec3 wide = sampleOpaqueRgb(uTexWide, wideUV, isDark);

    vec3 rgb;
    if (frost >= 0.999) {
        rgb = wide;
    } else {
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

// Unified zero-readback EGLWindowSurface glass compositor shader:
// Evaluates Outer Drop Shadow + Interior.agsl + Finger Press Glow + Rim.agsl in ONE pass!
const char* kSurfaceGlassFragSrc = R"(#version 300 es
precision highp float;

uniform sampler2D uTexSharp;
uniform sampler2D uTexWide;

uniform vec2 uSurfaceSize;   // (surfaceW, surfaceH) in physical px
uniform vec4 uRect;          // (rectX, rectY, rectW, rectH) top-down inside surface
uniform vec2 uCtrlOrigin;    // control top-left in full backdrop px (with scroll prediction!)
uniform vec4 uCornerRadii;   // (rTL, rTR, rBR, rBL) in physical px
uniform vec2 uLens;          // (bandPx, reachPx)
uniform vec4 uMode;          // (isDark, frost, density, includeLightInnerBevel)
uniform vec4 uTone;          // (c0, c1, c2, saturation)
uniform vec4 uPress;         // (pressProgress, touchLocalX, touchLocalY, pressScale)
uniform float uDrawShadow;   // 1.0 to draw calibrated soft drop shadow around glass
uniform vec2 uSharpScale;
uniform vec2 uSharpLo;
uniform vec2 uSharpHi;
uniform vec2 uWideScale;
uniform vec2 uWideLo;
uniform vec2 uWideHi;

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
    if (s.a <= 0.001) return fallbackBg;
    if (s.a < 0.999) {
        return mix(fallbackBg, clamp(s.rgb / s.a, 0.0, 1.0), s.a);
    }
    return s.rgb;
}

vec3 mixGlass(vec3 sharp, vec3 wide, float t, float dark) {
    float k = max(0.10, 0.325 - 0.45 * t);
    vec3 base = (dark > 0.5) ? min(sharp, wide) : max(sharp, wide);
    return mix(mix(base, sharp, k), wide, t);
}

void main() {
    // Convert OpenGL bottom-up gl_FragCoord into ArkUI top-down surface pixel coordinates
    vec2 surfXY = vec2(gl_FragCoord.x, uSurfaceSize.y - gl_FragCoord.y);
    vec2 localXY = surfXY - uRect.xy;
    vec2 halfSize = uRect.zw * 0.5;
    float pScale = max(0.5, uPress.w);
    vec2 p = (localXY - halfSize) / pScale;
    float r = radiusAt(p, uCornerRadii);
    float sd = sdRoundedRect(p, halfSize, r);

    float isDark = uMode.x;
    float frost = clamp(uMode.y, 0.0, 1.0);
    float density = max(1.0, uMode.z);
    float invDensity = 1.0 / density;

    // 1. Calibrated soft outer drop shadow (eliminates ArkUI offscreen .shadow() pass!)
    vec4 shadowPremul = vec4(0.0);
    if (uDrawShadow > 0.5 && sd > -1.5) {
        float shOffY = (isDark > 0.5 ? 4.5 : 4.0) * density;
        float shBlur = (isDark > 0.5 ? 7.2 : 6.4) * density;
        float sdSh = sdRoundedRect(p - vec2(0.0, shOffY), halfSize, r);
        float shCov = 0.5 * (1.0 - tanh(0.85 * sdSh / max(1.0, shBlur)));
        float shPeak = isDark > 0.5 ? 0.24 : 0.125;
        shadowPremul = vec4(0.0, 0.0, 0.0, clamp(shCov * shPeak, 0.0, 1.0));
    }

    float alpha = clamp(0.5 - sd, 0.0, 1.0);
    if (alpha <= 0.001) {
        fragColor = shadowPremul;
        return;
    }

    float dPx = max(0.0, -sd);
    float dDp = dPx * invDensity;
    float minHalf = min(halfSize.x, halfSize.y);
    float nr = min(r * 1.25, minHalf);
    vec2 n = gradSdRoundedRect(p, halfSize, nr);

    // 2. Exact Interior.agsl dual-layer refraction + 3-line mix + quadratic tone curve
    vec2 bgXY = uCtrlOrigin + localXY;
    vec2 wideUV = clamp(bgXY * uWideScale, uWideLo, uWideHi);
    vec3 wide = sampleOpaqueRgb(uTexWide, wideUV, isDark);

    vec3 rgb;
    if (frost >= 0.999) {
        rgb = wide;
    } else {
        vec2 uvSharp = bgXY;
        if (uLens.x > 0.0 && dPx < uLens.x) {
            float u = clamp(1.0 - dPx / uLens.x, 0.0, 1.0);
            float shift = (1.0 - sqrt(max(0.0, 1.0 - u * u))) * uLens.y;
            uvSharp -= shift * n;
        }
        vec2 sharpUV = clamp(uvSharp * uSharpScale, uSharpLo, uSharpHi);
        vec3 sharp = sampleOpaqueRgb(uTexSharp, sharpUV, isDark);
        rgb = mixGlass(sharp, wide, frost, isDark);
    }

    float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 sat = vec3(luma) + uTone.w * (rgb - vec3(luma));
    rgb = clamp(vec3(uTone.x) + (uTone.y + uTone.z * luma) * sat, 0.0, 1.0);

    // 3. Local finger-position radial press highlight
    float pressed = clamp(uPress.x, 0.0, 1.0);
    if (pressed > 0.005) {
        vec2 touchPt = vec2(
            uPress.y >= 0.0 ? clamp(uPress.y, 0.0, uRect.z) : halfSize.x,
            uPress.z >= 0.0 ? clamp(uPress.z, 0.0, uRect.w) : halfSize.y
        );
        float glowRadius = max(uRect.w * 1.15, uRect.z * 0.58);
        float distNorm = clamp(length(localXY - touchPt) / max(1.0, glowRadius), 0.0, 1.0);
        float falloff = distNorm < 0.55
            ? mix(1.0, 0.36, distNorm / 0.55)
            : mix(0.36, 0.0, (distNorm - 0.55) / 0.45);
        float peak = (isDark > 0.5 ? 0.24 : 0.34) * pressed * falloff;
        rgb = mix(rgb, vec3(1.0), peak);
    }

    // 4. Exact 1:1 Android `Rim.agsl` specular highlight + hairline contour + Light inner bevel
    if (dDp <= 28.0) {
        float vertLobe = pow(abs(n.y), 2.3);
        float topBias = (n.y < 0.0) ? 1.03 : 0.97;
        float specSharp = exp(-dDp / 0.67);
        float specCaustic = 0.125 * exp(-dDp / 2.20);
        float cornerAmbient = (isDark > 0.5 ? 0.020 : 0.028) * exp(-dDp / 0.55);
        float specGain = (isDark > 0.5)
            ? mix(0.34, 0.218, step(40.0, minHalf * invDensity))
            : 0.528;
        float spec = specGain * vertLobe * topBias * (specSharp + specCaustic) + cornerAmbient;
        spec *= (1.0 + 0.45 * pressed);
        if (isDark > 0.5 && pressed > 0.001) {
            spec += 0.08 * pressed;
        }
        float s = clamp(spec, 0.0, 1.0);

        float sideLobe = pow(abs(n.x), 1.5);
        float hairEdgePx = max(1.15, density * 0.72);
        float outerDark = 0.0;
        if (dPx < hairEdgePx) {
            float boundaryHair = 1.0 - smoothstep(0.0, hairEdgePx, dPx);
            float hairAlpha = 0.19 * sideLobe +
                (1.0 - isDark) * (0.112 + 0.045 * sideLobe + 0.038 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
            outerDark = hairAlpha * boundaryHair * sideLobe * 0.42;
        }
        float sideInner = (isDark > 0.5 ? 0.014 : 0.022) * sideLobe * exp(-dDp / 4.8);
        float innerShade = 0.0;
        if (uMode.w > 0.5 && isDark < 0.5 && dDp > 0.7) {
            float topWeight = 0.32 + 0.68 * clamp(-n.y * 0.5 + 0.5, 0.0, 1.0);
            float innerBand = smoothstep(0.7, 2.8, dDp) * exp(-max(dDp - 2.8, 0.0) / 5.5);
            innerShade = 0.025 * topWeight * innerBand;
        }
        float darkFactor = outerDark + sideInner + innerShade + ((isDark < 0.5) ? 0.05 * pressed : 0.0);
        float m = clamp(1.0 - darkFactor, 0.0, 1.0);

        // Exact SrcOver equivalence of Rim.agsl `Multiply(m, Screen(rgb, s))`
        rgb = clamp(vec3(m * s) + rgb * (m * (1.0 - s)), 0.0, 1.0);
    } else if (pressed > 0.001) {
        if (isDark > 0.5) {
            float sOnly = clamp(0.08 * pressed, 0.0, 1.0);
            rgb = clamp(vec3(sOnly) + rgb * (1.0 - sOnly), 0.0, 1.0);
        } else {
            rgb *= clamp(1.0 - 0.05 * pressed, 0.0, 1.0);
        }
    }

    vec4 glassPremul = vec4(rgb * alpha, alpha);
    fragColor = glassPremul + shadowPremul * (1.0 - glassPremul.a);
}
)";

// PixelMap fallback SoftEdge shader (exact port of `android-v3/ui-kit/SoftEdge.kt`).
const char* kSoftEdgeFragSrc = R"(#version 300 es
precision highp float;

uniform sampler2D uTexCore;
uniform sampler2D uTexHalo;

uniform vec2 uOutSize;
uniform vec2 uStripOrigin;
uniform vec2 uStripFullSize;
uniform float uSafeInsetPx;
uniform vec2 uFlags;
uniform vec4 uScrim;
uniform vec2 uCoreScale;
uniform vec2 uCoreLo;
uniform vec2 uCoreHi;
uniform vec2 uHaloScale;
uniform vec2 uHaloLo;
uniform vec2 uHaloHi;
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

// Direct EGLWindowSurface SoftEdge shader (top-down coordinate mapping, premultiplied output).
const char* kSurfaceSoftEdgeFragSrc = R"(#version 300 es
precision highp float;

uniform sampler2D uTexCore;
uniform sampler2D uTexHalo;

uniform vec2 uSurfaceSize;
uniform vec2 uLocalOrigin;
uniform vec2 uStripOrigin;
uniform vec2 uStripFullSize;
uniform float uSafeInsetPx;
uniform vec2 uFlags;
uniform vec4 uScrim;
uniform vec2 uCoreScale;
uniform vec2 uCoreLo;
uniform vec2 uCoreHi;
uniform vec2 uHaloScale;
uniform vec2 uHaloLo;
uniform vec2 uHaloHi;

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

    vec2 surfXY = vec2(gl_FragCoord.x, uSurfaceSize.y - gl_FragCoord.y);
    vec2 localFull = surfXY - uLocalOrigin;
    if (localFull.x < 0.0 || localFull.y < 0.0 ||
        localFull.x > uStripFullSize.x || localFull.y > uStripFullSize.y) {
        fragColor = vec4(0.0);
        return;
    }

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

    vec3 accRgb = coreRgb * mCore;
    float accA = mCore;

    accRgb = haloRgb * mHalo + accRgb * (1.0 - mHalo);
    accA = mHalo + accA * (1.0 - mHalo);

    accRgb = scrimColor * aScrim + accRgb * (1.0 - aScrim);
    accA = aScrim + accA * (1.0 - aScrim);

    fragColor = vec4(accRgb * vis, accA * vis);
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
    std::vector<float> rgba;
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

void GaussianBlurCpu(const CpuImage& src, CpuImage& tmp, CpuImage& dst, float sigmaPx) {
    const float safeSigma = std::max(0.25f, sigmaPx);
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
    bool valid = false;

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
        valid = false;
    }

    bool Ensure(uint32_t needW, uint32_t needH, bool exactSize) {
        if (needW == 0 || needH == 0) return false;
        const bool ok = valid && (exactSize ? (w == needW && h == needH) : (w >= needW && h >= needH));
        if (ok) return true;

        const uint32_t allocW = exactSize ? needW : std::max(w, needW);
        const uint32_t allocH = exactSize ? needH : std::max(h, needH);
        if (tex == 0) glGenTextures(1, &tex);
        if (fbo == 0) glGenFramebuffers(1, &fbo);
        if (tex == 0 || fbo == 0) {
            Destroy();
            return false;
        }

        // Clear any prior error before texture allocation check
        while (glGetError() != GL_NO_ERROR) {}

        glBindTexture(GL_TEXTURE_2D, tex);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, static_cast<GLsizei>(allocW), static_cast<GLsizei>(allocH),
                     0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
        const GLenum texErr = glGetError();
        if (texErr != GL_NO_ERROR) {
            OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag,
                         "GlTextureFbo alloc failed (%ux%u): glErr=0x%x", allocW, allocH, texErr);
            Destroy();
            return false;
        }

        glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
        const GLenum status = glCheckFramebufferStatus(GL_FRAMEBUFFER);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        if (status != GL_FRAMEBUFFER_COMPLETE) {
            OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag,
                         "GlTextureFbo incomplete (%ux%u): status=0x%x", allocW, allocH, status);
            Destroy();
            return false;
        }
        w = allocW;
        h = allocH;
        valid = true;
        return true;
    }
};

struct BlurBandY {
    int y0 = 0;
    int y1 = 0;
};

struct BackdropSlot {
    uint32_t sharpW = 0;
    uint32_t sharpH = 0;
    float bgFullW = 0.0f;
    float bgFullH = 0.0f;
    float sharpScaleX = 0.5f;
    float sharpScaleY = 0.5f;
    uint32_t qW = 0;
    uint32_t qH = 0;
    uint32_t eW = 0;
    uint32_t eH = 0;
    uint64_t generation = 0;

    OpticalSignature prevSignature;

    // GPU textures
    GLuint texSharp = 0;
    uint32_t texSharpW = 0;
    uint32_t texSharpH = 0;
    GlTextureFbo sharpFbo;      // Zero-copy GPU destination when blitting from ArkWeb EGLImageKHR
    GLuint activeSharpTex = 0;  // Points to either texSharp (CPU upload) or sharpFbo.tex (direct GPU blit)
    GLuint extTex = 0;
    uint64_t cachedSrcSurfaceId = 0;
    OHNativeWindow* cachedSrcWindow = nullptr;
    bool loggedExtMatrix = false;

    GlTextureFbo quarter;
    GlTextureFbo eighth;
    GlTextureFbo blurTemp;
    GlTextureFbo coreBlurTemp;
    GlTextureFbo coreBlur;
    GlTextureFbo softEdgeQuarterFbo[2];
    uint64_t coreBlurGeneration = 0;
    int coreBlurSigmaKey = -1;
    std::vector<BlurBandY> coreBlurBands;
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

    void DestroySrcWindow() {
        if (cachedSrcWindow != nullptr) {
            OH_NativeWindow_DestroyNativeWindow(cachedSrcWindow);
            cachedSrcWindow = nullptr;
        }
        cachedSrcSurfaceId = 0;
    }

    void DestroyGl() {
        DestroySrcWindow();
        if (extTex != 0) {
            glDeleteTextures(1, &extTex);
            extTex = 0;
        }
        if (texSharp != 0) {
            glDeleteTextures(1, &texSharp);
            texSharp = 0;
        }
        texSharpW = 0;
        texSharpH = 0;
        sharpFbo.Destroy();
        activeSharpTex = 0;
        quarter.Destroy();
        eighth.Destroy();
        blurTemp.Destroy();
        coreBlurTemp.Destroy();
        coreBlur.Destroy();
        softEdgeQuarterFbo[0].Destroy();
        softEdgeQuarterFbo[1].Destroy();
        coreBlurGeneration = 0;
        coreBlurSigmaKey = -1;
        coreBlurBands.clear();
        for (auto& kv : wideBySigmaKey) {
            kv.second.fbo.Destroy();
        }
        wideBySigmaKey.clear();
    }
};

struct GlassOutputSurface {
    uint64_t surfaceId = 0;
    uint64_t generation = 0;
    OHNativeWindow* window = nullptr;
    EGLSurface surface = EGL_NO_SURFACE;
    int widthPx = 0;
    int heightPx = 0;
    bool active = false;
};

struct UnifiedLayoutMailbox {
    std::string layerId;
    uint64_t sourceSurfaceId = 0;
    bool drawSourceBackdrop = false;
    float bgFullWidth = 0.0f;
    float bgFullHeight = 0.0f;
    float defaultSigmaDp = 14.35f;
    float density = 3.0f;
    std::vector<SoftEdgeRenderParams> softEdges;
    std::vector<SurfaceGlassItem> glasses;
    bool valid = false;
    bool queued = false;
};

using PFN_eglCreateImageKHR = EGLImageKHR(EGLAPIENTRY*)(EGLDisplay, EGLContext, EGLenum, EGLClientBuffer, const EGLint*);
using PFN_eglDestroyImageKHR = EGLBoolean(EGLAPIENTRY*)(EGLDisplay, EGLImageKHR);
using PFN_glEGLImageTargetTexture2DOES = void(GL_APIENTRY*)(GLenum, GLeglImageOES);

}  // namespace

struct LiquidGlassEngine::Impl {
    std::mutex qMu;
    std::condition_variable qCv;
    std::deque<std::function<void()>> tasks;
    bool stopping = false;
    std::thread glThread;

    bool initialized = false;
    bool useGl = false;
    std::string backendInfo = "warming";
    std::string lastPerfStats = "none";
    std::mutex infoMu;

    EGLDisplay eglDisplay = EGL_NO_DISPLAY;
    EGLConfig eglConfig = nullptr;
    EGLContext eglContext = EGL_NO_CONTEXT;
    EGLSurface eglPbuffer = EGL_NO_SURFACE;

    PFN_eglCreateImageKHR fnEglCreateImageKHR = nullptr;
    PFN_eglDestroyImageKHR fnEglDestroyImageKHR = nullptr;
    PFN_glEGLImageTargetTexture2DOES fnGlEGLImageTargetTexture2DOES = nullptr;

    GLuint vao = 0;
    GLuint progDownsample = 0;
    GLuint progExternalBlit = 0;
    GLuint progExternalWindowBlit = 0;
    GLuint progLinearQuadBlit = 0;
    GLuint progBlur = 0;
    GLuint progInterior = 0;
    GLuint progSoftEdge = 0;
    GLuint progSurfaceGlass = 0;
    GLuint progSurfaceSoftEdge = 0;

    // Downsample / ExternalBlit / Blur uniform locations
    GLint locDsSrc = -1, locDsInvSize = -1, locDsMaxUV = -1;
    GLint locExtSrc = -1, locExtInvDst = -1, locExtMatrix = -1;
    GLint locExtWinSrc = -1, locExtWinSurfSize = -1, locExtWinMatrix = -1;
    GLint locLqSurfSize = -1, locLqQuadBounds = -1, locLqSrc = -1, locLqRect = -1;
    GLint locBlSrc = -1, locBlInvSize = -1, locBlAxis = -1, locBlLo = -1, locBlHi = -1;
    GLint locBlTapCount = -1, locBlOffsets = -1, locBlWeights = -1;

    // PixelMap Interior uniforms
    GLint locInSharp = -1, locInWide = -1, locInSize = -1, locInOrigin = -1, locInRadii = -1;
    GLint locInLens = -1, locInMode = -1, locInTone = -1;
    GLint locInSharpScale = -1, locInSharpLo = -1, locInSharpHi = -1;
    GLint locInWideScale = -1, locInWideLo = -1, locInWideHi = -1, locInSwapOutRB = -1;

    // PixelMap SoftEdge uniforms
    GLint locSeCore = -1, locSeHalo = -1, locSeOutSize = -1, locSeOrigin = -1, locSeFullSize = -1;
    GLint locSeSafe = -1, locSeFlags = -1, locSeScrim = -1;
    GLint locSeCoreScale = -1, locSeCoreLo = -1, locSeCoreHi = -1;
    GLint locSeHaloScale = -1, locSeHaloLo = -1, locSeHaloHi = -1, locSeSwapOutRB = -1;

    // Direct Surface Glass uniforms
    GLint locSgSurfSize = -1, locSgQuadBounds = -1, locSgSharp = -1, locSgWide = -1;
    GLint locSgRect = -1, locSgOrigin = -1, locSgRadii = -1, locSgLens = -1;
    GLint locSgMode = -1, locSgTone = -1, locSgPress = -1, locSgDrawShadow = -1;
    GLint locSgSharpScale = -1, locSgSharpLo = -1, locSgSharpHi = -1;
    GLint locSgWideScale = -1, locSgWideLo = -1, locSgWideHi = -1;

    // Direct Surface SoftEdge uniforms
    GLint locSseSurfSize = -1, locSseQuadBounds = -1, locSseCore = -1, locSseHalo = -1;
    GLint locSseLocalOrigin = -1, locSseOrigin = -1, locSseFullSize = -1;
    GLint locSseSafe = -1, locSseFlags = -1, locSseScrim = -1;
    GLint locSseCoreScale = -1, locSseCoreLo = -1, locSseCoreHi = -1;
    GLint locSseHaloScale = -1, locSseHaloLo = -1, locSseHaloHi = -1;

    GlTextureFbo outputFbo;
    std::vector<uint8_t> scratchPack;
    std::vector<uint8_t> scratchRead;

    std::unordered_map<std::string, BackdropSlot> slots;
    std::unordered_map<std::string, GlassOutputSurface> outputSurfaces;
    std::mutex unifiedMu;
    std::unordered_map<std::string, UnifiedLayoutMailbox> unifiedMailboxes;
    uint64_t unifiedLogCounter = 0;

    Impl() {
        glThread = std::thread([this]() { WorkerLoop(); });
        // Kick off async GL warmup immediately so UI thread never blocks on first mount!
        PostAsyncOnGlThread([this]() { InitOnce(); });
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

    void PostAsyncOnGlThread(std::function<void()> fn) {
        {
            std::lock_guard<std::mutex> lock(qMu);
            if (stopping) return;
            tasks.push_back(std::move(fn));
        }
        qCv.notify_one();
    }

    // Heap-allocated completion state: zero stack-CV lifetime hazard even if caller wakes immediately!
    void RunSyncOnGlThread(std::function<void()> fn) {
        struct SyncState {
            std::mutex mu;
            std::condition_variable cv;
            bool done = false;
        };
        auto st = std::make_shared<SyncState>();
        {
            std::lock_guard<std::mutex> lock(qMu);
            if (stopping) return;
            tasks.push_back([fn = std::move(fn), st]() mutable {
                fn();
                std::lock_guard<std::mutex> dLock(st->mu);
                st->done = true;
                st->cv.notify_one();
            });
        }
        qCv.notify_one();
        std::unique_lock<std::mutex> dLock(st->mu);
        st->cv.wait(dLock, [&]() { return st->done; });
    }

    void DestroyOutputSurface(GlassOutputSurface& s) {
        if (s.surface != EGL_NO_SURFACE && eglDisplay != EGL_NO_DISPLAY) {
            if (eglGetCurrentSurface(EGL_DRAW) == s.surface || eglGetCurrentSurface(EGL_READ) == s.surface) {
                eglMakeCurrent(eglDisplay, eglPbuffer, eglPbuffer, eglContext);
            }
            eglDestroySurface(eglDisplay, s.surface);
            s.surface = EGL_NO_SURFACE;
        }
        if (s.window != nullptr) {
            OH_NativeWindow_DestroyNativeWindow(s.window);
            s.window = nullptr;
        }
        s.active = false;
        s.widthPx = 0;
        s.heightPx = 0;
    }

    void ShutdownGlOnWorker() {
        for (auto& kv : outputSurfaces) {
            DestroyOutputSurface(kv.second);
        }
        outputSurfaces.clear();

        if (useGl && MakeCurrent(eglPbuffer)) {
            for (auto& kv : slots) {
                kv.second.DestroyGl();
            }
            outputFbo.Destroy();
            if (progDownsample) glDeleteProgram(progDownsample);
            if (progExternalBlit) glDeleteProgram(progExternalBlit);
            if (progExternalWindowBlit) glDeleteProgram(progExternalWindowBlit);
            if (progLinearQuadBlit) glDeleteProgram(progLinearQuadBlit);
            if (progBlur) glDeleteProgram(progBlur);
            if (progInterior) glDeleteProgram(progInterior);
            if (progSoftEdge) glDeleteProgram(progSoftEdge);
            if (progSurfaceGlass) glDeleteProgram(progSurfaceGlass);
            if (progSurfaceSoftEdge) glDeleteProgram(progSurfaceSoftEdge);
            if (vao) glDeleteVertexArrays(1, &vao);
            eglMakeCurrent(eglDisplay, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        }
        if (eglPbuffer != EGL_NO_SURFACE) eglDestroySurface(eglDisplay, eglPbuffer);
        if (eglContext != EGL_NO_CONTEXT) eglDestroyContext(eglDisplay, eglContext);
        if (eglDisplay != EGL_NO_DISPLAY) eglTerminate(eglDisplay);
    }

    // Must check BOTH context AND current draw/read surface!
    bool MakeCurrent(EGLSurface targetSurface) {
        if (!useGl || eglDisplay == EGL_NO_DISPLAY || eglContext == EGL_NO_CONTEXT) return false;
        if (eglGetCurrentContext() == eglContext &&
            eglGetCurrentSurface(EGL_DRAW) == targetSurface &&
            eglGetCurrentSurface(EGL_READ) == targetSurface) {
            return true;
        }
        if (eglMakeCurrent(eglDisplay, targetSurface, targetSurface, eglContext) == EGL_TRUE) {
            return true;
        }
        const EGLint err = eglGetError();
        OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag, "eglMakeCurrent failed: err=0x%x", err);
        return false;
    }

    static GLuint CompileShader(GLenum type, const char* src, bool quiet = false) {
        GLuint sh = glCreateShader(type);
        if (!sh) return 0;
        glShaderSource(sh, 1, &src, nullptr);
        glCompileShader(sh);
        GLint ok = 0;
        glGetShaderiv(sh, GL_COMPILE_STATUS, &ok);
        if (!ok) {
            if (!quiet) {
                char buf[512];
                glGetShaderInfoLog(sh, sizeof(buf), nullptr, buf);
                OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag, "GL shader compile failed: %{public}s", buf);
            }
            glDeleteShader(sh);
            return 0;
        }
        return sh;
    }

    static GLuint LinkProgram(GLuint vs, const char* fsSrc, bool quiet = false) {
        GLuint fs = CompileShader(GL_FRAGMENT_SHADER, fsSrc, quiet);
        if (!fs) return 0;
        GLuint prog = glCreateProgram();
        glAttachShader(prog, vs);
        glAttachShader(prog, fs);
        glLinkProgram(prog);
        glDeleteShader(fs);
        GLint ok = 0;
        glGetProgramiv(prog, GL_LINK_STATUS, &ok);
        if (!ok) {
            if (!quiet) {
                char buf[512];
                glGetProgramInfoLog(prog, sizeof(buf), nullptr, buf);
                OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag, "GL program link failed: %{public}s", buf);
            }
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

        // Request BOTH window & pbuffer support so transparent XComponent(TEXTURE) EGLWindowSurfaces work!
        const EGLint cfgAttribs[] = {
            EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
            EGL_SURFACE_TYPE, EGL_WINDOW_BIT | EGL_PBUFFER_BIT,
            EGL_RED_SIZE, 8,
            EGL_GREEN_SIZE, 8,
            EGL_BLUE_SIZE, 8,
            EGL_ALPHA_SIZE, 8,
            EGL_NONE
        };
        EGLint numCfg = 0;
        if (eglChooseConfig(eglDisplay, cfgAttribs, &eglConfig, 1, &numCfg) != EGL_TRUE || numCfg < 1) {
            // Fallback to pbuffer-only config if driver lacks combined bit
            const EGLint fallbackAttribs[] = {
                EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
                EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
                EGL_RED_SIZE, 8,
                EGL_GREEN_SIZE, 8,
                EGL_BLUE_SIZE, 8,
                EGL_ALPHA_SIZE, 8,
                EGL_NONE
            };
            if (eglChooseConfig(eglDisplay, fallbackAttribs, &eglConfig, 1, &numCfg) != EGL_TRUE || numCfg < 1) {
                FallbackCpu("eglChooseConfig failed");
                return;
            }
        }

        const EGLint ctxAttribs[] = { EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE };
        eglContext = eglCreateContext(eglDisplay, eglConfig, EGL_NO_CONTEXT, ctxAttribs);
        if (eglContext == EGL_NO_CONTEXT) {
            FallbackCpu("eglCreateContext failed");
            return;
        }

        const EGLint pbAttribs[] = { EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE };
        eglPbuffer = eglCreatePbufferSurface(eglDisplay, eglConfig, pbAttribs);
        if (eglMakeCurrent(eglDisplay, eglPbuffer, eglPbuffer, eglContext) != EGL_TRUE) {
            FallbackCpu("eglMakeCurrent failed");
            return;
        }

        fnEglCreateImageKHR = reinterpret_cast<PFN_eglCreateImageKHR>(eglGetProcAddress("eglCreateImageKHR"));
        fnEglDestroyImageKHR = reinterpret_cast<PFN_eglDestroyImageKHR>(eglGetProcAddress("eglDestroyImageKHR"));
        fnGlEGLImageTargetTexture2DOES =
            reinterpret_cast<PFN_glEGLImageTargetTexture2DOES>(eglGetProcAddress("glEGLImageTargetTexture2DOES"));

        GLuint vsFull = CompileShader(GL_VERTEX_SHADER, kFullscreenVertSrc);
        GLuint vsQuad = CompileShader(GL_VERTEX_SHADER, kSurfaceQuadVertSrc);
        if (!vsFull || !vsQuad) {
            if (vsFull) glDeleteShader(vsFull);
            if (vsQuad) glDeleteShader(vsQuad);
            FallbackCpu("vertex shader failed");
            return;
        }
        progDownsample = LinkProgram(vsFull, kDownsampleFragSrc);
        progExternalBlit = LinkProgram(vsFull, kExternalBlitFragSrc, true);
        progExternalWindowBlit = LinkProgram(vsFull, kExternalWindowBlitFragSrc, true);
        progLinearQuadBlit = LinkProgram(vsQuad, kLinearQuadBlitFragSrc);
        progBlur = LinkProgram(vsFull, kBlurFragSrc);
        progInterior = LinkProgram(vsFull, kInteriorFragSrc);
        progSoftEdge = LinkProgram(vsFull, kSoftEdgeFragSrc);
        progSurfaceGlass = LinkProgram(vsQuad, kSurfaceGlassFragSrc);
        progSurfaceSoftEdge = LinkProgram(vsQuad, kSurfaceSoftEdgeFragSrc);
        glDeleteShader(vsFull);
        glDeleteShader(vsQuad);

        if (!progDownsample || !progLinearQuadBlit || !progBlur || !progInterior ||
            !progSoftEdge || !progSurfaceGlass || !progSurfaceSoftEdge) {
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

        if (progExternalBlit) {
            locExtSrc = glGetUniformLocation(progExternalBlit, "uExtSrc");
            locExtInvDst = glGetUniformLocation(progExternalBlit, "uInvDstSize");
            locExtMatrix = glGetUniformLocation(progExternalBlit, "uTexMatrix");
        }
        if (progExternalWindowBlit) {
            locExtWinSrc = glGetUniformLocation(progExternalWindowBlit, "uExtSrc");
            locExtWinSurfSize = glGetUniformLocation(progExternalWindowBlit, "uSurfaceSize");
            locExtWinMatrix = glGetUniformLocation(progExternalWindowBlit, "uTexMatrix");
        }
        locLqSurfSize = glGetUniformLocation(progLinearQuadBlit, "uSurfaceSize");
        locLqQuadBounds = glGetUniformLocation(progLinearQuadBlit, "uQuadBounds");
        locLqSrc = glGetUniformLocation(progLinearQuadBlit, "uSrc");
        locLqRect = glGetUniformLocation(progLinearQuadBlit, "uRect");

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

        locSgSurfSize = glGetUniformLocation(progSurfaceGlass, "uSurfaceSize");
        locSgQuadBounds = glGetUniformLocation(progSurfaceGlass, "uQuadBounds");
        locSgSharp = glGetUniformLocation(progSurfaceGlass, "uTexSharp");
        locSgWide = glGetUniformLocation(progSurfaceGlass, "uTexWide");
        locSgRect = glGetUniformLocation(progSurfaceGlass, "uRect");
        locSgOrigin = glGetUniformLocation(progSurfaceGlass, "uCtrlOrigin");
        locSgRadii = glGetUniformLocation(progSurfaceGlass, "uCornerRadii");
        locSgLens = glGetUniformLocation(progSurfaceGlass, "uLens");
        locSgMode = glGetUniformLocation(progSurfaceGlass, "uMode");
        locSgTone = glGetUniformLocation(progSurfaceGlass, "uTone");
        locSgPress = glGetUniformLocation(progSurfaceGlass, "uPress");
        locSgDrawShadow = glGetUniformLocation(progSurfaceGlass, "uDrawShadow");
        locSgSharpScale = glGetUniformLocation(progSurfaceGlass, "uSharpScale");
        locSgSharpLo = glGetUniformLocation(progSurfaceGlass, "uSharpLo");
        locSgSharpHi = glGetUniformLocation(progSurfaceGlass, "uSharpHi");
        locSgWideScale = glGetUniformLocation(progSurfaceGlass, "uWideScale");
        locSgWideLo = glGetUniformLocation(progSurfaceGlass, "uWideLo");
        locSgWideHi = glGetUniformLocation(progSurfaceGlass, "uWideHi");

        locSseSurfSize = glGetUniformLocation(progSurfaceSoftEdge, "uSurfaceSize");
        locSseQuadBounds = glGetUniformLocation(progSurfaceSoftEdge, "uQuadBounds");
        locSseCore = glGetUniformLocation(progSurfaceSoftEdge, "uTexCore");
        locSseHalo = glGetUniformLocation(progSurfaceSoftEdge, "uTexHalo");
        locSseLocalOrigin = glGetUniformLocation(progSurfaceSoftEdge, "uLocalOrigin");
        locSseOrigin = glGetUniformLocation(progSurfaceSoftEdge, "uStripOrigin");
        locSseFullSize = glGetUniformLocation(progSurfaceSoftEdge, "uStripFullSize");
        locSseSafe = glGetUniformLocation(progSurfaceSoftEdge, "uSafeInsetPx");
        locSseFlags = glGetUniformLocation(progSurfaceSoftEdge, "uFlags");
        locSseScrim = glGetUniformLocation(progSurfaceSoftEdge, "uScrim");
        locSseCoreScale = glGetUniformLocation(progSurfaceSoftEdge, "uCoreScale");
        locSseCoreLo = glGetUniformLocation(progSurfaceSoftEdge, "uCoreLo");
        locSseCoreHi = glGetUniformLocation(progSurfaceSoftEdge, "uCoreHi");
        locSseHaloScale = glGetUniformLocation(progSurfaceSoftEdge, "uHaloScale");
        locSseHaloLo = glGetUniformLocation(progSurfaceSoftEdge, "uHaloLo");
        locSseHaloHi = glGetUniformLocation(progSurfaceSoftEdge, "uHaloHi");

        const char* renderer = reinterpret_cast<const char*>(glGetString(GL_RENDERER));
        const char* version = reinterpret_cast<const char*>(glGetString(GL_VERSION));
        {
            std::lock_guard<std::mutex> lock(infoMu);
            backendInfo = std::string("gles3:") + (renderer ? renderer : "unknown") + "|" +
                          (version ? version : "unknown") +
                          (progExternalBlit ? "|extOES" : "");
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

    void DrawQuad() {
        glBindVertexArray(vao);
        glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    }

    void RunGlDownsample(GLuint srcTex, uint32_t srcW, uint32_t srcH, GlTextureFbo& dst) {
        glDisable(GL_BLEND);
        glDisable(GL_SCISSOR_TEST);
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

    // Scale-independent wide Gaussian sigma (works cleanly at 0.50x, 0.375x, 0.33x, or 1.0x!)
    GlTextureFbo* EnsureGlWide(BackdropSlot& slot, float sigmaDp, float density) {
        const float sharpScale = 0.5f * (slot.sharpScaleX + slot.sharpScaleY);
        const float wideScale = sharpScale * 0.25f;
        const float sigmaFullPx = std::max(0.5f, sigmaDp * std::max(1.0f, density));
        const float sigmaEighth = std::sqrt(std::max(0.10f, (sigmaFullPx * wideScale) * (sigmaFullPx * wideScale) - 0.25f));
        const int key = static_cast<int>(std::lround(sigmaEighth * 20.0f));

        auto& entry = slot.wideBySigmaKey[key];
        if (entry.generation == slot.generation && entry.fbo.valid) {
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

        glDisable(GL_BLEND);
        glDisable(GL_SCISSOR_TEST);
        glUseProgram(progBlur);
        glUniform1i(locBlSrc, 0);
        glUniform2f(locBlInvSize, invW, invH);
        glUniform2f(locBlLo, loX, loY);
        glUniform2f(locBlHi, hiX, hiY);
        glUniform1i(locBlTapCount, kernel.count);
        glUniform1fv(locBlOffsets, kMaxLinearTaps, kernel.offsets);
        glUniform1fv(locBlWeights, kMaxLinearTaps, kernel.weights);

        glBindFramebuffer(GL_FRAMEBUFFER, slot.blurTemp.fbo);
        glViewport(0, 0, static_cast<GLsizei>(slot.eW), static_cast<GLsizei>(slot.eH));
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.eighth.tex);
        glUniform2f(locBlAxis, invW, 0.0f);
        DrawFullscreen();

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
        const float sharpScale = 0.5f * (slot.sharpScaleX + slot.sharpScaleY);
        const float wideScale = sharpScale * 0.25f;
        const float sigmaFullPx = std::max(0.5f, sigmaDp * std::max(1.0f, density));
        const float sigmaEighth = std::sqrt(std::max(0.10f, (sigmaFullPx * wideScale) * (sigmaFullPx * wideScale) - 0.25f));
        const int key = static_cast<int>(std::lround(sigmaEighth * 20.0f));
        auto& entry = slot.cpuWideBySigmaKey[key];
        if (entry.generation == slot.generation && entry.img.w == slot.eW && entry.img.h == slot.eH) {
            return &entry.img;
        }
        GaussianBlurCpu(slot.cpuEighth, slot.cpuBlurTmp, entry.img, sigmaEighth);
        entry.generation = slot.generation;
        return &entry.img;
    }

    // Scissor-clipped CoreBlur: blurs ONLY the requested SoftEdge Y strip (+ Gaussian vertical margin),
    // skipping ~65% of the screen's middle pixels where no SoftEdge exists!
    GlTextureFbo* EnsureGlCoreBlurForBand(BackdropSlot& slot, float coreSigmaDp, float density, int reqY0, int reqY1) {
        const float sharpScale = 0.5f * (slot.sharpScaleX + slot.sharpScaleY);
        const float sigmaSharp = std::max(0.25f, coreSigmaDp * std::max(1.0f, density) * sharpScale);
        const int key = static_cast<int>(std::lround(sigmaSharp * 20.0f));
        const int maxH = static_cast<int>(slot.sharpH);
        const int y0 = std::max(0, std::min(maxH, reqY0));
        const int y1 = std::max(y0, std::min(maxH, reqY1));
        if (y1 <= y0) return nullptr;

        if (slot.coreBlurGeneration != slot.generation || slot.coreBlurSigmaKey != key) {
            slot.coreBlurBands.clear();
            slot.coreBlurGeneration = slot.generation;
            slot.coreBlurSigmaKey = key;
        }

        if (slot.coreBlur.valid) {
            for (const auto& b : slot.coreBlurBands) {
                if (y0 >= b.y0 && y1 <= b.y1) {
                    return &slot.coreBlur;
                }
            }
        }

        if (!slot.coreBlurTemp.Ensure(slot.sharpW, slot.sharpH, true) ||
            !slot.coreBlur.Ensure(slot.sharpW, slot.sharpH, true)) {
            return nullptr;
        }

        const GaussianKernel kernel = BuildLinearGaussianKernel(sigmaSharp);
        const int vPad = static_cast<int>(std::ceil(3.0f * sigmaSharp)) + 3;
        const int padY0 = std::max(0, y0 - vPad);
        const int padY1 = std::min(maxH, y1 + vPad);

        const float invW = 1.0f / static_cast<float>(slot.sharpW);
        const float invH = 1.0f / static_cast<float>(slot.sharpH);
        const float loX = 0.5f * invW;
        const float loY = 0.5f * invH;
        const float hiX = std::max(loX, 1.0f - loX);
        const float hiY = std::max(loY, 1.0f - loY);

        glDisable(GL_BLEND);
        glEnable(GL_SCISSOR_TEST);
        glUseProgram(progBlur);
        glUniform1i(locBlSrc, 0);
        glUniform2f(locBlInvSize, invW, invH);
        glUniform2f(locBlLo, loX, loY);
        glUniform2f(locBlHi, hiX, hiY);
        glUniform1i(locBlTapCount, kernel.count);
        glUniform1fv(locBlOffsets, kMaxLinearTaps, kernel.offsets);
        glUniform1fv(locBlWeights, kMaxLinearTaps, kernel.weights);

        // Pass H over vertically padded band
        glBindFramebuffer(GL_FRAMEBUFFER, slot.coreBlurTemp.fbo);
        glViewport(0, 0, static_cast<GLsizei>(slot.sharpW), static_cast<GLsizei>(slot.sharpH));
        glScissor(0, padY0, static_cast<GLsizei>(slot.sharpW), static_cast<GLsizei>(padY1 - padY0));
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.activeSharpTex);
        glUniform2f(locBlAxis, invW, 0.0f);
        DrawFullscreen();

        // Pass V over exact needed strip band
        glBindFramebuffer(GL_FRAMEBUFFER, slot.coreBlur.fbo);
        glViewport(0, 0, static_cast<GLsizei>(slot.sharpW), static_cast<GLsizei>(slot.sharpH));
        glScissor(0, y0, static_cast<GLsizei>(slot.sharpW), static_cast<GLsizei>(y1 - y0));
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, slot.coreBlurTemp.tex);
        glUniform2f(locBlAxis, 0.0f, invH);
        DrawFullscreen();

        glDisable(GL_SCISSOR_TEST);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);

        slot.coreBlurBands.push_back(BlurBandY{y0, y1});
        return &slot.coreBlur;
    }

    CpuImage* EnsureCpuCoreBlur(BackdropSlot& slot, float coreSigmaDp, float density) {
        const float sharpScale = 0.5f * (slot.sharpScaleX + slot.sharpScaleY);
        const float sigmaSharp = std::max(0.25f, coreSigmaDp * std::max(1.0f, density) * sharpScale);
        const int key = static_cast<int>(std::lround(sigmaSharp * 20.0f));
        if (slot.cpuCoreBlurGeneration == slot.generation && slot.cpuCoreBlurSigmaKey == key && slot.cpuCoreBlur.w == slot.sharpW) {
            return &slot.cpuCoreBlur;
        }
        GaussianBlurCpu(slot.cpuSharp, slot.cpuCoreBlurTmp, slot.cpuCoreBlur, sigmaSharp);
        slot.cpuCoreBlurGeneration = slot.generation;
        slot.cpuCoreBlurSigmaKey = key;
        return &slot.cpuCoreBlur;
    }

    bool UpdateBackdropOnWorker(
        const std::string& slotId,
        const RawImageView& sharpHalf,
        float bgFullW,
        float bgFullH,
        float defaultSigmaDp,
        float density,
        bool computeOpticalShift,
        float predictedShiftFullPx,
        OpticalMatchResult& outMatch,
        float& outNccMs);

    bool UpdateBackdropFromSurfaceOnWorker(
        const std::string& slotId,
        uint64_t sourceSurfaceId,
        float bgFullW,
        float bgFullH,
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

    bool RenderSurfaceLayerOnWorker(
        const std::string& slotId,
        SurfaceLayerJob& job);

    void RenderUnifiedFrameOnWorker(const std::string& slotId);

    void AttachSurfaceOnWorker(const std::string& layerId, uint64_t surfaceId, uint64_t generation);
    void ResizeSurfaceOnWorker(const std::string& layerId, uint64_t surfaceId, int widthPx, int heightPx, uint64_t generation);
    void DetachSurfaceOnWorker(const std::string& layerId, uint64_t surfaceId, uint64_t generation);
    std::string ProbeSurfaceBufferOnWorker(uint64_t surfaceId);
};

LiquidGlassEngine& LiquidGlassEngine::Instance() {
    static LiquidGlassEngine inst;
    return inst;
}

LiquidGlassEngine::LiquidGlassEngine() : impl_(new Impl()) {}
LiquidGlassEngine::~LiquidGlassEngine() { delete impl_; }

void LiquidGlassEngine::WarmupAsync() {
    impl_->PostAsyncOnGlThread([this]() { impl_->InitOnce(); });
}

std::string LiquidGlassEngine::GetBackendInfo() {
    // Non-blocking: reads cached status string directly without stalling UI thread!
    std::lock_guard<std::mutex> lock(impl_->infoMu);
    return impl_->backendInfo;
}

std::string LiquidGlassEngine::GetLastPerfStats() {
    std::lock_guard<std::mutex> lock(impl_->infoMu);
    return impl_->lastPerfStats;
}

void LiquidGlassEngine::ReleaseBackdropAsync(const std::string& slotId) {
    impl_->PostAsyncOnGlThread([this, slotId]() {
        auto it = impl_->slots.find(slotId);
        if (it == impl_->slots.end()) return;
        if (impl_->useGl && impl_->MakeCurrent(impl_->eglPbuffer)) {
            it->second.DestroyGl();
        }
        impl_->slots.erase(it);
    });
}

void LiquidGlassEngine::AttachSurfaceAsync(const std::string& layerId, uint64_t surfaceId, uint64_t generation) {
    impl_->PostAsyncOnGlThread([this, layerId, surfaceId, generation]() {
        impl_->InitOnce();
        impl_->AttachSurfaceOnWorker(layerId, surfaceId, generation);
    });
}

void LiquidGlassEngine::ResizeSurfaceAsync(
    const std::string& layerId,
    uint64_t surfaceId,
    int widthPx,
    int heightPx,
    uint64_t generation) {
    impl_->PostAsyncOnGlThread([this, layerId, surfaceId, widthPx, heightPx, generation]() {
        impl_->InitOnce();
        impl_->ResizeSurfaceOnWorker(layerId, surfaceId, widthPx, heightPx, generation);
    });
}

void LiquidGlassEngine::DetachSurfaceAsync(const std::string& layerId, uint64_t surfaceId, uint64_t generation) {
    impl_->PostAsyncOnGlThread([this, layerId, surfaceId, generation]() {
        impl_->DetachSurfaceOnWorker(layerId, surfaceId, generation);
    });
}

std::string LiquidGlassEngine::ProbeSurfaceBuffer(uint64_t surfaceId) {
    std::string out;
    impl_->RunSyncOnGlThread([&]() {
        impl_->InitOnce();
        out = impl_->ProbeSurfaceBufferOnWorker(surfaceId);
    });
    return out;
}

void LiquidGlassEngine::SetUnifiedLayout(
    const std::string& slotId,
    const std::string& layerId,
    uint64_t sourceSurfaceId,
    bool drawSourceBackdrop,
    float bgFullWidth,
    float bgFullHeight,
    float defaultSigmaDp,
    float density,
    std::vector<SoftEdgeRenderParams> softEdges,
    std::vector<SurfaceGlassItem> glasses) {
    {
        std::lock_guard<std::mutex> lock(impl_->unifiedMu);
        auto& mb = impl_->unifiedMailboxes[slotId];
        mb.layerId = layerId;
        mb.sourceSurfaceId = sourceSurfaceId;
        mb.drawSourceBackdrop = drawSourceBackdrop;
        mb.bgFullWidth = bgFullWidth;
        mb.bgFullHeight = bgFullHeight;
        mb.defaultSigmaDp = defaultSigmaDp;
        mb.density = density;
        mb.softEdges = std::move(softEdges);
        mb.glasses = std::move(glasses);
        mb.valid = true;
    }
    TriggerUnifiedFrame(slotId);
}

void LiquidGlassEngine::ClearUnifiedLayout(const std::string& slotId) {
    std::lock_guard<std::mutex> lock(impl_->unifiedMu);
    impl_->unifiedMailboxes.erase(slotId);
}

void LiquidGlassEngine::TriggerUnifiedFrame(const std::string& slotId) {
    bool shouldQueue = false;
    {
        std::lock_guard<std::mutex> lock(impl_->unifiedMu);
        auto it = impl_->unifiedMailboxes.find(slotId);
        if (it != impl_->unifiedMailboxes.end() && it->second.valid && !it->second.queued) {
            it->second.queued = true;
            shouldQueue = true;
        }
    }
    if (shouldQueue) {
        impl_->PostAsyncOnGlThread([this, slotId]() {
            impl_->InitOnce();
            impl_->RenderUnifiedFrameOnWorker(slotId);
        });
    }
}

void LiquidGlassEngine::Impl::AttachSurfaceOnWorker(const std::string& layerId, uint64_t surfaceId, uint64_t generation) {
    if (!useGl || eglDisplay == EGL_NO_DISPLAY || eglConfig == nullptr || surfaceId == 0) {
        return;
    }
    auto& entry = outputSurfaces[layerId];
    if (generation < entry.generation) {
        return;
    }
    DestroyOutputSurface(entry);
    entry.generation = generation;
    entry.surfaceId = surfaceId;

    OHNativeWindow* win = nullptr;
    const int32_t rc = OH_NativeWindow_CreateNativeWindowFromSurfaceId(surfaceId, &win);
    if (rc != 0 || win == nullptr) {
        OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag,
                     "AttachSurface(%{public}s) CreateNativeWindow failed: rc=%{public}d", layerId.c_str(), rc);
        return;
    }

    EGLSurface surf = eglCreateWindowSurface(eglDisplay, eglConfig, reinterpret_cast<EGLNativeWindowType>(win), nullptr);
    if (surf == EGL_NO_SURFACE) {
        const EGLint err = eglGetError();
        OH_LOG_Print(LOG_APP, LOG_ERROR, kLogDomain, kLogTag,
                     "AttachSurface(%{public}s) eglCreateWindowSurface failed: err=0x%x", layerId.c_str(), err);
        OH_NativeWindow_DestroyNativeWindow(win);
        return;
    }

    entry.window = win;
    entry.surface = surf;
    entry.active = true;

    EGLint w = 0, h = 0;
    eglQuerySurface(eglDisplay, surf, EGL_WIDTH, &w);
    eglQuerySurface(eglDisplay, surf, EGL_HEIGHT, &h);
    entry.widthPx = static_cast<int>(w);
    entry.heightPx = static_cast<int>(h);

    if (MakeCurrent(surf)) {
        // Non-blocking swap interval so DisplaySync paces submission without double VSync stalls
        eglSwapInterval(eglDisplay, 0);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        glViewport(0, 0, std::max(1, entry.widthPx), std::max(1, entry.heightPx));
        glClearColor(0.0f, 0.0f, 0.0f, 0.0f);
        glClear(GL_COLOR_BUFFER_BIT);
        eglSwapBuffers(eglDisplay, surf);
        MakeCurrent(eglPbuffer);
    }

    OH_LOG_Print(LOG_APP, LOG_INFO, kLogDomain, kLogTag,
                 "AttachSurface(%{public}s) ready: id=%{public}llu size=%{public}dx%{public}d gen=%{public}llu",
                 layerId.c_str(), static_cast<unsigned long long>(surfaceId),
                 entry.widthPx, entry.heightPx, static_cast<unsigned long long>(generation));
}

void LiquidGlassEngine::Impl::ResizeSurfaceOnWorker(
    const std::string& layerId,
    uint64_t surfaceId,
    int widthPx,
    int heightPx,
    uint64_t generation) {
    auto it = outputSurfaces.find(layerId);
    if (it == outputSurfaces.end() || !it->second.active) {
        if (surfaceId != 0) {
            AttachSurfaceOnWorker(layerId, surfaceId, generation);
            it = outputSurfaces.find(layerId);
            if (it == outputSurfaces.end() || !it->second.active) return;
        } else {
            return;
        }
    }
    auto& entry = it->second;
    if (generation < entry.generation || (surfaceId != 0 && entry.surfaceId != surfaceId)) {
        return;
    }
    if (widthPx > 0 && heightPx > 0 && entry.window != nullptr) {
        OH_NativeWindow_NativeWindowHandleOpt(entry.window, SET_BUFFER_GEOMETRY, widthPx, heightPx);
        entry.widthPx = widthPx;
        entry.heightPx = heightPx;
    }
}

void LiquidGlassEngine::Impl::DetachSurfaceOnWorker(const std::string& layerId, uint64_t surfaceId, uint64_t generation) {
    auto it = outputSurfaces.find(layerId);
    if (it == outputSurfaces.end()) return;
    if (generation < it->second.generation) return;
    if (surfaceId != 0 && it->second.surfaceId != 0 && it->second.surfaceId != surfaceId) return;
    DestroyOutputSurface(it->second);
    outputSurfaces.erase(it);
    OH_LOG_Print(LOG_APP, LOG_INFO, kLogDomain, kLogTag, "DetachSurface(%{public}s) complete", layerId.c_str());
}

std::string LiquidGlassEngine::Impl::ProbeSurfaceBufferOnWorker(uint64_t surfaceId) {
    char buf[384];
    if (surfaceId == 0) {
        return "err:surfaceId=0";
    }
    using Clock = std::chrono::steady_clock;
    const auto t0 = Clock::now();

    OHNativeWindow* win = nullptr;
    const int32_t rcWin = OH_NativeWindow_CreateNativeWindowFromSurfaceId(surfaceId, &win);
    if (rcWin != 0 || win == nullptr) {
        std::snprintf(buf, sizeof(buf), "winFail:rc=%d", rcWin);
        return buf;
    }

    OHNativeWindowBuffer* nwBuf = nullptr;
    int fenceFd = -1;
    float matrix[16] = {0};
    const int32_t rcBuf = OH_NativeWindow_GetLastFlushedBufferV2(win, &nwBuf, &fenceFd, matrix);
    const auto t1 = Clock::now();
    float fenceMs = 0.0f;
    if (fenceFd >= 0) {
        struct pollfd pfd;
        pfd.fd = fenceFd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        const auto tf0 = Clock::now();
        poll(&pfd, 1, 16);
        fenceMs = std::chrono::duration<float, std::milli>(Clock::now() - tf0).count();
        close(fenceFd);
        fenceFd = -1;
    }

    if (rcBuf != 0 || nwBuf == nullptr) {
        OH_NativeWindow_DestroyNativeWindow(win);
        std::snprintf(buf, sizeof(buf), "bufFail:rc=%d getMs=%.2f", rcBuf,
                      std::chrono::duration<float, std::milli>(t1 - t0).count());
        return buf;
    }

    int32_t bw = 0, bh = 0, bfmt = 0;
    BufferHandle* bhPtr = OH_NativeWindow_GetBufferHandleFromNative(nwBuf);
    if (bhPtr != nullptr) {
        bw = bhPtr->width;
        bh = bhPtr->height;
        bfmt = bhPtr->format;
    }

    int eglImgOk = 0;
    EGLint eglErr = EGL_SUCCESS;
    GLenum glErr = GL_NO_ERROR;
    if (useGl && MakeCurrent(eglPbuffer) && fnEglCreateImageKHR && fnEglDestroyImageKHR && fnGlEGLImageTargetTexture2DOES) {
        const EGLint imgAttrs[] = { EGL_IMAGE_PRESERVED_KHR, EGL_TRUE, EGL_NONE };
        EGLImageKHR img = fnEglCreateImageKHR(
            eglDisplay, EGL_NO_CONTEXT, EGL_NATIVE_BUFFER_OHOS,
            reinterpret_cast<EGLClientBuffer>(nwBuf), imgAttrs);
        if (img != EGL_NO_IMAGE_KHR) {
            GLuint extTex = 0;
            glGenTextures(1, &extTex);
            glBindTexture(GL_TEXTURE_EXTERNAL_OES, extTex);
            while (glGetError() != GL_NO_ERROR) {}
            fnGlEGLImageTargetTexture2DOES(GL_TEXTURE_EXTERNAL_OES, static_cast<GLeglImageOES>(img));
            glErr = glGetError();
            eglImgOk = (glErr == GL_NO_ERROR) ? 1 : 0;
            glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
            glDeleteTextures(1, &extTex);
            fnEglDestroyImageKHR(eglDisplay, img);
        } else {
            eglErr = eglGetError();
        }
    }

    OH_NativeWindow_NativeObjectUnreference(nwBuf);
    OH_NativeWindow_DestroyNativeWindow(win);

    const float totMs = std::chrono::duration<float, std::milli>(Clock::now() - t0).count();
    std::snprintf(
        buf, sizeof(buf),
        "ok:w=%d h=%d fmt=%d eglImg=%d eglErr=0x%x glErr=0x%x extProg=%d fenceMs=%.2f totMs=%.2f",
        bw, bh, bfmt, eglImgOk, eglErr, glErr, progExternalBlit ? 1 : 0, fenceMs, totMs);
    OH_LOG_Print(LOG_APP, LOG_INFO, kLogDomain, kLogTag, "ArkWeb SurfaceBuffer probe: %{public}s", buf);
    return buf;
}

FrameBatchResult LiquidGlassEngine::ExecuteBatchOnWorker(FrameBatchRequest& req) {
    FrameBatchResult res;
    impl_->RunSyncOnGlThread([&]() {
        using Clock = std::chrono::steady_clock;
        const auto t0 = Clock::now();
        impl_->InitOnce();

        bool bgOk = true;
        bool usedZeroCopyBg = false;
        OpticalMatchResult match;
        float nccMs = 0.0f;
        if (req.sourceSurfaceId != 0) {
            bgOk = impl_->UpdateBackdropFromSurfaceOnWorker(
                req.slotId,
                req.sourceSurfaceId,
                req.bgFullWidth,
                req.bgFullHeight,
                req.defaultSigmaDp,
                req.density);
            usedZeroCopyBg = bgOk;
        } else if (req.hasBackdrop) {
            bgOk = impl_->UpdateBackdropOnWorker(
                req.slotId,
                req.sharpHalf,
                req.bgFullWidth,
                req.bgFullHeight,
                req.defaultSigmaDp,
                req.density,
                req.computeOpticalShift,
                req.predictedShiftFullPx,
                match,
                nccMs);
        }
        const auto t1 = Clock::now();

        uint32_t intMask = 0;
        for (auto& job : req.interiors) {
            job.ok = impl_->RenderInteriorOnWorker(req.slotId, job.out, job.params);
            if (job.ok && job.originalIndex < 32) {
                intMask |= (1u << job.originalIndex);
            }
        }
        const auto t2 = Clock::now();

        uint32_t edgeMask = 0;
        for (auto& job : req.softEdges) {
            job.ok = impl_->RenderSoftEdgeOnWorker(req.slotId, job.out, job.params);
            if (job.ok && job.originalIndex < 32) {
                edgeMask |= (1u << job.originalIndex);
            }
        }
        const auto t3 = Clock::now();

        uint32_t surfMask = 0;
        float swapMsAcc = 0.0f;
        for (auto& job : req.surfaceLayers) {
            job.ok = impl_->RenderSurfaceLayerOnWorker(req.slotId, job);
            swapMsAcc += job.swapMs;
            if (job.ok && job.originalIndex < 32) {
                surfMask |= (1u << job.originalIndex);
            }
        }
        const auto t4 = Clock::now();

        res.bgOk = bgOk;
        auto slotIt = impl_->slots.find(req.slotId);
        res.frameGen = (slotIt != impl_->slots.end()) ? slotIt->second.generation : 0;
        res.interiorOkMask = intMask;
        res.softEdgeOkMask = edgeMask;
        res.surfaceOkMask = surfMask;
        res.opticalAligned = match.aligned;
        res.opticalShiftFullPx = match.shiftFullPx;
        res.opticalConfidence = match.confidence;

        const bool hadRenderWork = !req.interiors.empty() || !req.softEdges.empty() || !req.surfaceLayers.empty();
        const bool anyRendered = (intMask != 0) || (edgeMask != 0) || (surfMask != 0);
        // Never report false-positive success when all render jobs failed!
        res.ok = bgOk && (!hadRenderWork || anyRendered);

        res.timing.nccMs = nccMs;
        res.timing.uploadPyramidMs = std::chrono::duration<float, std::milli>(t1 - t0).count() - nccMs;
        res.timing.interiorsMs = std::chrono::duration<float, std::milli>(t2 - t1).count();
        res.timing.softEdgesMs = std::chrono::duration<float, std::milli>(t3 - t2).count();
        res.timing.surfacesMs = std::chrono::duration<float, std::milli>(t4 - t3).count();
        res.timing.swapMs = swapMsAcc;
        res.timing.totalMs = std::chrono::duration<float, std::milli>(t4 - t0).count();

        char buf[224];
        std::snprintf(
            buf, sizeof(buf),
            "bg=%s ncc=%.2fms pyr=%.2fms int(%zu)=%.2fms edge(%zu)=%.2fms surf(%zu)=%.2fms(swap=%.2fms) tot=%.2fms",
            usedZeroCopyBg ? "gpu" : (req.hasBackdrop ? "snap" : "0"),
            res.timing.nccMs,
            std::max(0.0f, res.timing.uploadPyramidMs),
            req.interiors.size(), res.timing.interiorsMs,
            req.softEdges.size(), res.timing.softEdgesMs,
            req.surfaceLayers.size(), res.timing.surfacesMs, res.timing.swapMs,
            res.timing.totalMs);
        {
            std::lock_guard<std::mutex> lock(impl_->infoMu);
            impl_->lastPerfStats = buf;
        }
    });
    return res;
}

bool LiquidGlassEngine::Impl::UpdateBackdropOnWorker(
    const std::string& slotId,
    const RawImageView& sharpHalf,
    float bgFullW,
    float bgFullH,
    float defaultSigmaDp,
    float density,
    bool computeOpticalShift,
    float predictedShiftFullPx,
    OpticalMatchResult& outMatch,
    float& outNccMs) {
    outNccMs = 0.0f;
    if (!sharpHalf.data || sharpHalf.width < 2 || sharpHalf.height < 2) {
        return false;
    }

    BackdropSlot& slot = slots[slotId];
    const float safeFullW = bgFullW >= 2.0f ? bgFullW : static_cast<float>(sharpHalf.width) * 2.0f;
    const float safeFullH = bgFullH >= 2.0f ? bgFullH : static_cast<float>(sharpHalf.height) * 2.0f;
    const float scaleX = ClampF(static_cast<float>(sharpHalf.width) / safeFullW, 0.125f, 1.0f);
    const float scaleY = ClampF(static_cast<float>(sharpHalf.height) / safeFullH, 0.125f, 1.0f);

    // Optical 1D gradient NCC alignment directly on already-locked CPU snapshot pixels
    {
        using Clock = std::chrono::steady_clock;
        const auto tn0 = Clock::now();
        OpticalSignature currSig;
        ExtractOpticalSignature(sharpHalf, currSig);
        if (computeOpticalShift && slot.generation > 0) {
            outMatch = MatchOpticalShiftY(slot.prevSignature, currSig, scaleY, predictedShiftFullPx);
        }
        slot.prevSignature = std::move(currSig);
        outNccMs = std::chrono::duration<float, std::milli>(Clock::now() - tn0).count();
    }

    slot.sharpW = sharpHalf.width;
    slot.sharpH = sharpHalf.height;
    slot.bgFullW = safeFullW;
    slot.bgFullH = safeFullH;
    slot.sharpScaleX = scaleX;
    slot.sharpScaleY = scaleY;
    slot.qW = std::max(1u, (slot.sharpW + 1u) / 2u);
    slot.qH = std::max(1u, (slot.sharpH + 1u) / 2u);
    slot.eW = std::max(1u, (slot.qW + 1u) / 2u);
    slot.eH = std::max(1u, (slot.qH + 1u) / 2u);
    slot.generation += 1;
    slot.coreBlurBands.clear();

    if (useGl) {
        if (!MakeCurrent(eglPbuffer)) {
            return false;
        }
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
        slot.activeSharpTex = slot.texSharp;

        RunGlDownsample(slot.activeSharpTex, slot.sharpW, slot.sharpH, slot.quarter);
        RunGlDownsample(slot.quarter.tex, slot.qW, slot.qH, slot.eighth);

        if (defaultSigmaDp > 0.1f) {
            EnsureGlWide(slot, defaultSigmaDp, density);
        }
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return true;
    }

    // Pure CPU fallback path (only when EGL initialization failed)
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

bool LiquidGlassEngine::Impl::UpdateBackdropFromSurfaceOnWorker(
    const std::string& slotId,
    uint64_t sourceSurfaceId,
    float bgFullW,
    float bgFullH,
    float defaultSigmaDp,
    float density) {
    if (!useGl || sourceSurfaceId == 0 || !progExternalBlit ||
        !fnEglCreateImageKHR || !fnEglDestroyImageKHR || !fnGlEGLImageTargetTexture2DOES) {
        return false;
    }
    if (!MakeCurrent(eglPbuffer)) {
        return false;
    }

    BackdropSlot& slot = slots[slotId];
    if (slot.cachedSrcSurfaceId != sourceSurfaceId || slot.cachedSrcWindow == nullptr) {
        slot.DestroySrcWindow();
        OHNativeWindow* win = nullptr;
        const int32_t rc = OH_NativeWindow_CreateNativeWindowFromSurfaceId(sourceSurfaceId, &win);
        if (rc != 0 || win == nullptr) {
            return false;
        }
        slot.cachedSrcWindow = win;
        slot.cachedSrcSurfaceId = sourceSurfaceId;
    }

    OHNativeWindowBuffer* nwBuf = nullptr;
    int fenceFd = -1;
    float matrix[16] = {
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1
    };
    const int32_t rcBuf = OH_NativeWindow_GetLastFlushedBufferV2(slot.cachedSrcWindow, &nwBuf, &fenceFd, matrix);
    if (fenceFd >= 0) {
        struct pollfd pfd;
        pfd.fd = fenceFd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        poll(&pfd, 1, 16);
        close(fenceFd);
        fenceFd = -1;
    }
    if (rcBuf != 0 || nwBuf == nullptr) {
        return false;
    }

    int32_t bufW = 0, bufH = 0;
    BufferHandle* bh = OH_NativeWindow_GetBufferHandleFromNative(nwBuf);
    if (bh != nullptr) {
        bufW = bh->width;
        bufH = bh->height;
    }
    const float safeFullW = bgFullW >= 2.0f ? bgFullW : static_cast<float>(std::max(2, bufW));
    const float safeFullH = bgFullH >= 2.0f ? bgFullH : static_cast<float>(std::max(2, bufH));
    const uint32_t halfW = std::max(2u, static_cast<uint32_t>(std::lround(safeFullW * 0.5f)));
    const uint32_t halfH = std::max(2u, static_cast<uint32_t>(std::lround(safeFullH * 0.5f)));

    const EGLint imgAttrs[] = { EGL_IMAGE_PRESERVED_KHR, EGL_TRUE, EGL_NONE };
    EGLImageKHR img = fnEglCreateImageKHR(
        eglDisplay, EGL_NO_CONTEXT, EGL_NATIVE_BUFFER_OHOS,
        reinterpret_cast<EGLClientBuffer>(nwBuf), imgAttrs);
    if (img == EGL_NO_IMAGE_KHR) {
        OH_NativeWindow_NativeObjectUnreference(nwBuf);
        return false;
    }

    if (slot.extTex == 0) {
        glGenTextures(1, &slot.extTex);
    }
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_EXTERNAL_OES, slot.extTex);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    while (glGetError() != GL_NO_ERROR) {}
    fnGlEGLImageTargetTexture2DOES(GL_TEXTURE_EXTERNAL_OES, static_cast<GLeglImageOES>(img));
    if (glGetError() != GL_NO_ERROR || !slot.sharpFbo.Ensure(halfW, halfH, true)) {
        glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
        fnEglDestroyImageKHR(eglDisplay, img);
        OH_NativeWindow_NativeObjectUnreference(nwBuf);
        return false;
    }

    if (!slot.loggedExtMatrix) {
        slot.loggedExtMatrix = true;
        char mbuf[160];
        std::snprintf(mbuf, sizeof(mbuf), "[%.2f,%.2f,%.2f,%.2f | %.2f,%.2f,%.2f,%.2f]",
                      matrix[0], matrix[1], matrix[4], matrix[5],
                      matrix[12], matrix[13], matrix[14], matrix[15]);
        OH_LOG_Print(LOG_APP, LOG_INFO, kLogDomain, kLogTag,
                     "ArkWeb GPU blit active: buf=%{public}dx%{public}d -> sharp=%{public}ux%{public}u mat=%{public}s",
                     bufW, bufH, halfW, halfH, mbuf);
    }

    // Zero-copy GPU blit from ArkWeb's external GPU buffer directly into private 1/2-res sharpFbo
    glDisable(GL_BLEND);
    glDisable(GL_SCISSOR_TEST);
    glBindFramebuffer(GL_FRAMEBUFFER, slot.sharpFbo.fbo);
    glViewport(0, 0, static_cast<GLsizei>(halfW), static_cast<GLsizei>(halfH));
    glUseProgram(progExternalBlit);
    glUniform1i(locExtSrc, 0);
    glUniform2f(locExtInvDst, 1.0f / static_cast<float>(halfW), 1.0f / static_cast<float>(halfH));
    glUniformMatrix4fv(locExtMatrix, 1, GL_FALSE, matrix);
    DrawFullscreen();

    // Ensure GPU finishes reading ArkWeb's shared NativeWindowBuffer BEFORE releasing EGLImage & buffer ref!
    GLsync blitDone = glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (blitDone != nullptr) {
        glClientWaitSync(blitDone, GL_SYNC_FLUSH_COMMANDS_BIT, 8000000ULL);
        glDeleteSync(blitDone);
    } else {
        glFlush();
    }

    glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
    fnEglDestroyImageKHR(eglDisplay, img);
    OH_NativeWindow_NativeObjectUnreference(nwBuf);

    slot.sharpW = halfW;
    slot.sharpH = halfH;
    slot.bgFullW = safeFullW;
    slot.bgFullH = safeFullH;
    slot.sharpScaleX = ClampF(static_cast<float>(halfW) / safeFullW, 0.125f, 1.0f);
    slot.sharpScaleY = ClampF(static_cast<float>(halfH) / safeFullH, 0.125f, 1.0f);
    slot.qW = std::max(1u, (slot.sharpW + 1u) / 2u);
    slot.qH = std::max(1u, (slot.sharpH + 1u) / 2u);
    slot.eW = std::max(1u, (slot.qW + 1u) / 2u);
    slot.eH = std::max(1u, (slot.qH + 1u) / 2u);
    slot.generation += 1;
    slot.coreBlurBands.clear();
    slot.activeSharpTex = slot.sharpFbo.tex;

    if (!slot.quarter.Ensure(slot.qW, slot.qH, true) || !slot.eighth.Ensure(slot.eW, slot.eH, true)) {
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return false;
    }
    RunGlDownsample(slot.activeSharpTex, slot.sharpW, slot.sharpH, slot.quarter);
    RunGlDownsample(slot.quarter.tex, slot.qW, slot.qH, slot.eighth);
    if (defaultSigmaDp > 0.1f) {
        EnsureGlWide(slot, defaultSigmaDp, density);
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    return true;
}

bool LiquidGlassEngine::Impl::RenderSurfaceLayerOnWorker(
    const std::string& slotId,
    SurfaceLayerJob& job) {
    job.swapMs = 0.0f;
    if (!useGl) return false;

    auto surfIt = outputSurfaces.find(job.layerId);
    if (surfIt == outputSurfaces.end() || !surfIt->second.active || surfIt->second.surface == EGL_NO_SURFACE) {
        return false;
    }
    auto slotIt = slots.find(slotId);
    if (slotIt == slots.end() || slotIt->second.generation == 0) {
        return false;
    }
    GlassOutputSurface& outSurf = surfIt->second;
    BackdropSlot& slot = slotIt->second;

    // Step 1: Prepare all needed blurred FBO textures while bound to pbuffer / FBOs
    if (!MakeCurrent(eglPbuffer)) {
        return false;
    }

    GlTextureFbo* coreFbo = nullptr;
    GlTextureFbo* haloFbo = nullptr;
    if (job.hasSoftEdge && job.softEdge.visibilityAlpha > 0.005f) {
        const float bgFullH = std::max(2.0f, job.softEdge.bgFullHeight);
        const float toSharpY = static_cast<float>(slot.sharpH) / bgFullH;
        const int sy0 = static_cast<int>(std::floor(job.softEdge.stripOriginY * toSharpY)) - 32;
        const int sy1 = static_cast<int>(std::ceil((job.softEdge.stripOriginY + job.softEdge.stripFullHeight) * toSharpY)) + 32;
        coreFbo = EnsureGlCoreBlurForBand(slot, 2.5f, job.softEdge.density, sy0, sy1);
        haloFbo = EnsureGlWide(slot, 30.0f, job.softEdge.density);
    }

    struct ResolvedGlassTex {
        GLuint sharpTex = 0;
        GLuint wideTex = 0;
        bool useSoftDetail = false;
    };
    std::vector<ResolvedGlassTex> resolved(job.glasses.size());
    for (size_t i = 0; i < job.glasses.size(); ++i) {
        const auto& g = job.glasses[i].glass;
        GlTextureFbo* wideFbo = EnsureGlWide(slot, g.wideSigmaDp, g.density);
        if (!wideFbo) continue;
        const bool useSoft = g.detailSigmaDp > 0.35f;
        GlTextureFbo* detailFbo = useSoft ? EnsureGlWide(slot, g.detailSigmaDp, g.density) : nullptr;
        if (useSoft && !detailFbo) continue;
        resolved[i].sharpTex = useSoft ? detailFbo->tex : slot.activeSharpTex;
        resolved[i].wideTex = wideFbo->tex;
        resolved[i].useSoftDetail = useSoft;
    }

    // Step 2: Switch directly to the transparent XComponent(TEXTURE) EGLWindowSurface!
    if (!MakeCurrent(outSurf.surface)) {
        return false;
    }

    EGLint surfW = 0, surfH = 0;
    eglQuerySurface(eglDisplay, outSurf.surface, EGL_WIDTH, &surfW);
    eglQuerySurface(eglDisplay, outSurf.surface, EGL_HEIGHT, &surfH);
    if (surfW < 2 || surfH < 2) {
        surfW = outSurf.widthPx;
        surfH = outSurf.heightPx;
    } else {
        outSurf.widthPx = static_cast<int>(surfW);
        outSurf.heightPx = static_cast<int>(surfH);
    }
    if (surfW < 2 || surfH < 2) {
        MakeCurrent(eglPbuffer);
        return false;
    }

    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glDisable(GL_SCISSOR_TEST);
    glViewport(0, 0, surfW, surfH);
    glClearColor(0.0f, 0.0f, 0.0f, 0.0f);
    glClear(GL_COLOR_BUFFER_BIT);

    glEnable(GL_BLEND);
    glBlendFunc(GL_ONE, GL_ONE_MINUS_SRC_ALPHA);

    const float fSurfW = static_cast<float>(surfW);
    const float fSurfH = static_cast<float>(surfH);

    // Draw 1: SoftEdge progressive dual-scale blur + cosine scrim directly onto surface
    if (job.hasSoftEdge && job.softEdge.visibilityAlpha > 0.005f && coreFbo && haloFbo) {
        const auto& se = job.softEdge;
        const float bgFullW = std::max(2.0f, se.bgFullWidth);
        const float bgFullH = std::max(2.0f, se.bgFullHeight);
        const float invBgW = 1.0f / bgFullW;
        const float invBgH = 1.0f / bgFullH;

        const float coreLoX = 0.5f / static_cast<float>(slot.sharpW);
        const float coreLoY = 0.5f / static_cast<float>(slot.sharpH);

        const float haloScaleX = (static_cast<float>(slot.sharpW) * invBgW * 0.25f) / static_cast<float>(slot.eW);
        const float haloScaleY = (static_cast<float>(slot.sharpH) * invBgH * 0.25f) / static_cast<float>(slot.eH);
        const float haloLoX = 0.5f / static_cast<float>(slot.eW);
        const float haloLoY = 0.5f / static_cast<float>(slot.eH);
        const float validMaxX = std::min(static_cast<float>(slot.eW), static_cast<float>(slot.sharpW) * 0.25f);
        const float validMaxY = std::min(static_cast<float>(slot.eH), static_cast<float>(slot.sharpH) * 0.25f);

        glUseProgram(progSurfaceSoftEdge);
        glUniform2f(locSseSurfSize, fSurfW, fSurfH);
        glUniform4f(locSseQuadBounds,
                    se.localOriginX, se.localOriginY,
                    se.localOriginX + se.stripFullWidth, se.localOriginY + se.stripFullHeight);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, coreFbo->tex);
        glUniform1i(locSseCore, 0);
        glActiveTexture(GL_TEXTURE1);
        glBindTexture(GL_TEXTURE_2D, haloFbo->tex);
        glUniform1i(locSseHalo, 1);

        glUniform2f(locSseLocalOrigin, se.localOriginX, se.localOriginY);
        glUniform2f(locSseOrigin, se.stripOriginX, se.stripOriginY);
        glUniform2f(locSseFullSize, std::max(1.0f, se.stripFullWidth), std::max(1.0f, se.stripFullHeight));
        glUniform1f(locSseSafe, se.safeInsetPx);
        glUniform2f(locSseFlags, se.isDark, se.fromBottom);
        glUniform4f(locSseScrim, se.scrimR, se.scrimG, se.scrimB, se.visibilityAlpha);
        glUniform2f(locSseCoreScale, invBgW, invBgH);
        glUniform2f(locSseCoreLo, coreLoX, coreLoY);
        glUniform2f(locSseCoreHi, 1.0f - coreLoX, 1.0f - coreLoY);
        glUniform2f(locSseHaloScale, haloScaleX, haloScaleY);
        glUniform2f(locSseHaloLo, haloLoX, haloLoY);
        glUniform2f(locSseHaloHi,
                    std::max(haloLoX, (validMaxX - 0.5f) / static_cast<float>(slot.eW)),
                    std::max(haloLoY, (validMaxY - 0.5f) / static_cast<float>(slot.eH)));
        DrawQuad();
    }

    // Draw 2: Unified Liquid Glass controls (Shadow + Interior.agsl + PressGlow + Rim.agsl)
    if (!job.glasses.empty()) {
        glUseProgram(progSurfaceGlass);
        glUniform2f(locSgSurfSize, fSurfW, fSurfH);
        glUniform1i(locSgSharp, 0);
        glUniform1i(locSgWide, 1);

        for (size_t i = 0; i < job.glasses.size(); ++i) {
            if (resolved[i].wideTex == 0 || resolved[i].sharpTex == 0) continue;
            const auto& item = job.glasses[i];
            if (item.rectW < 2.0f || item.rectH < 2.0f) continue;

            const auto& g = item.glass;
            const float density = std::max(1.0f, g.density);
            const float bgFullW = std::max(2.0f, g.bgFullWidth);
            const float bgFullH = std::max(2.0f, g.bgFullHeight);
            const float invBgW = 1.0f / bgFullW;
            const float invBgH = 1.0f / bgFullH;

            const float minHalfPx = std::min(item.rectW, item.rectH) * 0.5f;
            const float bandPx = std::min(std::max(0.0f, g.lensBandDp * density), minHalfPx * 0.92f);
            const float reachPx = std::max(0.0f, g.lensReachDp * density);

            const float pad = item.drawShadow > 0.5f ? (22.0f * density) : 2.0f;
            const float qx0 = std::max(0.0f, item.rectX - pad);
            const float qy0 = std::max(0.0f, item.rectY - pad);
            const float qx1 = std::min(fSurfW, item.rectX + item.rectW + pad);
            const float qy1 = std::min(fSurfH, item.rectY + item.rectH + pad + (item.drawShadow > 0.5f ? 6.0f * density : 0.0f));
            if (qx1 <= qx0 || qy1 <= qy0) continue;

            glActiveTexture(GL_TEXTURE0);
            glBindTexture(GL_TEXTURE_2D, resolved[i].sharpTex);
            glActiveTexture(GL_TEXTURE1);
            glBindTexture(GL_TEXTURE_2D, resolved[i].wideTex);

            glUniform4f(locSgQuadBounds, qx0, qy0, qx1, qy1);
            glUniform4f(locSgRect, item.rectX, item.rectY, item.rectW, item.rectH);
            glUniform2f(locSgOrigin, g.ctrlOriginX, g.ctrlOriginY);
            glUniform4f(locSgRadii, g.rTL, g.rTR, g.rBR, g.rBL);
            glUniform2f(locSgLens, bandPx, reachPx);
            glUniform4f(locSgMode, g.isDark, ClampF(g.frost, 0.0f, 1.0f), density, item.includeLightInnerBevel);
            glUniform4f(locSgTone, g.toneC0, g.toneC1, g.toneC2, g.toneSat);
            glUniform4f(locSgPress, item.pressProgress, item.touchLocalX, item.touchLocalY, item.pressScale);
            glUniform1f(locSgDrawShadow, item.drawShadow);

            const float wideScaleX = (static_cast<float>(slot.sharpW) * invBgW * 0.25f) / static_cast<float>(slot.eW);
            const float wideScaleY = (static_cast<float>(slot.sharpH) * invBgH * 0.25f) / static_cast<float>(slot.eH);
            const float wideLoX = 0.5f / static_cast<float>(slot.eW);
            const float wideLoY = 0.5f / static_cast<float>(slot.eH);
            const float validMaxX = std::min(static_cast<float>(slot.eW), static_cast<float>(slot.sharpW) * 0.25f);
            const float validMaxY = std::min(static_cast<float>(slot.eH), static_cast<float>(slot.sharpH) * 0.25f);
            const float wideHiX = std::max(wideLoX, (validMaxX - 0.5f) / static_cast<float>(slot.eW));
            const float wideHiY = std::max(wideLoY, (validMaxY - 0.5f) / static_cast<float>(slot.eH));

            if (resolved[i].useSoftDetail) {
                glUniform2f(locSgSharpScale, wideScaleX, wideScaleY);
                glUniform2f(locSgSharpLo, wideLoX, wideLoY);
                glUniform2f(locSgSharpHi, wideHiX, wideHiY);
            } else {
                const float sharpLoX = 0.5f / static_cast<float>(slot.sharpW);
                const float sharpLoY = 0.5f / static_cast<float>(slot.sharpH);
                glUniform2f(locSgSharpScale, invBgW, invBgH);
                glUniform2f(locSgSharpLo, sharpLoX, sharpLoY);
                glUniform2f(locSgSharpHi, 1.0f - sharpLoX, 1.0f - sharpLoY);
            }
            glUniform2f(locSgWideScale, wideScaleX, wideScaleY);
            glUniform2f(locSgWideLo, wideLoX, wideLoY);
            glUniform2f(locSgWideHi, wideHiX, wideHiY);

            DrawQuad();
        }
    }

    glDisable(GL_BLEND);

    using Clock = std::chrono::steady_clock;
    const auto ts0 = Clock::now();
    const EGLBoolean swapped = eglSwapBuffers(eglDisplay, outSurf.surface);
    job.swapMs = std::chrono::duration<float, std::milli>(Clock::now() - ts0).count();
    if (swapped != EGL_TRUE) {
        const EGLint err = eglGetError();
        OH_LOG_Print(LOG_APP, LOG_WARN, kLogDomain, kLogTag,
                     "eglSwapBuffers(%{public}s) failed: err=0x%x", job.layerId.c_str(), err);
    }

    MakeCurrent(eglPbuffer);
    return swapped == EGL_TRUE;
}

// ============================================================================
// ZERO-LATENCY SAME-FRAME UNIFIED COMPOSITOR
// Renders Draw 0 (ArkWeb full-res GPU buffer) + Draw 1 (0.25x SoftEdge FBOs) +
// Draw 2 (All Top & Bottom Liquid Glass controls: Shadow + Interior + Press + Rim)
// in ONE SINGLE atomic `eglSwapBuffers` frame -> MATHEMATICALLY 0.000ms relative lag!
// ============================================================================
void LiquidGlassEngine::Impl::RenderUnifiedFrameOnWorker(const std::string& slotId) {
    UnifiedLayoutMailbox snap;
    {
        std::lock_guard<std::mutex> lock(unifiedMu);
        auto it = unifiedMailboxes.find(slotId);
        if (it == unifiedMailboxes.end() || !it->second.valid) {
            if (it != unifiedMailboxes.end()) it->second.queued = false;
            return;
        }
        snap = it->second;
        it->second.queued = false;
    }

    if (!useGl || snap.layerId.empty()) {
        return;
    }
    auto surfIt = outputSurfaces.find(snap.layerId);
    if (surfIt == outputSurfaces.end() || !surfIt->second.active || surfIt->second.surface == EGL_NO_SURFACE) {
        return;
    }
    GlassOutputSurface& outSurf = surfIt->second;

    using Clock = std::chrono::steady_clock;
    const auto t0 = Clock::now();

    if (!MakeCurrent(eglPbuffer)) {
        return;
    }

    BackdropSlot& slot = slots[slotId];
    OHNativeWindowBuffer* acquiredBuf = nullptr;
    EGLImageKHR acquiredImg = EGL_NO_IMAGE_KHR;
    float extMatrix[16] = {
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1
    };
    bool hasLiveExtFrame = false;

    // Step 1: Acquire ArkWeb's LIVE GPU buffer directly (zero snapshot, zero CPU copy!)
    if (snap.drawSourceBackdrop && snap.sourceSurfaceId != 0 &&
        progExternalBlit && progExternalWindowBlit &&
        fnEglCreateImageKHR && fnEglDestroyImageKHR && fnGlEGLImageTargetTexture2DOES) {
        if (slot.cachedSrcSurfaceId != snap.sourceSurfaceId || slot.cachedSrcWindow == nullptr) {
            slot.DestroySrcWindow();
            OHNativeWindow* win = nullptr;
            if (OH_NativeWindow_CreateNativeWindowFromSurfaceId(snap.sourceSurfaceId, &win) == 0 && win != nullptr) {
                slot.cachedSrcWindow = win;
                slot.cachedSrcSurfaceId = snap.sourceSurfaceId;
            }
        }
        if (slot.cachedSrcWindow != nullptr) {
            int fenceFd = -1;
            const int32_t rcBuf = OH_NativeWindow_GetLastFlushedBufferV2(
                slot.cachedSrcWindow, &acquiredBuf, &fenceFd, extMatrix);
            if (fenceFd >= 0) {
                struct pollfd pfd;
                pfd.fd = fenceFd;
                pfd.events = POLLIN;
                pfd.revents = 0;
                poll(&pfd, 1, 16);
                close(fenceFd);
            }
            if (rcBuf == 0 && acquiredBuf != nullptr) {
                const EGLint imgAttrs[] = { EGL_IMAGE_PRESERVED_KHR, EGL_TRUE, EGL_NONE };
                acquiredImg = fnEglCreateImageKHR(
                    eglDisplay, EGL_NO_CONTEXT, EGL_NATIVE_BUFFER_OHOS,
                    reinterpret_cast<EGLClientBuffer>(acquiredBuf), imgAttrs);
                if (acquiredImg != EGL_NO_IMAGE_KHR) {
                    if (slot.extTex == 0) {
                        glGenTextures(1, &slot.extTex);
                    }
                    glActiveTexture(GL_TEXTURE0);
                    glBindTexture(GL_TEXTURE_EXTERNAL_OES, slot.extTex);
                    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
                    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
                    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
                    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
                    while (glGetError() != GL_NO_ERROR) {}
                    fnGlEGLImageTargetTexture2DOES(GL_TEXTURE_EXTERNAL_OES, static_cast<GLeglImageOES>(acquiredImg));
                    if (glGetError() == GL_NO_ERROR) {
                        int32_t bufW = 0, bufH = 0;
                        BufferHandle* bh = OH_NativeWindow_GetBufferHandleFromNative(acquiredBuf);
                        if (bh != nullptr) {
                            bufW = bh->width;
                            bufH = bh->height;
                        }
                        const float safeFullW = snap.bgFullWidth >= 2.0f ? snap.bgFullWidth : static_cast<float>(std::max(2, bufW));
                        const float safeFullH = snap.bgFullHeight >= 2.0f ? snap.bgFullHeight : static_cast<float>(std::max(2, bufH));
                        const uint32_t halfW = std::max(2u, static_cast<uint32_t>(std::lround(safeFullW * 0.5f)));
                        const uint32_t halfH = std::max(2u, static_cast<uint32_t>(std::lround(safeFullH * 0.5f)));

                        if (slot.sharpFbo.Ensure(halfW, halfH, true)) {
                            // Blit external GPU buffer -> 1/2-res sharpFbo (WITHOUT glClientWaitSync stall!)
                            glDisable(GL_BLEND);
                            glDisable(GL_SCISSOR_TEST);
                            glBindFramebuffer(GL_FRAMEBUFFER, slot.sharpFbo.fbo);
                            glViewport(0, 0, static_cast<GLsizei>(halfW), static_cast<GLsizei>(halfH));
                            glUseProgram(progExternalBlit);
                            glUniform1i(locExtSrc, 0);
                            glUniform2f(locExtInvDst, 1.0f / static_cast<float>(halfW), 1.0f / static_cast<float>(halfH));
                            glUniformMatrix4fv(locExtMatrix, 1, GL_FALSE, extMatrix);
                            DrawFullscreen();

                            slot.sharpW = halfW;
                            slot.sharpH = halfH;
                            slot.bgFullW = safeFullW;
                            slot.bgFullH = safeFullH;
                            slot.sharpScaleX = ClampF(static_cast<float>(halfW) / safeFullW, 0.125f, 1.0f);
                            slot.sharpScaleY = ClampF(static_cast<float>(halfH) / safeFullH, 0.125f, 1.0f);
                            slot.qW = std::max(1u, (halfW + 1u) / 2u);
                            slot.qH = std::max(1u, (halfH + 1u) / 2u);
                            slot.eW = std::max(1u, (slot.qW + 1u) / 2u);
                            slot.eH = std::max(1u, (slot.qH + 1u) / 2u);
                            slot.generation += 1;
                            slot.coreBlurBands.clear();
                            slot.activeSharpTex = slot.sharpFbo.tex;

                            if (slot.quarter.Ensure(slot.qW, slot.qH, true) &&
                                slot.eighth.Ensure(slot.eW, slot.eH, true)) {
                                RunGlDownsample(slot.activeSharpTex, slot.sharpW, slot.sharpH, slot.quarter);
                                RunGlDownsample(slot.quarter.tex, slot.qW, slot.qH, slot.eighth);
                                if (snap.defaultSigmaDp > 0.1f) {
                                    EnsureGlWide(slot, snap.defaultSigmaDp, snap.density);
                                }
                                hasLiveExtFrame = true;
                            }
                        }
                    }
                    glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
                }
            }
        }
    }

    auto cleanupExt = [&]() {
        if (acquiredImg != EGL_NO_IMAGE_KHR && fnEglDestroyImageKHR) {
            fnEglDestroyImageKHR(eglDisplay, acquiredImg);
            acquiredImg = EGL_NO_IMAGE_KHR;
        }
        if (acquiredBuf != nullptr) {
            OH_NativeWindow_NativeObjectUnreference(acquiredBuf);
            acquiredBuf = nullptr;
        }
    };

    if (slot.generation == 0 || slot.activeSharpTex == 0) {
        cleanupExt();
        return;
    }
    const auto t1 = Clock::now();

    // Step 2: Pre-render up to 2 SoftEdges into tiny 0.25x GPU FBOs (16x less fragment shading!)
    struct PreparedSoftEdge {
        GLuint tex = 0;
        float x = 0.0f, y = 0.0f, w = 0.0f, h = 0.0f;
    };
    PreparedSoftEdge preparedEdges[2];
    int preparedEdgeCount = 0;
    for (size_t i = 0; i < snap.softEdges.size() && preparedEdgeCount < 2; ++i) {
        const auto& se = snap.softEdges[i];
        if (se.visibilityAlpha <= 0.005f || se.stripFullWidth < 2.0f || se.stripFullHeight < 2.0f) continue;
        const float bgFullW = std::max(2.0f, se.bgFullWidth);
        const float bgFullH = std::max(2.0f, se.bgFullHeight);
        const float toSharpY = static_cast<float>(slot.sharpH) / bgFullH;
        const int sy0 = static_cast<int>(std::floor(se.stripOriginY * toSharpY)) - 16;
        const int sy1 = static_cast<int>(std::ceil((se.stripOriginY + se.stripFullHeight) * toSharpY)) + 16;
        GlTextureFbo* coreFbo = EnsureGlCoreBlurForBand(slot, 2.5f, se.density, sy0, sy1);
        GlTextureFbo* haloFbo = EnsureGlWide(slot, 30.0f, se.density);
        if (!coreFbo || !haloFbo) continue;

        const uint32_t qw = std::max(4u, static_cast<uint32_t>(std::lround(se.stripFullWidth * 0.25f)));
        const uint32_t qh = std::max(4u, static_cast<uint32_t>(std::lround(se.stripFullHeight * 0.25f)));
        GlTextureFbo& targetSeFbo = slot.softEdgeQuarterFbo[preparedEdgeCount];
        if (!targetSeFbo.Ensure(qw, qh, true)) continue;

        glDisable(GL_BLEND);
        glDisable(GL_SCISSOR_TEST);
        glBindFramebuffer(GL_FRAMEBUFFER, targetSeFbo.fbo);
        glViewport(0, 0, static_cast<GLsizei>(qw), static_cast<GLsizei>(qh));
        glUseProgram(progSoftEdge);

        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, coreFbo->tex);
        glUniform1i(locSeCore, 0);
        glActiveTexture(GL_TEXTURE1);
        glBindTexture(GL_TEXTURE_2D, haloFbo->tex);
        glUniform1i(locSeHalo, 1);

        glUniform2f(locSeOutSize, static_cast<float>(qw), static_cast<float>(qh));
        glUniform2f(locSeOrigin, se.stripOriginX, se.stripOriginY);
        glUniform2f(locSeFullSize, se.stripFullWidth, se.stripFullHeight);
        glUniform1f(locSeSafe, se.safeInsetPx);
        glUniform2f(locSeFlags, se.isDark, se.fromBottom);
        glUniform4f(locSeScrim, se.scrimR, se.scrimG, se.scrimB, se.visibilityAlpha);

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
        glUniform2f(locSeHaloHi,
                    std::max(haloLoX, (validMaxX - 0.5f) / static_cast<float>(slot.eW)),
                    std::max(haloLoY, (validMaxY - 0.5f) / static_cast<float>(slot.eH)));
        glUniform1f(locSeSwapOutRB, 0.0f);
        DrawFullscreen();

        preparedEdges[preparedEdgeCount] = PreparedSoftEdge{
            targetSeFbo.tex, se.localOriginX, se.localOriginY, se.stripFullWidth, se.stripFullHeight
        };
        ++preparedEdgeCount;
    }

    // Step 3: Ensure wide/detail blur FBOs for all glass controls
    struct ResolvedGlassTex {
        GLuint sharpTex = 0;
        GLuint wideTex = 0;
        bool useSoftDetail = false;
    };
    std::vector<ResolvedGlassTex> resolved(snap.glasses.size());
    for (size_t i = 0; i < snap.glasses.size(); ++i) {
        const auto& g = snap.glasses[i].glass;
        GlTextureFbo* wideFbo = EnsureGlWide(slot, g.wideSigmaDp, g.density);
        if (!wideFbo) continue;
        const bool useSoft = g.detailSigmaDp > 0.35f;
        GlTextureFbo* detailFbo = useSoft ? EnsureGlWide(slot, g.detailSigmaDp, g.density) : nullptr;
        if (useSoft && !detailFbo) continue;
        resolved[i].sharpTex = useSoft ? detailFbo->tex : slot.activeSharpTex;
        resolved[i].wideTex = wideFbo->tex;
        resolved[i].useSoftDetail = useSoft;
    }
    const auto t2 = Clock::now();

    // Step 4: ONE SINGLE atomic composition pass onto the unified XComponent(TEXTURE) EGLWindowSurface!
    if (!MakeCurrent(outSurf.surface)) {
        cleanupExt();
        return;
    }
    EGLint surfW = 0, surfH = 0;
    eglQuerySurface(eglDisplay, outSurf.surface, EGL_WIDTH, &surfW);
    eglQuerySurface(eglDisplay, outSurf.surface, EGL_HEIGHT, &surfH);
    if (surfW < 2 || surfH < 2) {
        surfW = outSurf.widthPx;
        surfH = outSurf.heightPx;
    } else {
        outSurf.widthPx = static_cast<int>(surfW);
        outSurf.heightPx = static_cast<int>(surfH);
    }
    if (surfW < 2 || surfH < 2) {
        MakeCurrent(eglPbuffer);
        cleanupExt();
        return;
    }

    const float fSurfW = static_cast<float>(surfW);
    const float fSurfH = static_cast<float>(surfH);

    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glDisable(GL_SCISSOR_TEST);
    glViewport(0, 0, surfW, surfH);

    if (hasLiveExtFrame) {
        // DRAW 0: Full-resolution ArkWeb buffer drawn opaque 1:1 -> 0.000ms relative lag with Glass!
        glDisable(GL_BLEND);
        glUseProgram(progExternalWindowBlit);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_EXTERNAL_OES, slot.extTex);
        glUniform1i(locExtWinSrc, 0);
        glUniform2f(locExtWinSurfSize, fSurfW, fSurfH);
        glUniformMatrix4fv(locExtWinMatrix, 1, GL_FALSE, extMatrix);
        DrawFullscreen();
        glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
    } else {
        // Transparent overlay mode (e.g. NewSession native ArkUI page)
        glClearColor(0.0f, 0.0f, 0.0f, 0.0f);
        glClear(GL_COLOR_BUFFER_BIT);
    }

    glEnable(GL_BLEND);
    glBlendFunc(GL_ONE, GL_ONE_MINUS_SRC_ALPHA);

    // DRAW 1: Ultra-fast 1-fetch bilinear blit of 0.25x Top & Bottom SoftEdge FBOs
    if (preparedEdgeCount > 0) {
        glUseProgram(progLinearQuadBlit);
        glUniform2f(locLqSurfSize, fSurfW, fSurfH);
        glUniform1i(locLqSrc, 0);
        for (int i = 0; i < preparedEdgeCount; ++i) {
            const auto& pe = preparedEdges[i];
            glActiveTexture(GL_TEXTURE0);
            glBindTexture(GL_TEXTURE_2D, pe.tex);
            glUniform4f(locLqQuadBounds, pe.x, pe.y, pe.x + pe.w, pe.y + pe.h);
            glUniform4f(locLqRect, pe.x, pe.y, pe.w, pe.h);
            DrawQuad();
        }
    }

    // DRAW 2: Unified Liquid Glass controls (Shadow + Interior.agsl + PressGlow + Rim.agsl)
    if (!snap.glasses.empty()) {
        glUseProgram(progSurfaceGlass);
        glUniform2f(locSgSurfSize, fSurfW, fSurfH);
        glUniform1i(locSgSharp, 0);
        glUniform1i(locSgWide, 1);

        for (size_t i = 0; i < snap.glasses.size(); ++i) {
            if (resolved[i].wideTex == 0 || resolved[i].sharpTex == 0) continue;
            const auto& item = snap.glasses[i];
            if (item.rectW < 2.0f || item.rectH < 2.0f) continue;

            const auto& g = item.glass;
            const float density = std::max(1.0f, g.density);
            const float bgFullW = std::max(2.0f, g.bgFullWidth);
            const float bgFullH = std::max(2.0f, g.bgFullHeight);
            const float invBgW = 1.0f / bgFullW;
            const float invBgH = 1.0f / bgFullH;

            const float minHalfPx = std::min(item.rectW, item.rectH) * 0.5f;
            const float bandPx = std::min(std::max(0.0f, g.lensBandDp * density), minHalfPx * 0.92f);
            const float reachPx = std::max(0.0f, g.lensReachDp * density);

            const float pad = item.drawShadow > 0.5f ? (22.0f * density) : 2.0f;
            const float qx0 = std::max(0.0f, item.rectX - pad);
            const float qy0 = std::max(0.0f, item.rectY - pad);
            const float qx1 = std::min(fSurfW, item.rectX + item.rectW + pad);
            const float qy1 = std::min(fSurfH, item.rectY + item.rectH + pad + (item.drawShadow > 0.5f ? 6.0f * density : 0.0f));
            if (qx1 <= qx0 || qy1 <= qy0) continue;

            glActiveTexture(GL_TEXTURE0);
            glBindTexture(GL_TEXTURE_2D, resolved[i].sharpTex);
            glActiveTexture(GL_TEXTURE1);
            glBindTexture(GL_TEXTURE_2D, resolved[i].wideTex);

            glUniform4f(locSgQuadBounds, qx0, qy0, qx1, qy1);
            glUniform4f(locSgRect, item.rectX, item.rectY, item.rectW, item.rectH);
            glUniform2f(locSgOrigin, g.ctrlOriginX, g.ctrlOriginY);
            glUniform4f(locSgRadii, g.rTL, g.rTR, g.rBR, g.rBL);
            glUniform2f(locSgLens, bandPx, reachPx);
            glUniform4f(locSgMode, g.isDark, ClampF(g.frost, 0.0f, 1.0f), density, item.includeLightInnerBevel);
            glUniform4f(locSgTone, g.toneC0, g.toneC1, g.toneC2, g.toneSat);
            glUniform4f(locSgPress, item.pressProgress, item.touchLocalX, item.touchLocalY, item.pressScale);
            glUniform1f(locSgDrawShadow, item.drawShadow);

            const float wideScaleX = (static_cast<float>(slot.sharpW) * invBgW * 0.25f) / static_cast<float>(slot.eW);
            const float wideScaleY = (static_cast<float>(slot.sharpH) * invBgH * 0.25f) / static_cast<float>(slot.eH);
            const float wideLoX = 0.5f / static_cast<float>(slot.eW);
            const float wideLoY = 0.5f / static_cast<float>(slot.eH);
            const float validMaxX = std::min(static_cast<float>(slot.eW), static_cast<float>(slot.sharpW) * 0.25f);
            const float validMaxY = std::min(static_cast<float>(slot.eH), static_cast<float>(slot.sharpH) * 0.25f);
            const float wideHiX = std::max(wideLoX, (validMaxX - 0.5f) / static_cast<float>(slot.eW));
            const float wideHiY = std::max(wideLoY, (validMaxY - 0.5f) / static_cast<float>(slot.eH));

            if (resolved[i].useSoftDetail) {
                glUniform2f(locSgSharpScale, wideScaleX, wideScaleY);
                glUniform2f(locSgSharpLo, wideLoX, wideLoY);
                glUniform2f(locSgSharpHi, wideHiX, wideHiY);
            } else {
                const float sharpLoX = 0.5f / static_cast<float>(slot.sharpW);
                const float sharpLoY = 0.5f / static_cast<float>(slot.sharpH);
                glUniform2f(locSgSharpScale, invBgW, invBgH);
                glUniform2f(locSgSharpLo, sharpLoX, sharpLoY);
                glUniform2f(locSgSharpHi, 1.0f - sharpLoX, 1.0f - sharpLoY);
            }
            glUniform2f(locSgWideScale, wideScaleX, wideScaleY);
            glUniform2f(locSgWideLo, wideLoX, wideLoY);
            glUniform2f(locSgWideHi, wideHiX, wideHiY);

            DrawQuad();
        }
    }

    glDisable(GL_BLEND);

    const auto t3 = Clock::now();
    eglSwapBuffers(eglDisplay, outSurf.surface);
    const auto t4 = Clock::now();

    MakeCurrent(eglPbuffer);
    cleanupExt();

    const float pyrMs = std::chrono::duration<float, std::milli>(t1 - t0).count();
    const float seMs = std::chrono::duration<float, std::milli>(t2 - t1).count();
    const float drawMs = std::chrono::duration<float, std::milli>(t3 - t2).count();
    const float swapMs = std::chrono::duration<float, std::milli>(t4 - t3).count();
    const float totMs = std::chrono::duration<float, std::milli>(t4 - t0).count();

    unifiedLogCounter += 1;
    if (unifiedLogCounter <= 8 || unifiedLogCounter % 25 == 0) {
        char pbuf[196];
        std::snprintf(pbuf, sizeof(pbuf),
                      "src=%s pyr=%.2fms se(0.25x)=%.2fms draw=%.2fms swap=%.2fms tot=%.2fms",
                      hasLiveExtFrame ? "ext_sameframe" : "trans_vram",
                      pyrMs, seMs, drawMs, swapMs, totMs);
        {
            std::lock_guard<std::mutex> lock(infoMu);
            lastPerfStats = pbuf;
        }
        OH_LOG_Print(LOG_APP, LOG_INFO, kLogDomain, kLogTag,
                     "Unified 0-lag [%{public}s] %{public}s",
                     slotId.c_str(), pbuf);
    }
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

    if (useGl) {
        if (!MakeCurrent(eglPbuffer)) return false;
        GlTextureFbo* wideFbo = EnsureGlWide(slot, params.wideSigmaDp, density);
        if (!wideFbo) return false;
        const bool useSoftDetail = params.detailSigmaDp > 0.35f;
        GlTextureFbo* detailFbo = useSoftDetail ? EnsureGlWide(slot, params.detailSigmaDp, density) : nullptr;
        if (useSoftDetail && !detailFbo) return false;
        if (!outputFbo.Ensure(out.width, out.height, false)) return false;

        glDisable(GL_BLEND);
        glDisable(GL_SCISSOR_TEST);
        glBindFramebuffer(GL_FRAMEBUFFER, outputFbo.fbo);
        glViewport(0, 0, static_cast<GLsizei>(out.width), static_cast<GLsizei>(out.height));
        glUseProgram(progInterior);

        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, useSoftDetail ? detailFbo->tex : slot.activeSharpTex);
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

    if (slot.cpuSharp.w < 2 || slot.cpuSharp.h < 2) return false;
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

    if (useGl) {
        if (!MakeCurrent(eglPbuffer)) return false;
        const float toSharpY = static_cast<float>(slot.sharpH) / bgFullH;
        const int sy0 = static_cast<int>(std::floor(params.stripOriginY * toSharpY)) - 32;
        const int sy1 = static_cast<int>(std::ceil((params.stripOriginY + params.stripFullHeight) * toSharpY)) + 32;
        GlTextureFbo* coreFbo = EnsureGlCoreBlurForBand(slot, kCoreSigmaDp, density, sy0, sy1);
        GlTextureFbo* haloFbo = EnsureGlWide(slot, kHaloSigmaDp, density);
        if (!coreFbo || !haloFbo) return false;
        if (!outputFbo.Ensure(out.width, out.height, false)) return false;

        glDisable(GL_BLEND);
        glDisable(GL_SCISSOR_TEST);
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

    if (slot.cpuSharp.w < 2 || slot.cpuSharp.h < 2) return false;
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
