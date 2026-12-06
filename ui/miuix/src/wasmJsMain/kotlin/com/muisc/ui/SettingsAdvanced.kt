package com.muisc.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.blur.LayerBackdrop
import top.yukonga.miuix.kmp.glass.GlassDropdownPreference
import top.yukonga.miuix.kmp.theme.MiuixTheme

fun LazyListScope.AdvancedSection(
    state: SettingsState,
    tr: (String, String) -> String,
    actions: SettingsActions,
    backdrop: LayerBackdrop,
) {
    item(key = "advanced-cache") {
        SettingsCategory(title = tr("categoryCacheConfig", "Cache configuration and storage"), insideMargin = PaddingValues(0.dp)) {
            val strategies = listOf("bounded", "none")
            GlassDropdownPreference(
                backdrop = backdrop,
                items = listOf(tr("optionBounded", "Bounded (100 recent entries)"), tr("optionNone", "None (no caching)")),
                selectedIndex = strategies.indexOf(state.value("cacheStrategy", "bounded")).coerceAtLeast(0),
                title = tr("labelCacheStrategy", "Cache strategy"),
                summary = tr("descCacheStrategy", "Choose whether to keep recently used results."),
                onSelectedIndexChange = { actions.set("cacheStrategy", strategies[it]) },
            )
            SettingsDivider()
            CacheRow(tr("labelLyricsCache", "Lyrics cache"), state.cacheStats["lyrics"], tr("buttonClearLyricsCache", "Clear lyrics cache")) {
                actions.call("clearCache", "lyrics")
            }
            SettingsDivider()
            CacheRow(tr("labelTranslationCache", "Translation cache"), state.cacheStats["translations"], tr("buttonClearTranslationCache", "Clear translation cache")) {
                actions.call("clearCache", "translations")
            }
            SettingsDivider()
            CacheRow(tr("labelRomanizationCache", "Transliteration cache"), state.cacheStats["romanization"], tr("buttonClearRomanizationCache", "Clear transliteration cache")) {
                actions.call("clearCache", "romanization")
            }
            SettingsDivider()
            CacheRow(tr("labelTotalCacheUsage", "Total cache usage"), state.cacheStats["all"], tr("buttonClearAllCache", "Clear all cache")) {
                actions.call("clearCache", "all")
            }
        }
    }
    item(key = "advanced-cache-note") {
        Text(
            tr("cacheScopeExplanation", "Clearing the cache keeps local lyrics, offsets, source preferences, and fonts."),
            style = MiuixTheme.textStyles.footnote1,
        )
    }
    item(key = "advanced-config") {
        SettingsCategory(title = tr("categoryConfigManagement", "Configuration management"), insideMargin = PaddingValues(0.dp)) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(tr("labelBackupRestore", "Backup and restore settings"))
                Text(tr("descConfigManagement", "Export settings to JSON or restore a previous backup."), style = MiuixTheme.textStyles.footnote1)
                TextButton(text = tr("buttonExport", "Export"), onClick = { actions.call("exportSettings", "") })
                TextButton(text = tr("buttonImport", "Import"), onClick = { actions.call("importSettings", "") })
                state.status["config"]?.takeIf { it.isNotEmpty() }?.let { Text(it, style = MiuixTheme.textStyles.footnote1) }
            }
        }
    }
    item(key = "advanced-help") {
        SettingsCategory(title = tr("categoryHelpSources", "Help and source"), insideMargin = PaddingValues(0.dp)) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Muisc+ ${state.value("__version")}".trim())
                Text(tr("aboutAppleDescription", "Apple Music lyrics with the AMLL player and optional translation."), style = MiuixTheme.textStyles.footnote1)
                Text(tr("upstreamAttribution", "Built on AMLL and open-source lyric sources."), style = MiuixTheme.textStyles.footnote1)
                TextButton(text = tr("linkSourceCode", "Source code"), onClick = { actions.call("openExternal", "https://github.com/Zennmn/MuiscPlus") })
                TextButton(text = tr("linkIssues", "Issues & help"), onClick = { actions.call("openExternal", "https://github.com/Zennmn/MuiscPlus/issues") })
            }
        }
    }
    state.status["advanced"]?.takeIf { it.isNotEmpty() }?.let { message ->
        item(key = "advanced-status") {
            Text(message, style = MiuixTheme.textStyles.footnote1)
        }
    }
}

@Composable
private fun CacheRow(title: String, summary: String?, button: String, onClear: () -> Unit) {
    Column(modifier = Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title)
        if (!summary.isNullOrEmpty()) Text(summary, style = MiuixTheme.textStyles.footnote1)
        TextButton(text = button, onClick = onClear)
    }
}
