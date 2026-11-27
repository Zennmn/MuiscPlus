/**
 * @fileoverview
 * 一个适用于歌词页面横向布局的组件
 */

import classnames from "classnames";
import { motion } from "framer-motion";
import type React from "react";
import type { HTMLProps, Ref } from "react";
import { useMotionElementRef } from "../utils/useMotionElementRef";
import styles from "./horizontal.module.css";

export const HorizontalLayout: React.FC<
	{
		thumbSlot?: React.ReactNode;
		coverSlot?: React.ReactNode;
		coverFrameRef?: Ref<HTMLDivElement>;
		controlsSlot?: React.ReactNode;
		lyricSlot?: React.ReactNode;
		playlistSlot?: React.ReactNode;
		showPlaylist?: boolean;
		sideRevealMode?: "cover" | "swap";
		backgroundSlot?: React.ReactNode;
		bottomControls?: React.ReactNode;
		hideLyric?: boolean;
		asChild?: boolean;
	} & HTMLProps<HTMLDivElement>
> = ({
	thumbSlot,
	coverSlot,
	coverFrameRef,
	controlsSlot,
	lyricSlot,
	playlistSlot,
	showPlaylist,
	sideRevealMode = "cover",
	bottomControls,
	hideLyric,
	className,
	asChild,
	...rest
}) => {
	const frameRef = useMotionElementRef(coverFrameRef);
	return (
		<div
			className={classnames(
				className,
				!asChild && styles.horizontalLayout,
				!asChild && hideLyric && styles.hideLyric,
				!asChild && showPlaylist && styles.showPlaylist,
				!asChild && sideRevealMode === "swap" && styles.swapReveal,
			)}
			{...rest}
		>
			<motion.div layout layoutId="amll-player-thumb" className={styles.thumb}>
				{thumbSlot}
			</motion.div>
			<motion.div
				layout
				layoutId="amll-player-cover"
				className={styles.cover}
				ref={frameRef}
			>
				{coverSlot}
			</motion.div>
			<motion.div
				layout
				layoutId="amll-player-controls"
				className={styles.controls}
			>
				{controlsSlot}
			</motion.div>
			<div className={styles.lyric}>{lyricSlot}</div>
			{playlistSlot && (
				<div
					className={classnames(
						styles.playlist,
						showPlaylist && styles.playlistOpen,
					)}
					aria-hidden={!showPlaylist || undefined}
					inert={!showPlaylist || undefined}
				>
					{playlistSlot}
				</div>
			)}
			<div className={styles.bottomControls}>{bottomControls}</div>
		</div>
	);
};
