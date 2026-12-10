import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { AnimatePresence, MotionConfig, motion, useIsPresent } from 'framer-motion';
import { atom, createStore, Provider, useAtomValue } from 'jotai';
import { PrebuiltLyricPlayer, lyricPlaybackReadyAtom, lyricClockSampleAtom, lyricSeekPositionAtom } from '../../vendor/amll/packages/react-full/src/components/PrebuiltLyricPlayer';
import { ToggleIconButton } from '../../vendor/amll/packages/react-full/src/components/ToggleIconButton';
import PlayIcon from '../../vendor/amll/packages/react-full/src/components/PrebuiltLyricPlayer/icon_play.svg?react';
import StarIcon from '../../vendor/amll/packages/react-full/src/components/ToggleIconButton/star.svg?react';
import StarFilledIcon from '../../vendor/amll/packages/react-full/src/components/ToggleIconButton/star_filled.svg?react';
import TrashIcon from '../../vendor/amll/packages/react-full/src/components/IconButton/trash.svg?react';
import * as data from '../../vendor/amll/packages/react-full/src/states/dataAtoms';
import * as callbacks from '../../vendor/amll/packages/react-full/src/states/callbacks';
import * as config from '../../vendor/amll/packages/react-full/src/states/configAtoms';
import * as controls from '../../vendor/amll/packages/react-full/src/states/controlsAtoms';
import { convertLyrics, getPlainLyrics, seekPosition } from './lyricsAdapter.mjs';
import { LyricPlaybackClock } from './lyricPlaybackClock.mjs';
import { filterOpeningCredits } from './openingCredits.mjs';
import { createPerformanceDiagnostics } from './performanceDiagnostics.mjs';
import { playerFontFamily } from '../../src/lib/playerFont.js';
import { createImportedFontLoader } from '../../src/lib/importedPlayerFont.js';
import { parseAMLLLyrics } from '../../src/background/utils/amllParser.js';
import hlsModuleUrl from 'hls.js/dist/hls.light.min.mjs?url&no-inline';
import './player.css';

const COVER_VIDEO_START_TIMEOUT = 12000;
const COVER_VIDEO_STALL_TIMEOUT = 4500;
const PLAYER_CURSOR_IDLE_DELAY = 3000;
const SEEK_CONFIRMATION_GRACE_MS = 1000;
const SEEK_POSITION_TOLERANCE_SECONDS = 0.15;

function coverVideoUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'mvod.itunes.apple.com' || url.port
      || url.username || url.password || !/\.m3u8$/i.test(url.pathname)) return null;
    return url.href;
  } catch (_) { return null; }
}

function stopCoverVideoRun(run) {
  if (!run || run.stopped) return;
  run.stopped = true;
  run.layer?.setAttribute('data-ready', 'false');
  clearTimeout(run.startTimer);
  clearInterval(run.watchdog);
  clearTimeout(run.fallbackTimer);
  if (run.fallbackFrame != null) {
    try { cancelAnimationFrame(run.fallbackFrame); } catch (_) { /* Already released. */ }
  }
  if (run.frameCallback != null && typeof run.video?.cancelVideoFrameCallback === 'function') {
    try { run.video.cancelVideoFrameCallback(run.frameCallback); } catch (_) { /* Already released. */ }
  }
  for (const cleanup of run.cleanups.splice(0)) {
    try { cleanup(); } catch (_) { /* Continue releasing the remaining resources. */ }
  }
  try { run.hls?.destroy(); } catch (_) { /* The media element is released below. */ }
  const video = run.video;
  if (video) {
    try { video.pause(); } catch (_) { /* Already detached. */ }
    try { video.removeAttribute('src'); } catch (_) { /* Already detached. */ }
    try { video.load(); } catch (_) { /* Already detached. */ }
  }
}

function CoverVideoOverlay({ songId, sendCommand, controllerRef }) {
  const videoRef = useRef(null);
  const layerRef = useRef(null);
  const runRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [reducedMotion, setReducedMotion] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);

  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    update();
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  useEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => {
      setReducedMotion(media.matches);
    };
    if (media.addEventListener) media.addEventListener('change', update);
    else media.addListener?.(update);
    return () => {
      if (media.removeEventListener) media.removeEventListener('change', update);
      else media.removeListener?.(update);
    };
  }, []);

  useEffect(() => {
    const controller = { disable() {
      const run = runRef.current;
      runRef.current = null;
      stopCoverVideoRun(run);
      setReady(false);
    } };
    controllerRef.current = controller;
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [controllerRef]);

  useEffect(() => {
    setReady(false);
    const video = videoRef.current;
    if (!visible || reducedMotion || typeof sendCommand !== 'function' || !video) return undefined;

    const run = {
      video, layer: layerRef.current, hls: null, stopped: false, ready: false, startTimer: null, watchdog: null,
      frameCallback: null, fallbackFrame: null, fallbackTimer: null, cleanups: [], lastTime: -1, lastProgress: 0,
    };
    runRef.current = run;
    const listen = (target, type, handler) => {
      target.addEventListener(type, handler);
      run.cleanups.push(() => target.removeEventListener(type, handler));
    };
    const live = () => !run.stopped && runRef.current === run;
    const fail = () => {
      if (!live()) return;
      runRef.current = null;
      stopCoverVideoRun(run);
      setReady(false);
    };
    const play = () => {
      if (!live() || !video.paused) return;
      const result = video.play();
      result?.catch?.(error => { if (error?.name !== 'AbortError') fail(); });
    };
    const cancelFrameWait = () => {
      if (run.frameCallback != null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(run.frameCallback); } catch (_) { /* Already released. */ }
      }
      run.frameCallback = null;
      if (run.fallbackFrame != null) {
        try { cancelAnimationFrame(run.fallbackFrame); } catch (_) { /* Already released. */ }
      }
      run.fallbackFrame = null;
      clearTimeout(run.fallbackTimer);
      run.fallbackTimer = null;
    };
    const markReady = () => {
      if (!live() || run.ready || video.readyState < 2 || !video.videoWidth) return;
      run.ready = true;
      cancelFrameWait();
      clearTimeout(run.startTimer);
      run.startTimer = null;
      run.lastTime = video.currentTime;
      run.lastProgress = performance.now();
      run.watchdog = setInterval(() => {
        if (!live()) return;
        const now = performance.now();
        if (video.currentTime !== run.lastTime) {
          run.lastTime = video.currentTime;
          run.lastProgress = now;
        } else if (now - run.lastProgress > COVER_VIDEO_STALL_TIMEOUT) {
          fail();
        }
      }, 1000);
      setReady(true);
    };
    const scheduleFallback = () => {
      if (!live() || run.ready || run.fallbackFrame != null || run.fallbackTimer != null) return;
      run.fallbackFrame = requestAnimationFrame(() => {
        run.fallbackFrame = null;
        if (!live() || run.ready) return;
        if (!video.paused && video.readyState >= 2 && video.videoWidth) { markReady(); return; }
        run.fallbackTimer = setTimeout(() => {
          run.fallbackTimer = null;
          if (live() && !run.ready && !video.paused && video.readyState >= 2 && video.videoWidth) markReady();
        }, 120);
      });
    };
    const requestFrame = () => {
      if (!live() || run.ready) return;
      if (run.frameCallback == null && typeof video.requestVideoFrameCallback === 'function') {
        run.frameCallback = video.requestVideoFrameCallback(() => {
          run.frameCallback = null;
          if (!live()) return;
          markReady();
          if (!run.ready) requestFrame();
        });
      }
      scheduleFallback();
    };

    run.startTimer = setTimeout(fail, COVER_VIDEO_START_TIMEOUT);
    listen(video, 'playing', requestFrame);
    listen(video, 'loadeddata', requestFrame);
    listen(video, 'loadedmetadata', play);
    listen(video, 'error', fail);

    (async () => {
      try {
        let result;
        try { result = await sendCommand('coverVideo', songId); } catch (_) { fail(); return; }
        if (!live()) return;
        const url = coverVideoUrl(result);
        if (!url) { fail(); return; }

        let hlsModule = null;
        try { hlsModule = await import(/* @vite-ignore */ hlsModuleUrl); } catch (_) { /* Native HLS may still work. */ }
        if (!live()) return;
        const HlsClass = hlsModule?.default || hlsModule?.Hls;
        let supported = false;
        try { supported = typeof HlsClass?.isSupported === 'function' && HlsClass.isSupported(); } catch (_) { /* Try native HLS. */ }

        if (supported) {
          const events = hlsModule?.Events || {};
          const hls = new HlsClass({
            enableWorker: false, lowLatencyMode: false, capLevelToPlayerSize: true,
            maxBufferLength: 8, maxMaxBufferLength: 16, maxBufferSize: 8 * 1024 * 1024, backBufferLength: 8,
          });
          run.hls = hls;
          const onError = (_event, data) => { if (data?.fatal) fail(); };
          hls.on(events.ERROR || 'hlsError', onError);
          run.cleanups.push(() => {
            try { hls.off(events.ERROR || 'hlsError', onError); } catch (_) { /* Destroyed below. */ }
          });
          hls.loadSource(url);
          hls.attachMedia(video);
          return;
        }

        if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = url;
          play();
        } else {
          fail();
        }
      } catch (_) {
        fail();
      }
    })();

    return () => {
      if (runRef.current === run) runRef.current = null;
      stopCoverVideoRun(run);
    };
  }, [visible, reducedMotion, songId, sendCommand]);

  if (!visible || reducedMotion) return null;
  return <div ref={layerRef} className="lyplus-amll-cover-video-layer" data-ready={ready ? 'true' : 'false'} aria-hidden="true">
    <video ref={videoRef} className="lyplus-amll-cover-video" autoPlay muted loop playsInline preload="auto" crossOrigin="anonymous" />
  </div>;
}

function AppleTranslateIcon() {
  const uid = useId();
  const backMask = `${uid}-back`;
  const frontMask = `${uid}-front`;
  const frontBubble = 'M12.4 9.5H19C20.55 9.5 21.8 10.75 21.8 12.3V16.1C21.8 17.65 20.55 18.9 19 18.9H18.45L19.9 21.15C20.1 21.45 19.75 21.8 19.45 21.6L16.35 18.9H12.4C10.85 18.9 9.6 17.65 9.6 16.1V12.3C9.6 10.75 10.85 9.5 12.4 9.5Z';
  const backBubble = 'M5 3.1H11.6C13.15 3.1 14.4 4.35 14.4 5.9V9.7C14.4 11.25 13.15 12.5 11.6 12.5H7.65L4.55 15.2C4.25 15.4 3.9 15.05 4.1 14.75L5.55 12.5H5C3.45 12.5 2.2 11.25 2.2 9.7V5.9C2.2 4.35 3.45 3.1 5 3.1Z';
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <defs>
      <mask id={backMask}>
        <rect width="24" height="24" fill="white" />
        <path d={frontBubble} fill="black" stroke="black" strokeWidth="2.4" strokeLinejoin="round" />
      </mask>
      <mask id={frontMask}>
        <rect width="24" height="24" fill="white" />
        <path d="M15.7 11.2V12.3M12.75 12.45H18.65M17.2 12.5C16.75 14.35 15.55 15.85 13.45 16.8M14.2 13C14.95 14.65 16.25 15.9 18.05 16.8" stroke="black" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </mask>
    </defs>
    <g mask={`url(#${backMask})`}>
      <path d={backBubble} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M5.55 10.1L7.55 5.2L9.55 10.1M6.2 8.65H8.9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </g>
    <path d={frontBubble} fill="currentColor" mask={`url(#${frontMask})`} />
  </svg>;
}

const POPOVER_SPRING = { type: 'spring', stiffness: 460, damping: 32, mass: 0.72 };
const POPOVER_EXIT = { duration: 0.15, ease: [0.32, 0.72, 0, 1] };
const MENU_HEIGHT_SPRING = { type: 'spring', stiffness: 320, damping: 32, mass: 0.85 };
const MENU_PAGE_SPRING = { type: 'spring', stiffness: 340, damping: 33, mass: 0.82 };
const MENU_PAGE_VARIANTS = {
  enter: direction => ({ x: direction > 0 ? 22 : -22, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: direction => ({ x: direction > 0 ? -22 : 22, opacity: 0 }),
};

function AnimatedCheck({ checked }) {
  return <span className="lyplus-amll-menu-check" data-checked={checked ? 'true' : 'false'} aria-hidden="true">
    <svg viewBox="0 0 16 16" fill="none">
      <motion.path
        d="m3.2 8.3 3 3.1 6.6-6.7"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={false}
        animate={checked ? { pathLength: 1, opacity: 1 } : { pathLength: 0, opacity: 0 }}
        transition={checked
          ? { pathLength: { type: 'spring', stiffness: 460, damping: 32, mass: 0.65 }, opacity: { duration: 0.1 } }
          : { pathLength: { duration: 0.11, ease: 'easeIn' }, opacity: { duration: 0.1 } }}
      />
    </svg>
  </span>;
}

function AnimatedMenuPage({ direction, onPresentNode, children }) {
  const isPresent = useIsPresent();
  const pageRef = useRef(null);

  useLayoutEffect(() => {
    if (isPresent && pageRef.current) onPresentNode(pageRef.current);
  }, [isPresent, onPresentNode]);

  return <motion.div
    ref={pageRef}
    className="lyplus-amll-menu-page"
    data-exiting={!isPresent ? 'true' : undefined}
    custom={direction}
    variants={MENU_PAGE_VARIANTS}
    initial="enter"
    animate="center"
    exit="exit"
    transition={MENU_PAGE_SPRING}
  >
    {children}
  </motion.div>;
}

function AnimatedMenuBody({ pageKey, direction, maxHeight, children }) {
  const initialPageRef = useRef(pageKey);
  const [activeNode, setActiveNode] = useState(null);
  const [height, setHeight] = useState(null);
  const [readyToAnimate, setReadyToAnimate] = useState(false);

  const handlePresentNode = useCallback(node => {
    setActiveNode(node);
  }, []);

  useLayoutEffect(() => {
    if (!activeNode) return;
    const update = () => {
      const next = Math.min(Math.ceil(activeNode.scrollHeight), maxHeight);
      if (next > 0) setHeight(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(activeNode);
    return () => observer.disconnect();
  }, [activeNode, maxHeight]);

  useEffect(() => {
    if (readyToAnimate || height === null) return;
    const id = requestAnimationFrame(() => setReadyToAnimate(true));
    return () => cancelAnimationFrame(id);
  }, [readyToAnimate, height]);

  const animateHeight = readyToAnimate || pageKey !== initialPageRef.current;

  return <motion.div
    className="lyplus-amll-menu-viewport"
    style={{ maxHeight, '--lyplus-menu-max-height': `${maxHeight}px` }}
    initial={false}
    animate={height !== null ? { height } : undefined}
    transition={animateHeight ? MENU_HEIGHT_SPRING : { duration: 0 }}
  >
    <AnimatePresence initial={false} custom={direction}>
      <AnimatedMenuPage key={pageKey} direction={direction} onPresentNode={handlePresentNode}>
        {children}
      </AnimatedMenuPage>
    </AnimatePresence>
  </motion.div>;
}

const MENU_ICONS = {
  chevronRight: <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  chevronLeft: <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M10 3.5 5.5 8 10 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  reload: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M16 10a6 6 0 1 1-1.55-4.05M16 4v3.2h-3.2" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  importFile: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M10 12.75V3.75m0 0-3.25 3.25M10 3.75l3.25 3.25M3.75 13v1.75a1.5 1.5 0 0 0 1.5 1.5h9.5a1.5 1.5 0 0 0 1.5-1.5V13" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  exportFile: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M10 3.75v9m0 0-3.25-3.25M10 12.75l3.25-3.25M3.75 13v1.75a1.5 1.5 0 0 0 1.5 1.5h9.5a1.5 1.5 0 0 0 1.5-1.5V13" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  nativePlayer: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M11.25 3.75h5v5m0-5-6.5 6.5M15.75 12v2.75a1.5 1.5 0 0 1-1.5 1.5h-9a1.5 1.5 0 0 1-1.5-1.5v-9a1.5 1.5 0 0 1 1.5-1.5H8" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  minus: <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>,
  plus: <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>,
  addToLibrary: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M10 3v14M3 10h14" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
  </svg>,
  addToPlaylist: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M2.75 6h6.75M2.75 10.25h14.5M2.75 14.5h14.5M14.75 3.25v5.25M12.15 5.85h5.2" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
  </svg>,
  createStation: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <circle cx="5.25" cy="10" r="1.8" fill="currentColor" />
    <path d="M9.1 7a4.3 4.3 0 0 1 0 6M12.1 4.8a7.4 7.4 0 0 1 0 10.4M15.1 2.9a10.2 10.2 0 0 1 0 14.2" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
  </svg>,
  suggestLess: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M14.25 3.5h2a1.35 1.35 0 0 1 1.35 1.35v5.7a1.35 1.35 0 0 1-1.35 1.35h-2m0-8.4v8.4m0-8.4H6.85a1.85 1.85 0 0 0-1.8 1.4l-1.2 4.85A1.6 1.6 0 0 0 5.4 11.7h3.6l-.55 3.1a1.3 1.3 0 0 0 2.42.92l3.38-4.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  suggestLessFilled: <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
    <path d="M15 3h1.25a1.85 1.85 0 0 1 1.85 1.85v5.7a1.85 1.85 0 0 1-1.85 1.85H15a.8.8 0 0 1-.8-.8V3.8a.8.8 0 0 1 .8-.8Zm-2.25.5a.8.8 0 0 1 .8.8v7.15a.8.8 0 0 1-.18.51l-3.2 3.9a1.85 1.85 0 0 1-3.28-1.45l.42-2.25H5.4a2.15 2.15 0 0 1-2.09-2.64l1.2-4.85A2.4 2.4 0 0 1 6.85 3.5h5.9Z" />
  </svg>,
  share: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M10 12.75V2.75m0 0-3.5 3.5M10 2.75l3.5 3.5M4.25 9.5v5.75a1.6 1.6 0 0 0 1.6 1.6h8.3a1.6 1.6 0 0 0 1.6-1.6V9.5" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
  copyLink: <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="m7.9 12.1 4.2-4.2M6.75 8.5 4.7 10.55a3.15 3.15 0 0 0 4.45 4.45l2.05-2.05m1.85-1.45 2.25-2.25a3.15 3.15 0 1 0-4.45-4.45L8.6 7.05" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
};

function resolveMenuPopoverLayout(playerEl, anchorEl, popoverEl) {
  const playerRect = playerEl.getBoundingClientRect();
  const edge = 16;
  const gap = 8;
  const width = popoverEl?.offsetWidth || Math.min(232, Math.max(200, playerRect.width - edge * 2));
  const naturalHeight = popoverEl?.scrollHeight || 340;
  const anchorRect = anchorEl?.isConnected && anchorEl.getClientRects().length ? anchorEl.getBoundingClientRect() : null;
  if (!anchorRect || !playerRect.width || !playerRect.height) {
    const maxHeight = Math.max(180, playerRect.height - edge * 2);
    const height = Math.min(naturalHeight, maxHeight);
    return {
      left: Math.max(edge, Math.round((playerRect.width - width) / 2)),
      top: Math.max(edge, Math.round((playerRect.height - height) / 2)),
      maxHeight,
      side: 'above',
      originX: '50%',
      originY: '50%',
    };
  }
  const anchorLeft = anchorRect.left - playerRect.left;
  const anchorRight = anchorRect.right - playerRect.left;
  const anchorTop = anchorRect.top - playerRect.top;
  const anchorBottom = anchorRect.bottom - playerRect.top;
  const anchorCenterX = (anchorLeft + anchorRight) / 2;
  const spaceAbove = anchorTop - edge - gap;
  const spaceBelow = playerRect.height - anchorBottom - edge - gap;
  const openAbove = spaceAbove >= Math.min(naturalHeight, 260) || spaceAbove >= spaceBelow;
  const preferRightExpand = anchorCenterX < playerRect.width * 0.58;
  const rawLeft = preferRightExpand ? anchorLeft - 6 : anchorRight - width;
  const left = Math.round(Math.max(edge, Math.min(rawLeft, playerRect.width - width - edge)));
  const originX = `${Math.round(Math.max(16, Math.min(width - 16, anchorCenterX - left)))}px`;
  if (openAbove) {
    const bottom = Math.round(Math.max(edge, playerRect.height - anchorTop + gap));
    const maxHeight = Math.max(180, Math.round(playerRect.height - bottom - edge));
    return { left, bottom, maxHeight, side: 'above', originX, originY: '100%' };
  }
  const top = Math.round(Math.max(edge, anchorBottom + gap));
  const maxHeight = Math.max(180, Math.round(playerRect.height - top - edge));
  return { left, top, maxHeight, side: 'below', originX, originY: '0%' };
}

function formatQueueDuration(seconds) {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return '';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${minutes}:${String(secs).padStart(2, '0')}`;
}

const QueueEqualizer = React.memo(function QueueEqualizer() {
  const playing = useAtomValue(data.musicPlayingAtom);
  return <span className="lyplus-amll-queue-eq" data-playing={playing ? 'true' : 'false'} aria-hidden="true"><i /><i /><i /></span>;
});

function revealCurrentQueueItem(scroll, behavior = 'instant', keepNearAnchor = false) {
  if (!scroll) return;
  const item = scroll.querySelector('li[aria-current="true"]');
  const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
  const anchor = item ? Math.min(maxTop, Math.max(0, item.offsetTop - scroll.clientHeight * .08)) : scroll.scrollTop;
  const top = keepNearAnchor && Math.abs(scroll.scrollTop - anchor) <= 8 ? scroll.scrollTop : anchor;
  scroll.scrollTo({ top, behavior });
}

function visibleQueueRows(scroll) {
  const viewport = scroll.getBoundingClientRect();
  const rows = [];
  for (const row of scroll.querySelectorAll('.lyplus-amll-queue > li[data-row-key]')) {
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
      rows.push({ row, top: bounds.top - viewport.top });
    }
  }
  return rows;
}

function animateQueueRows(scroll, beforeRects) {
  const rows = visibleQueueRows(scroll).filter(({ row }) => row.getAttribute('aria-current') !== 'true').slice(0, 14);
  const easing = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const animations = [];
  let enterIndex = 0;
  for (const { row, top } of rows) {
    const beforeTop = beforeRects.get(row.dataset.rowKey);
    const dy = beforeTop === undefined ? null : beforeTop - top;
    if (dy !== null && Math.abs(dy) < 1) continue;
    if (dy !== null && Math.abs(dy) <= 320) {
      animations.push(row.animate([
        { transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' },
      ], { duration: 280, easing }));
    } else {
      animations.push(row.animate([
        { opacity: 0.25, transform: 'translateY(6px) scale(0.988)' },
        { opacity: 1, transform: 'translateY(0) scale(1)' },
      ], { duration: 240, delay: Math.min(enterIndex++, 10) * 8, easing, fill: 'backwards' }));
    }
  }
  return animations;
}

export function createPlayer(host, options = {}) {
  const store = createStore();
  const viewAtom = atom({
    status: 'loading', menu: false, menuPage: 'main', menuDirection: 1, menuLayout: null, translateMenu: false, toast: '', displayMode: 'none', providers: [], offset: 0,
    backgroundRenderer: 'mesh', coverSongId: '', coverVideoEnabled: false, lightweight: false,
    translating: false, connected: false, queueOpen: false, queueLoading: false, queueError: false,
    queue: { position: 0, items: [], canSelect: false }, queueMotion: null, queuePlayingIndex: null, displayFeedback: {},
    isFavorited: null, canFavorite: false, favoriteBusy: false,
    isSuggestedLess: null, canSuggestLess: false, suggestLessBusy: false,
    inLibrary: null, canLibrary: false, libraryBusy: false,
    stationBusy: false, songUrl: '',
    playlists: [], playlistsLoading: false, playlistsError: '', playlistBusy: false, newPlaylistName: '',
    presentation: 'compact', targetExpanded: false, fullMounted: false,
  });
  let root = null;
  let destroyed = false;
  let toastTimer;
  let lastArgs;
  let song = {};
  let settings = {};
  let offset = 0;
  let position = 0;
  let playback = {};
  let lastSampleSequence = -1;
  let lastTimelineRevision = null;
  let lastSeekRevision = 0;
  const lyricClock = new LyricPlaybackClock();
  let pendingLyricSeek = null;
  let lyricSeekTimer;
  let snapshotRequestAt = -Infinity;
  let snapshotRequestPending = false;
  let diagnosticReport;
  let downloadURL;
  let downloadTimer;
  let localLyricsBusy = false;
  let queueRequest = 0;
  let queueOpening = false;
  let queueSelecting = false;
  let cancelQueueAnimations;
  let lastQueueRevision;
  let panelTrigger = null;
  let favoriteRequest = 0;
  let playlistsRequest = 0;
  let stationRequest = 0;
  const coverRef = { current: null };
  const coverVideoControllerRef = { current: null };
  const playerRootRef = { current: null };
  const queueScrollRef = { current: null };
  const menuAnchorRef = { current: null };
  const reducedQueueMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const supportsQueueAnimation = typeof Element.prototype.animate === 'function';
  const revokeCoverVideo = () => {
    coverVideoControllerRef.current?.disable();
    if (!destroyed) patchView({ coverVideoEnabled: false });
  };
  const PLAYER_QUEUE_PANEL_ID = 'lyplus-amll-queue-panel';
  let openingArtwork = null;
  let visible = !document.hidden;
  let settledExpanded = false;
  let preparedPresentation = null;
  let presentationFrame = 0;
  let latestPresentationRevision = -1;
  let measuredViewport = '';
  let playerCursorTimer;
  let playerCursorDragging = false;
  const presentationViewport = () => innerWidth + 'x' + innerHeight;

  function holdPlayerCursorVisible() {
    clearTimeout(playerCursorTimer);
    playerCursorTimer = undefined;
    playerRootRef.current?.removeAttribute('data-pointer-idle');
  }

  function resetPlayerCursorIdle() {
    holdPlayerCursorVisible();
    const player = playerRootRef.current;
    const currentView = store.get(viewAtom);
    if (!player || destroyed || !visible || document.hidden || playerCursorDragging
      || !currentView.targetExpanded || currentView.menu || currentView.translateMenu) return;
    playerCursorTimer = setTimeout(() => {
      playerCursorTimer = undefined;
      const currentPlayer = playerRootRef.current;
      const latestView = store.get(viewAtom);
      if (destroyed || !visible || document.hidden || playerCursorDragging
        || !latestView.targetExpanded || latestView.menu || latestView.translateMenu) return;
      currentPlayer?.setAttribute('data-pointer-idle', 'true');
    }, PLAYER_CURSOR_IDLE_DELAY);
  }

  function stopPlayerCursorIdle() {
    playerCursorDragging = false;
    holdPlayerCursorVisible();
  }

  function clearPresentationPreparation() {
    cancelAnimationFrame(presentationFrame);
    presentationFrame = 0;
    preparedPresentation = null;
  }

  function readCoverRect() {
    const cover = coverRef.current;
    if (!cover?.isConnected) return null;
    const { left, top, width, height } = cover.getBoundingClientRect();
    const style = getComputedStyle(cover);
    if (width <= 0 || height <= 0 || style.visibility !== 'visible') return null;
    return { left, top, width, height };
  }

  function preparePresentation(expanded, revision) {
    if (destroyed || typeof expanded !== 'boolean' || !Number.isSafeInteger(revision) || revision < 0) return false;
    if (revision <= latestPresentationRevision) return false;
    latestPresentationRevision = revision;
    clearPresentationPreparation();
    const viewport = presentationViewport();
    preparedPresentation = { revision, expanded, viewport };
    if (!expanded) {
      diagnostics.finish('collapsed');
      closePanels(false);
      coverVideoControllerRef.current?.disable();
      stopPlayerCursorIdle();
    }
    flushSync(() => patchView({
      fullMounted: true,
      targetExpanded: expanded,
      coverVideoEnabled: false,
      presentation: 'preparing',
    }));
    const publishGeometry = () => {
      presentationFrame = 0;
      if (destroyed || preparedPresentation?.revision !== revision) return;
      if (viewport !== presentationViewport()) { invalidatePresentation(); return; }
      measuredViewport = viewport;
      options.onPresentationPrepared?.(revision, readCoverRect());
    };
    // A reopen at the same size can measure the mounted layout immediately.
    // Waiting on the still-hidden frame's animation callbacks can skip the opening entirely.
    if (expanded && viewport === measuredViewport) publishGeometry();
    else {
      presentationFrame = requestAnimationFrame(() => {
        presentationFrame = requestAnimationFrame(publishGeometry);
      });
    }
    return true;
  }

  function invalidatePresentation() {
    const revision = preparedPresentation?.revision;
    if (revision === undefined) return;
    clearPresentationPreparation();
    options.onPresentationInvalidated?.(revision);
  }

  function settlePresentation(expanded, revision) {
    if (destroyed || typeof expanded !== 'boolean' || !Number.isSafeInteger(revision) || revision < 0) return false;
    if (revision < latestPresentationRevision) return false;
    latestPresentationRevision = revision;
    if (!expanded && preparedPresentation?.expanded !== false) {
      diagnostics.finish('collapsed');
      closePanels(false);
      coverVideoControllerRef.current?.disable();
    }
    clearPresentationPreparation();
    settledExpanded = expanded;
    flushSync(() => {
      store.set(config.isLyricPageOpenedAtom, expanded && visible && !document.hidden);
      patchView({
        presentation: expanded ? 'expanded' : 'compact', targetExpanded: expanded, fullMounted: true,
        coverVideoEnabled: expanded,
      });
    });
    if (destroyed || latestPresentationRevision !== revision || settledExpanded !== expanded) return true;
    options.onPresentationSettled?.(expanded, revision);
    if (expanded && document.hasFocus()) playerRootRef.current?.focus({ preventScroll: true });
    return true;
  }

  function onLayoutChange() {
    if (preparedPresentation?.viewport !== presentationViewport()) invalidatePresentation();
  }

  const patchView = (patch) => {
    const previous = store.get(viewAtom);
    if (Object.keys(patch).some(key => !Object.is(previous[key], patch[key]))) store.set(viewAtom, { ...previous, ...patch });
  };
  const label = (key, fallback) => {
    const translated = options.translate?.(key);
    return translated && translated !== key ? translated : fallback;
  };
  const songIdentity = info => info?.appleId || `${info?.title || ''}-${info?.artist || ''}-${info?.album || ''}`;
  const findMenuAnchor = () => {
    const player = playerRootRef.current;
    if (!player) return null;
    let anchor = menuAnchorRef.current;
    if (!anchor?.isConnected || !anchor.getClientRects().length || getComputedStyle(anchor).opacity === '0') {
      anchor = [...player.querySelectorAll('[data-lyplus-menu-trigger="true"]')].find(el => {
        if (!el.getClientRects().length) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && Number(style.opacity) > 0.05;
      }) || null;
      if (anchor) menuAnchorRef.current = anchor;
    }
    return anchor;
  };
  const navigateMenu = (page, direction = 1) => patchView({ menuPage: page, menuDirection: direction });
  const closePopovers = (restoreFocus = false) => {
    const target = panelTrigger;
    panelTrigger = null;
    patchView({ menu: false, translateMenu: false });
    if (restoreFocus) requestAnimationFrame(() => {
      if (target?.isConnected) target.focus({ preventScroll: true });
      else playerRootRef.current?.focus({ preventScroll: true });
    });
  };
  const closePanels = (restoreFocus = true) => {
    queueRequest++;
    queueOpening = false;
    const target = panelTrigger;
    panelTrigger = null;
    patchView({ menu: false, translateMenu: false, queueOpen: false, queueLoading: false, queueError: false });
    if (restoreFocus) requestAnimationFrame(() => {
      if (target?.isConnected) target.focus({ preventScroll: true });
      else playerRootRef.current?.focus({ preventScroll: true });
    });
  };
  const rememberPanelTrigger = () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) panelTrigger = active;
  };
  const toggleMenu = (event) => {
    const current = store.get(viewAtom);
    const fromPointer = event?.detail > 0;
    if (current.menu) {
      closePopovers(!fromPointer);
      if (fromPointer) playerRootRef.current?.focus({ preventScroll: true });
      return;
    }
    if (event?.currentTarget instanceof HTMLElement) {
      menuAnchorRef.current = event.currentTarget;
      panelTrigger = fromPointer ? null : event.currentTarget;
    } else {
      rememberPanelTrigger();
    }
    if (fromPointer) playerRootRef.current?.focus({ preventScroll: true });
    holdPlayerCursorVisible();
    const player = playerRootRef.current;
    const menuLayout = player ? resolveMenuPopoverLayout(player, findMenuAnchor(), null) : current.menuLayout;
    patchView({ menu: true, menuPage: 'main', menuDirection: 1, menuLayout, translateMenu: false });
  };
  const toggleTranslateMenu = (event) => {
    const current = store.get(viewAtom);
    const fromPointer = event?.detail > 0;
    if (current.translateMenu) {
      closePopovers(!fromPointer);
      if (fromPointer) playerRootRef.current?.focus({ preventScroll: true });
      return;
    }
    if (event?.currentTarget instanceof HTMLElement) panelTrigger = fromPointer ? null : event.currentTarget;
    else rememberPanelTrigger();
    if (fromPointer) playerRootRef.current?.focus({ preventScroll: true });
    holdPlayerCursorVisible();
    patchView({ translateMenu: true, menu: false });
  };
  async function refreshQueueTitleFixes(queue, request) {
    const mode = queue.titleFixMode;
    if (!mode || mode !== settings.appleMusicTitleCorrection) return;
    const songs = queue.items
      .filter(item => item.appleId && !Object.hasOwn(queue.titleFixes, item.appleId))
      .map(({ appleId, title, artist }) => ({ appleId, title, artist }));
    if (!songs.length) return;
    try {
      const corrections = await options.sendCommand?.('queueTitleFix', { mode, songs });
      if (destroyed || request !== queueRequest || store.get(viewAtom).queue !== queue || mode !== settings.appleMusicTitleCorrection) return;
      if (corrections && Object.keys(corrections).length) {
        patchView({ queue: { ...queue, titleFixes: { ...queue.titleFixes, ...corrections } } });
      }
    } catch (_) { /* Catalog metadata is optional for queue playback. */ }
  }
  async function refreshQueue() {
    const current = store.get(viewAtom);
    if (destroyed || !current.queueOpen) return;
    const request = ++queueRequest;
    const requestedSong = songIdentity(song);
    patchView({ queueLoading: true, queueError: false });
    try {
      const result = await options.sendCommand?.('queue');
      if (destroyed || request !== queueRequest || !store.get(viewAtom).queueOpen || songIdentity(song) !== requestedSong) return;
      if (!result || !Array.isArray(result.items)) throw new Error('Invalid queue response');
      const items = result.items;
      const queue = {
        ...result, items, position: Number(result.position) || 0, canSelect: result.canSelect === true,
        titleFixes: result.titleFixMode === settings.appleMusicTitleCorrection ? result.titleFixes || {} : {},
      };
      const view = store.get(viewAtom);
      const previous = view.queue;
      const initial = queueOpening || !previous.items.length;
      const reordered = !initial && (items.length !== previous.items.length ||
        items.some((item, index) => item.id !== previous.items[index].id || item.index !== previous.items[index].index));
      const positionChanged = queue.position !== previous.position;
      const patch = { queue, queueLoading: false, queueError: false };
      if (initial || positionChanged || reordered) {
        const scroll = queueScrollRef.current;
        // Read the on-screen positions while the previous animations are still active.
        const beforeRects = reordered && scroll && supportsQueueAnimation && !view.lightweight && !reducedQueueMotion.matches
          ? new Map(visibleQueueRows(scroll).map(({ row, top }) => [row.dataset.rowKey, top]))
          : null;
        patch.queueMotion = { initial, positionChanged, reordered, beforeRects };
      }
      // Commit the reorder before the previous animation advances past the sampled frame.
      if (patch.queueMotion?.beforeRects) flushSync(() => patchView(patch));
      else patchView(patch);
      refreshQueueTitleFixes(queue, request);
    } catch (_) {
      if (!destroyed && request === queueRequest && store.get(viewAtom).queueOpen && songIdentity(song) === requestedSong) {
        patchView({ queueLoading: false, queueError: true });
      }
    } finally {
      if (request === queueRequest) queueOpening = false;
    }
  }
  async function playQueueItem(item) {
    const current = store.get(viewAtom);
    if (destroyed || queueSelecting || current.queueLoading || !current.queue?.canSelect) return;
    queueSelecting = true;
    patchView({ queuePlayingIndex: item.index });
    try {
      await options.sendCommand?.('queuePlay', {
        index: item.index, id: item.id, revision: current.queue.revision, songId: current.queue.songId,
      });
    } catch (error) {
      if (!destroyed) {
        const errorCode = error?.code || error?.message;
        const key = ['playerQueueChanged', 'playerQueueControlUnavailable'].includes(errorCode) ? errorCode : 'playerQueuePlayFailed';
        toast(label(key, key === 'playerQueueChanged' ? 'The queue changed; choose the song again' : key === 'playerQueueControlUnavailable' ? 'Apple Music cannot switch queue items right now' : 'Unable to play this song; try again'));
      }
    } finally {
      queueSelecting = false;
      if (!destroyed) { patchView({ queuePlayingIndex: null }); refreshQueue(); }
    }
  }
  function openQueue() {
    const current = store.get(viewAtom);
    if (current.queueOpen) return;
    rememberPanelTrigger();
    const expectedSong = song.appleId || null;
    const keepCached = current.queue?.songId === expectedSong && Array.isArray(current.queue?.items) && current.queue.items.length > 0;
    queueOpening = true;
    patchView({
      menu: false,
      menuPage: 'main',
      translateMenu: false,
      queueOpen: true,
      queue: keepCached ? current.queue : { position: 0, items: [], canSelect: false },
      queueMotion: null,
      queueLoading: true,
      queueError: false,
    });
    refreshQueue();
  }
  const toast = (message) => {
    if (destroyed) return;
    patchView({ toast: message });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { if (!destroyed) patchView({ toast: '' }); }, 3500);
  };
  const command = async (name, value) => {
    const seek = name === 'seek' && Number.isFinite(value) && value >= 0 ? {
      target: Math.min(value, store.get(data.musicDurationAtom) / 1000 || value),
      sampledAfter: sampleClock(),
      revision: lastTimelineRevision,
      landed: false,
      confirmed: false,
    } : null;
    if (seek) {
      clearTimeout(lyricSeekTimer);
      lyricSeekTimer = undefined;
      pendingLyricSeek = seek;
      store.set(lyricSeekPositionAtom, Math.round(seek.target * 1000));
      diagnostics.finish('seek');
    }
    try {
      const result = await options.sendCommand?.(name, value);
      if (seek && pendingLyricSeek === seek) {
        if (seek.confirmed) clearLyricSeekHold();
        else {
          // The command can succeed before the media reports its new position.
          lyricSeekTimer = setTimeout(() => {
            if (pendingLyricSeek === seek && !seek.confirmed) clearLyricSeekHold();
          }, SEEK_CONFIRMATION_GRACE_MS);
          requestFreshSample();
        }
      }
      return result;
    } catch (error) {
      if (seek && pendingLyricSeek === seek) clearLyricSeekHold();
      toast(error?.message || label('playerPlaybackCommandFailed', 'Playback command failed'));
    }
  };
  function applyAccountSnapshot(state, currentId) {
    if (!state || state.favoriteSongId !== currentId) return;
    patchView({
      isFavorited: typeof state.isFavorited === 'boolean' ? state.isFavorited : null,
      canFavorite: typeof state.isFavorited === 'boolean' && state.canFavorite === true,
      isSuggestedLess: typeof state.isSuggestedLess === 'boolean' ? state.isSuggestedLess : null,
      canSuggestLess: typeof state.isSuggestedLess === 'boolean' && state.canSuggestLess === true,
      inLibrary: typeof state.inLibrary === 'boolean' ? state.inLibrary : null,
      canLibrary: typeof state.inLibrary === 'boolean' && state.canLibrary === true,
    });
  }
  async function ensureAccountState(current, request) {
    const state = await options.sendCommand('favoriteState', { songId: current });
    if (destroyed || request !== favoriteRequest || String(song.appleId) !== current) return null;
    if (state?.favoriteSongId !== current || typeof state.isFavorited !== 'boolean' || !state.canFavorite) {
      throw Object.assign(new Error('Account status is unavailable'), { code: 'playerFavoriteLoadFailed' });
    }
    applyAccountSnapshot(state, current);
    return state;
  }
  async function toggleFavorite() {
    const current = String(song.appleId || '');
    const view = store.get(viewAtom);
    if (view.favoriteBusy || view.suggestLessBusy || view.libraryBusy) return;
    if (!current || !options.sendCommand) { toast(label('playerFavoriteUnavailable', 'Favorites are unavailable for this song')); return; }
    const request = ++favoriteRequest;
    patchView({ favoriteBusy: true });
    try {
      let isFavorited = view.isFavorited;
      if (!view.canFavorite || typeof isFavorited !== 'boolean') {
        toast(label('playerFavoriteReading', 'Reading favorite status…'));
        const state = await ensureAccountState(current, request);
        if (!state) return;
        isFavorited = state.isFavorited;
      }
      const favorited = !isFavorited;
      const result = await options.sendCommand('favorite', { songId: current, favorited });
      if (destroyed || request !== favoriteRequest || String(song.appleId) !== current) return;
      if (result?.favoriteSongId !== current || result.isFavorited !== favorited) throw new Error('Invalid Apple Music favorite response');
      applyAccountSnapshot(result, current);
      toast(label(favorited ? 'playerFavoriteAdded' : 'playerFavoriteRemoved', favorited ? 'Added to Favorite Songs' : 'Removed from Favorite Songs'));
    } catch (error) {
      if (destroyed || request !== favoriteRequest || String(song.appleId) !== current) return;
      const key = ['playerFavoriteUnavailable', 'playerFavoriteSongChanged', 'playerFavoriteFailed', 'playerFavoriteSignIn', 'playerFavoriteLoadFailed'].includes(error?.code) ? error.code : 'playerFavoriteFailed';
      toast(label(key, 'Unable to update your Apple Music favorite. Try again.'));
    } finally {
      if (!destroyed && request === favoriteRequest) patchView({ favoriteBusy: false });
    }
  }
  async function toggleSuggestLess() {
    const current = String(song.appleId || '');
    const view = store.get(viewAtom);
    if (view.favoriteBusy || view.suggestLessBusy || view.libraryBusy) return;
    if (!current || !/^\d+$/.test(current) || !options.sendCommand) {
      toast(label('playerSuggestLessUnavailable', 'Suggest Less is unavailable for this song'));
      return;
    }
    const request = ++favoriteRequest;
    patchView({ suggestLessBusy: true });
    try {
      let isSuggestedLess = view.isSuggestedLess;
      if (!view.canSuggestLess || typeof isSuggestedLess !== 'boolean') {
        const state = await ensureAccountState(current, request);
        if (!state) return;
        isSuggestedLess = state.isSuggestedLess === true;
      }
      const next = !isSuggestedLess;
      const result = await options.sendCommand('suggestLess', { songId: current, suggestLess: next });
      if (destroyed || request !== favoriteRequest || String(song.appleId) !== current) return;
      applyAccountSnapshot(result, current);
      closePopovers(false);
      toast(label(next ? 'playerSuggestLessAdded' : 'playerSuggestLessRemoved', next ? 'We’ll suggest less like this' : 'Removed Suggest Less'));
    } catch (error) {
      if (destroyed || request !== favoriteRequest || String(song.appleId) !== current) return;
      const key = ['playerSuggestLessUnavailable', 'playerFavoriteSongChanged', 'playerSuggestLessFailed', 'playerFavoriteSignIn', 'playerFavoriteLoadFailed'].includes(error?.code) ? error.code : 'playerSuggestLessFailed';
      toast(label(key, 'Unable to update recommendation. Try again.'));
    } finally {
      if (!destroyed && request === favoriteRequest) patchView({ suggestLessBusy: false });
    }
  }
  async function toggleLibrary(add) {
    const current = String(song.appleId || '');
    const view = store.get(viewAtom);
    if (view.favoriteBusy || view.suggestLessBusy || view.libraryBusy) return;
    if (!current || !/^\d+$/.test(current) || !options.sendCommand) {
      toast(label('playerLibraryUnavailable', 'Library actions are unavailable for this song'));
      return;
    }
    const request = ++favoriteRequest;
    patchView({ libraryBusy: true });
    try {
      let target = add;
      if (typeof target !== 'boolean') {
        let inLibrary = view.inLibrary;
        if (!view.canLibrary || typeof inLibrary !== 'boolean') {
          const state = await ensureAccountState(current, request);
          if (!state) return;
          inLibrary = state.inLibrary === true;
        }
        target = !inLibrary;
      }
      const result = await options.sendCommand('library', { songId: current, inLibrary: target });
      if (destroyed || request !== favoriteRequest || String(song.appleId) !== current) return;
      applyAccountSnapshot(result, current);
      closePopovers(false);
      toast(label(target ? 'playerLibraryAdded' : 'playerLibraryRemoved', target ? 'Added to Library' : 'Removed from Library'));
    } catch (error) {
      if (destroyed || request !== favoriteRequest || String(song.appleId) !== current) return;
      const key = ['playerLibraryUnavailable', 'playerFavoriteSongChanged', 'playerLibraryFailed', 'playerFavoriteSignIn', 'playerFavoriteLoadFailed'].includes(error?.code) ? error.code : 'playerLibraryFailed';
      toast(label(key, 'Unable to update your library. Try again.'));
    } finally {
      if (!destroyed && request === favoriteRequest) patchView({ libraryBusy: false });
    }
  }
  async function createStationForSong() {
    const current = String(song.appleId || '');
    const view = store.get(viewAtom);
    if (view.stationBusy) return;
    if (!current || !/^\d+$/.test(current) || !options.sendCommand) {
      toast(label('playerStationUnavailable', 'Create Station is unavailable for this song'));
      return;
    }
    const request = ++stationRequest;
    patchView({ stationBusy: true });
    try {
      await options.sendCommand('createStation', { songId: current });
      if (destroyed || request !== stationRequest) return;
      closePopovers(false);
      toast(label('playerStationCreated', 'Station started'));
    } catch (error) {
      if (destroyed || request !== stationRequest) return;
      const key = ['playerStationUnavailable', 'playerFavoriteSongChanged', 'playerStationFailed'].includes(error?.code) ? error.code : 'playerStationFailed';
      toast(label(key, 'Unable to create station. Try again.'));
    } finally {
      if (!destroyed && request === stationRequest) patchView({ stationBusy: false });
    }
  }
  async function refreshPlaylists() {
    if (!options.sendCommand) return;
    const request = ++playlistsRequest;
    patchView({ playlistsLoading: true, playlistsError: '' });
    try {
      const result = await options.sendCommand('libraryPlaylists');
      if (destroyed || request !== playlistsRequest) return;
      patchView({ playlists: Array.isArray(result?.items) ? result.items : [], playlistsLoading: false, playlistsError: '' });
    } catch (error) {
      if (destroyed || request !== playlistsRequest) return;
      const key = error?.code === 'playerFavoriteSignIn' ? 'playerFavoriteSignIn' : 'playerPlaylistsLoadFailed';
      patchView({ playlistsLoading: false, playlistsError: key });
    }
  }
  function openPlaylistsMenu() {
    navigateMenu('playlist', 1);
    refreshPlaylists();
  }
  async function addCurrentSongToPlaylist(playlist) {
    const current = String(song.appleId || '');
    const view = store.get(viewAtom);
    if (view.playlistBusy || !playlist?.id) return;
    if (!current || !/^\d+$/.test(current) || !options.sendCommand) {
      toast(label('playerPlaylistAddFailed', 'Unable to add to playlist. Try again.'));
      return;
    }
    patchView({ playlistBusy: true });
    try {
      await options.sendCommand('addToPlaylist', { songId: current, playlistId: playlist.id });
      if (destroyed) return;
      closePopovers(false);
      toast(playlist.name
        ? `${label('playerPlaylistAdded', 'Added to playlist')}: ${playlist.name}`
        : label('playerPlaylistAdded', 'Added to playlist'));
    } catch (error) {
      if (destroyed) return;
      const key = ['playerFavoriteSignIn', 'playerPlaylistAddFailed'].includes(error?.code) ? error.code : 'playerPlaylistAddFailed';
      toast(label(key, 'Unable to add to playlist. Try again.'));
    } finally {
      if (!destroyed) patchView({ playlistBusy: false });
    }
  }
  async function createPlaylistAndAdd(event) {
    event?.preventDefault();
    const current = String(song.appleId || '');
    const view = store.get(viewAtom);
    const name = String(view.newPlaylistName || '').trim();
    if (view.playlistBusy || !name) return;
    if (!current || !/^\d+$/.test(current) || !options.sendCommand) {
      toast(label('playerPlaylistCreateFailed', 'Unable to create playlist. Try again.'));
      return;
    }
    patchView({ playlistBusy: true });
    try {
      const created = await options.sendCommand('createPlaylist', { songId: current, name });
      if (destroyed) return;
      patchView({ newPlaylistName: '' });
      closePopovers(false);
      const createdName = created?.name || name;
      toast(`${label('playerPlaylistCreated', 'Created playlist and added song')}: ${createdName}`);
    } catch (error) {
      if (destroyed) return;
      const key = ['playerFavoriteSignIn', 'playerPlaylistCreateFailed'].includes(error?.code) ? error.code : 'playerPlaylistCreateFailed';
      toast(label(key, 'Unable to create playlist. Try again.'));
    } finally {
      if (!destroyed) patchView({ playlistBusy: false });
    }
  }
  async function copySongLink() {
    const url = String(song.url || '');
    if (!url) { toast(label('playerCopyLinkFailed', 'Unable to copy link')); return; }
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch (_) { /* Fall back to execCommand when Permissions Policy blocks async clipboard. */ }
    if (!copied) {
      const area = document.createElement('textarea');
      area.value = url;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      document.body.appendChild(area);
      area.focus();
      area.select();
      try { copied = document.execCommand('copy'); } catch (_) { copied = false; }
      finally { area.remove(); }
    }
    if (copied) {
      closePopovers(false);
      toast(label('playerLinkCopied', 'Link copied'));
    } else {
      toast(label('playerCopyLinkFailed', 'Unable to copy link'));
    }
  }
  function shareSong() {
    const url = String(song.url || '');
    if (!url || typeof navigator?.share !== 'function') {
      toast(label('playerShareFailed', 'Unable to open share sheet'));
      return;
    }
    Promise.resolve(navigator.share({ url })).then(() => {
      if (!destroyed) closePopovers(false);
    }).catch(error => {
      if (destroyed) return;
      closePopovers(false);
      if (error?.name !== 'AbortError') toast(label('playerShareFailed', 'Unable to open share sheet'));
    });
  }
  const diagnostics = createPerformanceDiagnostics({ onComplete(report) {
    diagnosticReport = report;
    if (!destroyed) { holdPlayerCursorVisible(); patchView({ diagnosing: false, diagnosticSummary: report, menu: true, menuPage: 'advanced', translateMenu: false }); }
  } });
  const originalImplementation = store.get(config.lyricPlayerImplementationAtom);
  store.set(config.lyricPlayerImplementationAtom, { lyricPlayer: diagnostics.wrapPlayerClass(originalImplementation.lyricPlayer) });

  function startDiagnostics() {
    if (!store.get(data.musicPlayingAtom) || store.get(viewAtom).status !== 'ready') { toast(label('playerDiagnosticNeedsPlayback', 'Play a song and wait for lyrics first')); return; }
    const lines = store.get(data.musicLyricLinesAtom);
    const context = {
      renderDocument: options.renderDocument || 'page',
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      source: store.get(viewAtom).provider, lines: lines.length, words: lines.reduce((sum, line) => sum + line.words.length, 0),
      background: { static: store.get(config.lyricBackgroundStaticModeAtom), fps: store.get(config.lyricBackgroundFPSAtom), scale: store.get(config.lyricBackgroundRenderScaleAtom) },
      blur: store.get(config.enableLyricLineBlurEffectAtom), spring: store.get(config.enableLyricLineSpringAnimationAtom),
      translation: store.get(config.enableLyricTranslationLineAtom), romanization: store.get(config.enableLyricRomanLineAtom),
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    };
    if (diagnostics.start(context)) { clearTimeout(toastTimer); patchView({ diagnosing: true, toast: '' }); }
  }
  function exportDiagnostics() {
    if (!diagnosticReport) return;
    try {
      downloadFile(new Blob([JSON.stringify(diagnosticReport, null, 2)], { type: 'application/json' }), `muiscplus-performance-${Date.now()}.json`);
    } catch (error) { toast(error?.message || label('playerExportFailed', 'Unable to export diagnostics')); }
  }
  function downloadFile(blob, filename) {
    clearTimeout(downloadTimer);
    if (downloadURL) URL.revokeObjectURL(downloadURL);
    downloadURL = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadURL;
    link.download = filename;
    host.appendChild(link);
    try { link.click(); } finally { link.remove(); }
    downloadTimer = setTimeout(() => { URL.revokeObjectURL(downloadURL); downloadURL = null; }, 60000);
  }
  async function downloadNativeTTML() {
    if (!song?.appleId || store.get(viewAtom).downloadingNativeTTML) return;
    const id = song.appleId;
    patchView({ downloadingNativeTTML: true });
    try {
      const result = await options.sendCommand?.('nativeTTML', id);
      if (destroyed) return;
      if (song?.appleId !== id || result?.appleId !== id) throw new Error('playerNativeTTMLSongChanged');
      if (typeof result.ttml !== 'string' || !/<(?:\w+:)?tt[\s>]/.test(result.ttml)) throw new Error('playerNativeTTMLUnavailable');
      const name = [result.artist, result.title].filter(Boolean).join(' - ').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 160) || 'Apple Music';
      downloadFile(new Blob([result.ttml], { type: 'application/ttml+xml;charset=utf-8' }), `${name} [${id.replace(/[^a-z0-9.-]/gi, '_')}].ttml`);
    } catch (error) {
      if (!destroyed) {
        const errorKey = { nativeTTMLUnavailable: 'playerNativeTTMLUnavailable', nativeTTMLSongChanged: 'playerNativeTTMLSongChanged' }[error?.message] || error?.message;
        const key = ['playerNativeTTMLUnavailable', 'playerNativeTTMLSongChanged'].includes(errorKey) ? errorKey : 'playerNativeTTMLFailed';
        toast(label(key, key === 'playerNativeTTMLSongChanged' ? 'The song changed; download again' : key === 'playerNativeTTMLUnavailable' ? 'No native TTML was retrieved for this song; try again later' : 'Unable to download native TTML; try again'));
      }
    } finally { if (!destroyed) patchView({ downloadingNativeTTML: false }); }
  }
  async function importTTML(file, songInfo) {
    if (!file || destroyed || localLyricsBusy) return;
    const id = songInfo?.appleId;
    localLyricsBusy = true;
    patchView({ localLyricsAction: 'import' });
    try {
      if (!id || song?.appleId !== id) throw new Error('playerLocalTTMLSongChanged');
      if (file.size > 2 * 1024 * 1024) throw new Error('playerImportTTMLTooLarge');
      const text = await file.text();
      if (destroyed) return;
      const xml = new DOMParser().parseFromString(text, 'application/xml');
      if (xml.documentElement?.localName !== 'tt' || xml.getElementsByTagName('parsererror').length) throw new Error('playerImportTTMLInvalid');
      let lyrics;
      try { lyrics = parseAMLLLyrics(text); } catch { throw new Error('playerImportTTMLInvalid'); }
      if (!lyrics.data?.some(line => line.text?.trim())) throw new Error('playerImportTTMLInvalid');
      if (song?.appleId !== id) throw new Error('playerLocalTTMLSongChanged');
      await options.importTTML(id, lyrics);
      if (!destroyed && song?.appleId === id) toast(label('playerImportTTMLSuccess', 'TTML imported and saved for this song'));
    } catch (error) {
      if (!destroyed) {
        const errorKey = error?.message === 'localTTMLSongChanged' ? 'playerLocalTTMLSongChanged' : error?.message;
        const key = ['playerImportTTMLInvalid', 'playerImportTTMLTooLarge', 'playerLocalTTMLSongChanged'].includes(errorKey) ? errorKey : 'playerImportTTMLFailed';
        toast(label(key, key === 'playerLocalTTMLSongChanged' ? 'The song changed; try again for the current song' : key === 'playerImportTTMLTooLarge' ? 'TTML files must be 2 MB or smaller' : key === 'playerImportTTMLInvalid' ? 'Invalid TTML file or no lyrics to display' : 'Unable to import TTML; try again'));
      }
    } finally { localLyricsBusy = false; if (!destroyed) patchView({ localLyricsAction: '' }); }
  }
  async function removeLocalTTML() {
    if (!song?.appleId || destroyed || localLyricsBusy) return;
    const id = song.appleId;
    localLyricsBusy = true;
    patchView({ localLyricsAction: 'remove' });
    try {
      await options.removeLocalTTML(id);
      if (!destroyed && song?.appleId === id) {
        patchView({ providers: store.get(viewAtom).providers.filter(provider => provider !== 'local') });
        toast(label('playerRemoveLocalTTMLSuccess', 'Local lyrics removed; automatic fetching restored'));
      }
    } catch (error) {
      if (!destroyed) toast(label(error?.message === 'localTTMLSongChanged' ? 'playerLocalTTMLSongChanged' : 'playerRemoveLocalTTMLFailed', 'Unable to remove local lyrics; try again'));
    } finally { localLyricsBusy = false; if (!destroyed) patchView({ localLyricsAction: '' }); }
  }
  const setCallback = (key, onEmit) => store.set(callbacks[key], { onEmit });
  setCallback('onPlayOrResumeAtom', () => command('playPause'));
  setCallback('onRequestPrevSongAtom', () => command('previous'));
  setCallback('onRequestNextSongAtom', () => command('next'));
  setCallback('onSeekPositionAtom', (time) => command('seek', time / 1000));
  setCallback('onChangeVolumeAtom', (volume) => command('volume', volume));
  setCallback('onToggleShuffleAtom', () => command('shuffle', !store.get(controls.isShuffleActiveAtom)));
  setCallback('onCycleRepeatModeAtom', () => {
    const modes = ['off', 'all', 'one'];
    command('repeat', modes[(modes.indexOf(store.get(controls.repeatModeAtom)) + 1) % modes.length]);
  });
  setCallback('onClickControlThumbAtom', () => options.onClose?.());
  setCallback('onRequestOpenMenuAtom', toggleMenu);
  setCallback('onLyricLineClickAtom', (event) => command('seek', seekPosition(event.line.getLine().startTime, 0, offset)));
  store.set(config.showBottomControlAtom, true);
  store.set(config.isLyricPageOpenedAtom, false);
  store.set(config.hideLyricViewAtom, false);

  const fontLoader = createImportedFontLoader(fontFamily => {
    if (destroyed) return;
    patchView({ fontFamily });
    store.set(config.lyricFontFamilyAtom, fontFamily);
  }, () => toast(label('playerFontLoadFailed', 'Unable to load font; import it again in Settings')));

  function applySettings(next) {
    const previousTitleFixMode = settings.appleMusicTitleCorrection;
    settings = { ...settings, ...next };
    if (previousTitleFixMode !== settings.appleMusicTitleCorrection) {
      const view = store.get(viewAtom);
      if (view.queue.titleFixes) patchView({ queue: { ...view.queue, titleFixes: {} } });
      if (view.queueOpen) refreshQueue();
    }
    if (settings.lightweight) coverVideoControllerRef.current?.disable();
    const fontFamily = playerFontFamily(settings.appleMusicPlayerFont);
    fontLoader.update(settings.appleMusicPlayerFontFile, fontFamily);
    const backgroundRenderer = settings.appleMusicAMLLBackgroundRenderer === 'titanium' ? 'titanium' : 'mesh';
    patchView({ animated: settings.appleMusicAMLLBackground !== false, backgroundRenderer, lightweight: !!settings.lightweight,
      inlinePronunciationAlignment: settings.inlinePronunciationAlignment === 'amll' ? 'amll' : 'centered',
      ...(['none', 'translate', 'romanize', 'both'].includes(settings.appleMusicDisplayMode) ? { displayMode: settings.appleMusicDisplayMode } : {}),
    });
    const set = (key, value) => { if (store.get(config[key]) !== value) store.set(config[key], value); };
    set('enableLyricLineBlurEffectAtom', !settings.lightweight);
    set('enableLyricLineSpringAnimationAtom', !settings.lightweight);
    set('lyricBackgroundStaticModeAtom', !!settings.lightweight || settings.appleMusicAMLLBackground === false || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches);
    set('lyricBackgroundFPSAtom', settings.lightweight ? 15 : 60);
    set('lyricBackgroundRenderScaleAtom', settings.lightweight ? 0.35 : 1);
    const resolvedBackgroundRenderer = config.resolveBackgroundRenderer(backgroundRenderer);
    if (store.get(config.lyricBackgroundRendererAtom)?.renderer !== resolvedBackgroundRenderer) {
      store.set(config.lyricBackgroundRendererAtom, { renderer: resolvedBackgroundRenderer });
    }
    // Use AMLL's original responsive typography.
    set('lyricSizePresetAtom', 'medium');
  }

  const sampleClock = () => {
    const origin = Number(performance.timeOrigin), now = Number(performance.now());
    return Number.isFinite(origin) && Number.isFinite(now) ? origin + now : null;
  };
  function clearLyricSeekHold() {
    clearTimeout(lyricSeekTimer);
    lyricSeekTimer = undefined;
    pendingLyricSeek = null;
    if (store.get(lyricSeekPositionAtom) !== null) store.set(lyricSeekPositionAtom, null);
  }
  const applyPosition = (seconds) => {
    if (!Number.isFinite(seconds) || destroyed) return;
    diagnostics.sampleTime(seconds);
    position = seconds;
    store.set(data.musicPlayingPositionAtom, Math.max(0, Math.round(seconds * 1000)));
  };
  function resetTimeBaseline() {
    // The source sequence spans songs; keep its watermark when the song changes.
    lastTimelineRevision = null;
    lyricClock.reset();
    store.set(lyricPlaybackReadyAtom, false);
    clearLyricSeekHold();
  }
  function requestFreshSample() {
    if (destroyed || snapshotRequestPending || typeof options.sendCommand !== 'function') return;
    const now = performance.now();
    if (now - snapshotRequestAt < 1000) return;
    snapshotRequestAt = now;
    snapshotRequestPending = true;
    try {
      Promise.resolve(options.sendCommand('snapshot'))
        .catch(() => {})
        .finally(() => { snapshotRequestPending = false; });
    } catch (_) {
      snapshotRequestPending = false;
    }
  }
  function updateTick(seconds, sample) {
    if (destroyed || !Number.isFinite(seconds)) return;
    if (!sample || typeof sample !== 'object') {
      lyricClock.reset();
      applyPosition(Math.max(0, seconds));
      store.set(lyricClockSampleAtom, null);
      return;
    }
    const sequence = Number.isSafeInteger(sample.sampleSequence) ? sample.sampleSequence : null;
    const revision = Number.isSafeInteger(sample.timelineRevision) ? sample.timelineRevision : null;
    const sampledAt = Number(sample.sampledAt);
    if (sequence === null || revision === null || !Number.isFinite(sampledAt)) return;
    const expectedSong = song.appleId ? String(song.appleId) : null;
    if (sample.songId !== undefined) {
      const sampleSong = sample.songId === null ? null : String(sample.songId);
      if (sampleSong !== expectedSong) return;
    }
    if (sequence <= lastSampleSequence) return;
    if (lastTimelineRevision !== null && revision < lastTimelineRevision) return;
    const revisionChanged = lastTimelineRevision === null || revision !== lastTimelineRevision;
    lastSampleSequence = sequence;
    const raw = Math.max(0, seconds);
    const clock = sampleClock();
    const age = clock === null ? null : clock - sampledAt;
    const rate = Number(sample.playbackRate);
    const playbackRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    const playing = sample.isPlaying === true;
    const blocked = sample.isSeeking === true || sample.isBuffering === true;
    const advancing = sample.isAdvancing === true && playing && !blocked;
    let next = raw;
    if (advancing && age !== null && age >= 0 && age <= 250) {
      next = raw + Math.min(age, 100) * playbackRate / 1000;
    } else if (age !== null && (age > 250 || age < -5)) {
      // Stale or implausibly future: never move the timeline with this sample.
      requestFreshSample();
      return;
    }
    const wasReady = store.get(lyricPlaybackReadyAtom);
    // Require proof of motion after a timeline change; allow repeated rounded reads during steady playback.
    const ready = playing && !blocked && (sample.timeSource !== 'media' || advancing
      || (!revisionChanged && wasReady === true));
    if (!ready && wasReady !== false) store.set(lyricPlaybackReadyAtom, false);
    const seekRevision = sample.timelineSeekRevision;
    const explicitSeek = sample.isSeeking !== true
      && Number.isSafeInteger(seekRevision) && seekRevision > lastSeekRevision;
    if (explicitSeek) lastSeekRevision = seekRevision;
    lastTimelineRevision = revision;
    store.set(lyricClockSampleAtom, lyricClock.sync(next * 1000, performance.now(), {
      rawPosition: raw * 1000,
      playing: ready,
      rate: playbackRate,
      revisionChanged,
      explicitSeek,
    }));
    applyPosition(next);
    if (ready && wasReady !== true) store.set(lyricPlaybackReadyAtom, true);
    const seek = pendingLyricSeek;
    if (seek && (seek.revision === null || revision > seek.revision)
      && (seek.sampledAfter === null || sampledAt >= seek.sampledAfter)) {
      seek.landed = sample.isSeeking === false
        && (seek.landed || Math.abs(raw - seek.target) <= SEEK_POSITION_TOLERANCE_SECONDS);
      // The first sample at the new position can precede resumed audio.
      // A paused player or the public MusicKit clock cannot report isAdvancing.
      seek.confirmed = seek.landed && (sample.isPlaying !== true || advancing
        || (sample.timeSource !== 'media' && sample.isBuffering !== true));
      // A fresh sample can arrive before the command settles; hold the target
      // until the command result (the timer marks that it has returned).
      if (seek.confirmed && lyricSeekTimer !== undefined) clearLyricSeekHold();
    }
  }

  function updateSong(info = {}) {
    const key = info.appleId || `${info.title}-${info.artist}-${info.album}`;
    const oldKey = song.appleId || `${song.title}-${song.artist}-${song.album}`;
    const songChanged = key !== oldKey;
    if (songChanged) {
      coverVideoControllerRef.current?.disable();
      favoriteRequest++;
      stationRequest++;
      diagnostics.finish('song-changed');
      lastArgs = undefined;
      offset = 0;
      store.set(data.musicLyricLinesAtom, []);
      const currentView = store.get(viewAtom);
      const resetTrackSubpage = ['confirmDeleteLibrary', 'playlist', 'newPlaylist'].includes(currentView.menuPage)
        ? { menuPage: 'main', menuDirection: -1 } : {};
      patchView({
        status: 'loading', providers: [], providerPreference: 'auto', offset: 0, translating: false, plain: null, source: '', displayFeedback: {},
        isFavorited: null, canFavorite: false, favoriteBusy: false,
        isSuggestedLess: null, canSuggestLess: false, suggestLessBusy: false,
        inLibrary: null, canLibrary: false, libraryBusy: false, stationBusy: false,
        ...resetTrackSubpage,
      });
      resetTimeBaseline();
      updateTick(0);
    }
    if (info.artwork !== song.artwork) {
      openingArtwork = null;
      if (info.artwork) {
        openingArtwork = new Image();
        openingArtwork.decoding = 'async';
        openingArtwork.src = info.artwork;
        openingArtwork.decode().catch(() => {});
      }
    }
    song = info;
    if (!songChanged && lastArgs) lastArgs[1] = { ...lastArgs[1], ...info };
    patchView({ coverSongId: String(info.appleId || ''), songUrl: String(info.url || '') });
    store.set(data.musicIdAtom, String(key));
    store.set(data.musicNameAtom, info.title || 'Apple Music');
    store.set(data.musicArtistsAtom, info.artist ? [{ name: info.artist, id: 'applemusic' }] : []);
    store.set(data.musicAlbumNameAtom, info.album || '');
    store.set(data.musicCoverAtom, info.artwork || '');
    store.set(data.musicCoverIsVideoAtom, false);
    store.set(data.musicDurationAtom, Math.max(0, (Number(info.duration) || 0) * 1000));
    if (songChanged) {
      invalidatePresentation();
    }
    if (songChanged && store.get(viewAtom).queueOpen) refreshQueue();
  }

  function displayLyrics(...args) {
    if (destroyed) return;
    diagnostics.finish('lyrics-updated');
    const [lyrics, songInfo, displayMode = 'none', currentSettings = {}, , , largerTextMode = 'lyrics', , , , , userOffsetMs = 0] = args;
    updateSong(songInfo);
    lastArgs = args;
    offset = Number(userOffsetMs) || 0;
    applySettings({ ...currentSettings, largerTextMode, displayMode });
    const visibleLyrics = filterOpeningCredits(lyrics, settings.hideOpeningCredits, songInfo);
    const lines = convertLyrics(visibleLyrics, settings);
    store.set(data.musicLyricLinesAtom, lines);
    store.set(config.enableLyricTranslationLineAtom, ['translate', 'both'].includes(displayMode));
    store.set(config.enableLyricRomanLineAtom, ['romanize', 'both'].includes(displayMode));
    const providerContext = args[10]?.(songInfo, lyrics, currentSettings) || {};
    const providers = new Set([...(store.get(viewAtom).providers || []), ...(providerContext.providerKeys || []).map(v => v.toLowerCase())]);
    if (lyrics?.provider) providers.add(lyrics.provider.toLowerCase());
    const feedback = lyrics?.displayFeedback || {};
    patchView({
      status: lyrics?.type === 'None' ? 'plain' : lines.length ? 'ready' : 'empty',
      plain: lyrics?.type === 'None' ? getPlainLyrics(visibleLyrics, settings) : null,
      displayMode: settings.appleMusicDisplayMode || displayMode, offset, translating: false, providers: [...providers],
      displayFeedback: {
        translation: feedback.translation || 'hidden',
        romanization: feedback.romanization || 'hidden',
      },
      providerPreference: lyrics?.playerProviderPreference || 'auto',
      provider: providerContext.activeProvider || lyrics?.provider?.toLowerCase() || '', providerNames: providerContext.providerDisplayNames || {}, source: lyrics?.metadata?.source || lyrics?.provider || '',
      animated: settings.appleMusicAMLLBackground !== false,
    });
  }

  function setOffset(value) {
    offset = Math.round(Math.max(-10000, Math.min(10000, Number(value) || 0)));
    if (lastArgs) lastArgs[11] = offset;
    (lastArgs?.[9] || options.saveOffset)?.(song, offset);
    patchView({ offset });
  }

  async function changeSettings(values) {
    const previous = settings;
    applySettings(values);
    try { await options.onSettingsChange?.(values); }
    catch (error) { applySettings(previous); toast(error?.message || label('playerSettingsSaveFailed', 'Unable to save player settings')); }
  }

  function PlayerView() {
    const view = useAtomValue(viewAtom);
    const hideLyrics = useAtomValue(config.hideLyricViewAtom);
    const importInput = useRef(null);
    const importSong = useRef(null);
    const menuPopoverRef = useRef(null);
    const translateButtonRef = useRef(null);
    const translatePopoverRef = useRef(null);
    const appliedQueueMotion = useRef(null);
    const panelOpen = view.menu;
    const translateOpen = view.translateMenu;
    const translateVisible = !hideLyrics && !view.queueOpen;
    const menuLayout = view.menuLayout || { left: 16, bottom: 16, maxHeight: 420, side: 'above', originX: '24px', originY: '100%' };
    useEffect(() => {
      if (!translateVisible && translateOpen) patchView({ translateMenu: false });
    }, [translateVisible, translateOpen]);
    useEffect(() => {
      if (panelOpen || translateOpen) holdPlayerCursorVisible();
      else resetPlayerCursorIdle();
    }, [panelOpen, translateOpen]);
    useLayoutEffect(() => {
      if (!panelOpen) return;
      const player = playerRootRef.current;
      if (!player) return;
      const measure = () => {
        patchView({ menuLayout: resolveMenuPopoverLayout(player, findMenuAnchor(), menuPopoverRef.current) });
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(player);
      window.addEventListener('resize', measure);
      return () => {
        observer.disconnect();
        window.removeEventListener('resize', measure);
      };
    }, [panelOpen, hideLyrics, view.queueOpen]);
    useEffect(() => {
      if (!panelOpen && !translateOpen) return;
      const onPointerDown = event => {
        const target = event.target;
        if (!(target instanceof Node)) return;
        if (menuPopoverRef.current?.contains(target) || translatePopoverRef.current?.contains(target)) return;
        if (translateButtonRef.current?.contains(target)) return;
        if (target instanceof Element && target.closest('[data-lyplus-menu-trigger="true"]')) return;
        closePopovers(false);
      };
      document.addEventListener('pointerdown', onPointerDown, true);
      return () => document.removeEventListener('pointerdown', onPointerDown, true);
    }, [panelOpen, translateOpen]);
    const [retainedQueue, setRetainedQueue] = useState(false);
    const visibleQueue = view.queueOpen || retainedQueue;
    useLayoutEffect(() => {
      if (view.queueOpen) { setRetainedQueue(true); return; }
      if (!retainedQueue) return;
      const timer = setTimeout(() => setRetainedQueue(false), 300);
      return () => clearTimeout(timer);
    }, [view.queueOpen, retainedQueue]);
    const mountQueueScroll = useCallback(scroll => {
      const viewport = scroll?.parentElement;
      if (!viewport) return;
      queueScrollRef.current = scroll;
      const updateEdges = () => {
        viewport.dataset.clipStart = scroll.scrollTop > 1;
        viewport.dataset.clipEnd = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 1;
      };
      const observer = new ResizeObserver(updateEdges);
      observer.observe(scroll);
      observer.observe(scroll.firstElementChild);
      scroll.addEventListener('scroll', updateEdges, { passive: true });
      revealCurrentQueueItem(scroll);
      updateEdges();
      return () => {
        scroll.removeEventListener('scroll', updateEdges);
        observer.disconnect();
        cancelQueueAnimations?.();
        queueScrollRef.current = null;
      };
    }, []);
    useLayoutEffect(() => {
      const scroll = queueScrollRef.current;
      const motion = view.queueMotion;
      if (!view.queueOpen || !scroll) return;
      if (motion && appliedQueueMotion.current === motion) return;
      appliedQueueMotion.current = motion;
      const reduce = view.lightweight || reducedQueueMotion.matches;
      if (!motion || motion.initial) {
        revealCurrentQueueItem(scroll, 'instant');
        return;
      }
      if (!motion.reordered) {
        revealCurrentQueueItem(scroll, reduce ? 'instant' : 'smooth');
        return;
      }
      // Freeze the scroll before measuring the new viewport, including after a smooth seek.
      revealCurrentQueueItem(scroll, 'instant', !motion.positionChanged);
      if (reduce || !motion.beforeRects) return;
      const animations = animateQueueRows(scroll, motion.beforeRects);
      if (!animations.length) return;
      const cleanup = () => {
        if (cancelQueueAnimations !== cleanup) return;
        cancelQueueAnimations = undefined;
        reducedQueueMotion.removeEventListener?.('change', onPreferenceChange);
        for (const animation of animations) {
          if (animation.playState !== 'finished' && animation.playState !== 'idle') animation.cancel();
        }
      };
      const onPreferenceChange = () => { if (reducedQueueMotion.matches) cleanup(); };
      reducedQueueMotion.addEventListener?.('change', onPreferenceChange);
      cancelQueueAnimations = cleanup;
      Promise.allSettled(animations.map(animation => animation.finished)).then(cleanup);
      return cleanup;
    }, [view.queueOpen, view.queueMotion, view.lightweight]);
    useLayoutEffect(() => {
      const player = playerRootRef.current;
      if (!player || !view.targetExpanded) return;
      const isMouse = event => event.pointerType === 'mouse';
      const activityEvents = ['pointerenter', 'pointermove', 'pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture', 'pointerleave'];
      const activity = event => {
        if (!isMouse(event) || (event.type === 'pointerleave' && event.target !== player)) return;
        playerCursorDragging = event.type !== 'pointerleave' && event.buttons !== 0;
        if (event.type === 'pointerleave') stopPlayerCursorIdle();
        else resetPlayerCursorIdle();
      };
      for (const type of activityEvents) player.addEventListener(type, activity, true);
      resetPlayerCursorIdle();
      return () => {
        for (const type of activityEvents) player.removeEventListener(type, activity, true);
        stopPlayerCursorIdle();
      };
    }, [view.targetExpanded]);
    useLayoutEffect(() => { options.onReady?.(); }, []);
    useEffect(() => {
      const handlePlaybackKey = event => {
        if ((event.code !== 'Space' && event.key !== ' ') || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        const currentView = store.get(viewAtom);
        if (document.hidden || !store.get(config.isLyricPageOpenedAtom) || !currentView.connected || currentView.menu || currentView.translateMenu) return;
        const target = event.target;
        // Main player buttons share Space for playback; form controls and open popovers keep their own keys.
        if (target?.isContentEditable || target?.closest?.('input, textarea, select, a[href], summary, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="listbox"], [role="slider"], [data-lyplus-side-view-toggle], .lyplus-amll-queue-view, .lyplus-amll-popover')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) command('playPause');
      };
      document.addEventListener('keydown', handlePlaybackKey, true);
      return () => document.removeEventListener('keydown', handlePlaybackKey, true);
    }, []);
    useLayoutEffect(() => {
      if (!options.browserFullscreen) return;
      let active = true, timer, revision = 0;
      const refresh = async () => {
        const request = ++revision;
        try {
          const result = await options.browserFullscreen('get');
          if (active && request === revision) patchView({ fullscreen: !!result.fullscreen });
        } catch { /* Keep playback available when the browser API is unavailable. */ }
      };
      const resize = () => { clearTimeout(timer); timer = setTimeout(refresh, 150); };
      window.addEventListener('resize', resize);
      refresh();
      return () => { active = false; clearTimeout(timer); window.removeEventListener('resize', resize); };
    }, []);
    useEffect(() => {
      if (!panelOpen && !translateOpen && !view.queueOpen) return;
      const handlePanelKey = event => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (panelOpen || translateOpen) closePopovers(true);
          else closePanels(true);
        }
      };
      document.addEventListener('keydown', handlePanelKey, true);
      return () => document.removeEventListener('keydown', handlePanelKey, true);
    }, [panelOpen, translateOpen, view.queueOpen]);
    const toggleFullscreen = async () => {
      patchView({ fullscreenBusy: true });
      try {
        const result = await options.browserFullscreen('toggle');
        if (!destroyed) patchView({ fullscreen: !!result.fullscreen });
      } catch (error) { if (!destroyed) toast(error?.message || label('playerFullscreenChangeFailed', 'Unable to change fullscreen')); }
      finally { if (!destroyed) patchView({ fullscreenBusy: false }); }
    };
    const fullscreenLabel = view.fullscreen
      ? label('playerExitFullscreen', 'Exit fullscreen')
      : label('playerFullscreen', 'Fullscreen');
    const favoriteAvailable = view.canFavorite && typeof view.isFavorited === 'boolean';
    const favoriteLabel = view.favoriteBusy ? label('playerFavoriteUpdating', 'Updating favorite…')
      : !favoriteAvailable ? `${label('playerFavorite', 'Favorite')} · ${label('playerQueueRetry', 'Retry')}`
      : view.isFavorited ? label('playerUnfavorite', 'Remove from favorites') : label('playerFavorite', 'Favorite');
    const hasCatalogId = /^\d+$/.test(String(view.coverSongId || song?.appleId || ''));
    const accountBusy = !!(view.favoriteBusy || view.suggestLessBusy || view.libraryBusy);
    const shareUrl = String(view.songUrl || song?.url || '');
    const canWebShare = (() => {
      if (!shareUrl || typeof navigator?.share !== 'function') return false;
      if (typeof navigator.canShare !== 'function') return true;
      try { return navigator.canShare({ url: shareUrl }); } catch { return false; }
    })();
    const fullscreenIcon = exit => <svg viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path d={exit ? 'M24 13v11H13m27-11v11h11M13 40h11v11m16 0V40h11' : 'M24 13H13v11m27-11h11v11M13 40v11h11m16 0h11V40'} stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>;
    const isEmpty = view.status !== 'ready';
    const preferredProvider = view.providerPreference || 'auto';
    const preferredUnavailable = preferredProvider !== 'auto' && !view.providers.includes(preferredProvider);
    const hasTranslation = view.displayMode === 'translate' || view.displayMode === 'both';
    const hasRomanization = view.displayMode === 'romanize' || view.displayMode === 'both';
    const setDisplayMode = (nextMode) => {
      patchView({ displayMode: nextMode });
      (lastArgs?.[5] || options.setDisplayMode)?.(nextMode, song);
    };
    const toggleTranslation = () => {
      const next = !hasTranslation;
      setDisplayMode(next && hasRomanization ? 'both' : next ? 'translate' : hasRomanization ? 'romanize' : 'none');
    };
    const toggleRomanization = () => {
      const next = !hasRomanization;
      setDisplayMode(hasTranslation && next ? 'both' : hasTranslation ? 'translate' : next ? 'romanize' : 'none');
    };
    const translateButtonLabel = hasTranslation && hasRomanization
      ? label('playerTranslationAndRomanization', 'Translation + romanization')
      : hasTranslation ? label('playerTranslation', 'Translation')
      : hasRomanization ? label('playerRomanization', 'Romanization')
      : label('playerTranslation', 'Translation');
    const currentSourceLabel = preferredProvider === 'auto'
      ? (view.source || label('playerAutomatic', 'Automatic'))
      : (view.providerNames?.[preferredProvider] || preferredProvider);
    const backgroundStyleLabel = (view.backgroundRenderer || 'mesh') === 'titanium'
      ? label('playerBackgroundTitanium', 'Titanium')
      : label('playerBackgroundMesh', 'Mesh');
    const displayFeedback = view.displayFeedback || {};
    const secondaryStatus = [];
    const secondaryFallbacks = {
      translation: {
        loading: 'Loading translation…',
        unavailable: 'Translation is unavailable from the current lyrics source',
        error: 'Unable to load translation from the current lyrics source',
      },
      romanization: {
        loading: 'Loading romanization…',
        unavailable: 'Romanization is unavailable from the current lyrics source',
        error: 'Unable to load romanization from the current lyrics source',
      },
    };
    const addSecondaryStatus = (kind, state) => {
      if (state === 'loading') secondaryStatus.push({ kind, state, key: `player${kind === 'translation' ? 'Translation' : 'Romanization'}Loading` });
      else if (state === 'unavailable') secondaryStatus.push({ kind, state, key: `player${kind === 'translation' ? 'Translation' : 'Romanization'}Unavailable` });
      else if (state === 'error') secondaryStatus.push({ kind, state, key: `player${kind === 'translation' ? 'Translation' : 'Romanization'}Error` });
    };
    if (hasTranslation) addSecondaryStatus('translation', view.translating ? 'loading' : displayFeedback.translation);
    if (hasRomanization) addSecondaryStatus('romanization', displayFeedback.romanization);
    const queueTitle = label('playerQueue', 'Up next');
    const hasQueueItems = view.queue.items.length > 0;
    const queuePanel = <section id={PLAYER_QUEUE_PANEL_ID} className="lyplus-amll-queue-view" aria-labelledby={`${PLAYER_QUEUE_PANEL_ID}-heading`}>
      <h2 id={`${PLAYER_QUEUE_PANEL_ID}-heading`} className="lyplus-amll-queue-heading">{queueTitle}</h2>
      <div className="lyplus-amll-queue-viewport">
        <div className="lyplus-amll-queue-scroll" ref={visibleQueue ? mountQueueScroll : undefined}>
          <div>
            <ol className="lyplus-amll-queue" aria-busy={(view.queueLoading && !hasQueueItems) || view.queuePlayingIndex !== null}>{visibleQueue && view.queue.items.map(item => {
              const isCurrent = item.index === view.queue.position;
              const isSwitching = view.queuePlayingIndex === item.index;
              const durationText = formatQueueDuration(item.duration);
              const corrected = view.queue.titleFixes?.[item.appleId];
              const title = corrected?.name || item.title;
              const artist = corrected?.artistName || item.artist;
              return <li key={item.rowKey} data-row-key={item.rowKey} aria-current={isCurrent ? 'true' : undefined} data-played={item.index < view.queue.position ? 'true' : undefined}>
                <button type="button" className="lyplus-amll-queue-item" disabled={!view.queue.canSelect || !item.id || view.queuePlayingIndex !== null || (view.queueLoading && !hasQueueItems)} onClick={() => playQueueItem(item)}>
                  <span className="lyplus-amll-queue-cover" aria-hidden="true">♫{item.artwork && <img src={item.artwork} alt="" loading="lazy" onError={event => { event.currentTarget.style.visibility = 'hidden'; }} />}
                    <span className="lyplus-amll-queue-cover-overlay" data-switching={isSwitching ? 'true' : undefined}>
                      {isSwitching ? <span className="lyplus-amll-queue-busy" /> : isCurrent ? <QueueEqualizer /> : <PlayIcon />}
                    </span>
                  </span>
                  <span className="lyplus-amll-queue-info"><strong title={title}>{title}</strong>{artist && <small title={artist}>{artist}</small>}</span>
                  {durationText && <span className="lyplus-amll-queue-duration" aria-hidden="true">{durationText}</span>}
                  {isCurrent && <span className="lyplus-amll-sr-only">{label('playerQueueCurrent', 'Current song')}</span>}
                </button>
              </li>;
            })}</ol>
            {!view.queueLoading && !view.queueError && hasQueueItems && !view.queue.canSelect && <p role="status">{label('playerQueueControlUnavailable', 'Apple Music cannot switch queue items right now')}</p>}
            {view.queuePlayingIndex !== null && <p role="status">{label('playerQueuePlaying', 'Switching song…')}</p>}
            {view.queueLoading && !hasQueueItems && <p role="status">{label('playerQueueLoading', 'Refreshing queue…')}</p>}
            {view.queueError && <div className="lyplus-amll-feedback" role="alert"><span>{label('playerQueueLoadFailed', 'Unable to load the queue')}</span><button type="button" onClick={refreshQueue}>{label('playerQueueRetry', 'Retry')}</button></div>}
            {!view.queueLoading && !view.queueError && !hasQueueItems && <p>{label('playerQueueEmpty', 'The queue is empty')}</p>}
          </div>
        </div>
      </div>
    </section>;
    const fullPlayer = view.fullMounted && <div ref={playerRootRef} tabIndex={-1} className={`lyplus-amll-player${isEmpty ? ' lyplus-amll-no-timed-lyrics' : ''}`}
      onPointerDownCapture={event => { delete event.currentTarget.dataset.keyboardFocus; }}
      onKeyDownCapture={event => { if (event.key === 'Tab') event.currentTarget.dataset.keyboardFocus = 'true'; }}
      onClickCapture={event => {
        if (event.detail > 0 && event.target.closest?.('[data-lyplus-side-view-toggle]')) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
      style={{ '--lyplus-player-font': view.fontFamily || undefined }} data-custom-font={view.fontFamily ? 'true' : undefined}>
      <PrebuiltLyricPlayer
        className="lyplus-amll-layout"
        lyricTimeOffsetMs={view.offset}
        inlinePronunciationAlignment={view.inlinePronunciationAlignment}
        playlistOpened={!!view.queueOpen}
        playlistSlot={queuePanel}
        onPlaylistOpenedChange={opened => opened ? openQueue() : closePanels(false)}
        playlistControls={view.queueOpen ? PLAYER_QUEUE_PANEL_ID : undefined}
        playlistButtonLabel={queueTitle}
        coverProps={{
          ref: coverRef,
          className: 'lyplus-amll-cover',
          'data-lyplus-cover-song-id': view.coverSongId || undefined,
          videoOverlay: view.coverVideoEnabled && !view.lightweight && view.coverSongId ? <CoverVideoOverlay
            key={view.coverSongId}
            songId={view.coverSongId}
            sendCommand={options.sendCommand}
            controllerRef={coverVideoControllerRef}
          /> : null,
        }}
        controlThumbProps={{ buttonLabel: label('playerClose', 'Close') }}
        onAirPlayClick={() => command('airplay')}
        menuButtonProps={{
          'data-lyplus-menu-trigger': 'true',
          'aria-haspopup': 'menu',
          'aria-expanded': panelOpen,
          'aria-label': label('playerSettings', 'Lyrics settings'),
          title: label('playerSettings', 'Lyrics settings'),
        }}
        favoriteButtonSlot={<ToggleIconButton
          className="lyplus-amll-favorite" checked={view.isFavorited === true}
          uncheckedIcon={<StarIcon />} checkedIcon={<StarFilledIcon />}
          title={favoriteLabel} aria-label={favoriteLabel} aria-pressed={view.isFavorited === true}
          aria-busy={view.favoriteBusy || undefined} aria-disabled={view.favoriteBusy}
          onClick={toggleFavorite}
        />}
        fullscreenButtonSlot={options.browserFullscreen && <ToggleIconButton
          className="lyplus-amll-fullscreen" checked={view.fullscreen}
          uncheckedIcon={fullscreenIcon(false)} checkedIcon={fullscreenIcon(true)}
          title={fullscreenLabel} aria-label={fullscreenLabel} aria-pressed={!!view.fullscreen}
          disabled={!!view.fullscreenBusy} onClick={toggleFullscreen}
        />}
      />
      <MotionConfig reducedMotion={view.lightweight ? 'always' : 'user'}>
        <motion.div
          className="lyplus-amll-translate-dock"
          initial={false}
          animate={translateVisible ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.88 }}
          transition={POPOVER_SPRING}
          data-hidden={!translateVisible ? 'true' : undefined}
          aria-hidden={!translateVisible || undefined}
          inert={!translateVisible || undefined}
        >
          <motion.button
            ref={translateButtonRef}
            type="button"
            className="lyplus-amll-translate-trigger"
            data-active={hasTranslation || hasRomanization ? 'true' : 'false'}
            data-open={translateOpen ? 'true' : 'false'}
            aria-haspopup="menu"
            aria-expanded={translateOpen}
            aria-label={translateButtonLabel}
            title={translateButtonLabel}
            whileHover={{ scale: 1.06 }}
            whileTap={{ scale: 0.88 }}
            transition={{ type: 'spring', stiffness: 520, damping: 28 }}
            onClick={toggleTranslateMenu}
          >
            <AppleTranslateIcon />
          </motion.button>
          <AnimatePresence>
            {translateOpen && <motion.div
              key="translate-popover"
              ref={translatePopoverRef}
              className="lyplus-amll-popover lyplus-amll-translate-popover"
              role="menu"
              aria-label={label('playerDisplay', 'Display')}
              style={{ transformOrigin: 'top right' }}
              initial={{ opacity: 0, scale: 0.84, y: -6, filter: 'blur(6px)' }}
              animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)', transition: POPOVER_SPRING }}
              exit={{ opacity: 0, scale: 0.9, y: -4, filter: 'blur(4px)', transition: POPOVER_EXIT }}
            >
              <div className="lyplus-amll-menu-group">
                <button type="button" role="menuitemcheckbox" aria-checked={hasTranslation} className="lyplus-amll-menu-item lyplus-amll-menu-check-row" onClick={toggleTranslation}>
                  <AnimatedCheck checked={hasTranslation} />
                  <span className="lyplus-amll-menu-label">{label('playerTranslation', 'Translation')}</span>
                </button>
                <button type="button" role="menuitemcheckbox" aria-checked={hasRomanization} className="lyplus-amll-menu-item lyplus-amll-menu-check-row" onClick={toggleRomanization}>
                  <AnimatedCheck checked={hasRomanization} />
                  <span className="lyplus-amll-menu-label">{label('playerRomanization', 'Romanization')}</span>
                </button>
              </div>
              <AnimatePresence initial={false}>
                {secondaryStatus.length > 0 && <motion.div
                  key="translate-status"
                  className="lyplus-amll-menu-status-wrap"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.2, ease: [0.32, 0.72, 0, 1] }}
                >
                  <div className="lyplus-amll-menu-status" role="status">
                    {secondaryStatus.map(item => <span key={`${item.kind}-${item.state}`} data-state={item.state}>{label(item.key, secondaryFallbacks[item.kind][item.state])}</span>)}
                  </div>
                </motion.div>}
              </AnimatePresence>
            </motion.div>}
          </AnimatePresence>
        </motion.div>
        <input type="file" hidden ref={importInput} accept=".ttml,.xml,application/ttml+xml,application/xml,text/xml" aria-label={label('playerImportTTML', 'Import TTML')}
          onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; importTTML(file, importSong.current); }} />
        {!view.connected && <div className="lyplus-amll-connection" role="status">{label('playerConnecting', 'Connecting to Apple Music…')}</div>}
        {isEmpty && !hideLyrics && <div className="lyplus-amll-empty" role="status" data-hidden={view.queueOpen ? 'true' : undefined} aria-hidden={view.queueOpen || undefined} inert={view.queueOpen || undefined}>
          {view.status === 'plain' ? <div className="lyplus-amll-plain">{view.plain?.map((line, index) => <p key={index} dir="auto">{line.text}{line.translation && <small>{line.translation}</small>}{line.romanization && <small>{line.romanization}</small>}</p>)}</div>
            : <div><span className="lyplus-amll-empty-icon">♫</span><p>{view.status === 'loading' ? label('playerLoadingLyrics', 'Loading lyrics…') : view.status === 'error' ? label('playerNotFoundError', 'Unable to load lyrics') : label('playerSongNotFound', 'No lyrics available')}</p></div>}
        </div>}
        <AnimatePresence>
          {panelOpen && <motion.div
            key="context-menu"
            ref={menuPopoverRef}
            className="lyplus-amll-popover lyplus-amll-context-menu"
            role="menu"
            aria-label={label('playerSettings', 'Lyrics settings')}
            style={{
              left: menuLayout.left,
              top: menuLayout.top,
              bottom: menuLayout.bottom,
              transformOrigin: `${menuLayout.originX} ${menuLayout.originY}`,
            }}
            initial={{ opacity: 0, scale: 0.86, y: menuLayout.side === 'above' ? 8 : -8, filter: 'blur(6px)' }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)', transition: POPOVER_SPRING }}
            exit={{ opacity: 0, scale: 0.91, y: menuLayout.side === 'above' ? 5 : -5, filter: 'blur(4px)', transition: POPOVER_EXIT }}
          >
            <AnimatedMenuBody pageKey={view.menuPage} direction={view.menuDirection} maxHeight={menuLayout.maxHeight}>
              {view.menuPage === 'main' && <>
                <div className="lyplus-amll-menu-group">
                  {view.inLibrary === true ? <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-item-danger" disabled={!hasCatalogId || accountBusy} onClick={() => navigateMenu('confirmDeleteLibrary', 1)}>
                    <span className="lyplus-amll-menu-label">{view.libraryBusy ? label('playerLibraryUpdating', 'Updating library…') : label('playerDeleteFromLibrary', 'Delete from Library')}</span>
                    <span className="lyplus-amll-menu-icon"><TrashIcon /></span>
                  </button> : <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={!hasCatalogId || accountBusy} onClick={() => toggleLibrary(true)}>
                    <span className="lyplus-amll-menu-label">{view.libraryBusy ? label('playerLibraryUpdating', 'Updating library…') : label('playerAddToLibrary', 'Add to Library')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.addToLibrary}</span>
                  </button>}
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-nav" disabled={!hasCatalogId || view.playlistBusy} onClick={openPlaylistsMenu}>
                    <span className="lyplus-amll-menu-label">{label('playerAddToPlaylist', 'Add to Playlist')}</span>
                    <span className="lyplus-amll-menu-trailing">
                      <span className="lyplus-amll-menu-icon">{MENU_ICONS.addToPlaylist}</span>
                      <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronRight}</span>
                    </span>
                  </button>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={!hasCatalogId || view.stationBusy} onClick={createStationForSong}>
                    <span className="lyplus-amll-menu-label">{view.stationBusy ? label('playerCreatingStation', 'Creating station…') : label('playerCreateStation', 'Create Station')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.createStation}</span>
                  </button>
                </div>
                <div className="lyplus-amll-menu-group">
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={!hasCatalogId || accountBusy} onClick={toggleSuggestLess}>
                    <span className="lyplus-amll-menu-label">{view.isSuggestedLess ? label('playerUndoSuggestLess', 'Undo Suggest Less') : label('playerSuggestLess', 'Suggest Less')}</span>
                    <span className="lyplus-amll-menu-icon">{view.isSuggestedLess ? MENU_ICONS.suggestLessFilled : MENU_ICONS.suggestLess}</span>
                  </button>
                  {canWebShare && <button type="button" role="menuitem" className="lyplus-amll-menu-item" onClick={shareSong}>
                    <span className="lyplus-amll-menu-label">{label('playerShare', 'Share')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.share}</span>
                  </button>}
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={!shareUrl} onClick={copySongLink}>
                    <span className="lyplus-amll-menu-label">{label('playerCopyLink', 'Copy Link')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.copyLink}</span>
                  </button>
                </div>
                <div className="lyplus-amll-menu-group">
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-nav" disabled={!!view.localLyricsAction} onClick={() => navigateMenu('source', 1)}>
                    <span className="lyplus-amll-menu-label">{label('playerLyricsSource', 'Lyrics source')}</span>
                    <span className="lyplus-amll-menu-trailing">
                      <span className="lyplus-amll-menu-value">{currentSourceLabel}</span>
                      <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronRight}</span>
                    </span>
                  </button>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-nav" onClick={() => navigateMenu('offset', 1)}>
                    <span className="lyplus-amll-menu-label">{label('playerLyricsOffset', 'Lyrics offset (ms)')}</span>
                    <span className="lyplus-amll-menu-trailing">
                      <span className="lyplus-amll-menu-value lyplus-amll-menu-num">{view.offset > 0 ? `+${view.offset}` : view.offset} ms</span>
                      <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronRight}</span>
                    </span>
                  </button>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-reload" disabled={!!view.localLyricsAction} onClick={() => { closePopovers(false); (lastArgs?.[4] || options.reloadLyrics)?.(song, false, true); }}>
                    <span className="lyplus-amll-menu-label">{label('playerReloadLyrics', 'Reload lyrics')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.reload}</span>
                  </button>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-nav" onClick={() => navigateMenu('playerSettings', 1)}>
                    <span className="lyplus-amll-menu-label">{label('playerMoreSettings', 'Player settings')}</span>
                    <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronRight}</span>
                  </button>
                </div>
              </>}
              {view.menuPage === 'confirmDeleteLibrary' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('main', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerDeleteFromLibrary', 'Delete from Library')}</span>
                </button>
                <div className="lyplus-amll-menu-note">
                  {label('playerDeleteFromLibraryConfirm', 'Remove this song from your library and playlists?')}
                </div>
                <div className="lyplus-amll-menu-group">
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-item-danger" disabled={accountBusy} onClick={() => toggleLibrary(false)}>
                    <span className="lyplus-amll-menu-label">{view.libraryBusy ? label('playerLibraryUpdating', 'Updating library…') : label('playerDeleteFromLibrary', 'Delete from Library')}</span>
                    <span className="lyplus-amll-menu-icon"><TrashIcon /></span>
                  </button>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={accountBusy} onClick={() => navigateMenu('main', -1)}>
                    <span className="lyplus-amll-menu-label">{label('playerCancel', 'Cancel')}</span>
                  </button>
                </div>
              </>}
              {view.menuPage === 'playlist' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('main', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerAddToPlaylist', 'Add to Playlist')}</span>
                </button>
                <div className="lyplus-amll-menu-group">
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-nav" disabled={view.playlistBusy} onClick={() => { patchView({ newPlaylistName: '' }); navigateMenu('newPlaylist', 1); }}>
                    <span className="lyplus-amll-menu-label">{label('playerNewPlaylist', 'New Playlist')}</span>
                    <span className="lyplus-amll-menu-trailing">
                      <span className="lyplus-amll-menu-icon">{MENU_ICONS.addToLibrary}</span>
                      <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronRight}</span>
                    </span>
                  </button>
                </div>
                <div className="lyplus-amll-menu-group">
                  {view.playlistsLoading && <div className="lyplus-amll-menu-note" role="status">{label('playerPlaylistsLoading', 'Loading playlists…')}</div>}
                  {!view.playlistsLoading && view.playlistsError && <>
                    <div className="lyplus-amll-menu-note" role="alert">{label(view.playlistsError, 'Unable to load playlists')}</div>
                    <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-reload" onClick={refreshPlaylists}>
                      <span className="lyplus-amll-menu-label">{label('playerQueueRetry', 'Retry')}</span>
                      <span className="lyplus-amll-menu-icon">{MENU_ICONS.reload}</span>
                    </button>
                  </>}
                  {!view.playlistsLoading && !view.playlistsError && view.playlists.length === 0 && (
                    <div className="lyplus-amll-menu-note">{label('playerPlaylistsEmpty', 'No editable playlists found')}</div>
                  )}
                  {!view.playlistsLoading && !view.playlistsError && view.playlists.map(playlist => <button
                    key={playlist.id}
                    type="button"
                    role="menuitem"
                    className="lyplus-amll-menu-item lyplus-amll-menu-playlist-row"
                    disabled={view.playlistBusy}
                    onClick={() => addCurrentSongToPlaylist(playlist)}
                  >
                    <span className="lyplus-amll-menu-playlist-cover" aria-hidden="true">
                      ♫{playlist.artwork && <img src={playlist.artwork} alt="" loading="lazy" onError={event => { event.currentTarget.style.visibility = 'hidden'; }} />}
                    </span>
                    <span className="lyplus-amll-menu-label lyplus-amll-menu-ellipsis" title={playlist.name}>{playlist.name}</span>
                  </button>)}
                </div>
              </>}
              {view.menuPage === 'newPlaylist' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('playlist', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerNewPlaylist', 'New Playlist')}</span>
                </button>
                <form className="lyplus-amll-menu-group" onSubmit={createPlaylistAndAdd}>
                  <div className="lyplus-amll-playlist-form-field">
                    <input
                      type="text"
                      className="lyplus-amll-playlist-input"
                      maxLength={200}
                      autoFocus
                      value={view.newPlaylistName}
                      placeholder={label('playerNewPlaylistPlaceholder', 'Playlist name')}
                      aria-label={label('playerNewPlaylistPlaceholder', 'Playlist name')}
                      disabled={view.playlistBusy}
                      onChange={event => patchView({ newPlaylistName: event.target.value })}
                    />
                  </div>
                  <button type="submit" role="menuitem" className="lyplus-amll-menu-item" disabled={view.playlistBusy || !String(view.newPlaylistName || '').trim()}>
                    <span className="lyplus-amll-menu-label">{label('playerCreateAndAdd', 'Create & Add')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.addToLibrary}</span>
                  </button>
                </form>
              </>}
              {view.menuPage === 'playerSettings' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('main', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerMoreSettings', 'Player settings')}</span>
                </button>
                <div className="lyplus-amll-menu-group">
                  <button type="button" role="menuitemcheckbox" aria-checked={view.animated !== false} className="lyplus-amll-menu-item" onClick={() => changeSettings({ appleMusicAMLLBackground: !(view.animated !== false) })}>
                    <span className="lyplus-amll-menu-label">{label('playerAnimatedBackground', 'Animated background')}</span>
                    <AnimatedCheck checked={view.animated !== false} />
                  </button>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-nav" onClick={() => navigateMenu('background', 1)}>
                    <span className="lyplus-amll-menu-label">{label('playerBackgroundRenderer', 'Background style')}</span>
                    <span className="lyplus-amll-menu-trailing">
                      <span className="lyplus-amll-menu-value">{backgroundStyleLabel}</span>
                      <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronRight}</span>
                    </span>
                  </button>
                </div>
                <div className="lyplus-amll-menu-group">
                  {options.importTTML && <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={!song?.appleId || !!view.localLyricsAction} title={label('playerImportTTMLHint', 'Saved for this song · up to 2 MB')} onClick={() => { importSong.current = { ...song }; importInput.current?.click(); }}>
                    <span className="lyplus-amll-menu-label">{view.localLyricsAction === 'import' ? label('playerImportingTTML', 'Importing TTML…') : label('playerImportTTML', 'Import TTML')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.importFile}</span>
                  </button>}
                  {options.removeLocalTTML && view.providers.includes('local') && <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-item-danger" disabled={!song?.appleId || !!view.localLyricsAction} onClick={removeLocalTTML}>
                    <span className="lyplus-amll-menu-label">{view.localLyricsAction === 'remove' ? label('playerRemovingLocalTTML', 'Removing…') : label('playerRemoveLocalTTML', 'Remove imported TTML')}</span>
                    <span className="lyplus-amll-menu-icon"><TrashIcon /></span>
                  </button>}
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={!song?.appleId || !!view.downloadingNativeTTML} onClick={downloadNativeTTML}>
                    <span className="lyplus-amll-menu-label">{view.downloadingNativeTTML ? label('playerDownloadingNativeTTML', 'Fetching native TTML…') : label('playerExportNativeTTML', 'Export native TTML')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.exportFile}</span>
                  </button>
                </div>
                <div className="lyplus-amll-menu-group">
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item" onClick={() => { closePopovers(false); options.onFallback?.(); }}>
                    <span className="lyplus-amll-menu-label">{label('playerNativePlayer', 'Native player')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.nativePlayer}</span>
                  </button>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-nav" onClick={() => navigateMenu('advanced', 1)}>
                    <span className="lyplus-amll-menu-label">{label('playerAdvanced', 'Advanced')}</span>
                    <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronRight}</span>
                  </button>
                </div>
              </>}
              {view.menuPage === 'source' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('main', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerLyricsSource', 'Lyrics source')}</span>
                </button>
                <div className="lyplus-amll-menu-group">
                  {[
                    { value: 'auto', label: label('playerAutomatic', 'Automatic'), detail: view.source || '' },
                    ...view.providers.map(provider => ({ value: provider, label: view.providerNames?.[provider] || provider, detail: '' })),
                    ...(preferredUnavailable ? [{ value: preferredProvider, label: view.providerNames?.[preferredProvider] || preferredProvider, detail: label('playerSourceUnavailable', 'currently unavailable'), disabled: true }] : []),
                  ].map(option => <button
                    key={option.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={preferredProvider === option.value}
                    disabled={option.disabled || !!view.localLyricsAction}
                    className="lyplus-amll-menu-item lyplus-amll-menu-check-row"
                    onClick={() => { if (!option.disabled && option.value !== preferredProvider) (lastArgs?.[8] || options.switchProvider)?.(option.value, song); }}
                  >
                    <AnimatedCheck checked={preferredProvider === option.value} />
                    <span className="lyplus-amll-menu-stack">
                      <span className="lyplus-amll-menu-label">{option.label}</span>
                      {option.detail && <small className="lyplus-amll-menu-sub">{option.detail}</small>}
                    </span>
                  </button>)}
                </div>
                {preferredProvider !== 'auto' && view.provider !== preferredProvider && view.source && <div className="lyplus-amll-menu-status">
                  <span>{label('playerCurrentSource', 'Current source')}: {view.source}</span>
                </div>}
              </>}
              {view.menuPage === 'offset' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('main', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerLyricsOffset', 'Lyrics offset (ms)')}</span>
                </button>
                <div className="lyplus-amll-menu-group">
                  <div className="lyplus-amll-offset-row">
                    <button type="button" className="lyplus-amll-offset-btn" aria-label="-100 ms" onClick={() => setOffset(view.offset - 100)}>{MENU_ICONS.minus}</button>
                    <label className="lyplus-amll-offset-input">
                      <input type="number" min="-10000" max="10000" step="10" value={view.offset} aria-label={label('playerLyricsOffset', 'Lyrics offset (ms)')} onChange={event => setOffset(event.target.value)} />
                      <span>ms</span>
                    </label>
                    <button type="button" className="lyplus-amll-offset-btn" aria-label="+100 ms" onClick={() => setOffset(view.offset + 100)}>{MENU_ICONS.plus}</button>
                  </div>
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item lyplus-amll-menu-reload" disabled={view.offset === 0} onClick={() => setOffset(0)}>
                    <span className="lyplus-amll-menu-label">{label('playerResetOffset', 'Reset offset')}</span>
                    <span className="lyplus-amll-menu-icon">{MENU_ICONS.reload}</span>
                  </button>
                </div>
              </>}
              {view.menuPage === 'background' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('playerSettings', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerBackgroundRenderer', 'Background style')}</span>
                </button>
                <div className="lyplus-amll-menu-group">
                  {[
                    { value: 'mesh', label: label('playerBackgroundMesh', 'Mesh') },
                    { value: 'titanium', label: label('playerBackgroundTitanium', 'Titanium') },
                  ].map(option => {
                    const selected = (view.backgroundRenderer || 'mesh') === option.value;
                    return <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className="lyplus-amll-menu-item lyplus-amll-menu-check-row"
                      onClick={() => { if (!selected) changeSettings({ appleMusicAMLLBackgroundRenderer: option.value }); }}
                    >
                      <AnimatedCheck checked={selected} />
                      <span className="lyplus-amll-menu-label">{option.label}</span>
                    </button>;
                  })}
                </div>
              </>}
              {view.menuPage === 'advanced' && <>
                <button type="button" className="lyplus-amll-menu-back" onClick={() => navigateMenu('playerSettings', -1)}>
                  <span className="lyplus-amll-menu-chevron">{MENU_ICONS.chevronLeft}</span>
                  <span>{label('playerAdvanced', 'Advanced')}</span>
                </button>
                <div className="lyplus-amll-menu-group">
                  <button type="button" role="menuitem" className="lyplus-amll-menu-item" disabled={view.diagnosing} onClick={startDiagnostics}>
                    <span className="lyplus-amll-menu-label">{view.diagnosing ? label('playerDiagnosing', 'Recording stutter data; keep playing…') : label('playerDiagnose', 'Diagnose stutter (20 seconds)')}</span>
                  </button>
                  {view.diagnosticSummary && <>
                    <div className="lyplus-amll-menu-metrics">
                      <div><span>{label('playerDiagnosticRate', 'Page callback rate')}</span><strong>{view.diagnosticSummary.frames.callbackRateHz ?? '—'} Hz</strong></div>
                      <div><span>{label('playerDiagnosticSlow', 'Long intervals (>50ms)')}</span><strong>{view.diagnosticSummary.frames.over50ms}</strong></div>
                    </div>
                    <button type="button" role="menuitem" className="lyplus-amll-menu-item" onClick={exportDiagnostics}>
                      <span className="lyplus-amll-menu-label">{label('playerExportDiagnostics', 'Export diagnostic report')}</span>
                      <span className="lyplus-amll-menu-icon">{MENU_ICONS.exportFile}</span>
                    </button>
                  </>}
                </div>
              </>}
            </AnimatedMenuBody>
          </motion.div>}
        </AnimatePresence>
      </MotionConfig>
      {view.toast && <div className="lyplus-amll-toast" role="status">{view.toast}</div>}
    </div>;
    return <div className="lyplus-presentation" data-presentation={view.presentation}>
      <div className="lyplus-presentation-full" inert={!view.targetExpanded} aria-hidden={!view.targetExpanded || undefined}>
        {fullPlayer}
      </div>
    </div>;
  }

  const api = {
    updateSong, displayLyrics, updateCurrentTick: updateTick,
    updatePlayback(state) {
      if (destroyed) return;
      playback = state;
      const sameFavoriteSong = !!song.appleId && state.favoriteSongId === String(song.appleId);
      patchView({
        isFavorited: sameFavoriteSong && typeof state.isFavorited === 'boolean' ? state.isFavorited : null,
        canFavorite: sameFavoriteSong && typeof state.isFavorited === 'boolean' && state.canFavorite === true,
        isSuggestedLess: sameFavoriteSong && typeof state.isSuggestedLess === 'boolean' ? state.isSuggestedLess : null,
        canSuggestLess: sameFavoriteSong && typeof state.isSuggestedLess === 'boolean' && state.canSuggestLess === true,
        inLibrary: sameFavoriteSong && typeof state.inLibrary === 'boolean' ? state.inLibrary : null,
        canLibrary: sameFavoriteSong && typeof state.inLibrary === 'boolean' && state.canLibrary === true,
      });
      if (state.queueRevision !== undefined && state.queueRevision !== null && state.queueRevision !== lastQueueRevision) {
        lastQueueRevision = state.queueRevision;
        if (store.get(viewAtom).queueOpen) refreshQueue();
      }
      if (!state.isPlaying) {
        store.set(lyricPlaybackReadyAtom, false);
        diagnostics.finish('paused');
      }
      if (!store.get(viewAtom).connected) patchView({ connected: true });
      const hasSample = Number.isFinite(state.sampledAt)
        && Number.isSafeInteger(state.sampleSequence) && Number.isSafeInteger(state.timelineRevision);
      if (hasSample) updateTick(state.currentTime, state);
      else {
        updateTick(state.currentTime);
        if (state.isPlaying) store.set(lyricPlaybackReadyAtom, true);
      }
      store.set(data.musicPlayingAtom, !!state.isPlaying);
      if (Number.isFinite(state.duration)) store.set(data.musicDurationAtom, Math.max(0, state.duration * 1000));
      if (Number.isFinite(state.volume) && store.get(data.musicVolumeAtom) !== state.volume) store.set(data.musicVolumeAtom, state.volume);
      store.set(controls.isShuffleActiveAtom, !!state.shuffle);
      store.set(controls.repeatModeAtom, state.repeat || 'off');
      store.set(controls.isShuffleEnabledAtom, state.capabilities?.shuffle !== false);
      store.set(controls.isRepeatEnabledAtom, state.capabilities?.repeat !== false);
    },
    updateSettings(next) {
      diagnostics.finish('settings-changed');
      const previous = settings;
      applySettings(next);
      if (lastArgs) {
        lastArgs[3] = settings;
        lastArgs[6] = settings.largerTextMode || 'lyrics';
        const lyricsKeys = ['wordByWord', 'largerTextMode', 'hidePhoneticDup', 'hideChinesePronunciation',
          'hideOpeningCredits', 'appleMusicDisplayMode', 'displayMode'];
        if (lyricsKeys.some(key => settings[key] !== previous[key])) displayLyrics(...lastArgs);
      }
      if (settings.lightweight) invalidatePresentation();
    },
    preparePresentation,
    settlePresentation,
    updateDisplayMode(lyrics, displayMode, nextSettings) {
      if (lastArgs) { lastArgs[0] = lyrics; lastArgs[2] = displayMode; lastArgs[3] = nextSettings || settings; displayLyrics(...lastArgs); }
    },
    setUserOffset(value) { offset = Number(value) || 0; if (lastArgs) lastArgs[11] = offset; patchView({ offset }); },
    setAvailableProviders(providers) { patchView({ providers: [...new Set(providers || [])] }); },
    setVisible(value) {
      visible = !!value;
      if (!visible) {
        stopPlayerCursorIdle();
        diagnostics.finish('hidden');
        invalidatePresentation();
      } else {
        resetPlayerCursorIdle();
      }
      store.set(config.isLyricPageOpenedAtom, visible && settledExpanded && !document.hidden);
      applySettings({});
    },
    setTranslationLoading(value) { patchView({ translating: !!value }); },
    showToast: toast,
    displaySongNotFound() { lastArgs = undefined; store.set(data.musicLyricLinesAtom, []); patchView({ status: 'empty' }); },
    displaySongError() { lastArgs = undefined; store.set(data.musicLyricLinesAtom, []); patchView({ status: 'error' }); },
    cleanupLyrics() { lastArgs = undefined; diagnostics.finish('lyrics-reloading'); store.set(data.musicLyricLinesAtom, []); patchView({ status: 'loading' }); },
    dispose() {
      destroyed = true;
      stopPlayerCursorIdle();
      clearPresentationPreparation();
      openingArtwork = null;
      window.removeEventListener('resize', onLayoutChange);
      clearTimeout(lyricSeekTimer);
      coverVideoControllerRef.current?.disable();
      fontLoader.dispose();
      diagnostics.dispose();
      diagnosticReport = null;
      clearTimeout(toastTimer);
      clearTimeout(downloadTimer);
      if (downloadURL) URL.revokeObjectURL(downloadURL);
      store.set(config.isLyricPageOpenedAtom, false);
      root.unmount();
      root = null;
    },
  };
  if (options.initialSong) api.updateSong(options.initialSong);
  if (options.initialPlayback) api.updatePlayback(options.initialPlayback);
  window.addEventListener('resize', onLayoutChange);
  root = createRoot(host, { onUncaughtError: (error) => { console.error('YouLy+ AMLL:', error); options.onFallback?.(); } });
  root.render(<Provider store={store}><PlayerView /></Provider>);
  return api;
}

globalThis.LyPlusAMLL = { createPlayer };
