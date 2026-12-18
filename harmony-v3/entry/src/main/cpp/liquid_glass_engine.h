#pragma once

#include <cstdint>
#include <string>

namespace aa_glass {

struct GlassRenderParams {
    // Control top-left origin inside the full-resolution backdrop coordinate space (exact fractional px).
    float ctrlOriginX;
    float ctrlOriginY;
    // Full-resolution dimensions of the backdrop component in physical pixels.
    float bgFullWidth;
    float bgFullHeight;
    // Per-corner radii in physical pixels (TL, TR, BR, BL).
    float rTL;
    float rTR;
    float rBR;
    float rBL;
    // Display density (vp2px(1)).
    float density;
    // 1.0 for dark theme, 0.0 for light theme.
    float isDark;
    // Frost intensity t in [0, 1] (default 0.5).
    float frost;
    // Refraction band width and peak inward displacement in logical vp units.
    float lensBandDp;
    float lensReachDp;
    // Wide Gaussian blur sigma in logical vp units (e.g. 14.35 dark / 14.60 light small, 15.55 big).
    float wideSigmaDp;
    // Optional soft detail sigma in logical vp units: 0.0 for small controls (raw 1/2 sharp),
    // ~6.2 vp for large panels (`GlassLab.kt:35,97`).
    float detailSigmaDp;
    // Exact quadratic tone curve coefficients: result = clamp(c0 + (c1 + c2 * y) * sat, 0, 1).
    float toneC0;
    float toneC1;
    float toneC2;
    float toneSat;
};

struct SoftEdgeRenderParams {
    // Strip origin & full physical dimensions in backdrop coordinate space.
    float stripOriginX;
    float stripOriginY;
    float stripFullWidth;
    float stripFullHeight;
    float bgFullWidth;
    float bgFullHeight;
    // Safe-area flat plateau height in physical pixels (status bar for top, nav/ime for bottom).
    float safeInsetPx;
    float density;
    float isDark;
    float fromBottom;
    // Surface scrim tint RGB in [0, 1] (e.g. #000000 / #FFFFFF / sidebar grey).
    float scrimR;
    float scrimG;
    float scrimB;
    // Overall fade alpha in [0, 1] (used by SidebarEdgePolicy 0 -> 1 over first 12vp scroll).
    float visibilityAlpha;
};

struct RawImageView {
    const uint8_t* data;
    uint32_t width;
    uint32_t height;
    uint32_t rowStride;
    bool isBgra;
    bool isPremul;
};

struct RawImageMutView {
    uint8_t* data;
    uint32_t width;
    uint32_t height;
    uint32_t rowStride;
    bool isBgra;
};

/**
 * Shared frame backdrop pyramid + per-control full-resolution Liquid Glass engine.
 * Implements `liquid-glass.md` + `Interior.agsl` via OpenGL ES 3.00 GPU shaders
 * (EGL pbuffer/surfaceless context) with an automatic bit-identical C++ fallback.
 */
class LiquidGlassEngine {
public:
    static LiquidGlassEngine& Instance();

    bool UpdateBackdrop(
        const std::string& slotId,
        const RawImageView& sharpHalf,
        float defaultSigmaDp,
        float density);

    bool RenderInterior(
        const std::string& slotId,
        const RawImageMutView& out,
        const GlassRenderParams& params);

    bool RenderSoftEdge(
        const std::string& slotId,
        const RawImageMutView& out,
        const SoftEdgeRenderParams& params);

    void ReleaseBackdrop(const std::string& slotId);
    std::string GetBackendInfo();

private:
    LiquidGlassEngine();
    ~LiquidGlassEngine();
    LiquidGlassEngine(const LiquidGlassEngine&) = delete;
    LiquidGlassEngine& operator=(const LiquidGlassEngine&) = delete;

    struct Impl;
    Impl* impl_;
};

}  // namespace aa_glass
