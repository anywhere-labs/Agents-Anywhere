package dev.agentsanywhere.v3.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/** Shared JSON configuration for AA v3 HTTP, cache, AAP metadata, and `aa.native/3` bridge frames. */
val AAJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = false
    explicitNulls = false
}

/** Variant with `encodeDefaults = true` where wire schemas require explicit default booleans/numbers. */
val AAJsonWithDefaults: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
}

/** Variant preserving explicit `null` fields (e.g. cleared `color: null` sent to WebView `MobileEmbedProviders`). */
val AAJsonExplicitNulls: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = true
}

val JsonElement?.asObj: JsonObject? get() = this as? JsonObject
val JsonElement?.asArr: JsonArray? get() = this as? JsonArray
val JsonElement?.asPrim: JsonPrimitive? get() = this as? JsonPrimitive
val JsonElement?.str: String? get() = asPrim?.takeIf { it.isString }?.contentOrNull
val JsonElement?.bool: Boolean? get() = asPrim?.booleanOrNull
val JsonElement?.int: Int? get() = asPrim?.intOrNull
val JsonElement?.long: Long? get() = asPrim?.longOrNull
val JsonElement?.double: Double? get() = asPrim?.doubleOrNull

fun jsonObjOf(vararg pairs: Pair<String, JsonElement?>): JsonObject =
    JsonObject(pairs.mapNotNull { (k, v) -> if (v != null) k to v else null }.toMap())

fun JsonElement?.isJsonNull(): Boolean = this == null || this is JsonNull
