pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
        google()
    }
}

dependencyResolutionManagement {
    repositories {
        mavenLocal {
            content { includeGroup("top.yukonga.miuix.kmp") }
        }
        google()
        mavenCentral()
    }
}

rootProject.name = "muisc-miuix-ui"
