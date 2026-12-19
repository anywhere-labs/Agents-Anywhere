import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("org.jetbrains.kotlin.jvm")
    id("org.jetbrains.kotlin.plugin.serialization")
    `java-library`
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

dependencies {
    api("io.github.t4wefan:meshcall:0.5.1")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    api("com.squareup.okhttp3:okhttp:5.5.1")
    implementation("org.bouncycastle:bcprov-jdk18on:1.87")

    testImplementation(kotlin("test"))
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.11.0")
    testImplementation("com.squareup.okhttp3:mockwebserver3:5.5.1")
}

tasks.test {
    useJUnitPlatform()
    // Shared cross-language test vectors in contracts/aa-v3/ (sas-vectors.json, session-merge-vectors.json).
    systemProperty("aa.contracts", rootDir.resolve("../contracts/aa-v3").absolutePath)
    // Live integration tests run only when AA_V3_CONTROL_URL points at a running stack.
    listOf("AA_V3_CONTROL_URL", "AA_V3_EMAIL", "AA_V3_PASSWORD", "AA_V3_AGENT").forEach { k ->
        System.getenv(k)?.let { environment(k, it) }
    }
    testLogging {
        events("passed", "failed", "skipped")
        showStandardStreams = System.getenv("AA_V3_CONTROL_URL") != null
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}
