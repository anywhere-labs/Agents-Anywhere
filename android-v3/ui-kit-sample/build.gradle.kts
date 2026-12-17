plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.anywherelabs.uikit.sample"
    compileSdk {
        version = release(37)
    }

    defaultConfig {
        applicationId = "dev.anywherelabs.uikit.sample"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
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
    implementation(project(":ui-kit"))
    implementation("androidx.activity:activity-compose:1.13.0")
}
