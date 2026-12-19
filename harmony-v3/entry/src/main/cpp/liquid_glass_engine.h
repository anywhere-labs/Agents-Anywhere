#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace aa_glass {

struct GlassRenderParams {
    float ctrlOriginX = 0.0f;
    float ctrlOriginY = 0.0f;
    float bgFullWidth = 0.0f;
    float bgFullHeight = 0.0f;
    float rTL = 0.0f;
    float rTR = 0.0f;
    float rBR = 0.0f;
    float rBL = 0.0f;
    float density = 3.0f;
    float isDark = 0.0f;
    float frost = 0.5f;
    float lensBandDp = 12.0f;
    float lensReachDp = 24.0f;
    float wideSigmaDp = 14.35f;
    float detailSigmaDp = 0.0f;
    float toneC0 = 0.125f;
    float toneC1 = 0.995f;
    float toneC2 = -0.396f;
    float toneSat = 1.35f;
};

struct SurfaceGlassItem {
    // Top-down rect inside the target XComponent surface (physical px)
    float rectX = 0.0f;
    float rectY = 0.0f;
    float rectW = 0.0f;
    float rectH = 0.0f;
    // Backdrop sampling & optical params
    GlassRenderParams glass;
    // Press interaction & unified Rim.agsl flags
    float pressProgress = 0.0f;
    float touchLocalX = -1.0f;
    float touchLocalY = -1.0f;
    float pressScale = 1.0f;
    float includeLightInnerBevel = 1.0f;
    float drawShadow = 1.0f;
};

struct SoftEdgeRenderParams {
    float stripOriginX = 0.0f;
    float stripOriginY = 0.0f;
    float stripFullWidth = 0.0f;
    float stripFullHeight = 0.0f;
    float bgFullWidth = 0.0f;
    float bgFullHeight = 0.0f;
    float safeInsetPx = 0.0f;
    float density = 3.0f;
    float isDark = 0.0f;
    float fromBottom = 0.0f;
    float scrimR = 0.0f;
    float scrimG = 0.0f;
    float scrimB = 0.0f;
    float visibilityAlpha = 1.0f;
    // Top-down origin inside the target XComponent surface (only used for SurfaceLayerJob)
    float localOriginX = 0.0f;
    float localOriginY = 0.0f;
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
    uint32_t originalIndex = 0;
    RawImageMutView out;
    GlassRenderParams params;
    bool ok = false;
};

struct SoftEdgeJob {
    uint32_t originalIndex = 0;
    RawImageMutView out;
    SoftEdgeRenderParams params;
    bool ok = false;
};

struct SurfaceLayerJob {
    uint32_t originalIndex = 0;
    std::string layerId;
    bool hasSoftEdge = false;
    SoftEdgeRenderParams softEdge;
    std::vector<SurfaceGlassItem> glasses;
    bool ok = false;
    float swapMs = 0.0f;
};

struct FrameBatchRequest {
    std::string slotId;
    bool hasBackdrop = false;
    RawImageView sharpHalf;
    float bgFullWidth = 0.0f;
    float bgFullHeight = 0.0f;
    float defaultSigmaDp = 14.35f;
    float density = 3.0f;
    bool computeOpticalShift = false;
    float predictedShiftFullPx = 0.0f;
    uint64_t sourceSurfaceId = 0;
    std::vector<InteriorJob> interiors;
    std::vector<SoftEdgeJob> softEdges;
    std::vector<SurfaceLayerJob> surfaceLayers;
};

struct FrameBatchTiming {
    float nccMs = 0.0f;
    float uploadPyramidMs = 0.0f;
    float interiorsMs = 0.0f;
    float softEdgesMs = 0.0f;
    float surfacesMs = 0.0f;
    float swapMs = 0.0f;
    float totalMs = 0.0f;
};

struct FrameBatchResult {
    bool ok = false;
    bool bgOk = false;
    uint64_t frameGen = 0;
    uint32_t interiorOkMask = 0;
    uint32_t softEdgeOkMask = 0;
    uint32_t surfaceOkMask = 0;
    bool opticalAligned = false;
    float opticalShiftFullPx = 0.0f;
    float opticalConfidence = 0.0f;
    FrameBatchTiming timing;
};

/**
 * Shared frame backdrop pyramid + zero-readback XComponent(TEXTURE) GPU compositor +
 * PixelMap fallback Liquid Glass & IOSSoftEdge engine.
 * Runs all EGL / OpenGL ES 3.00 work exclusively on a dedicated persistent C++ GL worker thread
 * so the ArkTS UI thread is NEVER blocked.
 */
class LiquidGlassEngine {
public:
    static LiquidGlassEngine& Instance();

    void WarmupAsync();
    FrameBatchResult ExecuteBatchOnWorker(FrameBatchRequest& req);

    // Async EGLWindowSurface lifecycle for XComponent(XComponentType.TEXTURE) layers
    void AttachSurfaceAsync(const std::string& layerId, uint64_t surfaceId, uint64_t generation);
    void ResizeSurfaceAsync(const std::string& layerId, uint64_t surfaceId, int widthPx, int heightPx, uint64_t generation);
    void DetachSurfaceAsync(const std::string& layerId, uint64_t surfaceId, uint64_t generation);

    // Direct zero-copy unified same-frame compositor (ArkWeb Draw 0 + 0.25x SoftEdge + All Glass in ONE swap!)
    void SetUnifiedLayout(
        const std::string& slotId,
        const std::string& layerId,
        uint64_t sourceSurfaceId,
        bool drawSourceBackdrop,
        float bgFullWidth,
        float bgFullHeight,
        float defaultSigmaDp,
        float density,
        std::vector<SoftEdgeRenderParams> softEdges,
        std::vector<SurfaceGlassItem> glasses);
    void ClearUnifiedLayout(const std::string& slotId);
    void TriggerUnifiedFrame(const std::string& slotId);

    // Runtime capability probe for ArkWeb GetLastFlushedBufferV2 -> EGLImageKHR
    std::string ProbeSurfaceBuffer(uint64_t surfaceId);

    void ReleaseBackdropAsync(const std::string& slotId);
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
