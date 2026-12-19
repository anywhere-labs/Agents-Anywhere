plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.anywherelabs.uikit"
    compileSdk {
        // backdrop 2.0.1 and Compose 1.12 require compileSdk 37; library targets Android 10+ (API 29+).
        version = release(37)
    }

    defaultConfig {
        minSdk = 29
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
    }

    lint {
        abortOnError = false
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.09.00")
    api(composeBom)
    api("androidx.compose.ui:ui")
    api("androidx.compose.ui:ui-graphics")
    api("androidx.compose.foundation:foundation")
    api("androidx.compose.animation:animation")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    // Kyant backdrop (AGSL optical refraction + RenderEffect blur) and G2 continuous-curvature shapes.
    api("io.github.kyant0:backdrop:2.0.1")
    api("io.github.kyant0:shapes:1.2.1")

    testImplementation("junit:junit:4.13.2")
}
