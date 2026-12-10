// ==================================================================================================
// CONSTANTS
// ==================================================================================================

export const CONFIG = {
  DB: {
    CACHE: { name: "LyricsCacheDB", version: 2, store: "lyrics" },
    TRANSLATIONS: { name: "TranslationsDB", version: 2, store: "translations" },
    LOCAL: { name: "LocalLyricsDB", version: 2, store: "localLyrics" },
    OFFSETS: { name: "LyricsOffsetDB", version: 1, store: "offsets" },
    DICTIONARY: { name: "DictionaryDB", version: 1, store: "dicts" }
  },

  CACHE_MAX_ENTRIES: 100,

  GEMINI: {
    MAX_RETRIES: 5,
    MIN_TEXT_SIMILARITY: 0.8
  },

  GOOGLE: {
    MAX_RETRIES: 3,
    RETRY_DELAY_MS: 500
  }
};

export const PROVIDERS = {
  LOCAL: 'local',
  GEMINI: 'gemini',
  GOOGLE: 'google',
  OPENROUTER: 'openrouter',
  DEEPL: 'deepl',
  DEEPL_KEYLESS: 'deepl-keyless',
  OFFLINE: 'offline'
};

export const MESSAGE_TYPES = {
  FETCH_LYRICS: 'FETCH_LYRICS',
  RESET_CACHE: 'RESET_CACHE',
  GET_CACHED_SIZE: 'GET_CACHED_SIZE',
  TRANSLATE_LYRICS: 'TRANSLATE_LYRICS',
  CANCEL_LYRICS_ENRICHMENT: 'CANCEL_LYRICS_ENRICHMENT',
  UPLOAD_LOCAL_LYRICS: 'UPLOAD_LOCAL_LYRICS',
  GET_LOCAL_LYRICS_LIST: 'GET_LOCAL_LYRICS_LIST',
  DELETE_LOCAL_LYRICS: 'DELETE_LOCAL_LYRICS',
  FETCH_LOCAL_LYRICS: 'FETCH_LOCAL_LYRICS',
  FETCH_IMAGE: 'FETCH_IMAGE',
  SAVE_LYRICS_OFFSET: 'SAVE_LYRICS_OFFSET',
  GET_LYRICS_OFFSET: 'GET_LYRICS_OFFSET',
  SWITCH_LYRICS_PROVIDER: 'SWITCH_LYRICS_PROVIDER',
  GET_AVAILABLE_PROVIDERS: 'GET_AVAILABLE_PROVIDERS',
  GET_DICTIONARY_STATUS: 'GET_DICTIONARY_STATUS',
  DOWNLOAD_DICTIONARY: 'DOWNLOAD_DICTIONARY',
  DELETE_DICTIONARY: 'DELETE_DICTIONARY'
};
