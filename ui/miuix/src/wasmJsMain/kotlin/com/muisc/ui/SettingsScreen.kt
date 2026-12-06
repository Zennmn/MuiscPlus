package com.muisc.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt
import top.yukonga.miuix.kmp.basic.Card
import top.yukonga.miuix.kmp.basic.MiuixScrollBehavior
import top.yukonga.miuix.kmp.basic.Scaffold
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.blur.layerBackdrop
import top.yukonga.miuix.kmp.blur.rememberLayerBackdrop
import top.yukonga.miuix.kmp.glass.GlassNavigationItem
import top.yukonga.miuix.kmp.glass.GlassNavigationRail
import top.yukonga.miuix.kmp.glass.GlassNavigationRailDefaults
import top.yukonga.miuix.kmp.glass.GlassTopAppBar
import top.yukonga.miuix.kmp.glass.GlassTopAppBarDefaults
import top.yukonga.miuix.kmp.glass.rememberGlassNavigationRailState
import top.yukonga.miuix.kmp.icon.MiuixIcons
import top.yukonga.miuix.kmp.icon.symbol.Folder
import top.yukonga.miuix.kmp.icon.symbol.Music1
import top.yukonga.miuix.kmp.icon.symbol.Playlist
import top.yukonga.miuix.kmp.icon.symbol.Settings
import top.yukonga.miuix.kmp.icon.symbol.Translate
import top.yukonga.miuix.kmp.symbol.SymbolWeights
import top.yukonga.miuix.kmp.symbol.toImageVector
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.ThemeController
import top.yukonga.miuix.kmp.utils.overScrollVertical

@Composable
fun MuiscSettings(state: SettingsState, tr: (String, String) -> String, actions: SettingsActions) {
    var section by remember { mutableIntStateOf(0) }
    val theme = remember { ThemeController() }
    val fontId = state.value("__fontId")
    var fontBytes by remember(fontId) { mutableStateOf<String?>(null) }
    var fontReadError by remember(fontId) { mutableStateOf("") }
    LaunchedEffect(fontId) {
        if (fontId.isNotEmpty()) {
            hostReadFont(fontId) { encoded, error ->
                fontReadError = error
                fontBytes = encoded.takeIf { it.isNotEmpty() }
            }
        }
    }
    val fontPreview = rememberMuiscImportedFontState(fontBytes, fontId)
    val titles = listOf(
        tr("navPlaybackAppearance", "Playback & appearance"),
        tr("navLyricsSourcesApple", "Lyrics sources"),
        tr("navLocalLyrics", "Local lyrics"),
        tr("navTranslationTransliteration", "Translation & transliteration"),
        tr("navStorageAdvanced", "Storage & advanced"),
    )
    val compactTitles = listOf(
        tr("tabPlayback", "Playback"),
        tr("playerLyricsSource", "Lyrics source"),
        tr("navLocalLyrics", "Local lyrics"),
        tr("optionDisplayTranslation", "Translation"),
        tr("playerAdvanced", "Advanced"),
    )
    val icons = remember {
        with(MiuixIcons.Symbol) {
            listOf(Music1, Playlist, Folder, Translate, Settings)
                .map { it.toImageVector(weight = SymbolWeights.Regular) }
        }
    }
    val listState = rememberLazyListState()
    val scrollBehavior = MiuixScrollBehavior()
    val barState = scrollBehavior.state
    val onOverscroll: (Float) -> Unit = remember(barState) { { barState.overscrollOffset = it } }

    LaunchedEffect(section) {
        listState.scrollToItem(0)
        barState.heightOffset = 0f
        barState.contentOffset = 0f
        barState.overscrollOffset = 0f
        when (section) {
            2 -> actions.call("loadLocalLyrics", "")
            3 -> actions.call("refreshDictionaries", "")
            4 -> actions.call("refreshCache", "")
        }
    }

    MiuixTheme(controller = theme) {
        val surface = MiuixTheme.colorScheme.surface
        val backdrop = rememberLayerBackdrop(backgroundColor = surface)
        val bandBrush = remember(surface) { GlassTopAppBarDefaults.bandBrush(surface) }
        Scaffold(modifier = Modifier.fillMaxSize(), containerColor = surface) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
                val compactWindow = maxWidth < 560.dp
                val railState = rememberGlassNavigationRailState(initialExpanded = !compactWindow)
                val railWidth = minOf(GlassNavigationRailDefaults.ExpandedWidth, maxWidth * 0.48f)
                val gutter = if (compactWindow) 16.dp else 20.dp
                val railMargin = GlassNavigationRailDefaults.Margin
                val railInset = Modifier.layout { measurable, constraints ->
                    val inset = ((railMargin + railWidth).toPx() * railState.progress).roundToInt()
                    val placeable = measurable.measure(constraints.offset(horizontal = -inset))
                    layout(constraints.maxWidth, placeable.height) { placeable.placeRelative(inset, 0) }
                }
                val collapsedLabels = !railState.expanded
                val textStyles = MiuixTheme.textStyles
                val capsuleFontSize = if (compactWindow) 14.sp else 16.sp
                val navigationLabelStyle = if (collapsedLabels) {
                    textStyles.footnote1.copy(fontSize = capsuleFontSize)
                } else {
                    textStyles.body2.copy(fontSize = 16.sp)
                }
                val items = icons.mapIndexed { index, icon ->
                    GlassNavigationItem(
                        icon = icon,
                        label = if (collapsedLabels) compactTitles[index] else titles[index],
                        contentDescription = titles[index],
                    )
                }
                var barHeightPx by remember { mutableIntStateOf(0) }
                val barHeight = with(LocalDensity.current) { barHeightPx.toDp() }
                val translationSection = if (section == 3) {
                    rememberTranslationSection(state, tr, actions, backdrop)
                } else {
                    null
                }

                LaunchedEffect(compactWindow) {
                    railState.expanded = !compactWindow
                }

                // The root Scaffold hosts the glass menus and dialogs above this recording.
                Box(Modifier.fillMaxSize().layerBackdrop(backdrop).background(surface)) {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize().then(railInset)
                            .overScrollVertical(onOffsetChanged = onOverscroll)
                            .nestedScroll(scrollBehavior.nestedScrollConnection),
                        state = listState,
                        contentPadding = PaddingValues(start = gutter, end = gutter, top = barHeight + 16.dp, bottom = 24.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                        overscrollEffect = null,
                    ) {
                        state.status["reload"]?.takeIf { it.isNotEmpty() }?.let { message ->
                            item(key = "reload") {
                                Card(modifier = Modifier.fillMaxWidth()) {
                                    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Text(message)
                                        TextButton(tr("buttonReloadAppleMusic", "Reload Apple Music"), onClick = { actions.call("reloadAppleMusic", "") })
                                    }
                                }
                            }
                        }
                        when (section) {
                            0 -> PlaybackSection(state, tr, actions, backdrop, fontPreview, fontReadError)
                            1 -> SourcesSection(state, tr, actions, backdrop)
                            2 -> LocalLyricsSection(state, tr, actions, backdrop)
                            3 -> translationSection?.invoke(this)
                            4 -> AdvancedSection(state, tr, actions, backdrop)
                        }
                        item(key = "footer") {
                            Text(tr("footerAppleOnly", "Muisc+ · Apple Music lyrics"), style = MiuixTheme.textStyles.footnote1)
                        }
                    }
                }

                GlassTopAppBar(
                    title = titles[section],
                    modifier = Modifier.onSizeChanged { barHeightPx = it.height },
                    contentModifier = railInset.padding(horizontal = gutter),
                    isContentScrolled = listState.canScrollBackward,
                    expandable = false,
                    backdrop = backdrop,
                    progressiveBlur = true,
                    scrollBehavior = scrollBehavior,
                    bandBrush = bandBrush,
                    titleAlpha = { railState.progress },
                    centerObstructionStart = if (collapsedLabels) {
                        (railState.collapsedStart - gutter).coerceAtLeast(0.dp)
                    } else {
                        Dp.Unspecified
                    },
                )
                GlassNavigationRail(
                    items = items,
                    selectedIndex = section,
                    onSelect = { section = it },
                    backdrop = backdrop,
                    state = railState,
                    expandedWidth = railWidth,
                    labelStyle = navigationLabelStyle,
                    defaultWindowInsetsPadding = false,
                    expandContentDescription = tr("navExpandSidebar", "Expand navigation"),
                    collapseContentDescription = tr("navCollapseSidebar", "Collapse navigation"),
                )
            }
        }
    }
}
