import java.io.File
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

val channelProperties = Properties().apply {
    val file = rootProject.file("channel.properties")
    if (file.isFile) {
        file.inputStream().use { load(it) }
    }
}

fun resolveBuildOption(gradleProp: String, envVar: String): String? =
    providers.gradleProperty(gradleProp).orNull?.trim()?.takeIf { it.isNotEmpty() }
        ?: providers.environmentVariable(envVar).orNull?.trim()?.takeIf { it.isNotEmpty() }
        ?: channelProperties.getProperty(gradleProp)?.trim()?.takeIf { it.isNotEmpty() }

fun quoteBuildConfig(value: String): String =
    "\"${value.replace("\\", "\\\\").replace("\"", "\\\"")}\""

val releaseKeystorePath = resolveBuildOption("aa.keystorePath", "ANDROID_KEYSTORE_PATH")
val releaseKeystorePassword = resolveBuildOption("aa.keystorePassword", "ANDROID_KEYSTORE_PASSWORD")
val releaseKeyAlias = resolveBuildOption("aa.keyAlias", "ANDROID_KEY_ALIAS")
val releaseKeyPassword = resolveBuildOption("aa.keyPassword", "ANDROID_KEY_PASSWORD")
val allowUnsignedRelease = resolveBuildOption("aa.allowUnsignedRelease", "AA_ALLOW_UNSIGNED_RELEASE")
    ?.lowercase() in setOf("true", "1", "yes")

val releaseSigningInputs = mapOf(
    "ANDROID_KEYSTORE_PATH (-Paa.keystorePath)" to releaseKeystorePath,
    "ANDROID_KEYSTORE_PASSWORD (-Paa.keystorePassword)" to releaseKeystorePassword,
    "ANDROID_KEY_ALIAS (-Paa.keyAlias)" to releaseKeyAlias,
    "ANDROID_KEY_PASSWORD (-Paa.keyPassword)" to releaseKeyPassword,
)
val hasAllReleaseSigning = releaseSigningInputs.values.all { it != null }
val hasAnyReleaseSigning = releaseSigningInputs.values.any { it != null }
val releaseKeystoreFile: File? = releaseKeystorePath?.let { raw ->
    val f = File(raw)
    if (f.isAbsolute) f else rootProject.file(raw)
}

val resolvedVersionName = resolveBuildOption("aa.versionName", "AA_ANDROID_VERSION_NAME") ?: "3.0.0-beta.11"
val resolvedVersionCode = resolveBuildOption("aa.versionCode", "AA_ANDROID_VERSION_CODE")?.let { raw ->
    val parsed = raw.toIntOrNull()
    if (parsed == null || parsed <= 0) {
        throw GradleException("Invalid aa.versionCode / AA_ANDROID_VERSION_CODE: '$raw' (must be a positive integer).")
    }
    parsed
} ?: 300002011

val resolvedChannel = resolveBuildOption("aa.channel", "AA_APP_CHANNEL") ?: "release"
val resolvedApplicationId = resolveBuildOption("aa.applicationId", "AA_ANDROID_APPLICATION_ID") ?: "dev.agentsanywhere.v3"
val resolvedAppName = resolveBuildOption("aa.appName", "AA_APP_NAME") ?: "Agents Anywhere"
val resolvedUrlScheme = resolveBuildOption("aa.urlScheme", "AA_URL_SCHEME") ?: "agents-anywhere"
val resolvedDefaultServerUrl = resolveBuildOption("aa.defaultServerUrl", "AA_DEFAULT_SERVER_URL")
    ?: "https://v3.agents-anywhere.com/api/control"
val resolvedJpushChannel = resolveBuildOption("aa.jpushChannel", "AA_JPUSH_CHANNEL") ?: "developer-default"
val resolvedLanServiceType = resolveBuildOption("aa.lanServiceType", "AA_LAN_SERVICE_TYPE") ?: "_agents-anywhere._tcp."

android {
    namespace = "dev.agentsanywhere.v3"
    compileSdk {
        // backdrop 2.0.1 and Compose 1.12 require compileSdk 37 (sdkmanager: "platforms;android-37.0"); the app targets 36.
        version = release(37)
    }

    defaultConfig {
        applicationId = resolvedApplicationId
        minSdk = 29
        targetSdk = 36
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName

        resValue("string", "app_name", resolvedAppName)

        // Optional JPush AppKey supplied via -Paa.jpushAppKey=... or AA_JPUSH_APP_KEY env var.
        val jpushAppKey = (resolveBuildOption("aa.jpushAppKey", "AA_JPUSH_APP_KEY") ?: "").replace("\"", "")
        buildConfigField("String", "JPUSH_APP_KEY", "\"$jpushAppKey\"")
        buildConfigField("String", "AA_APP_CHANNEL", quoteBuildConfig(resolvedChannel))
        buildConfigField("String", "AA_APP_NAME", quoteBuildConfig(resolvedAppName))
        buildConfigField("String", "AA_URL_SCHEME", quoteBuildConfig(resolvedUrlScheme))
        buildConfigField("String", "AA_DEFAULT_SERVER_URL", quoteBuildConfig(resolvedDefaultServerUrl))
        buildConfigField("String", "AA_LAN_SERVICE_TYPE", quoteBuildConfig(resolvedLanServiceType))
        manifestPlaceholders["AA_URL_SCHEME"] = resolvedUrlScheme
        manifestPlaceholders["JPUSH_PKGNAME"] = resolvedApplicationId
        manifestPlaceholders["JPUSH_APPKEY"] = jpushAppKey
        manifestPlaceholders["JPUSH_CHANNEL"] = resolvedJpushChannel
    }

    signingConfigs {
        if (hasAllReleaseSigning) {
            create("release") {
                storeFile = releaseKeystoreFile
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            // Never fall back to the debug keystore for Release builds; guarded by `verifyReleaseSigningConfig`.
            signingConfig = if (hasAllReleaseSigning) signingConfigs.getByName("release") else null
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
        resValues = true
    }

    androidResources {
        // Embedded web-v3 bundle & MiSans VF TTF should be memory-mapped directly without re-inflation.
        noCompress += listOf("html", "js", "css", "wasm", "ttf")
        // CRITICAL: Android aapt2's default ignoreAssetsPattern contains `<dir>_*`, which silently strips
        // Next.js's `assets/web-embed/_next/` directory from the APK. Omit `<dir>_*` while preserving defaults.
        ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!picasa.ini:!*~"
    }

    packaging {
        resources.excludes += listOf(
            "META-INF/versions/*/org/bouncycastle/**",
            "META-INF/{AL2.0,LGPL2.1}",
        )
    }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation(project(":core"))
    implementation(project(":ui-kit"))

    val composeBom = platform("androidx.compose:compose-bom:2026.09.00")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.animation:animation")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.core:core-splashscreen:1.0.1")
    implementation("androidx.window:window:1.4.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.0")
    implementation("androidx.lifecycle:lifecycle-process:2.11.0")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.browser:browser:1.8.0")
    // CameraX + pure-JVM ZXing for QR Code Login (works identically on GMS and non-GMS Android devices).
    val cameraXVersion = "1.4.2"
    implementation("androidx.camera:camera-core:$cameraXVersion")
    implementation("androidx.camera:camera-camera2:$cameraXVersion")
    implementation("androidx.camera:camera-lifecycle:$cameraXVersion")
    implementation("androidx.camera:camera-view:$cameraXVersion")
    implementation("com.google.zxing:core:3.5.3")
    // Kyant backdrop: blurred / refracting glass over hardware-layer WebView; shapes gives continuous-curvature corners matching iOS.
    implementation("io.github.kyant0:backdrop:2.0.1")
    implementation("io.github.kyant0:shapes:1.2.1")
    // JPush SDK (strictly privacy-consent-gated & lazy-initialized via AndroidJPushTokenProvider; NEVER in Application.onCreate).
    implementation("cn.jiguang.sdk:jpush:6.3.1")
    implementation("cn.jiguang.sdk:jcore:5.6.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
}

// Guard Release builds against accidentally shipping the placeholder HTML without building web-v3 out-mobile/.
tasks.register("verifyWebEmbedBundleForRelease") {
    val indexFile = layout.projectDirectory.file("src/main/assets/web-embed/index.html")
    val nextStaticDir = layout.projectDirectory.dir("src/main/assets/web-embed/_next/static")
    doLast {
        if (!indexFile.asFile.exists() || !nextStaticDir.asFile.isDirectory) {
            throw GradleException(
                "Missing ${indexFile.asFile.absolutePath} or _next/static/. Run ./scripts/sync-web-embed.sh before building Release APK/AAB.",
            )
        }
    }
}

// Guard Release builds against missing or partial signing credentials (NEVER silently fall back to debug key).
tasks.register("verifyReleaseSigningConfig") {
    val allPresent = hasAllReleaseSigning
    val anyPresent = hasAnyReleaseSigning
    val allowUnsigned = allowUnsignedRelease
    val missingKeys = releaseSigningInputs.filterValues { it == null }.keys.toList()
    val ksFile = releaseKeystoreFile
    doLast {
        when {
            allPresent -> {
                if (ksFile == null || !ksFile.isFile) {
                    throw GradleException(
                        "Release keystore file not found: ${ksFile?.absolutePath ?: "(null)"}. " +
                            "Check ANDROID_KEYSTORE_PATH / -Paa.keystorePath.",
                    )
                }
            }
            anyPresent -> {
                throw GradleException(
                    "Incomplete release signing configuration. Missing: ${missingKeys.joinToString(", ")}. " +
                        "Provide all four signing values or remove partial values when using -Paa.allowUnsignedRelease=true.",
                )
            }
            allowUnsigned -> {
                logger.lifecycle("[release] Building UNSIGNED release artifact (aa.allowUnsignedRelease=true).")
            }
            else -> {
                throw GradleException(
                    "Release signing credentials are required for Release builds (debug keystore fallback is disabled). " +
                        "Set ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD " +
                        "(or -Paa.keystorePath / -Paa.keystorePassword / -Paa.keyAlias / -Paa.keyPassword), " +
                        "or pass -Paa.allowUnsignedRelease=true (AA_ALLOW_UNSIGNED_RELEASE=1) for an unsigned CI dry-run.",
                )
            }
        }
    }
}

tasks.matching { it.name.startsWith("pre") && it.name.endsWith("ReleaseBuild") }.configureEach {
    dependsOn("verifyWebEmbedBundleForRelease", "verifyReleaseSigningConfig")
}
