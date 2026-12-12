plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

android {
    namespace = "dev.agentsanywhere.v3"
    compileSdk {
        // backdrop 2.0.1 and Compose 1.12 require compileSdk 37; the app targets 36.
        version = release(37)
    }

    defaultConfig {
        applicationId = "dev.agentsanywhere.v3"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "3.0.0-alpha.1"

        // Optional JPush AppKey supplied via -Paa.jpushAppKey=... or AA_JPUSH_APP_KEY env var.
        val jpushAppKey = providers.gradleProperty("aa.jpushAppKey").orNull
            ?: System.getenv("AA_JPUSH_APP_KEY")
            ?: ""
        buildConfigField("String", "JPUSH_APP_KEY", "\"${jpushAppKey.replace("\"", "")}\"")
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    androidResources {
        // Embedded web-v3 bundle & HarmonyOS Sans TTFs should be memory-mapped directly without re-inflation.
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

    val composeBom = platform("androidx.compose:compose-bom:2026.09.00")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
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
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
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

tasks.matching { it.name == "preReleaseBuild" }.configureEach {
    dependsOn("verifyWebEmbedBundleForRelease")
}
