/**
 * CI Gradle init script (`./gradlew --init-script gradle/ci-maven-mirror.init.gradle.kts ...`).
 *
 * Prepends Google's official Maven Central mirror ahead of `mavenCentral()` and `gradlePluginPortal()`
 * across both the root build AND included builds (such as `:meshcall-jvm`), preventing transient
 * HTTP 429 rate-limit failures from `repo.maven.apache.org` on shared GitHub Actions runners
 * without violating `RepositoriesMode.FAIL_ON_PROJECT_REPOS`.
 */
val googleMavenCentralMirror = "https://maven-central.storage-download.googleapis.com/maven2/"
val mirrorName = "GoogleMavenCentralMirror"

fun org.gradle.api.artifacts.dsl.RepositoryHandler.prependGoogleMavenMirror() {
    val existing = findByName(mirrorName)
    val repo = existing ?: maven {
        name = mirrorName
        url = java.net.URI(googleMavenCentralMirror)
    }
    remove(repo)
    addFirst(repo)
}

beforeSettings {
    pluginManagement.repositories.prependGoogleMavenMirror()
}

settingsEvaluated {
    if (pluginManagement.repositories.isNotEmpty()) {
        pluginManagement.repositories.prependGoogleMavenMirror()
    }
    if (dependencyResolutionManagement.repositories.isNotEmpty()) {
        dependencyResolutionManagement.repositories.prependGoogleMavenMirror()
    }
}

allprojects {
    buildscript {
        repositories.prependGoogleMavenMirror()
    }
    // Only touch project-level repositories when a subproject/included build declares its own
    // (never inject into projects governed by `FAIL_ON_PROJECT_REPOS`).
    if (repositories.isNotEmpty()) {
        repositories.prependGoogleMavenMirror()
    }
}
