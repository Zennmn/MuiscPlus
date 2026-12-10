const PLAYBACK_DEADBAND_MS = 6;
const FORWARD_CORRECTION_MS = 250;
const BACKWARD_JITTER_MS = 120;
const BACKWARD_CONFIRM_MS = 150;
const SLEW_HORIZON_MS = 500;
const MAX_SLEW = 0.12;

/** Projects the lyric time between samples without affecting the media controls. */
export class LyricPlaybackClock {
  anchor = null;
  backwardSince = null;

  reset() {
    this.anchor = null;
    this.backwardSince = null;
  }

  sync(position, now, { rawPosition = position, playing, rate = 1, revisionChanged = false, explicitSeek = false }) {
    const previous = this.anchor;
    const projected = previous?.playing
      ? previous.position + Math.max(0, now - previous.at) * previous.rate
      : previous?.position ?? position;
    const stateChanged = previous && playing !== previous.playing;
    const reversed = previous && rawPosition < previous.rawPosition;
    const largeBackward = reversed && previous.rawPosition - rawPosition > BACKWARD_JITTER_MS;
    const checkBackward = largeBackward && playing && !stateChanged && !explicitSeek;
    this.backwardSince = checkBackward ? this.backwardSince ?? now : null;
    const confirmed = checkBackward && now - this.backwardSince >= BACKWARD_CONFIRM_MS;
    const error = position - projected;
    const forwardJump = error > FORWARD_CORRECTION_MS && rawPosition > (previous?.rawPosition ?? position);
    let time = projected;
    let speed = rate;
    let seek = false;

    if (!previous || explicitSeek || confirmed || (playing && !stateChanged && forwardJump)) {
      time = position;
      seek = true;
      this.backwardSince = null;
    } else if (checkBackward) {
      // Keep moving until a second report confirms that the media position stayed back.
      rawPosition = previous.rawPosition;
    } else if (stateChanged || !playing) {
      time = Math.max(position, projected);
    } else {
      const correction = Math.abs(error) <= PLAYBACK_DEADBAND_MS ? 0 : error / SLEW_HORIZON_MS;
      speed = rate * (1 + Math.max(-MAX_SLEW, Math.min(MAX_SLEW, correction)));
      rawPosition = Math.max(rawPosition, previous.rawPosition);
      // A new source revision may follow a suspended page. Align the running
      // effects to the continuous clock even when the sample needs only slew.
      seek = revisionChanged && !reversed;
    }

    this.anchor = { position: time, rawPosition, at: now, rate: speed, playing };
    return { position: Math.round(time), rate: speed, seek };
  }
}
