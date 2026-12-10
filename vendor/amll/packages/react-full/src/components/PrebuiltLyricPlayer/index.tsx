/**
 * @fileoverview
 * 已经部署好所有组件的歌词播放器组件，在正确设置所有的 Jotai 状态后可以开箱即用
 */

import {
	type BaseRenderer,
	DomLyricPlayer,
	type InlinePronunciationAlignment,
	IsolationRenderer,
	type OptimizeLyricOptions,
	TitaniumRenderer,
} from "@applemusic-like-lyrics/core";
import {
	BackgroundRender,
	LyricPlayer,
	type LyricPlayerRef,
} from "@applemusic-like-lyrics/react";
import structuredClone from "@ungap/structured-clone";
import classNames from "classnames";
import { AnimatePresence, LayoutGroup } from "framer-motion";
import { atom, useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import {
	type ComponentPropsWithRef,
	type FC,
	type HTMLProps,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { AutoLyricLayout } from "../../layout/auto";
import { toDuration } from "../../utils";
import { useComposedRefs } from "../../utils/useComposedRefs";
import { AudioFFTVisualizer } from "../AudioFFTVisualizer";
import { AudioQualityTag } from "../AudioQualityTag";
import { BouncingSlider } from "../BouncingSlider";
import { ControlThumb } from "../ControlThumb";
import { Cover } from "../Cover";
import { MediaButton } from "../MediaButton";
import { MusicInfo } from "../MusicInfo";
import { PrebuiltToggleIconButton } from "../ToggleIconButton";
import { PrebuiltToggleIconButtonType } from "../ToggleIconButton/prebuilt-enum";

import { VolumeControl } from "../VolumeControlSlider";

import IconForward from "./icon_forward.svg?react";
import IconPause from "./icon_pause.svg?react";
import IconPlay from "./icon_play.svg?react";
import IconRewind from "./icon_rewind.svg?react";
import RepeatIcon from "./repeat.svg?react";
import RepeatActiveIcon from "./repeat-active.svg?react";
import RepeatOneActiveIcon from "./repeat-one-active.svg?react";
import ShuffleIcon from "./shuffle.svg?react";
import ShuffleActiveIcon from "./shuffle-active.svg?react";

import "./icon-animations.css";
import React from "react";
import {
	onChangeVolumeAtom,
	onClickAudioQualityTagAtom,
	onClickControlThumbAtom,
	onLyricLineClickAtom,
	onLyricLineContextMenuAtom,
	onPlayOrResumeAtom,
	onRequestNextSongAtom,
	onRequestOpenMenuAtom,
	onRequestPrevSongAtom,
	onSeekPositionAtom,
} from "../../states/callbacks";
import {
	CSS_BACKGROUND_RENDERER_ID,
	cssBackgroundPropertyAtom,
	DEFAULT_BACKGROUND_RENDERER_ID,
	enableLyricLineBlurEffectAtom,
	enableLyricLineScaleEffectAtom,
	enableLyricLineSpringAnimationAtom,
	enableLyricRomanLineAtom,
	enableLyricSwapTransRomanLineAtom,
	enableLyricTranslationLineAtom,
	hideLyricViewAtom,
	isLyricPageOpenedAtom,
	isolationRendererOptionsAtom,
	LyricSizePreset,
	lyricBackgroundFPSAtom,
	lyricBackgroundRendererAtom,
	lyricBackgroundRenderScaleAtom,
	lyricBackgroundStaticModeAtom,
	lyricFontFamilyAtom,
	lyricFontWeightAtom,
	lyricLetterSpacingAtom,
	lyricPlayerImplementationAtom,
	lyricSizePresetAtom,
	lyricWordFadeWidthAtom,
	PlayerControlsType,
	playerControlsTypeAtom,
	resolveBackgroundRenderer,
	showBottomControlAtom,
	showMusicAlbumAtom,
	showMusicArtistsAtom,
	showMusicNameAtom,
	showRemainingTimeAtom,
	showVolumeControlAtom,
	titaniumRendererOptionsAtom,
	VerticalCoverLayout,
	verticalCoverLayoutAtom,
} from "../../states/configAtoms";
import {
	cycleRepeatModeActionAtom,
	isShuffleActiveAtom,
	isShuffleEnabledAtom,
	isRepeatEnabledAtom,
	RepeatMode,
	repeatModeAtom,
	toggleShuffleActionAtom,
} from "../../states/controlsAtoms";
import {
	fftDataAtom,
	lowFreqVolumeAtom,
	musicAlbumNameAtom,
	musicArtistsAtom,
	musicCoverAtom,
	musicCoverIsVideoAtom,
	musicDurationAtom,
	musicLyricLinesAtom,
	musicNameAtom,
	musicPlayingAtom,
	musicPlayingPositionAtom,
	musicQualityTagAtom,
	musicVolumeAtom,
} from "../../states/dataAtoms";
import styles from "./index.module.css";

/** 跳转确认前顶住歌词显示的临时位置，单位为毫秒；不影响播放进度。 */
export const lyricSeekPositionAtom = atom<number | null>(null);
/** 宿主可等待媒体时钟推进后再恢复歌词动画。null 沿用宿主的播放状态。 */
export const lyricPlaybackReadyAtom = atom<boolean | null>(null);
/** Host-corrected lyric position in milliseconds, independent of the progress controls. */
export const lyricClockSampleAtom = atom<{ position: number; rate: number; seek: boolean } | null>(null);

const PrebuiltMusicInfo: FC<{
	className?: string;
	style?: React.CSSProperties;
	favoriteButtonSlot?: React.ReactNode;
	menuButtonProps?: ComponentPropsWithRef<typeof MusicInfo>["menuButtonProps"];
	infoProps?: ComponentPropsWithRef<typeof MusicInfo>["infoProps"];
}> = ({ className, style, infoProps, favoriteButtonSlot, menuButtonProps }) => {
	const musicName = useAtomValue(musicNameAtom);
	const musicArtists = useAtomValue(musicArtistsAtom);
	const musicAlbum = useAtomValue(musicAlbumNameAtom);
	const onMenuClicked = useAtomValue(onRequestOpenMenuAtom).onEmit;
	const showMusicName = useAtomValue(showMusicNameAtom);
	const showMusicArtists = useAtomValue(showMusicArtistsAtom);
	const showMusicAlbum = useAtomValue(showMusicAlbumAtom);
	const fontFamily = useAtomValue(lyricFontFamilyAtom);
	const fontWeight = useAtomValue(lyricFontWeightAtom);
	const letterSpacing = useAtomValue(lyricLetterSpacingAtom);
	const combinedStyle = useMemo(
		() => ({
			...style,
			fontFamily: fontFamily || undefined,
			fontWeight: fontWeight || undefined,
			letterSpacing: letterSpacing || undefined,
		}),
		[style, fontFamily, fontWeight, letterSpacing],
	);

	return (
		<MusicInfo
			className={className}
			style={combinedStyle}
			infoProps={infoProps}
			name={showMusicName ? musicName : undefined}
			artists={showMusicArtists ? musicArtists.map((v) => v.name) : undefined}
			album={showMusicAlbum ? musicAlbum : undefined}
			onMenuButtonClicked={onMenuClicked}
			menuButtonProps={menuButtonProps}
			favoriteButtonSlot={favoriteButtonSlot}
		/>
	);
};

const PrebuiltMediaButtons: FC<{
	showOtherButtons?: boolean;
}> = ({ showOtherButtons }) => {
	const musicIsPlaying = useAtomValue(musicPlayingAtom);
	const onRequestPrevSong = useAtomValue(onRequestPrevSongAtom).onEmit;
	const onRequestNextSong = useAtomValue(onRequestNextSongAtom).onEmit;
	const onPlayOrResume = useAtomValue(onPlayOrResumeAtom).onEmit;

	const isShuffleOn = useAtomValue(isShuffleActiveAtom);
	const isShuffleEnabled = useAtomValue(isShuffleEnabledAtom);
	const isRepeatEnabled = useAtomValue(isRepeatEnabledAtom);
	const currentRepeatMode = useAtomValue(repeatModeAtom);

	const toggleShuffle = useSetAtom(toggleShuffleActionAtom);
	const cycleRepeat = useSetAtom(cycleRepeatModeActionAtom);

	const iconStyle = {
		width: "1.3em",
		height: "1.3em",
	};

	const renderRepeatIcon = () => {
		switch (currentRepeatMode) {
			case RepeatMode.One:
				return <RepeatOneActiveIcon color="#ffffffff" style={iconStyle} />;
			case RepeatMode.All:
				return <RepeatActiveIcon color="#ffffffff" style={iconStyle} />;
			default:
				return <RepeatIcon color="#ffffffff" style={iconStyle} />;
		}
	};

	return (
		<>
			{showOtherButtons && (
					<MediaButton className={styles.songMediaButton} onClick={toggleShuffle} disabled={!isShuffleEnabled} aria-label="Shuffle" aria-pressed={isShuffleOn}>
					{isShuffleOn ? (
						<ShuffleActiveIcon color="#ffffffff" style={iconStyle} />
					) : (
						<ShuffleIcon color="#ffffffff" style={iconStyle} />
					)}
				</MediaButton>
			)}
			<MediaButton
				className={styles.songMediaButton}
				onClick={onRequestPrevSong}
				aria-label="Previous track"
			>
				<IconRewind color="#FFFFFF" />
			</MediaButton>
			<MediaButton
				className={styles.songMediaPlayButton}
				onClick={onPlayOrResume}
				aria-label={musicIsPlaying ? "Pause" : "Play"}
			>
				{musicIsPlaying ? (
					<IconPause color="#FFFFFF" />
				) : (
					<IconPlay color="#FFFFFF" />
				)}
			</MediaButton>
			<MediaButton
				className={styles.songMediaButton}
				onClick={onRequestNextSong}
				aria-label="Next track"
			>
				<IconForward color="#FFFFFF" />
			</MediaButton>

			{showOtherButtons && (
					<MediaButton className={styles.songMediaButton} onClick={cycleRepeat} disabled={!isRepeatEnabled} aria-label={`Repeat: ${currentRepeatMode}`}>
					{renderRepeatIcon()}
				</MediaButton>
			)}
		</>
	);
};

const TimeLabel: FC<{ isRemaining?: boolean }> = React.memo(({ isRemaining }) => {
	// Subscribe to the formatted label, so identical text does not re-render every frame.
	const labelAtom = useMemo(() => atom((get) => toDuration(
		isRemaining
			? (get(musicPlayingPositionAtom) - get(musicDurationAtom)) / 1000
			: get(musicPlayingPositionAtom) / 1000,
	)), [isRemaining]);
	const time = useAtomValue(labelAtom);
	return <>{time}</>;
});

const TotalDurationLabel: FC = () => {
	const duration = useAtomValue(musicDurationAtom);
	const time = useMemo(() => toDuration(duration / 1000), [duration]);
	return <>{time}</>;
};

const manualSeekTriggerAtom = atom<{ time: number; timestamp: number } | null>(
	null,
);

const PrebuiltProgressBar: FC = React.memo(() => {
	const musicDuration = useAtomValue(musicDurationAtom);
	const musicPosition = useAtomValue(musicPlayingPositionAtom);
	const musicIsPlaying = useAtomValue(musicPlayingAtom);
	const musicQualityTag = useAtomValue(musicQualityTagAtom);
	const store = useStore();
	const onClickAudioQualityTag = useAtomValue(
		onClickAudioQualityTagAtom,
	).onEmit;
	const onSeekPosition = useAtomValue(onSeekPositionAtom).onEmit;
	const setManualSeekTrigger = useSetAtom(manualSeekTriggerAtom);

	const [showRemaining, setShowRemaining] = useAtom(showRemainingTimeAtom);

	const fontFamily = useAtomValue(lyricFontFamilyAtom);
	const fontWeight = useAtomValue(lyricFontWeightAtom);
	const letterSpacing = useAtomValue(lyricLetterSpacingAtom);

	const fontStyle = useMemo(
		() => ({
			fontFamily: fontFamily || undefined,
			fontWeight: fontWeight || undefined,
			letterSpacing: letterSpacing || undefined,
		}),
		[fontFamily, fontWeight, letterSpacing],
	);

	const handleSeek = useCallback((position: number) => {
		onSeekPosition?.(position);
		if (store.get(lyricSeekPositionAtom) === null) {
			setManualSeekTrigger({ time: position, timestamp: Date.now() });
		}
	}, [onSeekPosition, setManualSeekTrigger, store]);

	return (
		<div>
			<BouncingSlider
				isPlaying={musicIsPlaying}
				min={0}
				max={musicDuration}
				value={musicPosition}
				onChange={handleSeek}
			/>
			<div className={styles.progressBarLabels}>
				<div style={fontStyle}>
					<TimeLabel />
				</div>
				<div>
					<AnimatePresence mode="popLayout">
						{musicQualityTag && (
							<AudioQualityTag
								className={styles.qualityTag}
								isDolbyAtmos={musicQualityTag.isDolbyAtmos}
								tagText={musicQualityTag.tagText}
								tagIcon={musicQualityTag.tagIcon}
								onClick={onClickAudioQualityTag}
							/>
						)}
					</AnimatePresence>
				</div>
				<div
					style={{ ...fontStyle, cursor: "pointer", userSelect: "none" }}
					onClick={() => setShowRemaining(!showRemaining)}
				>
					{showRemaining ? <TimeLabel isRemaining /> : <TotalDurationLabel />}
				</div>
			</div>
		</div>
	);
});

function getLyricFontSizeFromPreset(preset: LyricSizePreset): string {
	switch (preset) {
		case LyricSizePreset.Tiny:
			return "max(max(2.5vh, 1.25vw), 10px)";
		case LyricSizePreset.ExtraSmall:
			return "max(max(3vh, 1.5vw), 10px)";
		case LyricSizePreset.Small:
			return "max(max(4vh, 2vw), 12px)";
		case LyricSizePreset.Large:
			return "max(max(6vh, 3vw), 16px)";
		case LyricSizePreset.ExtraLarge:
			return "max(max(7vh, 3.5vw), 18px)";
		case LyricSizePreset.Huge:
			return "max(max(8vh, 4vw), 20px)";
		default:
			return "max(max(5vh, 2.5vw), 14px)";
	}
}

const PrebuiltCoreLyricPlayer: FC<{
	alignPosition: number;
	alignAnchor: "center" | "bottom" | "top";
	bottomLine?: React.ReactNode;
	optimizeOptions?: OptimizeLyricOptions;
	lyricTimeOffsetMs?: number;
	inlinePronunciationAlignment?: InlinePronunciationAlignment;
	disabled?: boolean;
}> = ({ alignPosition, alignAnchor, bottomLine, optimizeOptions, lyricTimeOffsetMs = 0,
	inlinePronunciationAlignment, disabled = false }) => {
	const amllPlayerRef = useRef<LyricPlayerRef>(null);
	const musicIsPlaying = useAtomValue(musicPlayingAtom);
	const lyricPlaybackReady = useAtomValue(lyricPlaybackReadyAtom);
	const lyricLines = useAtomValue(musicLyricLinesAtom);
	const isLyricPageOpened = useAtomValue(isLyricPageOpenedAtom);
	const store = useStore();
	const seekPosition = useAtomValue(lyricSeekPositionAtom);
	const lyricPosition = seekPosition ?? store.get(lyricClockSampleAtom)?.position ?? store.get(musicPlayingPositionAtom);

	// Drive AMLL directly at the incoming media frame cadence. Subscribing through
	// useAtomValue here would re-render the entire lyric component for every frame.
	useLayoutEffect(() => {
		const syncPlaying = (realign = true) => {
			const player = amllPlayerRef.current?.lyricPlayer;
			const ready = store.get(lyricPlaybackReadyAtom);
			const playing = store.get(musicPlayingAtom) && ready !== false && store.get(lyricSeekPositionAtom) === null;
			if (!player || player.getIsPlaying() === playing) return;
			if (playing) player.resume(realign && ready === true);
			else player.pause();
		};
		const syncTime = (isSeek = false) => {
			const player = amllPlayerRef.current?.lyricPlayer;
			if (!player) return;
			const target = store.get(lyricSeekPositionAtom);
			if (target !== null && player.getIsPlaying()) player.pause();
			const sample = store.get(lyricClockSampleAtom);
			player.setEnableAutoSeekDetection(!sample);
			if (player instanceof DomLyricPlayer) player.setLyricPlaybackRate(sample?.rate ?? 1);
			const position = target ?? sample?.position ?? store.get(musicPlayingPositionAtom);
			player.setCurrentTime(
				Math.max(0, Math.round(position - lyricTimeOffsetMs)),
				isSeek,
			);
		};
		syncTime(true);
		const unsubscribePosition = store.sub(musicPlayingPositionAtom, () => {
			// While a seek is pending, stale samples must not rewrite the held target.
			if (store.get(lyricSeekPositionAtom) === null && !store.get(lyricClockSampleAtom)) syncTime();
		});
		const unsubscribeClock = store.sub(lyricClockSampleAtom, () => {
			if (store.get(lyricSeekPositionAtom) === null) syncTime(store.get(lyricClockSampleAtom)?.seek);
		});
		const unsubscribeSeek = store.sub(lyricSeekPositionAtom, () => {
			// On release the landing line may still be active. Reanchor its mask
			// to media time before allowing the animation to run again.
			syncTime(true);
			syncPlaying(false);
		});
		const unsubscribePlaying = store.sub(musicPlayingAtom, syncPlaying);
		const unsubscribeReady = store.sub(lyricPlaybackReadyAtom, syncPlaying);
		return () => {
			unsubscribePosition();
			unsubscribeClock();
			unsubscribeSeek();
			unsubscribePlaying();
			unsubscribeReady();
		};
	}, [store, lyricTimeOffsetMs]);

	const lyricFontFamily = useAtomValue(lyricFontFamilyAtom);
	const lyricFontWeight = useAtomValue(lyricFontWeightAtom);
	const lyricLetterSpacing = useAtomValue(lyricLetterSpacingAtom);
	const lyricSizePreset = useAtomValue(lyricSizePresetAtom);

	const lyricPlayerImplementation = useAtomValue(
		lyricPlayerImplementationAtom,
	).lyricPlayer;

	const enableLyricLineBlurEffect = useAtomValue(enableLyricLineBlurEffectAtom);
	const enableLyricLineScaleEffect = useAtomValue(
		enableLyricLineScaleEffectAtom,
	);
	const enableLyricLineSpringAnimation = useAtomValue(
		enableLyricLineSpringAnimationAtom,
	);
	const lyricWordFadeWidth = useAtomValue(lyricWordFadeWidthAtom);
	const enableLyricTranslationLine = useAtomValue(
		enableLyricTranslationLineAtom,
	);
	const enableLyricRomanLine = useAtomValue(enableLyricRomanLineAtom);
	const enableLyricSwapTransRomanLine = useAtomValue(
		enableLyricSwapTransRomanLineAtom,
	);
	const onLyricLineClick = useAtomValue(onLyricLineClickAtom).onEmit;
	const onLyricLineContextMenu = useAtomValue(
		onLyricLineContextMenuAtom,
	).onEmit;
	const manualSeekTrigger = useAtomValue(manualSeekTriggerAtom);

	const processedLyricLines = useMemo(() => {
		const processed = structuredClone(lyricLines);
		if (!enableLyricTranslationLine) {
			for (const line of processed) {
				line.translatedLyric = "";
			}
		}
		if (!enableLyricRomanLine) {
			for (const line of processed) {
				line.romanLyric = "";
			}
		}
		if (enableLyricSwapTransRomanLine) {
			for (const line of processed) {
				[line.translatedLyric, line.romanLyric] = [
					line.romanLyric,
					line.translatedLyric,
				];
			}
		}
		return processed;
	}, [
		lyricLines,
		enableLyricTranslationLine,
		enableLyricRomanLine,
		enableLyricSwapTransRomanLine,
	]);

	useEffect(() => {
		if (manualSeekTrigger) {
			amllPlayerRef.current?.lyricPlayer?.setCurrentTime(
				Math.max(0, manualSeekTrigger.time - lyricTimeOffsetMs),
				true,
			);
		}
	}, [manualSeekTrigger, lyricTimeOffsetMs]);

	const handleLineClick = useCallback((evt: Parameters<NonNullable<React.ComponentProps<typeof LyricPlayer>["onLyricLineClick"]>>[0]) => {
		const targetTime = evt.line.getLine().startTime;
		amllPlayerRef.current?.lyricPlayer?.setCurrentTime(targetTime, true);
		onLyricLineClick?.(evt, amllPlayerRef.current);
	}, [onLyricLineClick]);
	const handleLineContextMenu = useCallback((evt: Parameters<NonNullable<React.ComponentProps<typeof LyricPlayer>["onLyricLineContextMenu"]>>[0]) => {
		onLyricLineContextMenu?.(evt, amllPlayerRef.current);
	}, [onLyricLineContextMenu]);

	return (
		<LyricPlayer
			style={
				{
					width: "100%",
					height: "100%",
					fontFamily: lyricFontFamily || undefined,
					fontWeight: lyricFontWeight || undefined,
					letterSpacing: lyricLetterSpacing || undefined,
					"--amll-lp-font-size": getLyricFontSizeFromPreset(lyricSizePreset),
				} as React.CSSProperties
			}
			ref={amllPlayerRef}
			playing={musicIsPlaying && lyricPlaybackReady !== false && seekPosition === null}
			disabled={!isLyricPageOpened || disabled}
			alignPosition={alignPosition}
			alignAnchor={alignAnchor}
			currentTime={Math.max(0, Math.round(lyricPosition - lyricTimeOffsetMs))}
			lyricLines={processedLyricLines}
			optimizeOptions={optimizeOptions}
			enableBlur={enableLyricLineBlurEffect}
			enableScale={enableLyricLineScaleEffect}
			enableSpring={enableLyricLineSpringAnimation}
			enableTextAutospace
			inlinePronunciationAlignment={inlinePronunciationAlignment}
			wordFadeWidth={lyricWordFadeWidth}
			lyricPlayer={lyricPlayerImplementation}
			onLyricLineClick={handleLineClick}
			onLyricLineContextMenu={handleLineContextMenu}
			bottomLine={bottomLine}
		/>
	);
};

const PrebuiltVolumeControl: FC<{
	style?: React.CSSProperties;
	className?: string;
}> = ({ style, className }) => {
	const musicVolume = useAtomValue(musicVolumeAtom);
	const onChangeVolume = useAtomValue(onChangeVolumeAtom).onEmit;
	const showVolumeControl = useAtomValue(showVolumeControlAtom);
	if (showVolumeControl)
		return (
			<VolumeControl
				value={musicVolume}
				min={0}
				max={1}
				style={style}
				className={className}
				onChange={onChangeVolume}
			/>
		);
	return null;
};

const PrebuiltMusicControls: FC<
	{
		showOtherButtons?: boolean;
	} & HTMLProps<HTMLDivElement>
> = ({ className, showOtherButtons, ...props }) => {
	const playerControlsType = useAtomValue(playerControlsTypeAtom);
	const fftData = useAtomValue(fftDataAtom);
	return (
		<div className={classNames(styles.controls, className)} {...props}>
			{playerControlsType === PlayerControlsType.Controls && (
				<PrebuiltMediaButtons showOtherButtons={showOtherButtons} />
			)}
			{playerControlsType === PlayerControlsType.FFT && (
				<AudioFFTVisualizer
					style={{
						width: "100%",
						height: "8vh",
					}}
					fftData={fftData}
				/>
			)}
		</div>
	);
};

export interface PrebuiltLyricPlayerProps extends HTMLProps<HTMLDivElement> {
	bottomLineSlot?: React.ReactNode;
	optimizeOptions?: OptimizeLyricOptions;
	/**
	 * 布局中封面容器的 ref，可作为共享元素过渡的锚点
	 *
	 * 该容器包含沉浸布局的遮罩，但不包含封面自身的暂停缩放。
	 * 横竖布局切换时，ref 可能先解除绑定再指向新的节点，
	 * 调用方应跟随 ref 更新，不应缓存旧节点或移除由 React 管理的节点。
	 */
	coverFrameRef?: React.Ref<HTMLDivElement>;
	/**
	 * 传给封面组件根节点的 DOM 属性、样式及 ref
	 *
	 * 封面地址、媒体类型和播放状态仍由对应的 atom 管理。
	 * 可通过 `videoRef` 获取封面视频元素以协调画面交接，切换为图片封面时会被清空；
	 * 设置 `coverVideoPaused` 会禁止视频自动播放。
	 * 与 {@link PrebuiltLyricPlayerProps.coverFrameRef} 一样，布局切换时 ref 可能指向新的节点。
	 */
	coverProps?: Omit<
		ComponentPropsWithRef<typeof Cover>,
		"coverUrl" | "coverIsVideo" | "musicPaused"
	>;
	/**
	 * 传给收起控件的属性
	 *
	 * `ref` 指向控件容器，`buttonRef` 指向实际的按钮，`buttonLabel` 为按钮提供无障碍名称。
	 * 显式传入的 `onClick` 优先于 {@link onClickControlThumbAtom} 中的回调。
	 * ref 支持对象形式、回调形式以及 React 19 的清理函数。
	 */
	controlThumbProps?: ComponentPropsWithRef<typeof ControlThumb>;
	/**
	 * 传给歌曲信息文字容器的属性及 ref，不包含菜单按钮
	 *
	 * 只会应用到当前布局中正在显示的歌曲信息上。
	 */
	musicInfoProps?: ComponentPropsWithRef<typeof MusicInfo>["infoProps"];
	/**
	 * 宿主应用中播放列表面板的打开状态，会反映到播放列表按钮的 `aria-expanded` 上
	 *
	 * @default false
	 */
	playlistOpened?: boolean;
	/** 播放列表打开时显示在歌词区域的宿主内容 */
	playlistSlot?: React.ReactNode;
	/**
	 * 点击播放列表按钮时触发，参数为请求切换到的打开状态
	 *
	 * 本组件不会创建播放列表面板，也不会修改宿主的播放队列。
	 *
	 * @example
	 * ```tsx
	 * <PrebuiltLyricPlayer
	 *   playlistOpened={queueOpen}
	 *   onPlaylistOpenedChange={setQueueOpen}
	 *   playlistControls="play-queue"
	 *   playlistButtonLabel="播放队列"
	 * />
	 * ```
	 */
	onPlaylistOpenedChange?: (opened: boolean) => void;
	/** 播放列表面板的元素 ID，会作为播放列表按钮的 `aria-controls` */
	playlistControls?: string;
	/** 横竖布局中播放列表按钮共用的无障碍名称 */
	playlistButtonLabel?: string;
	onPlaylistClick?: () => void;
	onAirPlayClick?: () => void;
	fullscreenButtonSlot?: React.ReactNode;
	favoriteButtonSlot?: React.ReactNode;
	menuButtonProps?: ComponentPropsWithRef<typeof MusicInfo>["menuButtonProps"];
	/** Lyrics-only timing correction; progress controls keep the actual media time. */
	lyricTimeOffsetMs?: number;
	inlinePronunciationAlignment?: InlinePronunciationAlignment;
}

/** 把低频订阅收进背景子树，避免鼓点更新带动整个播放器重渲染。 */
const LowFreqBackgroundRender: FC<
	Omit<ComponentPropsWithRef<typeof BackgroundRender>, "lowFreqVolume">
> = (props) => {
	const lowFreqVolume = useAtomValue(lowFreqVolumeAtom);
	return <BackgroundRender {...props} lowFreqVolume={lowFreqVolume} />;
};

/**
 * 已经部署好所有组件的歌词播放器组件，在正确设置所有的 Jotai 状态后可以开箱即用
 */
export const PrebuiltLyricPlayer: FC<PrebuiltLyricPlayerProps> = ({
	className,
	bottomLineSlot,
	optimizeOptions,
	coverFrameRef,
	coverProps,
	controlThumbProps,
	musicInfoProps,
	playlistOpened,
	playlistSlot,
	onPlaylistOpenedChange,
	playlistControls,
	playlistButtonLabel,
	lyricTimeOffsetMs,
	inlinePronunciationAlignment,
	onPlaylistClick,
	onAirPlayClick,
	fullscreenButtonSlot,
	favoriteButtonSlot,
	menuButtonProps,
	...rest
}) => {
	const [hideLyricView, setHideLyricView] = useAtom(hideLyricViewAtom);
	const musicCover = useAtomValue(musicCoverAtom);
	const musicCoverIsVideo = useAtomValue(musicCoverIsVideoAtom);
	const musicIsPlaying = useAtomValue(musicPlayingAtom);
	const isLyricPageOpened = useAtomValue(isLyricPageOpenedAtom);
	const lyricBackgroundFPS = useAtomValue(lyricBackgroundFPSAtom);
	const verticalCoverLayout = useAtomValue(verticalCoverLayoutAtom);
	const lyricBackgroundStaticMode = useAtomValue(lyricBackgroundStaticModeAtom);
	const lyricBackgroundRenderScale = useAtomValue(
		lyricBackgroundRenderScaleAtom,
	);
	const onClickControlThumb = useAtomValue(onClickControlThumbAtom).onEmit;
	const [isVertical, setIsVertical] = useState(false);
	const [alignPosition, setAlignPosition] = useState(0.25);
	const [alignAnchor, setAlignAnchor] = useState<"center" | "bottom" | "top">(
		"top",
	);
	const coverElRef = useRef<HTMLDivElement>(null);
	const composedCoverRef = useComposedRefs(coverElRef, coverProps?.ref);
	const [layoutEl, setLayoutEl] = useState<HTMLDivElement | null>(null);
	const backgroundRenderer = useAtomValue(lyricBackgroundRendererAtom);
	// 配置里存的可能是字符串标识，也可能是调用方直接塞进来的渲染器类。字符串一律
	// 过一遍支持性检查，解析成 css-bg 时说明当前环境没有能用的渲染器，改走下面的
	// CSS 背景分支
	const resolvedBackgroundRenderer = useMemo(() => {
		const configured = backgroundRenderer.renderer;
		if (typeof configured === "string") {
			return resolveBackgroundRenderer(configured);
		}
		return (
			configured ?? resolveBackgroundRenderer(DEFAULT_BACKGROUND_RENDERER_ID)
		);
	}, [backgroundRenderer.renderer]);
	const isolationRendererOptions = useAtomValue(isolationRendererOptionsAtom);
	const titaniumRendererOptions = useAtomValue(titaniumRendererOptionsAtom);
	const configureBackgroundRenderer = useCallback(
		(renderer: BaseRenderer) => {
			if (renderer instanceof IsolationRenderer) {
				renderer.setOptions(isolationRendererOptions);
			}
			if (renderer instanceof TitaniumRenderer) {
				renderer.setOptions(titaniumRendererOptions);
			}
		},
		[isolationRendererOptions, titaniumRendererOptions],
	);
	const showBottomControl = useAtomValue(showBottomControlAtom);

	const cssBackgroundProperty = useAtomValue(cssBackgroundPropertyAtom);

	useLayoutEffect(() => {
		// 如果是水平布局，则让歌词对齐到封面的中心
		if (!isVertical && coverElRef.current && layoutEl) {
			const obz = new ResizeObserver(() => {
				if (!(coverElRef.current && layoutEl)) return;
				const coverB = coverElRef.current.getBoundingClientRect();
				const layoutB = layoutEl.getBoundingClientRect();
				setAlignPosition(
					(coverB.top + coverB.height / 2 - layoutB.top) / layoutB.height,
				);
			});
			obz.observe(coverElRef.current);
			obz.observe(layoutEl);
			setAlignAnchor("center");
			return () => obz.disconnect();
		}
		// 如果是垂直布局，则把歌词对齐到顶部（歌曲信息下方）
		if (isVertical) {
			setAlignPosition(0.1);
			setAlignAnchor("top");
		}
		return;
	}, [isVertical, layoutEl]);

	const showPlaylist = !!playlistOpened && !!playlistSlot;
	const hideSideView = hideLyricView && !showPlaylist;
	const prevSideStateRef = useRef({ hideSideView, showPlaylist });
	const sideRevealModeRef = useRef<"cover" | "swap">("cover");
	if (
		prevSideStateRef.current.hideSideView !== hideSideView ||
		prevSideStateRef.current.showPlaylist !== showPlaylist
	) {
		if (prevSideStateRef.current.hideSideView && !hideSideView) {
			sideRevealModeRef.current = "cover";
		} else if (!prevSideStateRef.current.hideSideView && !hideSideView) {
			sideRevealModeRef.current = "swap";
		}
		prevSideStateRef.current = { hideSideView, showPlaylist };
	}
	const showSmallPlaylist = showBottomControl && !hideSideView && !!playlistSlot;
	const verticalImmerseCover =
		hideSideView &&
		(verticalCoverLayout === VerticalCoverLayout.Auto
			? musicCoverIsVideo && isVertical
			: verticalCoverLayout === VerticalCoverLayout.ForceImmersive);
	const smallMusicInfo = (
		<PrebuiltMusicInfo
			className={classNames(
				styles.smallMusicInfo,
				hideSideView && styles.hideLyric,
			)}
			infoProps={isVertical && !hideSideView ? musicInfoProps : undefined}
			favoriteButtonSlot={favoriteButtonSlot}
			menuButtonProps={menuButtonProps}
		/>
	);
	const showSmallFullscreen =
		showBottomControl && !hideSideView && !!fullscreenButtonSlot;

	const playlistButtonProps = {
		checked: playlistOpened ?? false,
		// The existing click-only handler does not provide an expanded state.
		"aria-expanded":
			playlistOpened ?? (onPlaylistClick && !onPlaylistOpenedChange ? undefined : false),
		"aria-controls": playlistControls,
		"aria-label": playlistButtonLabel,
		"data-lyplus-side-view-toggle": playlistSlot ? "" : undefined,
		onClick: onPlaylistOpenedChange
			? () => onPlaylistOpenedChange(!playlistOpened)
			: onPlaylistClick,
	};
	const playlistButton = (
		<PrebuiltToggleIconButton
			type={PrebuiltToggleIconButtonType.Playlist}
			{...playlistButtonProps}
		/>
	);
	const lyricsButton = (
		<PrebuiltToggleIconButton
			type={PrebuiltToggleIconButtonType.Lyrics}
			checked={!hideLyricView && !showPlaylist}
			aria-pressed={!hideLyricView && !showPlaylist}
			data-lyplus-side-view-toggle={playlistSlot ? "" : undefined}
			onClick={() => {
				if (showPlaylist) {
					setHideLyricView(false);
					onPlaylistOpenedChange?.(false);
				} else {
					setHideLyricView(!hideLyricView);
				}
			}}
		/>
	);

	return (
		<LayoutGroup>
			<AutoLyricLayout
				onElementMounted={setLayoutEl}
				className={classNames(styles.autoLyricLayout, className)}
				onLayoutChange={setIsVertical}
				verticalImmerseCover={verticalImmerseCover}
				coverFrameRef={coverFrameRef}
				coverSlot={
					<Cover
						{...coverProps}
						coverUrl={musicCover}
						coverIsVideo={musicCoverIsVideo}
						ref={composedCoverRef}
						musicPaused={
							!musicIsPlaying && !musicCoverIsVideo && !verticalImmerseCover
						}
					/>
				}
				thumbSlot={
					<ControlThumb onClick={onClickControlThumb} {...controlThumbProps} />
				}
				smallControlsSlot={
					showSmallFullscreen || showSmallPlaylist ? (
						<div className={styles.smallControlsRow}>
							{smallMusicInfo}
							<div className={styles.smallFullscreenButton}>
								{showSmallPlaylist && lyricsButton}
								{showSmallPlaylist && playlistButton}
								{showSmallFullscreen && fullscreenButtonSlot}
							</div>
						</div>
					) : (
						smallMusicInfo
					)
				}
				backgroundSlot={
					resolvedBackgroundRenderer === CSS_BACKGROUND_RENDERER_ID ? (
						<div
							style={{
								zIndex: -1,
								width: "100%",
								height: "100%",
								minWidth: "0",
								minHeight: "0",
								overflow: "hidden",
								background: cssBackgroundProperty,
							}}
						/>
					) : (
						<LowFreqBackgroundRender
							album={musicCover}
							albumIsVideo={musicCoverIsVideo}
							renderScale={lyricBackgroundRenderScale}
							fps={lyricBackgroundFPS}
							renderer={resolvedBackgroundRenderer}
							staticMode={lyricBackgroundStaticMode || !isLyricPageOpened}
							configureRenderer={configureBackgroundRenderer}
							style={{
								zIndex: -1,
							}}
						/>
					)
				}
				bigControlsSlot={
					<>
						<PrebuiltMusicInfo
							infoProps={
								isVertical && hideSideView ? musicInfoProps : undefined
							}
							className={classNames(
								styles.bigMusicInfo,
								hideSideView && styles.hideLyric,
							)}
							favoriteButtonSlot={favoriteButtonSlot}
							menuButtonProps={menuButtonProps}
						/>
						<PrebuiltProgressBar />
						<PrebuiltMusicControls className={styles.bigControls} />
						{showBottomControl && (
							<div
								style={{
									display: "flex",
									justifyContent: "space-evenly",
								}}
							>
								{hideSideView && fullscreenButtonSlot}
								{!showSmallPlaylist && lyricsButton}
								<PrebuiltToggleIconButton
									type={PrebuiltToggleIconButtonType.AirPlay}
									onClick={onAirPlayClick}
								/>
								{!showSmallPlaylist && playlistButton}
							</div>
						)}
						<PrebuiltVolumeControl className={styles.bigVolumeControl} />
					</>
				}
				controlsSlot={
					<>
						<PrebuiltMusicInfo
							className={styles.horizontalControls}
							infoProps={!isVertical ? musicInfoProps : undefined}
							favoriteButtonSlot={favoriteButtonSlot}
							menuButtonProps={menuButtonProps}
						/>
						<PrebuiltProgressBar />
						<PrebuiltMusicControls
							className={classNames(styles.controls, styles.horizontalMediaControls)}
							showOtherButtons
						/>
						<PrebuiltVolumeControl />
					</>
				}
				horizontalBottomControls={
					showBottomControl && (
						<>
							{fullscreenButtonSlot}
							{playlistButton}
							{lyricsButton}
							<div style={{ flex: "1" }} />
							<PrebuiltToggleIconButton
								type={PrebuiltToggleIconButtonType.AirPlay}
								onClick={onAirPlayClick}
							/>
						</>
					)
				}
				lyricSlot={
					<PrebuiltCoreLyricPlayer
						alignPosition={alignPosition}
						alignAnchor={alignAnchor}
						bottomLine={bottomLineSlot}
						optimizeOptions={optimizeOptions}
						lyricTimeOffsetMs={lyricTimeOffsetMs}
						inlinePronunciationAlignment={inlinePronunciationAlignment}
						disabled={showPlaylist}
					/>
				}
				playlistSlot={playlistSlot}
				showPlaylist={showPlaylist}
				sideRevealMode={sideRevealModeRef.current}
				hideLyric={hideSideView}
				{...rest}
			/>
		</LayoutGroup>
	);
};
