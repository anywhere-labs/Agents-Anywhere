pluginManagement {
    repositories {
        google()
        // Google's official Maven Central mirror first: repo.maven.apache.org intermittently returns
        // HTTP 429 on GitHub Actions Azure runners and resets TLS handshakes on some networks.
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        // `./gradlew :meshcall:publishToMavenLocal` in meshcall-jvm, when no checkout is included below.
        mavenLocal()
    }
}

rootProject.name = "AAv3Android"
include(":core", ":ui-kit", ":ui-kit-sample", ":app")

// MeshCall JVM SDK (io.github.t4wefan:meshcall:0.5.1), built from a sibling checkout as an included build.
// Lookup order: MESHCALL_JVM_DIR -> -Paa.meshcallJvmDir / -PmeshcallJvmDir -> local.properties `meshcall.jvm.dir` -> ../../meshcall/meshcall-jvm -> ../../../meshcall/meshcall-jvm -> mavenLocal().
val localProperties = java.util.Properties().apply {
    val f = file("local.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val explicitMeshcallPath = System.getenv("MESHCALL_JVM_DIR")?.takeIf { it.isNotBlank() }
    ?: providers.gradleProperty("aa.meshcallJvmDir").orNull?.takeIf { it.isNotBlank() }
    ?: providers.gradleProperty("meshcallJvmDir").orNull?.takeIf { it.isNotBlank() }
    ?: localProperties.getProperty("meshcall.jvm.dir")?.takeIf { it.isNotBlank() }
val meshcallDir = if (explicitMeshcallPath != null) {
    file(explicitMeshcallPath)
} else {
    listOf("../../meshcall/meshcall-jvm", "../../../meshcall/meshcall-jvm")
        .map(::file)
        .firstOrNull { File(it, "settings.gradle.kts").exists() }
        ?: file("../../meshcall/meshcall-jvm")
}
if (File(meshcallDir, "settings.gradle.kts").exists()) {
    includeBuild(meshcallDir)
} else {
    logger.lifecycle("MeshCall JVM checkout not found at $meshcallDir; resolving io.github.t4wefan:meshcall from mavenLocal()")
}
