import org.jetbrains.kotlin.gradle.ExperimentalWasmDsl
import org.jetbrains.kotlin.gradle.targets.wasm.nodejs.WasmNodeJsEnvSpec
import org.jetbrains.kotlin.gradle.targets.wasm.nodejs.WasmNodeJsPlugin

plugins {
    kotlin("multiplatform") version "2.5.0"
    id("org.jetbrains.compose") version "1.13.0"
    id("org.jetbrains.kotlin.plugin.compose") version "2.5.0"
}

val composeVersion = "1.13.0"
// The local Miuix fork is published with -Prc=05.
val miuixVersion = "0.9.5-rc05"

kotlin {
    @OptIn(ExperimentalWasmDsl::class)
    wasmJs {
        outputModuleName = "muiscMiuix"
        browser {
            commonWebpackConfig {
                outputFileName = "muiscMiuix.js"
                output?.apply { globalObject = "globalThis" }
            }
        }
        binaries.executable()
    }

    sourceSets {
        commonMain.dependencies {
            implementation("org.jetbrains.compose.runtime:runtime:$composeVersion")
            implementation("org.jetbrains.compose.foundation:foundation:$composeVersion")
            implementation("org.jetbrains.compose.ui:ui:$composeVersion")
            implementation("org.jetbrains.compose.components:components-resources:$composeVersion")

            implementation("top.yukonga.miuix.kmp:miuix-ui:$miuixVersion")
            implementation("top.yukonga.miuix.kmp:miuix-preference:$miuixVersion")
            implementation("top.yukonga.miuix.kmp:miuix-icons-symbol:$miuixVersion")
            implementation("top.yukonga.miuix.kmp:miuix-squircle:$miuixVersion")
            implementation("top.yukonga.miuix.kmp:miuix-material:$miuixVersion")
            implementation("top.yukonga.miuix.kmp:miuix-blur:$miuixVersion")
            implementation("top.yukonga.miuix.kmp:miuix-glass:$miuixVersion")
        }
    }
}

compose.resources {
    packageOfResClass = "com.muisc.ui.resources"
}

// Reuse the installed Node.js instead of downloading a second toolchain into
// Gradle's user cache.
plugins.withType<WasmNodeJsPlugin> {
    the<WasmNodeJsEnvSpec>().download = false
}
