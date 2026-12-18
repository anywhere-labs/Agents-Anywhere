#include "liquid_glass_engine.h"

#include <hilog/log.h>
#include <multimedia/image_framework/image/pixelmap_native.h>
#include <napi/native_api.h>

#include <atomic>
#include <cstring>
#include <string>
#include <vector>

namespace {

constexpr unsigned int kLogDomain = 0xAA03;
constexpr const char* kLogTag = "AALiquidGlassNapi";
std::atomic<bool> gLoggedDmaProbe{false};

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

float GetFloatArg(napi_env env, napi_value val, float fallback = 0.0f) {
    double d = 0.0;
    if (napi_get_value_double(env, val, &d) != napi_ok) {
        return fallback;
    }
    return static_cast<float>(d);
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
    float defaultSigmaDp = 14.35f;
    float density = 3.0f;

    std::vector<OH_PixelmapNative*> interiorPms;
    std::vector<float> interiorParams;
    std::vector<OH_PixelmapNative*> softEdgePms;
    std::vector<float> softEdgeParams;

    bool resultOk = false;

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
    req.defaultSigmaDp = st->defaultSigmaDp;
    req.density = st->density;

    LockedPm sharpLock;
    if (st->sharpPm != nullptr) {
        // One-time diagnostic: check whether componentSnapshot PixelMap carries a DMA NativeBuffer
        if (!gLoggedDmaProbe.exchange(true)) {
            OH_NativeBuffer* nb = nullptr;
            const Image_ErrorCode nbErr = OH_PixelmapNative_GetNativeBuffer(st->sharpPm, &nb);
            OH_LOG_Print(LOG_APP, LOG_INFO, kLogDomain, kLogTag,
                         "Snapshot DMA NativeBuffer probe: err=%{public}d hasBuf=%{public}d",
                         static_cast<int>(nbErr), nb != nullptr ? 1 : 0);
        }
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

    const size_t nInt = std::min(st->interiorPms.size(), st->interiorParams.size() / 19);
    std::vector<LockedPm> intLocks(nInt);
    req.interiors.reserve(nInt);
    for (size_t i = 0; i < nInt; ++i) {
        if (!intLocks[i].Lock(st->interiorPms[i])) continue;
        const float* p = &st->interiorParams[i * 19];
        aa_glass::InteriorJob job;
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

    const size_t nEdge = std::min(st->softEdgePms.size(), st->softEdgeParams.size() / 14);
    std::vector<LockedPm> edgeLocks(nEdge);
    req.softEdges.reserve(nEdge);
    for (size_t i = 0; i < nEdge; ++i) {
        if (!edgeLocks[i].Lock(st->softEdgePms[i])) continue;
        const float* p = &st->softEdgeParams[i * 14];
        aa_glass::SoftEdgeJob job;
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

    st->resultOk = aa_glass::LiquidGlassEngine::Instance().ExecuteBatchOnWorker(req, nullptr);

    for (auto& lk : edgeLocks) lk.Unlock();
    for (auto& lk : intLocks) lk.Unlock();
    sharpLock.Unlock();
    st->ReleaseAllHandles();
}

void CompleteBatchWork(napi_env env, napi_status status, void* rawData) {
    auto* st = static_cast<BatchAsyncState*>(rawData);
    if (!st) return;
    st->ReleaseAllHandles();
    napi_value res = nullptr;
    napi_get_boolean(env, status == napi_ok && st->resultOk, &res);
    napi_resolve_deferred(env, st->deferred, res);
    napi_delete_async_work(env, st->work);
    delete st;
}

// renderFrameAsync(
//   slotId: string,
//   sharpPixelMap: image.PixelMap | null,
//   defaultSigmaDp: number,
//   density: number,
//   interiorTargets: Array<image.PixelMap>,
//   interiorParams: Float32Array,
//   softEdgeTargets: Array<image.PixelMap>,
//   softEdgeParams: Float32Array
// ): Promise<boolean>
napi_value NapiRenderFrameAsync(napi_env env, napi_callback_info info) {
    size_t argc = 8;
    napi_value args[8] = {nullptr};
    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);

    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 8) {
        napi_value f = nullptr;
        napi_get_boolean(env, false, &f);
        napi_resolve_deferred(env, deferred, f);
        return promise;
    }

    auto* st = new BatchAsyncState();
    st->deferred = deferred;
    if (!GetStringArg(env, args[0], st->slotId) || st->slotId.empty()) {
        delete st;
        napi_value f = nullptr;
        napi_get_boolean(env, false, &f);
        napi_resolve_deferred(env, deferred, f);
        return promise;
    }

    napi_valuetype sharpType = napi_undefined;
    if (napi_typeof(env, args[1], &sharpType) == napi_ok && sharpType == napi_object) {
        OH_PixelmapNative* pm = nullptr;
        if (OH_PixelmapNative_ConvertPixelmapNativeFromNapi(env, args[1], &pm) == IMAGE_SUCCESS && pm != nullptr) {
            st->sharpPm = pm;
        }
    }

    st->defaultSigmaDp = GetFloatArg(env, args[2], 14.35f);
    st->density = GetFloatArg(env, args[3], 3.0f);

    ExtractPixelMapArray(env, args[4], st->interiorPms);
    ExtractFloat32Array(env, args[5], st->interiorParams);
    ExtractPixelMapArray(env, args[6], st->softEdgePms);
    ExtractFloat32Array(env, args[7], st->softEdgeParams);

    napi_value resourceName = nullptr;
    napi_create_string_utf8(env, "AALiquidGlassFrameBatch", NAPI_AUTO_LENGTH, &resourceName);
    if (napi_create_async_work(env, nullptr, resourceName, ExecuteBatchWork, CompleteBatchWork, st, &st->work) != napi_ok ||
        napi_queue_async_work(env, st->work) != napi_ok) {
        if (st->work) napi_delete_async_work(env, st->work);
        st->ReleaseAllHandles();
        delete st;
        napi_value f = nullptr;
        napi_get_boolean(env, false, &f);
        napi_resolve_deferred(env, deferred, f);
        return promise;
    }

    return promise;
}

napi_value NapiReleaseBackdrop(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 1) {
        std::string slotId;
        if (GetStringArg(env, args[0], slotId) && !slotId.empty()) {
            aa_glass::LiquidGlassEngine::Instance().ReleaseBackdrop(slotId);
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
        {"renderFrameAsync", nullptr, NapiRenderFrameAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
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
