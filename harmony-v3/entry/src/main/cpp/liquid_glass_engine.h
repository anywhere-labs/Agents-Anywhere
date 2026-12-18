#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace aa_glass {

struct GlassRenderParams {
    float ctrlOriginX;
    float ctrlOriginY;
    float bgFullWidth;
    float bgFullHeight;
    float rTL;
    float rTR;
    float rBR;
    float rBL;
    float density;
    float isDark;
    float frost;
    float lensBandDp;
    float lensReachDp;
    float wideSigmaDp;
    float detailSigmaDp;
    float toneC0;
    float toneC1;
    float toneC2;
    float toneSat;
};

struct SoftEdgeRenderParams {
    float stripOriginX;
    float stripOriginY;
    float stripFullWidth;
    float stripFullHeight;
    float bgFullWidth;
    float bgFullHeight;
    float safeInsetPx;
    float density;
    float isDark;
    float fromBottom;
    float scrimR;
    float scrimG;
    float scrimB;
    float visibilityAlpha;
};

struct RawImageView {
    const uint8_t* data = nullptr;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t rowStride = 0;
    bool isBgra = false;
    bool isPremul = false;
};

struct RawImageMutView {
    uint8_t* data = nullptr;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t rowStride = 0;
    bool isBgra = false;
};

struct InteriorJob {
    RawImageMutView out;
    GlassRenderParams params;
    bool ok = false;
};

struct SoftEdgeJob {
    RawImageMutView out;
    SoftEdgeRenderParams params;
    bool ok = false;
};

struct FrameBatchRequest {
    std::string slotId;
    bool hasBackdrop = false;
    RawImageView sharpHalf;
    float defaultSigmaDp = 14.35f;
    float density = 3.0f;
    std::vector<InteriorJob> interiors;
    std::vector<SoftEdgeJob> softEdges;
};

struct FrameBatchTiming {
    float uploadPyramidMs = 0.0f;
    float interiorsMs = 0.0f;
    float softEdgesMs = 0.0f;
    float totalMs = 0.0f;
};

/**
 * Shared frame backdrop pyramid + per-control full-resolution Liquid Glass & IOSSoftEdge engine.
 * Runs all EGL / OpenGL ES 3.00 work exclusively on a dedicated persistent C++ GL worker thread
 * (with bit-identical C++ fallback if EGL is unavailable) so the ArkTS UI thread is NEVER blocked.
 */
class LiquidGlassEngine {
public:
    static LiquidGlassEngine& Instance();

    bool ExecuteBatchOnWorker(FrameBatchRequest& req, FrameBatchTiming* outTiming = nullptr);

    void ReleaseBackdrop(const std::string& slotId);
    std::string GetBackendInfo();
    std::string GetLastPerfStats();

private:
    LiquidGlassEngine();
    ~LiquidGlassEngine();
    LiquidGlassEngine(const LiquidGlassEngine&) = delete;
    LiquidGlassEngine& operator=(const LiquidGlassEngine&) = delete;

    struct Impl;
    Impl* impl_;
};

}  // namespace aa_glass
