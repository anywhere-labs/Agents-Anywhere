#include "liquid_glass_engine.h"

#include <hilog/log.h>
#include <multimedia/image_framework/image/pixelmap_native.h>
#include <napi/native_api.h>

#include <string>

namespace {

constexpr unsigned int kLogDomain = 0xAA03;
constexpr const char* kLogTag = "AALiquidGlassNapi";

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

napi_value MakeBool(napi_env env, bool b) {
    napi_value out = nullptr;
    napi_get_boolean(env, b, &out);
    return out;
}

// updateBackdrop(slotId: string, sharpPixelMap: image.PixelMap, defaultSigmaDp: number, density: number): boolean
napi_value NapiUpdateBackdrop(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 4) {
        return MakeBool(env, false);
    }

    std::string slotId;
    if (!GetStringArg(env, args[0], slotId) || slotId.empty()) {
        return MakeBool(env, false);
    }
    const float defaultSigmaDp = GetFloatArg(env, args[2], 14.35f);
    const float density = GetFloatArg(env, args[3], 3.0f);

    OH_PixelmapNative* pm = nullptr;
    if (OH_PixelmapNative_ConvertPixelmapNativeFromNapi(env, args[1], &pm) != IMAGE_SUCCESS || pm == nullptr) {
        OH_LOG_Print(LOG_APP, LOG_WARN, kLogDomain, kLogTag, "ConvertPixelmapNativeFromNapi failed (backdrop)");
        return MakeBool(env, false);
    }

    OH_Pixelmap_ImageInfo* imgInfo = nullptr;
    if (OH_PixelmapImageInfo_Create(&imgInfo) != IMAGE_SUCCESS || imgInfo == nullptr) {
        OH_PixelmapNative_Release(pm);
        return MakeBool(env, false);
    }
    uint32_t w = 0, h = 0, stride = 0;
    int32_t fmt = PIXEL_FORMAT_UNKNOWN;
    int32_t alphaType = PIXELMAP_ALPHA_TYPE_UNKNOWN;
    bool ok = false;

    if (OH_PixelmapNative_GetImageInfo(pm, imgInfo) == IMAGE_SUCCESS) {
        OH_PixelmapImageInfo_GetWidth(imgInfo, &w);
        OH_PixelmapImageInfo_GetHeight(imgInfo, &h);
        OH_PixelmapImageInfo_GetRowStride(imgInfo, &stride);
        OH_PixelmapImageInfo_GetPixelFormat(imgInfo, &fmt);
        OH_PixelmapImageInfo_GetAlphaType(imgInfo, &alphaType);

        if ((fmt == PIXEL_FORMAT_RGBA_8888 || fmt == PIXEL_FORMAT_BGRA_8888) && w >= 2 && h >= 2) {
            void* pixels = nullptr;
            if (OH_PixelmapNative_AccessPixels(pm, &pixels) == IMAGE_SUCCESS && pixels != nullptr) {
                aa_glass::RawImageView view;
                view.data = static_cast<const uint8_t*>(pixels);
                view.width = w;
                view.height = h;
                view.rowStride = stride > 0 ? stride : w * 4;
                view.isBgra = (fmt == PIXEL_FORMAT_BGRA_8888);
                view.isPremul = (alphaType == PIXELMAP_ALPHA_TYPE_PREMULTIPLIED);

                ok = aa_glass::LiquidGlassEngine::Instance().UpdateBackdrop(slotId, view, defaultSigmaDp, density);
                OH_PixelmapNative_UnaccessPixels(pm);
            } else {
                OH_LOG_Print(LOG_APP, LOG_WARN, kLogDomain, kLogTag, "AccessPixels failed (backdrop)");
            }
        } else {
            OH_LOG_Print(LOG_APP, LOG_WARN, kLogDomain, kLogTag,
                         "Unsupported backdrop pixelFormat=%{public}d size=%{public}ux%{public}u", fmt, w, h);
        }
    }

    OH_PixelmapImageInfo_Release(imgInfo);
    OH_PixelmapNative_Release(pm);
    return MakeBool(env, ok);
}

// renderInterior(
//   slotId: string,
//   outPixelMap: image.PixelMap,
//   params: Float32Array (18 floats matching GlassRenderParams order)
// ): boolean
napi_value NapiRenderInterior(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 3) {
        return MakeBool(env, false);
    }

    std::string slotId;
    if (!GetStringArg(env, args[0], slotId) || slotId.empty()) {
        return MakeBool(env, false);
    }

    napi_typedarray_type arrType = napi_float32_array;
    size_t arrLen = 0;
    void* arrData = nullptr;
    napi_value arrBuf = nullptr;
    size_t byteOffset = 0;
    if (napi_get_typedarray_info(env, args[2], &arrType, &arrLen, &arrData, &arrBuf, &byteOffset) != napi_ok ||
        arrType != napi_float32_array || arrLen < 19 || arrData == nullptr) {
        OH_LOG_Print(LOG_APP, LOG_WARN, kLogDomain, kLogTag, "renderInterior invalid Float32Array params");
        return MakeBool(env, false);
    }

    const float* p = static_cast<const float*>(arrData);
    aa_glass::GlassRenderParams gp;
    gp.ctrlOriginX = p[0];
    gp.ctrlOriginY = p[1];
    gp.bgFullWidth = p[2];
    gp.bgFullHeight = p[3];
    gp.rTL = p[4];
    gp.rTR = p[5];
    gp.rBR = p[6];
    gp.rBL = p[7];
    gp.density = p[8];
    gp.isDark = p[9];
    gp.frost = p[10];
    gp.lensBandDp = p[11];
    gp.lensReachDp = p[12];
    gp.wideSigmaDp = p[13];
    gp.detailSigmaDp = p[14];
    gp.toneC0 = p[15];
    gp.toneC1 = p[16];
    gp.toneC2 = p[17];
    gp.toneSat = p[18];

    OH_PixelmapNative* pm = nullptr;
    if (OH_PixelmapNative_ConvertPixelmapNativeFromNapi(env, args[1], &pm) != IMAGE_SUCCESS || pm == nullptr) {
        return MakeBool(env, false);
    }

    OH_Pixelmap_ImageInfo* imgInfo = nullptr;
    if (OH_PixelmapImageInfo_Create(&imgInfo) != IMAGE_SUCCESS || imgInfo == nullptr) {
        OH_PixelmapNative_Release(pm);
        return MakeBool(env, false);
    }

    uint32_t w = 0, h = 0, stride = 0;
    int32_t fmt = PIXEL_FORMAT_UNKNOWN;
    bool ok = false;

    if (OH_PixelmapNative_GetImageInfo(pm, imgInfo) == IMAGE_SUCCESS) {
        OH_PixelmapImageInfo_GetWidth(imgInfo, &w);
        OH_PixelmapImageInfo_GetHeight(imgInfo, &h);
        OH_PixelmapImageInfo_GetRowStride(imgInfo, &stride);
        OH_PixelmapImageInfo_GetPixelFormat(imgInfo, &fmt);

        if ((fmt == PIXEL_FORMAT_RGBA_8888 || fmt == PIXEL_FORMAT_BGRA_8888) && w >= 2 && h >= 2) {
            void* pixels = nullptr;
            if (OH_PixelmapNative_AccessPixels(pm, &pixels) == IMAGE_SUCCESS && pixels != nullptr) {
                aa_glass::RawImageMutView outView;
                outView.data = static_cast<uint8_t*>(pixels);
                outView.width = w;
                outView.height = h;
                outView.rowStride = stride > 0 ? stride : w * 4;
                outView.isBgra = (fmt == PIXEL_FORMAT_BGRA_8888);

                ok = aa_glass::LiquidGlassEngine::Instance().RenderInterior(slotId, outView, gp);
                OH_PixelmapNative_UnaccessPixels(pm);
            }
        }
    }

    OH_PixelmapImageInfo_Release(imgInfo);
    OH_PixelmapNative_Release(pm);
    return MakeBool(env, ok);
}

// renderSoftEdge(slotId: string, outPixelMap: image.PixelMap, params: Float32Array (14 floats)): boolean
napi_value NapiRenderSoftEdge(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 3) {
        return MakeBool(env, false);
    }

    std::string slotId;
    if (!GetStringArg(env, args[0], slotId) || slotId.empty()) {
        return MakeBool(env, false);
    }

    napi_typedarray_type arrType = napi_float32_array;
    size_t arrLen = 0;
    void* arrData = nullptr;
    napi_value arrBuf = nullptr;
    size_t byteOffset = 0;
    if (napi_get_typedarray_info(env, args[2], &arrType, &arrLen, &arrData, &arrBuf, &byteOffset) != napi_ok ||
        arrType != napi_float32_array || arrLen < 14 || arrData == nullptr) {
        return MakeBool(env, false);
    }

    const float* p = static_cast<const float*>(arrData);
    aa_glass::SoftEdgeRenderParams sp;
    sp.stripOriginX = p[0];
    sp.stripOriginY = p[1];
    sp.stripFullWidth = p[2];
    sp.stripFullHeight = p[3];
    sp.bgFullWidth = p[4];
    sp.bgFullHeight = p[5];
    sp.safeInsetPx = p[6];
    sp.density = p[7];
    sp.isDark = p[8];
    sp.fromBottom = p[9];
    sp.scrimR = p[10];
    sp.scrimG = p[11];
    sp.scrimB = p[12];
    sp.visibilityAlpha = p[13];

    OH_PixelmapNative* pm = nullptr;
    if (OH_PixelmapNative_ConvertPixelmapNativeFromNapi(env, args[1], &pm) != IMAGE_SUCCESS || pm == nullptr) {
        return MakeBool(env, false);
    }

    OH_Pixelmap_ImageInfo* imgInfo = nullptr;
    if (OH_PixelmapImageInfo_Create(&imgInfo) != IMAGE_SUCCESS || imgInfo == nullptr) {
        OH_PixelmapNative_Release(pm);
        return MakeBool(env, false);
    }

    uint32_t w = 0, h = 0, stride = 0;
    int32_t fmt = PIXEL_FORMAT_UNKNOWN;
    bool ok = false;

    if (OH_PixelmapNative_GetImageInfo(pm, imgInfo) == IMAGE_SUCCESS) {
        OH_PixelmapImageInfo_GetWidth(imgInfo, &w);
        OH_PixelmapImageInfo_GetHeight(imgInfo, &h);
        OH_PixelmapImageInfo_GetRowStride(imgInfo, &stride);
        OH_PixelmapImageInfo_GetPixelFormat(imgInfo, &fmt);

        if ((fmt == PIXEL_FORMAT_RGBA_8888 || fmt == PIXEL_FORMAT_BGRA_8888) && w >= 2 && h >= 2) {
            void* pixels = nullptr;
            if (OH_PixelmapNative_AccessPixels(pm, &pixels) == IMAGE_SUCCESS && pixels != nullptr) {
                aa_glass::RawImageMutView outView;
                outView.data = static_cast<uint8_t*>(pixels);
                outView.width = w;
                outView.height = h;
                outView.rowStride = stride > 0 ? stride : w * 4;
                outView.isBgra = (fmt == PIXEL_FORMAT_BGRA_8888);

                ok = aa_glass::LiquidGlassEngine::Instance().RenderSoftEdge(slotId, outView, sp);
                OH_PixelmapNative_UnaccessPixels(pm);
            }
        }
    }

    OH_PixelmapImageInfo_Release(imgInfo);
    OH_PixelmapNative_Release(pm);
    return MakeBool(env, ok);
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

napi_value InitModule(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"updateBackdrop", nullptr, NapiUpdateBackdrop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"renderInterior", nullptr, NapiRenderInterior, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"renderSoftEdge", nullptr, NapiRenderSoftEdge, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"releaseBackdrop", nullptr, NapiReleaseBackdrop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getBackendInfo", nullptr, NapiGetBackendInfo, nullptr, nullptr, nullptr, napi_default, nullptr},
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
