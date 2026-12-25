#include "liquid_glass_engine.h"

#include <hilog/log.h>
#include <multimedia/image_framework/image/pixelmap_native.h>
#include <napi/native_api.h>

#include <atomic>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

constexpr unsigned int kLogDomain = 0xAA03;
constexpr const char* kLogTag = "AALiquidGlassNapi";
constexpr size_t kInteriorStride = 19;
constexpr size_t kSoftEdgeStride = 14;
constexpr size_t kSurfaceSoftEdgeStride = 16;
constexpr size_t kSurfaceGlassStride = 29;

bool GetStringArg(napi_env env, napi_value val, std::string& out) {
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) {
        return false;
    }
    out.resize(len);
    size_t copied = 0;
    if (len > 0 && napi_get_value_string_utf8(env, val, &out[0], len + 1, &copied) != napi_ok) {
        return false;
    }
    return true;
}

uint64_t ParseUint64String(const std::string& s) {
    if (s.empty()) return 0;
    char* endPtr = nullptr;
    unsigned long long val = std::strtoull(s.c_str(), &endPtr, 10);
    if (endPtr == s.c_str()) return 0;
    return static_cast<uint64_t>(val);
}

float GetFloatArg(napi_env env, napi_value val, float fallback = 0.0f) {
    double d = 0.0;
    if (napi_get_value_double(env, val, &d) != napi_ok) {
        return fallback;
    }
    return static_cast<float>(d);
}

int32_t GetInt32Arg(napi_env env, napi_value val, int32_t fallback = 0) {
    int32_t v = 0;
    if (napi_get_value_int32(env, val, &v) != napi_ok) {
        return fallback;
    }
    return v;
}

bool GetBoolArg(napi_env env, napi_value val, bool fallback = false) {
    bool b = false;
    if (napi_get_value_bool(env, val, &b) != napi_ok) {
        return fallback;
    }
    return b;
}

bool ExtractPixelMapArray(napi_env env, napi_value arrVal, std::vector<OH_PixelmapNative*>& out) {
    bool isArr = false;
    if (napi_is_array(env, arrVal, &isArr) != napi_ok || !isArr) {
        return true;
    }
    uint32_t len = 0;
    if (napi_get_array_length(env, arrVal, &len) != napi_ok) {
        return false;
    }
    out.reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (napi_get_element(env, arrVal, i, &elem) != napi_ok || elem == nullptr) {
            out.push_back(nullptr);
            continue;
        }
        OH_PixelmapNative* pm = nullptr;
        if (OH_PixelmapNative_ConvertPixelmapNativeFromNapi(env, elem, &pm) == IMAGE_SUCCESS && pm != nullptr) {
            out.push_back(pm);
        } else {
            out.push_back(nullptr);
        }
    }
    return true;
}

bool ExtractStringArray(napi_env env, napi_value arrVal, std::vector<std::string>& out) {
    bool isArr = false;
    if (napi_is_array(env, arrVal, &isArr) != napi_ok || !isArr) {
        return true;
    }
    uint32_t len = 0;
    if (napi_get_array_length(env, arrVal, &len) != napi_ok) {
        return false;
    }
    out.reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        std::string s;
        if (napi_get_element(env, arrVal, i, &elem) == napi_ok && elem != nullptr) {
            GetStringArg(env, elem, s);
        }
        out.push_back(std::move(s));
    }
    return true;
}

bool ExtractInt32Array(napi_env env, napi_value val, std::vector<int32_t>& out) {
    napi_typedarray_type arrType = napi_int32_array;
    size_t arrLen = 0;
    void* data = nullptr;
    napi_value buf = nullptr;
    size_t byteOffset = 0;
    if (napi_get_typedarray_info(env, val, &arrType, &arrLen, &data, &buf, &byteOffset) != napi_ok ||
        arrType != napi_int32_array) {
        return false;
    }
    out.resize(arrLen);
    if (arrLen > 0 && data != nullptr) {
        std::memcpy(out.data(), data, arrLen * sizeof(int32_t));
    }
    return true;
}

bool ExtractFloat32Array(napi_env env, napi_value val, std::vector<float>& out) {
    napi_typedarray_type arrType = napi_float32_array;
    size_t arrLen = 0;
    void* data = nullptr;
    napi_value buf = nullptr;
    size_t byteOffset = 0;
    if (napi_get_typedarray_info(env, val, &arrType, &arrLen, &data, &buf, &byteOffset) != napi_ok ||
        arrType != napi_float32_array) {
        return false;
    }
    out.resize(arrLen);
    if (arrLen > 0 && data != nullptr) {
        std::memcpy(out.data(), data, arrLen * sizeof(float));
    }
    return true;
}

struct LockedPm {
    OH_PixelmapNative* pm = nullptr;
    void* addr = nullptr;
    uint32_t w = 0;
    uint32_t h = 0;
    uint32_t stride = 0;
    bool isBgra = false;
    bool isPremul = false;
    bool locked = false;

    bool Lock(OH_PixelmapNative* handle) {
        pm = handle;
        if (!pm) return false;
        OH_Pixelmap_ImageInfo* info = nullptr;
        if (OH_PixelmapImageInfo_Create(&info) != IMAGE_SUCCESS || !info) return false;
        bool ok = false;
        if (OH_PixelmapNative_GetImageInfo(pm, info) == IMAGE_SUCCESS) {
            int32_t fmt = PIXEL_FORMAT_UNKNOWN;
            int32_t alphaType = PIXELMAP_ALPHA_TYPE_UNKNOWN;
            OH_PixelmapImageInfo_GetWidth(info, &w);
            OH_PixelmapImageInfo_GetHeight(info, &h);
            OH_PixelmapImageInfo_GetRowStride(info, &stride);
            OH_PixelmapImageInfo_GetPixelFormat(info, &fmt);
            OH_PixelmapImageInfo_GetAlphaType(info, &alphaType);
            if ((fmt == PIXEL_FORMAT_RGBA_8888 || fmt == PIXEL_FORMAT_BGRA_8888) && w >= 2 && h >= 2) {
                if (OH_PixelmapNative_AccessPixels(pm, &addr) == IMAGE_SUCCESS && addr != nullptr) {
                    stride = stride > 0 ? stride : w * 4;
                    isBgra = (fmt == PIXEL_FORMAT_BGRA_8888);
                    isPremul = (alphaType == PIXELMAP_ALPHA_TYPE_PREMULTIPLIED);
                    locked = true;
                    ok = true;
                }
            }
        }
        OH_PixelmapImageInfo_Release(info);
        return ok;
    }

    void Unlock() {
        if (locked && pm) {
            OH_PixelmapNative_UnaccessPixels(pm);
            locked = false;
            addr = nullptr;
        }
    }
};

struct BatchAsyncState {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;

    std::string slotId;
    OH_PixelmapNative* sharpPm = nullptr;
    float bgFullWidth = 0.0f;
    float bgFullHeight = 0.0f;
    float defaultSigmaDp = 14.35f;
    float density = 3.0f;
    bool computeOpticalShift = false;
    float predictedShiftFullPx = 0.0f;
    uint64_t sourceSurfaceId = 0;

    std::vector<OH_PixelmapNative*> interiorPms;
    std::vector<float> interiorParams;
    std::vector<OH_PixelmapNative*> softEdgePms;
    std::vector<float> softEdgeParams;

    // Optional direct zero-readback XComponent(TEXTURE) surface layers
    std::vector<std::string> surfaceLayerIds;
    std::vector<int32_t> surfaceLayerCounts;  // [hasSoftEdge(0/1), glassCount] per layer
    std::vector<float> surfaceSoftEdgeParams; // kSurfaceSoftEdgeStride floats per layer with hasSoftEdge==1
    std::vector<float> surfaceGlassParams;    // kSurfaceGlassStride floats per glass item

    aa_glass::FrameBatchResult result;

    void ReleaseAllHandles() {
        if (sharpPm) {
            OH_PixelmapNative_Release(sharpPm);
            sharpPm = nullptr;
        }
        for (OH_PixelmapNative* pm : interiorPms) {
            if (pm) OH_PixelmapNative_Release(pm);
        }
        interiorPms.clear();
        for (OH_PixelmapNative* pm : softEdgePms) {
            if (pm) OH_PixelmapNative_Release(pm);
        }
        softEdgePms.clear();
    }
};

void ExecuteBatchWork(napi_env /*env*/, void* rawData) {
    auto* st = static_cast<BatchAsyncState*>(rawData);
    if (!st) return;

    aa_glass::FrameBatchRequest req;
    req.slotId = st->slotId;
    req.bgFullWidth = st->bgFullWidth;
    req.bgFullHeight = st->bgFullHeight;
    req.defaultSigmaDp = st->defaultSigmaDp;
    req.density = st->density;
    req.computeOpticalShift = st->computeOpticalShift;
    req.predictedShiftFullPx = st->predictedShiftFullPx;
    req.sourceSurfaceId = st->sourceSurfaceId;

    LockedPm sharpLock;
    if (st->sharpPm != nullptr) {
        if (sharpLock.Lock(st->sharpPm)) {
            req.hasBackdrop = true;
            req.sharpHalf.data = static_cast<const uint8_t*>(sharpLock.addr);
            req.sharpHalf.width = sharpLock.w;
            req.sharpHalf.height = sharpLock.h;
            req.sharpHalf.rowStride = sharpLock.stride;
            req.sharpHalf.isBgra = sharpLock.isBgra;
            req.sharpHalf.isPremul = sharpLock.isPremul;
        }
    }

    const size_t nInt = std::min(st->interiorPms.size(), st->interiorParams.size() / kInteriorStride);
    std::vector<LockedPm> intLocks(nInt);
    req.interiors.reserve(nInt);
    for (size_t i = 0; i < nInt; ++i) {
        if (!intLocks[i].Lock(st->interiorPms[i])) continue;
        const float* p = &st->interiorParams[i * kInteriorStride];
        aa_glass::InteriorJob job;
        job.originalIndex = static_cast<uint32_t>(i);
        job.out.data = static_cast<uint8_t*>(intLocks[i].addr);
        job.out.width = intLocks[i].w;
        job.out.height = intLocks[i].h;
        job.out.rowStride = intLocks[i].stride;
        job.out.isBgra = intLocks[i].isBgra;
        job.params.ctrlOriginX = p[0];
        job.params.ctrlOriginY = p[1];
        job.params.bgFullWidth = p[2];
        job.params.bgFullHeight = p[3];
        job.params.rTL = p[4];
        job.params.rTR = p[5];
        job.params.rBR = p[6];
        job.params.rBL = p[7];
        job.params.density = p[8];
        job.params.isDark = p[9];
        job.params.frost = p[10];
        job.params.lensBandDp = p[11];
        job.params.lensReachDp = p[12];
        job.params.wideSigmaDp = p[13];
        job.params.detailSigmaDp = p[14];
        job.params.toneC0 = p[15];
        job.params.toneC1 = p[16];
        job.params.toneC2 = p[17];
        job.params.toneSat = p[18];
        req.interiors.push_back(job);
    }

    const size_t nEdge = std::min(st->softEdgePms.size(), st->softEdgeParams.size() / kSoftEdgeStride);
    std::vector<LockedPm> edgeLocks(nEdge);
    req.softEdges.reserve(nEdge);
    for (size_t i = 0; i < nEdge; ++i) {
        if (!edgeLocks[i].Lock(st->softEdgePms[i])) continue;
        const float* p = &st->softEdgeParams[i * kSoftEdgeStride];
        aa_glass::SoftEdgeJob job;
        job.originalIndex = static_cast<uint32_t>(i);
        job.out.data = static_cast<uint8_t*>(edgeLocks[i].addr);
        job.out.width = edgeLocks[i].w;
        job.out.height = edgeLocks[i].h;
        job.out.rowStride = edgeLocks[i].stride;
        job.out.isBgra = edgeLocks[i].isBgra;
        job.params.stripOriginX = p[0];
        job.params.stripOriginY = p[1];
        job.params.stripFullWidth = p[2];
        job.params.stripFullHeight = p[3];
        job.params.bgFullWidth = p[4];
        job.params.bgFullHeight = p[5];
        job.params.safeInsetPx = p[6];
        job.params.density = p[7];
        job.params.isDark = p[8];
        job.params.fromBottom = p[9];
        job.params.scrimR = p[10];
        job.params.scrimG = p[11];
        job.params.scrimB = p[12];
        job.params.visibilityAlpha = p[13];
        req.softEdges.push_back(job);
    }

    // Unpack direct XComponent(TEXTURE) surface layers
    const size_t nLayers = std::min(st->surfaceLayerIds.size(), st->surfaceLayerCounts.size() / 2);
    size_t seCursor = 0;
    size_t glassCursor = 0;
    req.surfaceLayers.reserve(nLayers);
    for (size_t i = 0; i < nLayers; ++i) {
        aa_glass::SurfaceLayerJob layer;
        layer.originalIndex = static_cast<uint32_t>(i);
        layer.layerId = st->surfaceLayerIds[i];
        const int32_t hasSe = st->surfaceLayerCounts[i * 2 + 0];
        const int32_t glassCount = std::max(0, st->surfaceLayerCounts[i * 2 + 1]);

        if (hasSe > 0 && seCursor + kSurfaceSoftEdgeStride <= st->surfaceSoftEdgeParams.size()) {
            const float* p = &st->surfaceSoftEdgeParams[seCursor];
            seCursor += kSurfaceSoftEdgeStride;
            layer.hasSoftEdge = true;
            layer.softEdge.stripOriginX = p[0];
            layer.softEdge.stripOriginY = p[1];
            layer.softEdge.stripFullWidth = p[2];
            layer.softEdge.stripFullHeight = p[3];
            layer.softEdge.bgFullWidth = p[4];
            layer.softEdge.bgFullHeight = p[5];
            layer.softEdge.safeInsetPx = p[6];
            layer.softEdge.density = p[7];
            layer.softEdge.isDark = p[8];
            layer.softEdge.fromBottom = p[9];
            layer.softEdge.scrimR = p[10];
            layer.softEdge.scrimG = p[11];
            layer.softEdge.scrimB = p[12];
            layer.softEdge.visibilityAlpha = p[13];
            layer.softEdge.localOriginX = p[14];
            layer.softEdge.localOriginY = p[15];
        }

        layer.glasses.reserve(static_cast<size_t>(glassCount));
        for (int32_t g = 0; g < glassCount; ++g) {
            if (glassCursor + kSurfaceGlassStride > st->surfaceGlassParams.size()) break;
            const float* p = &st->surfaceGlassParams[glassCursor];
            glassCursor += kSurfaceGlassStride;
            aa_glass::SurfaceGlassItem item;
            item.rectX = p[0];
            item.rectY = p[1];
            item.rectW = p[2];
            item.rectH = p[3];
            item.glass.ctrlOriginX = p[4];
            item.glass.ctrlOriginY = p[5];
            item.glass.bgFullWidth = p[6];
            item.glass.bgFullHeight = p[7];
            item.glass.rTL = p[8];
            item.glass.rTR = p[9];
            item.glass.rBR = p[10];
            item.glass.rBL = p[11];
            item.glass.density = p[12];
            item.glass.isDark = p[13];
            item.glass.frost = p[14];
            item.glass.lensBandDp = p[15];
            item.glass.lensReachDp = p[16];
            item.glass.wideSigmaDp = p[17];
            item.glass.detailSigmaDp = p[18];
            item.glass.toneC0 = p[19];
            item.glass.toneC1 = p[20];
            item.glass.toneC2 = p[21];
            item.glass.toneSat = p[22];
            item.pressProgress = p[23];
            item.touchLocalX = p[24];
            item.touchLocalY = p[25];
            item.pressScale = p[26];
            item.includeLightInnerBevel = p[27];
            item.drawShadow = p[28];
            layer.glasses.push_back(item);
        }
        req.surfaceLayers.push_back(std::move(layer));
    }

    st->result = aa_glass::LiquidGlassEngine::Instance().ExecuteBatchOnWorker(req);

    for (auto& lk : edgeLocks) lk.Unlock();
    for (auto& lk : intLocks) lk.Unlock();
    sharpLock.Unlock();
    st->ReleaseAllHandles();
}

void SetNamedBool(napi_env env, napi_value obj, const char* name, bool v) {
    napi_value val = nullptr;
    napi_get_boolean(env, v, &val);
    napi_set_named_property(env, obj, name, val);
}

void SetNamedDouble(napi_env env, napi_value obj, const char* name, double v) {
    napi_value val = nullptr;
    napi_create_double(env, v, &val);
    napi_set_named_property(env, obj, name, val);
}

void SetNamedUint32(napi_env env, napi_value obj, const char* name, uint32_t v) {
    napi_value val = nullptr;
    napi_create_uint32(env, v, &val);
    napi_set_named_property(env, obj, name, val);
}

napi_value CreateFailedResultObj(napi_env env) {
    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    SetNamedBool(env, obj, "ok", false);
    SetNamedBool(env, obj, "bgOk", false);
    SetNamedDouble(env, obj, "frameGen", 0);
    SetNamedUint32(env, obj, "interiorOkMask", 0);
    SetNamedUint32(env, obj, "softEdgeOkMask", 0);
    SetNamedUint32(env, obj, "surfaceOkMask", 0);
    SetNamedBool(env, obj, "opticalAligned", false);
    SetNamedDouble(env, obj, "opticalShiftPx", 0);
    SetNamedDouble(env, obj, "opticalConfidence", 0);
    SetNamedDouble(env, obj, "workerMs", 0);
    SetNamedDouble(env, obj, "swapMs", 0);
    return obj;
}

void CompleteBatchWork(napi_env env, napi_status status, void* rawData) {
    auto* st = static_cast<BatchAsyncState*>(rawData);
    if (!st) return;
    st->ReleaseAllHandles();

    napi_value obj = nullptr;
    if (status != napi_ok) {
        obj = CreateFailedResultObj(env);
    } else {
        napi_create_object(env, &obj);
        SetNamedBool(env, obj, "ok", st->result.ok);
        SetNamedBool(env, obj, "bgOk", st->result.bgOk);
        SetNamedDouble(env, obj, "frameGen", static_cast<double>(st->result.frameGen));
        SetNamedUint32(env, obj, "interiorOkMask", st->result.interiorOkMask);
        SetNamedUint32(env, obj, "softEdgeOkMask", st->result.softEdgeOkMask);
        SetNamedUint32(env, obj, "surfaceOkMask", st->result.surfaceOkMask);
        SetNamedBool(env, obj, "opticalAligned", st->result.opticalAligned);
        SetNamedDouble(env, obj, "opticalShiftPx", static_cast<double>(st->result.opticalShiftFullPx));
        SetNamedDouble(env, obj, "opticalConfidence", static_cast<double>(st->result.opticalConfidence));
        SetNamedDouble(env, obj, "workerMs", static_cast<double>(st->result.timing.totalMs));
        SetNamedDouble(env, obj, "swapMs", static_cast<double>(st->result.timing.swapMs));
    }

    napi_resolve_deferred(env, st->deferred, obj);
    napi_delete_async_work(env, st->work);
    delete st;
}

// renderFrameAsync(
//   0: slotId: string,
//   1: sharpPixelMap: image.PixelMap | null,
//   2: bgFullWidth: number,
//   3: bgFullHeight: number,
//   4: defaultSigmaDp: number,
//   5: density: number,
//   6: computeOpticalShift: boolean,
//   7: predictedShiftFullPx: number,
//   8: interiorTargets: Array<image.PixelMap>,
//   9: interiorParams: Float32Array,
//  10: softEdgeTargets: Array<image.PixelMap>,
//  11: softEdgeParams: Float32Array,
//  12: surfaceLayerIds: Array<string>,
//  13: surfaceLayerCounts: Int32Array,
//  14: surfaceSoftEdgeParams: Float32Array,
//  15: surfaceGlassParams: Float32Array,
//  16: sourceSurfaceId: string (optional: non-empty uses zero-copy ArkWeb LastFlushedBufferV2 -> EGLImageKHR!)
// ): Promise<FrameBatchResult>
napi_value NapiRenderFrameAsync(napi_env env, napi_callback_info info) {
    size_t argc = 17;
    napi_value args[17] = {nullptr};
    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);

    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 16) {
        napi_resolve_deferred(env, deferred, CreateFailedResultObj(env));
        return promise;
    }

    auto* st = new BatchAsyncState();
    st->deferred = deferred;
    if (!GetStringArg(env, args[0], st->slotId) || st->slotId.empty()) {
        delete st;
        napi_resolve_deferred(env, deferred, CreateFailedResultObj(env));
        return promise;
    }

    napi_valuetype sharpType = napi_undefined;
    if (napi_typeof(env, args[1], &sharpType) == napi_ok && sharpType == napi_object) {
        OH_PixelmapNative* pm = nullptr;
        if (OH_PixelmapNative_ConvertPixelmapNativeFromNapi(env, args[1], &pm) == IMAGE_SUCCESS && pm != nullptr) {
            st->sharpPm = pm;
        }
    }

    st->bgFullWidth = GetFloatArg(env, args[2], 0.0f);
    st->bgFullHeight = GetFloatArg(env, args[3], 0.0f);
    st->defaultSigmaDp = GetFloatArg(env, args[4], 14.35f);
    st->density = GetFloatArg(env, args[5], 3.0f);
    st->computeOpticalShift = GetBoolArg(env, args[6], false);
    st->predictedShiftFullPx = GetFloatArg(env, args[7], 0.0f);

    ExtractPixelMapArray(env, args[8], st->interiorPms);
    ExtractFloat32Array(env, args[9], st->interiorParams);
    ExtractPixelMapArray(env, args[10], st->softEdgePms);
    ExtractFloat32Array(env, args[11], st->softEdgeParams);

    ExtractStringArray(env, args[12], st->surfaceLayerIds);
    ExtractInt32Array(env, args[13], st->surfaceLayerCounts);
    ExtractFloat32Array(env, args[14], st->surfaceSoftEdgeParams);
    ExtractFloat32Array(env, args[15], st->surfaceGlassParams);
    if (argc >= 17 && args[16] != nullptr) {
        std::string srcSidStr;
        if (GetStringArg(env, args[16], srcSidStr) && !srcSidStr.empty()) {
            st->sourceSurfaceId = ParseUint64String(srcSidStr);
        }
    }

    napi_value resourceName = nullptr;
    napi_create_string_utf8(env, "AALiquidGlassFrameBatch", NAPI_AUTO_LENGTH, &resourceName);
    if (napi_create_async_work(env, nullptr, resourceName, ExecuteBatchWork, CompleteBatchWork, st, &st->work) != napi_ok ||
        napi_queue_async_work(env, st->work) != napi_ok) {
        if (st->work) napi_delete_async_work(env, st->work);
        st->ReleaseAllHandles();
        delete st;
        napi_resolve_deferred(env, deferred, CreateFailedResultObj(env));
        return promise;
    }

    return promise;
}

napi_value NapiAttachSurface(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 3) {
        std::string layerId;
        std::string surfIdStr;
        if (GetStringArg(env, args[0], layerId) && GetStringArg(env, args[1], surfIdStr)) {
            const uint64_t surfId = ParseUint64String(surfIdStr);
            const uint64_t gen = static_cast<uint64_t>(std::max(0, GetInt32Arg(env, args[2], 0)));
            aa_glass::LiquidGlassEngine::Instance().AttachSurfaceAsync(layerId, surfId, gen);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value NapiResizeSurface(napi_env env, napi_callback_info info) {
    size_t argc = 5;
    napi_value args[5] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 5) {
        std::string layerId;
        std::string surfIdStr;
        if (GetStringArg(env, args[0], layerId) && GetStringArg(env, args[1], surfIdStr)) {
            const uint64_t surfId = ParseUint64String(surfIdStr);
            const int32_t w = GetInt32Arg(env, args[2], 0);
            const int32_t h = GetInt32Arg(env, args[3], 0);
            const uint64_t gen = static_cast<uint64_t>(std::max(0, GetInt32Arg(env, args[4], 0)));
            aa_glass::LiquidGlassEngine::Instance().ResizeSurfaceAsync(layerId, surfId, w, h, gen);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value NapiDetachSurface(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 3) {
        std::string layerId;
        std::string surfIdStr;
        if (GetStringArg(env, args[0], layerId) && GetStringArg(env, args[1], surfIdStr)) {
            const uint64_t surfId = ParseUint64String(surfIdStr);
            const uint64_t gen = static_cast<uint64_t>(std::max(0, GetInt32Arg(env, args[2], 0)));
            aa_glass::LiquidGlassEngine::Instance().DetachSurfaceAsync(layerId, surfId, gen);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

// setUnifiedLayout(
//   0: slotId: string,
//   1: layerId: string,
//   2: sourceSurfaceId: string,
//   3: drawSourceBackdrop: boolean,
//   4: bgFullWidth: number,
//   5: bgFullHeight: number,
//   6: defaultSigmaDp: number,
//   7: density: number,
//   8: softEdgeParams: Float32Array (kSurfaceSoftEdgeStride = 16 floats each),
//   9: glassParams: Float32Array (kSurfaceGlassStride = 29 floats each)
// ): void
napi_value NapiSetUnifiedLayout(napi_env env, napi_callback_info info) {
    size_t argc = 10;
    napi_value args[10] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 10) {
        std::string slotId, layerId, srcSurfStr;
        if (GetStringArg(env, args[0], slotId) && GetStringArg(env, args[1], layerId) &&
            !slotId.empty() && !layerId.empty()) {
            GetStringArg(env, args[2], srcSurfStr);
            const uint64_t srcSurfId = ParseUint64String(srcSurfStr);
            const bool drawSrc = GetBoolArg(env, args[3], false);
            const float bgW = GetFloatArg(env, args[4], 0.0f);
            const float bgH = GetFloatArg(env, args[5], 0.0f);
            const float defSigma = GetFloatArg(env, args[6], 14.35f);
            const float density = GetFloatArg(env, args[7], 3.0f);

            std::vector<float> seRaw, glRaw;
            ExtractFloat32Array(env, args[8], seRaw);
            ExtractFloat32Array(env, args[9], glRaw);

            std::vector<aa_glass::SoftEdgeRenderParams> softEdges;
            const size_t nSe = seRaw.size() / kSurfaceSoftEdgeStride;
            softEdges.reserve(nSe);
            for (size_t i = 0; i < nSe; ++i) {
                const float* p = &seRaw[i * kSurfaceSoftEdgeStride];
                aa_glass::SoftEdgeRenderParams se;
                se.stripOriginX = p[0];
                se.stripOriginY = p[1];
                se.stripFullWidth = p[2];
                se.stripFullHeight = p[3];
                se.bgFullWidth = p[4];
                se.bgFullHeight = p[5];
                se.safeInsetPx = p[6];
                se.density = p[7];
                se.isDark = p[8];
                se.fromBottom = p[9];
                se.scrimR = p[10];
                se.scrimG = p[11];
                se.scrimB = p[12];
                se.visibilityAlpha = p[13];
                se.localOriginX = p[14];
                se.localOriginY = p[15];
                softEdges.push_back(se);
            }

            std::vector<aa_glass::SurfaceGlassItem> glasses;
            const size_t nGl = glRaw.size() / kSurfaceGlassStride;
            glasses.reserve(nGl);
            for (size_t i = 0; i < nGl; ++i) {
                const float* p = &glRaw[i * kSurfaceGlassStride];
                aa_glass::SurfaceGlassItem item;
                item.rectX = p[0];
                item.rectY = p[1];
                item.rectW = p[2];
                item.rectH = p[3];
                item.glass.ctrlOriginX = p[4];
                item.glass.ctrlOriginY = p[5];
                item.glass.bgFullWidth = p[6];
                item.glass.bgFullHeight = p[7];
                item.glass.rTL = p[8];
                item.glass.rTR = p[9];
                item.glass.rBR = p[10];
                item.glass.rBL = p[11];
                item.glass.density = p[12];
                item.glass.isDark = p[13];
                item.glass.frost = p[14];
                item.glass.lensBandDp = p[15];
                item.glass.lensReachDp = p[16];
                item.glass.wideSigmaDp = p[17];
                item.glass.detailSigmaDp = p[18];
                item.glass.toneC0 = p[19];
                item.glass.toneC1 = p[20];
                item.glass.toneC2 = p[21];
                item.glass.toneSat = p[22];
                item.pressProgress = p[23];
                item.touchLocalX = p[24];
                item.touchLocalY = p[25];
                item.pressScale = p[26];
                item.includeLightInnerBevel = p[27];
                item.drawShadow = p[28];
                glasses.push_back(item);
            }

            aa_glass::LiquidGlassEngine::Instance().SetUnifiedLayout(
                slotId, layerId, srcSurfId, drawSrc, bgW, bgH, defSigma, density,
                std::move(softEdges), std::move(glasses));
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value NapiClearUnifiedLayout(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 1) {
        std::string slotId;
        if (GetStringArg(env, args[0], slotId) && !slotId.empty()) {
            aa_glass::LiquidGlassEngine::Instance().ClearUnifiedLayout(slotId);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

// Zero-allocation, zero-Promise direct GL thread wakeup for every VSync during ArkWeb scroll/fling!
napi_value NapiTriggerUnifiedFrame(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 1) {
        std::string slotId;
        if (GetStringArg(env, args[0], slotId) && !slotId.empty()) {
            aa_glass::LiquidGlassEngine::Instance().TriggerUnifiedFrame(slotId);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

struct ProbeAsyncState {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    uint64_t surfaceId = 0;
    std::string result;
};

void ExecuteProbeWork(napi_env /*env*/, void* rawData) {
    auto* st = static_cast<ProbeAsyncState*>(rawData);
    if (!st) return;
    st->result = aa_glass::LiquidGlassEngine::Instance().ProbeSurfaceBuffer(st->surfaceId);
}

void CompleteProbeWork(napi_env env, napi_status status, void* rawData) {
    auto* st = static_cast<ProbeAsyncState*>(rawData);
    if (!st) return;
    napi_value str = nullptr;
    const std::string text = (status == napi_ok) ? st->result : "probe_cancelled";
    napi_create_string_utf8(env, text.c_str(), text.size(), &str);
    napi_resolve_deferred(env, st->deferred, str);
    napi_delete_async_work(env, st->work);
    delete st;
}

napi_value NapiProbeSurfaceBufferAsync(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);

    std::string surfIdStr;
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 1 ||
        !GetStringArg(env, args[0], surfIdStr)) {
        napi_value errStr = nullptr;
        napi_create_string_utf8(env, "invalid_arg", NAPI_AUTO_LENGTH, &errStr);
        napi_resolve_deferred(env, deferred, errStr);
        return promise;
    }

    auto* st = new ProbeAsyncState();
    st->deferred = deferred;
    st->surfaceId = ParseUint64String(surfIdStr);

    napi_value resName = nullptr;
    napi_create_string_utf8(env, "AAProbeSurfaceBuffer", NAPI_AUTO_LENGTH, &resName);
    if (napi_create_async_work(env, nullptr, resName, ExecuteProbeWork, CompleteProbeWork, st, &st->work) != napi_ok ||
        napi_queue_async_work(env, st->work) != napi_ok) {
        if (st->work) napi_delete_async_work(env, st->work);
        delete st;
        napi_value errStr = nullptr;
        napi_create_string_utf8(env, "queue_failed", NAPI_AUTO_LENGTH, &errStr);
        napi_resolve_deferred(env, deferred, errStr);
        return promise;
    }
    return promise;
}

napi_value NapiWarmup(napi_env env, napi_callback_info /*info*/) {
    aa_glass::LiquidGlassEngine::Instance().WarmupAsync();
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value NapiReleaseBackdrop(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 1) {
        std::string slotId;
        if (GetStringArg(env, args[0], slotId) && !slotId.empty()) {
            aa_glass::LiquidGlassEngine::Instance().ReleaseBackdropAsync(slotId);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value NapiGetBackendInfo(napi_env env, napi_callback_info /*info*/) {
    const std::string text = aa_glass::LiquidGlassEngine::Instance().GetBackendInfo();
    napi_value out = nullptr;
    napi_create_string_utf8(env, text.c_str(), text.size(), &out);
    return out;
}

napi_value NapiGetLastPerfStats(napi_env env, napi_callback_info /*info*/) {
    const std::string text = aa_glass::LiquidGlassEngine::Instance().GetLastPerfStats();
    napi_value out = nullptr;
    napi_create_string_utf8(env, text.c_str(), text.size(), &out);
    return out;
}

napi_value InitModule(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"warmup", nullptr, NapiWarmup, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"renderFrameAsync", nullptr, NapiRenderFrameAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"attachSurface", nullptr, NapiAttachSurface, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"resizeSurface", nullptr, NapiResizeSurface, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"detachSurface", nullptr, NapiDetachSurface, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"setUnifiedLayout", nullptr, NapiSetUnifiedLayout, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"clearUnifiedLayout", nullptr, NapiClearUnifiedLayout, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"triggerUnifiedFrame", nullptr, NapiTriggerUnifiedFrame, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"probeSurfaceBufferAsync", nullptr, NapiProbeSurfaceBufferAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"releaseBackdrop", nullptr, NapiReleaseBackdrop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getBackendInfo", nullptr, NapiGetBackendInfo, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getLastPerfStats", nullptr, NapiGetLastPerfStats, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

napi_module gLiquidGlassModule = {
    1,
    0,
    nullptr,
    InitModule,
    "liquid_glass",
    nullptr,
    {0},
};

}  // namespace

extern "C" __attribute__((constructor)) void RegisterLiquidGlassModule(void) {
    napi_module_register(&gLiquidGlassModule);
}
