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
        // Embedded web-v3 bundle files should be served directly without re-inflation overhead.
        noCompress += listOf("html", "js", "css", "wasm")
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
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.0")
    implementation("androidx.lifecycle:lifecycle-process:2.11.0")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.browser:browser:1.8.0")
    // Kyant backdrop: blurred / refracting glass over hardware-layer WebView; shapes gives continuous-curvature corners matching iOS.
    implementation("io.github.kyant0:backdrop:2.0.1")
    implementation("io.github.kyant0:shapes:1.2.1")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
}
