/* =================================================================
   STATE VARIABLES
   ================================================================= */

let currentFetchMediaId = null;
let fetchSessionCounter = 0;
let currentDisplayMode = 'none';     // User's intended display mode ('none', 'translate', 'romanize', 'both')
let lastProcessedDisplayMode = 'none'; // The mode that was actually rendered

let lastKnownSongInfo = null;
let lastBaseLyrics = null;
let lastTranslationResponse = null;
let lastRomanizationResponse = null;
const pendingLyricEnrichment = new Map();

let userOffsetMs = 0;
let offsetEditVersion = 0;
let userSelectedProvider = null;
const availableProviders = new Set();
const notFoundProviders = new Set();

// Debouncing to prevent rapid-fire requests
let lyricsFetchDebounceTimer = null;
let lastRequestedSongKey = null;
const DEBOUNCE_TIME_MS = 200;

function cancelLyricEnrichment(action) {
  for (const [pendingAction, requestId] of pendingLyricEnrichment) {
    if (action && pendingAction !== action) continue;
    pendingLyricEnrichment.delete(pendingAction);
    pBrowser.runtime.sendMessage({
      type: 'CANCEL_LYRICS_ENRICHMENT', action: pendingAction, requestId,
    }).catch(() => {});
  }
}

window.addEventListener('pagehide', () => cancelLyricEnrichment());

function resetLyricsSession() {
  cancelLyricEnrichment();
  currentFetchMediaId = null;
  lastKnownSongInfo = null;
  lastBaseLyrics = null;
  lastTranslationResponse = null;
  lastRomanizationResponse = null;
  userSelectedProvider = null;
  availableProviders.clear(); notFoundProviders.clear();
  userOffsetMs = 0;
  clearTimeout(lyricsFetchDebounceTimer); lyricsFetchDebounceTimer = null;
}

// Match in-page enrichment responses to the settings that produced them.
const TRANSLATION_SETTING_KEYS = [
  'translationProvider',
  'overrideTranslateTarget',
  'customTranslateTarget',
  'targetLang',
];
const ROMANIZATION_SETTING_KEYS = [
  'romanizationProvider',
  'hideChinesePronunciation',
  'transliterationTargetScript',
];
const CUSTOM_LLM_SETTING_KEYS = [
  'customLLMBaseUrl', 'customLLMApiKey', 'customLLMModel', 'customLLMHeaders', 'llmThinkingFormat',
];
const LLM_THINKING_SETTING_KEYS = ['llmThinkingEnabled', 'llmThinkingEffort'];
let settingsRefreshTimer;
let settingsForceReload = false;

function enrichmentSettingsChanged(changedKeys, action) {
  const translation = action === 'translate';
  const provider = translation ? currentSettings.translationProvider : currentSettings.romanizationProvider;
  const keys = translation ? [...TRANSLATION_SETTING_KEYS] : [...ROMANIZATION_SETTING_KEYS];
  const latin = (currentSettings.transliterationTargetScript || 'latin') === 'latin';
  const mayUseOtherAI = !translation && provider !== 'customllm' && (!latin || currentSettings.hideChinesePronunciation);

  if (provider === 'gemini' || mayUseOtherAI) {
    keys.push('geminiApiKey', translation ? 'geminiModel' : 'geminiRomanizationModel');
  }
  if (provider === 'openrouter' || mayUseOtherAI) keys.push('openRouterApiKey', 'openRouterModel');
  if (provider === 'customllm') keys.push(...CUSTOM_LLM_SETTING_KEYS);
  if (provider === 'customllm' || ((provider === 'openrouter' || mayUseOtherAI) && (translation || latin))) {
    keys.push(...LLM_THINKING_SETTING_KEYS);
  }
  if (provider === 'deepl' && translation) keys.push('deeplApiKey');
  if (mayUseOtherAI || ['customllm', 'gemini', 'openrouter'].includes(provider)) {
    const override = translation ? 'overrideGeminiPrompt' : 'overrideGeminiRomanizePrompt';
    keys.push(override);
    if (currentSettings[override]) keys.push(translation ? 'customGeminiPrompt' : 'customGeminiRomanizePrompt');
  }
  return changedKeys.some(key => keys.includes(key));
}


/* =================================================================
   HELPER FUNCTIONS - DATA PROCESSING
   ================================================================= */

/**
 * Merges translation and romanization data into a deep copy of the base lyrics object.
 * @param {object}      baseLyrics     - The original lyrics object.
 * @param {object|null} translation    - The translation lyrics object.
 * @param {object|null} romanization   - The romanization lyrics object.
 * @returns {object} The merged lyrics object.
 */
function combineLyricsData(baseLyrics, translation, romanization) {
  const combined = JSON.parse(JSON.stringify(baseLyrics)); // Deep copy

  const translationData  = translation?.data;
  const romanizationData = romanization?.data;

  combined.data = combined.data.map((line, index) => {
    const translatedLine  = translationData?.[index];
    const romanizedLine   = romanizationData?.[index];
    let mergedLine = { ...line };

    if (translatedLine?.translatedText) {
      mergedLine.translatedText = translatedLine.translatedText;
    }

    if (romanizedLine) {
      if (romanizedLine.romanizationLanguage) mergedLine.romanizationLanguage = romanizedLine.romanizationLanguage;
      const hasWordSyncedRomanization =
        baseLyrics.type === "Word" &&
        romanizedLine.chunk?.length > 0 &&
        romanizedLine.chunk.length === mergedLine.syllabus?.length;

      if (hasWordSyncedRomanization) {
        mergedLine.syllabus = mergedLine.syllabus.map((syllable, sylIndex) => {
          const romanizedSyllable = romanizedLine.chunk[sylIndex];
          return {
            ...syllable,
            romanizedText: romanizedSyllable.text || syllable.romanizedText
          };
        });
      } else if (romanizedLine.text) {
        mergedLine.romanizedText = romanizedLine.text;
      }
    }

    return mergedLine;
  });

  return combined;
}

/**
 * Determines the final display mode for the renderer based on user intent and data availability.
 * Falls back gracefully when the intended data could not be fetched.
 * @param {string}  intendedMode     - The mode the user wants ('none', 'translate', 'romanize', 'both').
 * @param {boolean} hasTranslation   - Whether translation data was successfully fetched.
 * @param {boolean} hasRomanization  - Whether romanization data was successfully fetched.
 * @returns {string} The resolved display mode.
 */
function determineFinalDisplayMode(intendedMode, hasTranslation, hasRomanization) {
  if (intendedMode === 'both') {
    if (hasTranslation && hasRomanization) return 'both';
    if (hasTranslation) return 'translate';
    if (hasRomanization) return 'romanize';
  }
  if (intendedMode === 'translate' && hasTranslation) return 'translate';
  if (intendedMode === 'romanize' && hasRomanization) return 'romanize';
  return 'none';
}

/**
 * Coerces a lyrics type string to one of the three valid values: "None", "Line", or "Word".
 * Any unrecognised value is treated as "Word".
 * @param {string} type - The raw type value.
 * @returns {string} The normalised type.
 */
function normalizeLyricsType(type) {
  if (type === "None" || type === "Line") return type;
  return "Word";
}

/**
 * Converts Word-synced lyrics to Line-synced format.
 * Used when word-by-word display is disabled.
 * @param {object} lyrics - The original lyrics object.
 * @returns {object} A new Line-type lyrics object, or the original if already Line/None.
 */
function convertWordLyricsToLine(lyrics) {
  if (lyrics.type !== "Word") return lyrics;

  return {
    ...lyrics,
    type: "Line",
    data: lyrics.data.map(line => ({
      ...line,
      ...(line.amll && !line.romanizedText && line.syllabus?.some(syl => syl.romanizedText)
        ? { romanizedText: line.syllabus.map(syl => syl.romanizedText || syl.text).join('') } : {}),
      syllabus: [],
    })),
  };
}


/* =================================================================
   HELPER FUNCTIONS - FETCHING LOGIC
   ================================================================= */

/**
 * Returns false if an in-flight debounce already covers this exact request,
 * signalling that the fetch can be safely skipped.
 */
function shouldFetchLyrics(songKey, forceReload) {
  return !(
    lyricsFetchDebounceTimer &&
    lastRequestedSongKey === songKey &&
    !forceReload &&
    currentDisplayMode === lastProcessedDisplayMode
  );
}

/**
 * Resolves which display mode should actually be used for this fetch cycle.
 * For new songs with no prior state, the mode is derived from current settings;
 * otherwise the user's existing selection is preserved.
 */
function resolveEffectiveMode() {
  return ['none', 'translate', 'romanize', 'both'].includes(currentSettings.appleMusicDisplayMode)
    ? currentSettings.appleMusicDisplayMode : 'none';
}

function sameAppleSong(first, second) {
  return !!first?.appleId && String(first.appleId) === String(second?.appleId);
}

function activeLyricsSong() {
  return typeof currentSongInfo !== 'undefined' && currentSongInfo?.appleId ? currentSongInfo : null;
}

/** Receive previews only for the still-active request in this content document. */
function listenForLyricsProgress(currentSong, fetchId) {
  const listener = (message, sender, sendResponse) => {
    if (sender?.id !== pBrowser.runtime.id || message?.type !== 'LYPLUS_LYRICS_PROGRESS' || message.requestId !== fetchId) return false;
    sendResponse({ success: true });
    if (currentFetchMediaId !== fetchId || !currentSettings.isEnabled
      || !sameAppleSong(currentSong, activeLyricsSong()) || !sameAppleSong(message.songInfo, currentSong)
      || message.songInfo?.appleMusicLyricsLanguage !== currentSong.appleMusicLyricsLanguage
      || !Array.isArray(message.lyrics?.data) || !message.lyrics.data.length) return false;
    const precision = { None: 1, Line: 2, Word: 3 };
    if (lastBaseLyrics && (precision[lastBaseLyrics.type] || 0) > (precision[message.lyrics.type] || 0)) return false;
    cancelLyricEnrichment();
    lastBaseLyrics = message.lyrics;
    lastTranslationResponse = null;
    lastRomanizationResponse = null;
    updateAndRenderCombinedLyrics(currentSong, fetchId).catch(error => console.warn('Could not display available lyrics:', error));
    return false;
  };
  pBrowser.runtime.onMessage.addListener(listener);
  return () => pBrowser.runtime.onMessage.removeListener(listener);
}

/**
 * Fetches the base lyrics for the current song, using the cache when appropriate.
 * Returns null if the song changed mid-request or if the fetch failed.
 */
async function fetchBaseLyrics(currentSong, isNewSong, forceReload, fetchId) {
  const isSameSong = lastBaseLyrics && sameAppleSong(lastKnownSongInfo, currentSong);

  if (!isNewSong && !forceReload && isSameSong) {
    if (LyricsPlusAPI.setTranslationLoading) LyricsPlusAPI.setTranslationLoading(true);
    return lastBaseLyrics;
  }

  if (!isSameSong) {
    LyricsPlusAPI.cleanupLyrics();
    lastBaseLyrics = null;
  }
  lastTranslationResponse = null;
  lastRomanizationResponse = null;

  const stopProgress = listenForLyricsProgress(currentSong, fetchId);
  let response;
  try {
    response = await pBrowser.runtime.sendMessage({
      type: 'FETCH_LYRICS', songInfo: currentSong, forceReload, requestId: fetchId
    });
  } catch (error) {
    if (currentFetchMediaId === fetchId && lastBaseLyrics) return lastBaseLyrics;
    throw error;
  } finally { stopProgress(); }

  if (currentFetchMediaId !== fetchId) {
    console.warn("Song changed during initial lyrics fetch. Aborting.", currentSong);
    return null;
  }

  if (response?.pending) return null;
  if (!response?.success) {
    console.warn('Failed to fetch original lyrics:', response?.error || response?.err || 'Unknown error');
    if (lastBaseLyrics) return lastBaseLyrics;
    if (LyricsPlusAPI.displaySongNotFound) LyricsPlusAPI.displaySongNotFound();
    return null;
  }

  cancelLyricEnrichment();
  lastBaseLyrics = response.lyrics;
  lastTranslationResponse = null;
  lastRomanizationResponse = null;
  if (response.availableProviders) {
    setAvailableProviders(response.availableProviders);
  }
  return lastBaseLyrics;
}

/**
 * Initiates translation and romanization fetches independently without blocking each other.
 * Each fetch updates the UI as soon as its data is ready.
 */
function getLyricsTargetLanguage(currentSong) {
  return getAppleMusicLyricsLanguage();
}

function fetchAdditionalData(currentSong, effectiveMode, htmlLang, fetchId) {
  const requestedBase = lastBaseLyrics;
  const needsTranslation = effectiveMode === 'translate' || effectiveMode === 'both';
  const needsRomanization = effectiveMode === 'romanize' || effectiveMode === 'both' || currentSettings.largerTextMode === "romanization";

  const actions = [
    ['translate', needsTranslation && !lastTranslationResponse],
    ['romanize', needsRomanization && !lastRomanizationResponse],
  ];
  for (const [action, needed] of actions) {
    if (!needed || pendingLyricEnrichment.has(action)) continue;
    const requestId = crypto.randomUUID();
    pendingLyricEnrichment.set(action, requestId);
    pBrowser.runtime.sendMessage({
      type: 'TRANSLATE_LYRICS',
      action,
      requestId,
      songInfo: currentSong,
      targetLang: htmlLang
    }).catch(error => {
      if (pendingLyricEnrichment.get(action) === requestId) console.warn('Lyric enrichment request error:', error);
      return { success: false, error: error.message };
    }).then(response => {
      if (pendingLyricEnrichment.get(action) !== requestId) return;
      pendingLyricEnrichment.delete(action);
      if (response?.cancelled || currentFetchMediaId !== fetchId || lastBaseLyrics !== requestedBase) return;
      if (action === 'translate') lastTranslationResponse = response || { success: false };
      else lastRomanizationResponse = response || { success: false };
      return updateAndRenderCombinedLyrics(currentSong, fetchId);
    }).catch(error => console.warn('Could not display enriched lyrics:', error));
  }
}

/* =================================================================
   PROVIDER, SOURCE & OFFSET HELPERS (NON-RENDERING)
   ================================================================= */

function detectLyricsProviderFromSource(source) {
  const name = String(source || '').toLowerCase();
  for (const key of ['amll', 'lunabeat', 'amlyrics', 'local', 'netease', 'kugou', 'qq', 'soda']) if (name.includes(key)) return key;
  return name.includes('apple') ? 'applemusic' : '';
}

function getLyricsProviderContext(songInfo = lastKnownSongInfo, lyrics = lastBaseLyrics, settings = currentSettings, selectedProvider = userSelectedProvider) {
  const configured = String(settings.appleMusicLyricsProviderOrder || defaultSettings.appleMusicLyricsProviderOrder)
    .split(',').map(key => key.trim()).filter(key => ['amll', 'lunabeat', 'amlyrics'].includes(key));
  const fallback = String(settings.appleMusicLyricsFallbackOrder ?? defaultSettings.appleMusicLyricsFallbackOrder ?? 'netease,kugou,qq,soda')
    .split(',').map(key => key.trim()).filter(key => ['netease', 'kugou', 'qq', 'soda'].includes(key));
  const providerKeys = [...new Set([...configured, 'applemusic', ...fallback])];
  const activeProvider = lyrics?.provider || lyrics?.metadata?.provider
    || detectLyricsProviderFromSource(lyrics?.metadata?.source) || selectedProvider || '';
  if ((activeProvider === 'local' || availableProviders.has('local')) && !providerKeys.includes('local')) providerKeys.unshift('local');
  return {
    providerKeys, activeProvider,
    providerDisplayNames: { amll: 'AMLL TTML DB', lunabeat: 'LunaBeat', amlyrics: 'AmLyrics', applemusic: 'Apple Music', netease: t('lyricsSourceNetease') || 'NetEase Music', kugou: t('lyricsSourceKugou') || 'Kugou Music', qq: t('lyricsSourceQq') || 'QQ Music', soda: t('lyricsSourceSoda') || 'Qishui Music', local: t('playerLocalLyrics') || 'Local TTML' }
  };
}

function saveLyricsOffset(songInfo, offsetMs) {
  if (!sameAppleSong(songInfo, activeLyricsSong())) return Promise.resolve();
  userOffsetMs = offsetMs;
  offsetEditVersion++;
  return pBrowser.runtime.sendMessage({ type: 'SAVE_LYRICS_OFFSET', songInfo, offsetMs }).then(response => {
    if (!response?.success) throw new Error(response?.error || 'Could not save lyrics offset');
  }).catch(error => {
    console.warn('Failed to save offset:', error);
    if (sameAppleSong(songInfo, activeLyricsSong())) LyricsPlusAPI.showToast?.(t('playerOffsetSaveFailed') || 'Could not save lyrics offset. Try again.');
  });
}

async function loadLyricsOffset(songInfo, fetchId) {
  if (!songInfo || typeof pBrowser === 'undefined' || !pBrowser.runtime?.sendMessage) return 0;
  const editVersion = offsetEditVersion;
  try {
    const response = await pBrowser.runtime.sendMessage({
      type: 'GET_LYRICS_OFFSET',
      songInfo
    });
    if ((fetchId && currentFetchMediaId !== fetchId) || editVersion !== offsetEditVersion) return userOffsetMs;
    if (response && Number.isFinite(response.offsetMs)) {
      userOffsetMs = response.offsetMs;
      if (LyricsPlusAPI.setUserOffset) {
        LyricsPlusAPI.setUserOffset(response.offsetMs);
      }
      return response.offsetMs;
    }
  } catch (err) {
    console.warn('Failed to load lyrics offset:', err);
  }
  return 0;
}

async function loadAvailableProviders(songInfo, fetchId) {
  if (!songInfo || typeof pBrowser === 'undefined' || !pBrowser.runtime?.sendMessage) return;
  try {
    const response = await pBrowser.runtime.sendMessage({
      type: 'GET_AVAILABLE_PROVIDERS',
      songInfo
    });
    if (currentFetchMediaId !== fetchId || !sameAppleSong(songInfo, activeLyricsSong())) return;
    if (response?.success && Array.isArray(response.availableProviders)) {
      setAvailableProviders(response.availableProviders);
    }
  } catch (err) {}
}

function setAvailableProviders(providers) {
  if (Array.isArray(providers)) {
    providers.forEach(p => {
      if (p && !notFoundProviders.has(p.toLowerCase())) {
        availableProviders.add(p.toLowerCase());
      }
    });
  }
  const activeProvider = (
    userSelectedProvider ||
    lastBaseLyrics?.provider ||
    lastBaseLyrics?.metadata?.provider ||
    detectLyricsProviderFromSource(lastBaseLyrics?.metadata?.source)
  );
  if (activeProvider) {
    availableProviders.add(activeProvider.toLowerCase());
  }

  if (LyricsPlusAPI.setAvailableProviders) {
    LyricsPlusAPI.setAvailableProviders(Array.from(availableProviders));
  }
}

function getProviderDisplayName(provider) {
  return getLyricsProviderContext().providerDisplayNames[provider] || provider;
}

async function switchLyricsProvider(providerId) {
  const currentSong = activeLyricsSong();
  if (!currentSong || !['auto', 'local', 'amll', 'lunabeat', 'amlyrics', 'applemusic', 'netease', 'kugou', 'qq', 'soda'].includes(providerId)) return false;
  const baseId = currentSong.appleId;
  const fetchId = `${baseId}__${++fetchSessionCounter}`;
  cancelLyricEnrichment();
  currentFetchMediaId = fetchId;
  const providerName = getProviderDisplayName(providerId, lastBaseLyrics);
  const stopProgress = listenForLyricsProgress(currentSong, fetchId);

  try {
    const response = await pBrowser.runtime.sendMessage({
      type: 'SWITCH_LYRICS_PROVIDER',
      songInfo: currentSong,
      provider: providerId,
      requestId: fetchId
    });

    if (currentFetchMediaId !== fetchId) {
      console.warn("Song changed during lyrics provider switch. Aborting.", currentSong);
      return false;
    }

    if (response?.success && response.lyrics) {
      userSelectedProvider = providerId === 'auto' ? null : providerId;
      if (providerId !== 'auto') availableProviders.add(providerId.toLowerCase());
      if (response.availableProviders) {
        availableProviders.clear();
        setAvailableProviders(response.availableProviders);
      } else if (LyricsPlusAPI.setAvailableProviders) {
        LyricsPlusAPI.setAvailableProviders(Array.from(availableProviders));
      }

      lastKnownSongInfo = currentSong;
      // Clear previous translation and romanization responses as lyrics lines/timing differ
      cancelLyricEnrichment();
      lastTranslationResponse = null;
      lastRomanizationResponse = null;

      lastBaseLyrics = response.lyrics;
      await updateAndRenderCombinedLyrics(currentSong, fetchId);

      // Re-trigger translation / romanization fetch if enabled
      const needsTranslation = currentDisplayMode === 'translate' || currentDisplayMode === 'both';
      const needsRomanization = currentDisplayMode === 'romanize' || currentDisplayMode === 'both' || currentSettings.largerTextMode === "romanization";
      if (currentFetchMediaId === fetchId && (needsTranslation || needsRomanization)) {
        if (LyricsPlusAPI.setTranslationLoading) LyricsPlusAPI.setTranslationLoading(true);
        const htmlLang = getLyricsTargetLanguage(currentSong);
        fetchAdditionalData(currentSong, currentDisplayMode, htmlLang, fetchId);
      }

      if (currentFetchMediaId !== fetchId) return false;
      if (LyricsPlusAPI.showToast) {
        LyricsPlusAPI.showToast(t('playerSourceSwitched', providerName) || `Switched lyrics to ${providerName}`);
      }
      return true;
    } else {
      notFoundProviders.add(providerId.toLowerCase());
      availableProviders.delete(providerId.toLowerCase());
      if (LyricsPlusAPI.showToast) {
        const notFoundMsg = t('playerSourceUnavailable') || `No lyrics found from ${providerName}`;
        LyricsPlusAPI.showToast(notFoundMsg);
      }
      return false;
    }
  } catch (error) {
    console.warn("Failed to switch lyrics provider:", error);
    if (LyricsPlusAPI.showToast) {
      if (sameAppleSong(currentSong, activeLyricsSong())) LyricsPlusAPI.showToast(t('playerSourceSwitchFailed') || 'Could not switch lyrics source');
    }
    return false;
  } finally { stopProgress(); }
}

/**
 * Calls the LyricsPlusAPI display function with the standard argument set.
 */
function callDisplayLyricsAPI(lyrics, currentSong, displayMode) {
  LyricsPlusAPI.displayLyrics(
    lyrics,
    currentSong,
    displayMode,
    currentSettings,
    fetchAndDisplayLyrics,
    setCurrentDisplayModeAndRender,
    currentSettings.largerTextMode,
    0, // An unrelated AudioContext cannot calibrate Apple Music's output latency.
    switchLyricsProvider,
    saveLyricsOffset,
    getLyricsProviderContext,
    userOffsetMs
  );
}

/**
 * Renders the base lyrics immediately as a placeholder while additional data loads.
 * Shown only for new songs to avoid an empty state during async fetches.
 */
function renderPreliminaryBaseLyrics(baseLyrics, currentSong) {
  let lyrics = JSON.parse(JSON.stringify(baseLyrics));

  if (lyrics.type === "Word" && !currentSettings.wordByWord) {
    lyrics = convertWordLyricsToLine(lyrics);
  }

  lyrics.type = normalizeLyricsType(lyrics.type);
  callDisplayLyricsAPI(lyrics, currentSong, 'none');
}

/**
 * Renders the fully enriched lyrics with the resolved display mode.
 */
function renderFinalLyrics(lyrics, currentSong, displayMode) {
  lyrics.type = normalizeLyricsType(lyrics.type);

  if (LyricsPlusAPI.displayLyrics) {
    callDisplayLyricsAPI(lyrics, currentSong, displayMode);
  } else {
    console.error("displayLyrics is not available.");
  }
}

/**
 * Renders the lyrics with whatever translation and romanization data is currently available.
 * Manages loading indicator state based on whether any required request is still pending.
 */
async function updateAndRenderCombinedLyrics(currentSong, fetchId) {
  if (currentFetchMediaId !== fetchId || !lastBaseLyrics) return;

  const hasTranslationResponse = lastTranslationResponse?.success && lastTranslationResponse.translatedLyrics?.data?.some(line => line.translatedText || line.translation?.text);
  const hasSourceTranslation = lastBaseLyrics.data.some(line => line.translatedText || line.translation?.text || (typeof line.translation === 'string' && line.translation));
  const hasTranslation = hasSourceTranslation || hasTranslationResponse;
  const hasRomanizationResponse = lastRomanizationResponse?.success && lastRomanizationResponse.translatedLyrics?.data?.some(line => line.text?.trim() || line.chunk?.some(word => word.text?.trim()));
  const hasSourceRomanization = lastBaseLyrics.data.some(line => line.romanizedText || line.syllabus?.some(syl => syl.romanizedText));
  const hasRomanization = hasRomanizationResponse || hasSourceRomanization;

  let lyrics = combineLyricsData(
    lastBaseLyrics,
    hasTranslationResponse ? lastTranslationResponse.translatedLyrics : null,
    hasRomanizationResponse ? lastRomanizationResponse.translatedLyrics : null
  );

  const finalDisplayMode = determineFinalDisplayMode(currentDisplayMode, hasTranslation, hasRomanization);

  if (lyrics.type === "Word" && !currentSettings.wordByWord) {
    lyrics = convertWordLyricsToLine(lyrics);
  }

  const feedback = (needed, present, response) => !needed ? 'hidden' : present ? 'ready'
    : !response ? 'loading' : response.success ? 'unavailable' : 'error';
  lyrics.displayFeedback = {
    translation: feedback(['translate', 'both'].includes(currentDisplayMode), hasTranslation, lastTranslationResponse),
    romanization: feedback(['romanize', 'both'].includes(currentDisplayMode) || currentSettings.largerTextMode === 'romanization', hasRomanization, lastRomanizationResponse)
  };

  renderFinalLyrics(lyrics, currentSong, finalDisplayMode);

  lastKnownSongInfo = currentSong;
  lastProcessedDisplayMode = finalDisplayMode;

  const needsTranslation = currentDisplayMode === 'translate' || currentDisplayMode === 'both';
  const needsRomanization = currentDisplayMode === 'romanize' || currentDisplayMode === 'both' || currentSettings.largerTextMode === "romanization";
  const isTranslationPending = needsTranslation && !lastTranslationResponse && !hasSourceTranslation;
  const isRomanizationPending = needsRomanization && !lastRomanizationResponse && !hasSourceRomanization;

  if (LyricsPlusAPI.setTranslationLoading) {
    LyricsPlusAPI.setTranslationLoading(isTranslationPending || isRomanizationPending);
  }
}


/* =================================================================
   CORE LOGIC: FETCHING AND PROCESSING
   ================================================================= */

async function fetchAndDisplayLyrics(currentSong, isNewSong = false, forceReload = false) {
  if (!currentSong?.appleId || !sameAppleSong(currentSong, activeLyricsSong()) || !currentSettings.isEnabled) return;
  const songKey = String(currentSong.appleId);
  if (!shouldFetchLyrics(songKey, forceReload)) return;

  clearTimeout(lyricsFetchDebounceTimer);
  lyricsFetchDebounceTimer = setTimeout(() => {
    lyricsFetchDebounceTimer = null;
    lastRequestedSongKey = null;
  }, DEBOUNCE_TIME_MS);
  lastRequestedSongKey = songKey;

  const baseId = currentSong.appleId;
  // Changing display mode reuses the same lyrics lookup, including its pending
  // fallback upgrade. Force reloads and source/song changes still start a new one.
  const reuseRequest = !isNewSong && !forceReload && lastBaseLyrics
    && sameAppleSong(lastKnownSongInfo, currentSong) && currentFetchMediaId;
  const fetchId = reuseRequest || `${baseId}__${++fetchSessionCounter}`;
  if (!reuseRequest) {
    cancelLyricEnrichment();
    lastTranslationResponse = null;
    lastRomanizationResponse = null;
  }
  currentFetchMediaId = fetchId;

  try {
    const effectiveMode = resolveEffectiveMode(isNewSong, currentSong);
    currentDisplayMode = effectiveMode;

    const isDifferentSong = !sameAppleSong(lastKnownSongInfo, currentSong);
    if (isNewSong || isDifferentSong) {
      userSelectedProvider = null;
      availableProviders.clear();
      notFoundProviders.clear();
      userOffsetMs = 0;
      lastBaseLyrics = null;
      lastTranslationResponse = null;
      lastRomanizationResponse = null;
      lastKnownSongInfo = currentSong;
      loadAvailableProviders(currentSong, fetchId);
      await loadLyricsOffset(currentSong, fetchId);
      if (currentFetchMediaId !== fetchId) return;
    }

    const baseLyrics = await fetchBaseLyrics(currentSong, isNewSong, forceReload, fetchId);
    if (!baseLyrics) return;

    const displayMode = currentDisplayMode;
    const needsTranslation = displayMode === 'translate' || displayMode === 'both';
    const needsRomanization = displayMode === 'romanize' || displayMode === 'both' || currentSettings.largerTextMode === "romanization";

    const isMissingTranslation = needsTranslation && !lastTranslationResponse;
    const isMissingRomanization = needsRomanization && !lastRomanizationResponse;

    if (isNewSong) {
      renderPreliminaryBaseLyrics(baseLyrics, currentSong);
    }
    await updateAndRenderCombinedLyrics(currentSong, fetchId);

    if (currentFetchMediaId === fetchId && (isMissingTranslation || isMissingRomanization)) {
      if (LyricsPlusAPI.setTranslationLoading) LyricsPlusAPI.setTranslationLoading(true);
      const htmlLang = getLyricsTargetLanguage(currentSong);
      fetchAdditionalData(currentSong, displayMode, htmlLang, fetchId);
    }

  } catch (error) {
    console.warn('Error in fetchAndDisplayLyrics:', error);
    if (currentFetchMediaId === fetchId) {
      if (LyricsPlusAPI.displaySongError) LyricsPlusAPI.displaySongError();
    }
  }
}


/* =================================================================
   PUBLIC API AND RENDER TRIGGER
   ================================================================= */

function setCurrentDisplayModeAndRender(mode, overrideSongInfo) {
  if (!['none', 'translate', 'romanize', 'both'].includes(mode)) return;
  const song = overrideSongInfo || activeLyricsSong();
  if (!sameAppleSong(song, activeLyricsSong())) return;
  if (mode !== currentDisplayMode) cancelLyricEnrichment();
  currentDisplayMode = mode;
  if (song?.appleId) {
    updateSettings({ appleMusicDisplayMode: mode });
    storageLocalSet({ appleMusicDisplayMode: mode }).catch(error => {
      console.warn('Failed to save display mode:', error);
      LyricsPlusAPI.showToast?.(t('playerModeSaveFailed') || 'Could not save display mode. Try again.');
    });
  }

  if (song) {
    clearTimeout(settingsRefreshTimer);
    clearTimeout(lyricsFetchDebounceTimer); lyricsFetchDebounceTimer = null;
    const forceReload = settingsForceReload;
    settingsForceReload = false;
    fetchAndDisplayLyrics(song, false, forceReload);
  } else {
    console.error("Cannot update display mode: No song information available for refetch.");
    currentDisplayMode = 'none';
    if (LyricsPlusAPI.displaySongError) LyricsPlusAPI.displaySongError();
  }
}


/* =================================================================
   LIVE SETTINGS UPDATE LISTENER
   ================================================================= */

window.addEventListener('YOUPLUS_SETTINGS_UPDATED', ({ detail }) => {
  const changedKeys = detail?.changedKeys || [];
  if (!changedKeys.length) return;
  const translationChanged = enrichmentSettingsChanged(changedKeys, 'translate');
  const romanizationChanged = enrichmentSettingsChanged(changedKeys, 'romanize');
  const sourceChanged = changedKeys.some(key => ['appleMusicLyricsProviderOrder', 'appleMusicLyricsFallbackOrder'].includes(key));
  const languageChanged = changedKeys.includes('customTranslateTarget');
  const modeChanged = changedKeys.includes('appleMusicDisplayMode') && resolveEffectiveMode() !== currentDisplayMode;
  const largerTextChanged = changedKeys.includes('largerTextMode');
  const rerender = translationChanged || romanizationChanged || sourceChanged || languageChanged || modeChanged
    || changedKeys.some(key => ['wordByWord', 'largerTextMode', 'hidePhoneticDup', 'isEnabled'].includes(key));
  if (!currentSettings.isEnabled) { resetLyricsSession(); return; }
  if (!rerender) return;
  if (sourceChanged || languageChanged) currentFetchMediaId = null;
  if (modeChanged || sourceChanged || languageChanged) cancelLyricEnrichment();
  if (translationChanged || sourceChanged || languageChanged) {
    cancelLyricEnrichment('translate');
    lastTranslationResponse = null;
  }
  if (largerTextChanged) cancelLyricEnrichment('romanize');
  if (romanizationChanged || sourceChanged || languageChanged) {
    cancelLyricEnrichment('romanize');
    lastRomanizationResponse = null;
  }
  if (sourceChanged) {
    userSelectedProvider = null;
    availableProviders.clear();
    notFoundProviders.clear();
  }
  settingsForceReload ||= sourceChanged || languageChanged;
  clearTimeout(lyricsFetchDebounceTimer);
  lyricsFetchDebounceTimer = null;
  clearTimeout(settingsRefreshTimer);
  settingsRefreshTimer = setTimeout(() => {
    const song = activeLyricsSong();
    const forceReload = settingsForceReload;
    settingsForceReload = false;
    if (song) fetchAndDisplayLyrics(song, false, forceReload).catch(error => console.warn('YouLy+: settings refresh failed', error));
  }, 100);
});
