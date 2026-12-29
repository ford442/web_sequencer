/**
 * The OS side of the transport: the media panel, the lock screen and the
 * hardware play / pause / skip keys.
 *
 * Browsers build a media session out of media elements, not Web Audio, so a
 * page that only has an AudioContext can set every handler and still get no
 * controls. A silent looping `<audio>` element, outside the audio graph, stands
 * in for the transport: it plays when the transport plays and pauses when it
 * stops.
 */
import { noop } from './noop';

export interface MediaSessionActions {
    play: () => void;
    pause: () => void;
    stop: () => void;
    /** Absent: the OS shows no skip buttons. */
    previous?: () => void;
    next?: () => void;
}

export const MEDIA_SESSION_ARTIST = 'Hyphon';
export const UNTITLED_SONG = 'Untitled song';

/** Browsers give no controls to media shorter than five seconds. */
const CARRIER_SECONDS = 10;
const CARRIER_SAMPLE_RATE = 8000;

let carrier: HTMLAudioElement | null = null;

const mediaSession = (): MediaSession | null =>
    (typeof navigator !== 'undefined' && navigator.mediaSession) || null;

/** A mono 8-bit PCM WAV of silence (128 is the zero of unsigned 8-bit). */
function silentWav(): Blob {
    const frames = CARRIER_SECONDS * CARRIER_SAMPLE_RATE;
    const bytes = new Uint8Array(44 + frames).fill(128, 44);
    const view = new DataView(bytes.buffer);
    const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    text(0, 'RIFF');
    view.setUint32(4, 36 + frames, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, CARRIER_SAMPLE_RATE, true);
    view.setUint32(28, CARRIER_SAMPLE_RATE, true); // bytes per second
    view.setUint16(32, 1, true); // block align
    view.setUint16(34, 8, true); // bits per sample
    text(36, 'data');
    view.setUint32(40, frames, true);
    return new Blob([bytes], { type: 'audio/wav' });
}

function followWithCarrier(playing: boolean): void {
    if (!playing) {
        carrier?.pause();
        return;
    }
    if (!carrier) {
        if (typeof Audio === 'undefined') return;
        carrier = new Audio(URL.createObjectURL(silentWav()));
        carrier.loop = true;
    }
    // Refused by an autoplay policy: asked again on the next PLAY.
    carrier.play()?.catch(noop);
}

export function setMediaSessionPlaying(playing: boolean): void {
    const session = mediaSession();
    if (!session) return;
    followWithCarrier(playing);
    session.playbackState = playing ? 'playing' : 'paused';
}

export function setMediaSessionTitle(title: string): void {
    const session = mediaSession();
    if (!session || typeof MediaMetadata === 'undefined') return;
    session.metadata = new MediaMetadata({ title: title || UNTITLED_SONG, artist: MEDIA_SESSION_ARTIST });
}

/** Take the OS's transport keys, or give them up with `null`. */
export function setMediaSessionActions(actions: MediaSessionActions | null): void {
    const session = mediaSession();
    if (!session) return;
    const handlers: [MediaSessionAction, (() => void) | undefined][] = [
        ['play', actions?.play],
        ['pause', actions?.pause],
        ['stop', actions?.stop],
        ['previoustrack', actions?.previous],
        ['nexttrack', actions?.next],
    ];
    for (const [action, handler] of handlers) {
        try {
            session.setActionHandler(action, handler ?? null);
        } catch {
            /* an action this browser does not have */
        }
    }
}
