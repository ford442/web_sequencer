/**
 * MIDI note output (#1798). Gets what the step handler decided to play and
 * sends it, timestamped, to external gear.
 *
 * The note-off rules, which are what matter here:
 *  - A note-on goes to the browser at once with its timestamp. It cannot be
 *    taken back, so every forced note-off is stamped after it.
 *  - A note-off stays in this class's table until just before it is due, so a
 *    slide, a tie, a mute or a stop can still move it.
 *  - A note-off handed to the browser with a later timestamp is not delivered
 *    yet: unplugging the port drops it. Every note is remembered until its
 *    note-off is due, and a port that vanishes before then is owed it until it
 *    comes back.
 *
 * Slide (TB-303): the slid note's note-on goes out before the previous
 * note-off, so the two overlap. A slide to the same pitch is a tie: no new
 * note-on, the sounding one just lasts longer.
 */

import type { TrackKey } from '../../types';
import { AudioTimeMap } from '../clock/audioTimeMap';
import { DRUM_TRACKS, SYNTH_TRACKS, canonicalCcParam, type MidiRoutes } from './routing';

/** How far ahead a note-off is handed to the browser. */
const OFF_HORIZON_MS = 20;
/** Hidden tabs throttle timers to about a second: hand over earlier there. */
const HIDDEN_HORIZON_MS = 1500;
/** How long a slid note overlaps the one before it. */
export const SLIDE_OVERLAP_MS = 5;
/** At most one message per controller in this time (50 a second). */
export const CC_MIN_INTERVAL_MS = 20;
/** A larger audio / DOM clock error re-anchors instead of being trimmed. */
const REANCHOR_SEC = 0.05;

const CC_SUSTAIN = 64;
const CC_ALL_SOUND_OFF = 120;
export const CC_ALL_NOTES_OFF = 123;

export interface MidiNoteOutDeps {
  routes(): MidiRoutes;
  /** Connected outputs by port key. */
  ports(): readonly { id: string; key: string }[];
  /** Delay of a port, ms. */
  delay(portKey: string): number;
  send(portId: string, data: number[], timestamp?: number): boolean;
}

/** Notes starting together on one track: a chord, or a single note. */
export interface NoteGroup {
  track: TrackKey;
  /** What slides into what: the track, or one sampler bank. */
  voice: string;
  /** MIDI note numbers. Drum tracks play their mapped note instead. */
  pitches: readonly number[];
  /** 0–1, as the internal engine gets it. */
  velocity: number;
  /** Audio time of the note-on. */
  time: number;
  /** Seconds. */
  duration: number;
  slide?: boolean;
  /** Audio time to hold open to, because the next note slides out of this one. */
  holdUntil?: number;
}

interface Sounding {
  portKey: string;
  portId: string;
  /** 0–15. */
  channel: number;
  pitch: number;
  track: TrackKey;
  voice: string;
  /** performance.now() of the note-on. */
  onAt: number;
  offAt: number;
  /** `offAt` without the hold for a slide. */
  naturalOffAt: number;
  offSent: boolean;
  /** The port delay this note was sent with. */
  delay: number;
}

interface CcState {
  sent: number;
  sentAt: number;
  pending?: { value: number; at: number };
  portKey: string;
  channel: number;
  cc: number;
  track: TrackKey;
}

const channelKey = (portKey: string, channel: number) => `${channel}:${portKey}`;
const parseChannelKey = (key: string) => {
  const colon = key.indexOf(':');
  return { channel: Number(key.slice(0, colon)), portKey: key.slice(colon + 1) };
};

export class MidiNoteOut {
  private readonly deps: MidiNoteOutDeps;
  private readonly notes = new Set<Sounding>();
  /** Notes ended early (mute, stop, pattern or route change) whose note-off is queued but not yet due. */
  private readonly released = new Set<Sounding>();
  /** Port channels that got a note since the last stop. */
  private readonly used = new Set<string>();
  /**
   * Note-offs owed to ports that are gone, by port key: `channel * 128 + pitch`,
   * one for each note-on. The same pitch can be in it twice (a panic, then the
   * pitch again, before the first note-off was delivered).
   */
  private readonly orphans = new Map<string, number[]>();
  private readonly ccs = new Map<string, CcState>();
  private readonly sources = new Map<TrackKey, string>();
  private readonly routeSignatures = new Map<TrackKey, string>();
  private readonly activityListeners = new Set<(track: TrackKey) => void>();
  private context: BaseAudioContext | null = null;
  private timeMap: AudioTimeMap | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: MidiNoteOutDeps) {
    this.deps = deps;
    this.routesChanged();
  }

  /** Called once per step: keeps the audio → DOM time mapping true. */
  sync(context: BaseAudioContext): void {
    if (!this.timeMap || this.context !== context) {
      this.context = context;
      this.timeMap = new AudioTimeMap(context as AudioContext);
      return;
    }
    const error = context.currentTime - this.timeMap.domToAudio(performance.now());
    if (Math.abs(error) > REANCHOR_SEC) this.timeMap.reanchor(context as AudioContext);
    else this.timeMap.applyDriftCorrection(error, 0.05);
  }

  onActivity(listener: (track: TrackKey) => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  /** Notes whose note-off is not yet due. */
  get soundingCount(): number {
    return this.notes.size;
  }

  play(group: NoteGroup): void {
    const route = this.deps.routes()[group.track];
    if (route.destination === 'internal') return;
    const port = this.findPort(route.port);
    if (!port) return;

    const channel = route.channel - 1;
    const delay = this.deps.delay(port.key);
    const onAt = this.toDom(group.time) + delay;
    const natural = Math.max(this.toDom(group.time + group.duration) + delay, onAt + 1);
    const offAt = group.holdUntil === undefined ? natural : Math.max(natural, this.toDom(group.holdUntil) + delay);

    const pitches = DRUM_TRACKS.includes(group.track)
      ? [route.note]
      : [...new Set(group.pitches)].filter((p) => Number.isInteger(p) && p >= 0 && p <= 127);
    if (pitches.length === 0) return;

    let velocity = Math.min(127, Math.max(1, Math.round(group.velocity * 127) || 1));
    if (SYNTH_TRACKS.includes(group.track) && velocity > route.accentThreshold) velocity = 127;

    // What this voice still holds: a slide overlaps it, anything else ends it on time.
    const tied = new Set<number>();
    for (const note of this.notes) {
      if (note.voice !== group.voice || note.offSent) continue;
      if (!group.slide) {
        note.offAt = note.naturalOffAt;
      } else if (note.portKey === port.key && note.channel === channel && pitches.includes(note.pitch) && note.onAt <= onAt) {
        note.offAt = offAt;
        note.naturalOffAt = natural;
        tied.add(note.pitch);
      } else {
        note.offAt = note.naturalOffAt = Math.max(onAt, note.onAt) + SLIDE_OVERLAP_MS;
      }
    }

    for (const pitch of pitches) {
      if (tied.has(pitch)) continue;
      let limit = Infinity;
      // One sounding note per port, channel and pitch: end the earlier one first.
      for (const note of this.notes) {
        if (note.portKey !== port.key || note.channel !== channel || note.pitch !== pitch) continue;
        if (note.onAt <= onAt) {
          // Stays in the table until that note-off is due, in case the port goes first.
          if (!note.offSent || note.offAt > onAt) {
            note.offAt = note.naturalOffAt = Math.min(note.offAt, onAt);
            if (this.sendOff(note, note.offAt)) note.offSent = true;
            else this.notes.delete(note);
          }
        } else {
          limit = Math.min(limit, note.onAt);
        }
      }
      if (!this.deps.send(port.id, [0x90 | channel, pitch, velocity], onAt)) continue;
      this.notes.add({
        portKey: port.key,
        portId: port.id,
        channel,
        pitch,
        track: group.track,
        voice: group.voice,
        onAt,
        // Never into a later note of this pitch that is already on its way.
        offAt: Math.min(offAt, Math.max(onAt + 0.5, limit - 0.5)),
        naturalOffAt: Math.min(natural, Math.max(onAt + 0.5, limit - 0.5)),
        offSent: false,
        delay,
      });
    }
    this.used.add(channelKey(port.key, channel));
    this.signalActivity(group.track, onAt);
    this.pump();
  }

  /** A knob or lane value (0–1) on a mapped parameter; `time` is its audio time, now if absent. */
  cc(track: TrackKey, param: string, value: number, time?: number): void {
    const route = this.deps.routes()[track];
    if (route.destination === 'internal' || route.ccs.length === 0 || !Number.isFinite(value)) return;
    const name = canonicalCcParam(track, param);
    const mapping = route.ccs.find((m) => m.param === name);
    if (!mapping) return;
    const port = this.findPort(route.port);
    if (!port) return;

    const channel = route.channel - 1;
    const byte = Math.min(127, Math.max(0, Math.round(value * 127)));
    const at = (time === undefined ? performance.now() : this.toDom(time)) + this.deps.delay(port.key);
    const key = `${mapping.cc}:${channelKey(port.key, channel)}`;
    let state = this.ccs.get(key);
    if (!state) {
      state = { sent: -1, sentAt: -Infinity, portKey: port.key, channel, cc: mapping.cc, track };
      this.ccs.set(key, state);
    }
    if (state.pending) {
      if (byte === state.sent) state.pending = undefined;
      else state.pending = { value: byte, at: Math.max(state.pending.at, at) };
      return;
    }
    if (byte === state.sent) return;
    if (at - state.sentAt < CC_MIN_INTERVAL_MS) {
      state.pending = { value: byte, at: state.sentAt + CC_MIN_INTERVAL_MS };
      this.pump();
      return;
    }
    this.sendCc(state, byte, at);
  }

  /** Release the track's notes if what it plays from (pattern slot, clip) changed. */
  setSource(track: TrackKey, source: string, time: number): void {
    const previous = this.sources.get(track);
    this.sources.set(track, source);
    if (previous !== undefined && previous !== source) this.releaseTrack(track, time);
  }

  /** End the track's notes now, or at audio time `time`. */
  releaseTrack(track: TrackKey, time?: number): void {
    this.release((note) => note.track === track, time);
  }

  /** Transport stop: note-offs for everything, then All Notes Off. */
  stopAll(): void {
    const now = performance.now();
    const channels = new Map<string, number>();
    for (const key of this.used) channels.set(key, now);
    for (const [key, at] of this.endNotes(() => true)) channels.set(key, Math.max(at, channels.get(key) ?? 0));
    for (const [key, at] of channels) this.sendAllNotesOff(key, at);
    this.used.clear();
    this.sources.clear();
    // A knob's last value still goes out.
    for (const state of this.ccs.values()) {
      if (state.pending) this.sendCc(state, state.pending.value, Math.max(now, state.pending.at));
    }
    this.clearTimer();
    this.timeMap = null;
  }

  /** Silence every channel of every output, whether or not Hyphon thinks it sounds. */
  panic(): void {
    this.stopAll();
    for (const port of this.deps.ports()) {
      for (let channel = 0; channel < 16; channel++) {
        for (const cc of [CC_SUSTAIN, CC_ALL_NOTES_OFF, CC_ALL_SOUND_OFF]) {
          this.deps.send(port.id, [0xb0 | channel, cc, 0]);
        }
      }
    }
    this.ccs.clear();
    this.flushOrphans();
  }

  /** The tab is closing: nothing sent with a later timestamp may arrive. */
  unload(): void {
    this.dropDelivered(performance.now());
    const owed = [...this.notes, ...this.released];
    this.stopAll();
    for (const note of owed) this.deps.send(note.portId, [0x80 | note.channel, note.pitch, 0x40]);
  }

  /** Destination, port, channel or note of a track changed: end what it left behind. */
  routesChanged(): void {
    const routes = this.deps.routes();
    for (const track of Object.keys(routes) as TrackKey[]) {
      const { destination, port, channel, note } = routes[track];
      const signature = `${destination}|${channel}|${note}|${port}`;
      const previous = this.routeSignatures.get(track);
      this.routeSignatures.set(track, signature);
      if (previous === undefined || previous === signature) continue;
      this.releaseTrack(track);
      for (const [key, state] of this.ccs) if (state.track === track) this.ccs.delete(key);
    }
  }

  /** A port appeared or vanished. */
  portsChanged(): void {
    const ports = new Map(this.deps.ports().map((p) => [p.key, p.id]));
    for (const note of this.notes) {
      const id = ports.get(note.portKey);
      if (id !== undefined) {
        note.portId = id;
        continue;
      }
      this.orphan(note);
      this.notes.delete(note);
    }
    this.dropDelivered(performance.now());
    for (const note of this.released) {
      if (ports.has(note.portKey)) continue;
      this.orphan(note);
      this.released.delete(note);
    }
    // A device that comes back has forgotten its controller values.
    for (const [key, state] of this.ccs) if (!ports.has(state.portKey)) this.ccs.delete(key);
    this.flushOrphans();
  }

  /** Send what is due; also run when the tab is hidden, before timers slow down. */
  pump(): void {
    const now = performance.now();
    const horizon = this.horizon();
    this.dropDelivered(now);
    for (const note of this.notes) {
      if (!note.offSent && note.offAt - now <= horizon) {
        if (!this.sendOff(note, note.offAt)) {
          this.notes.delete(note);
          continue;
        }
        note.offSent = true;
      }
      if (note.offSent && note.offAt <= now) this.notes.delete(note);
    }
    // A waiting controller value is sent when due, so a newer one can still replace it.
    const ccHorizon = this.ccHorizon(horizon);
    for (const state of this.ccs.values()) {
      if (state.pending && state.pending.at - now <= ccHorizon) this.sendCc(state, state.pending.value, state.pending.at);
    }
    this.schedule(now, horizon);
  }

  private release(match: (note: Sounding) => boolean, time?: number): void {
    for (const [key, at] of this.endNotes(match, time)) {
      const { portKey, channel } = parseChannelKey(key);
      // All Notes Off would also cut another track sharing the channel.
      let shared = false;
      for (const note of this.notes) shared ||= note.portKey === portKey && note.channel === channel;
      if (!shared) this.sendAllNotesOff(key, at);
    }
  }

  /** Note-offs for the matching notes; returns the latest one per port channel. */
  private endNotes(match: (note: Sounding) => boolean, time?: number): Map<string, number> {
    const now = performance.now();
    const from = time === undefined ? now : this.toDom(time);
    const channels = new Map<string, number>();
    for (const note of this.notes) {
      if (!match(note)) continue;
      if (note.offSent && note.offAt <= now) {
        this.notes.delete(note);
        continue;
      }
      const at = Math.max(time === undefined ? from : from + note.delay, note.onAt + 1);
      // Ending on its own before then: leave it be.
      if (time !== undefined && note.offAt <= at) {
        note.naturalOffAt = note.offAt;
        continue;
      }
      this.notes.delete(note);
      if (this.sendOff(note, at)) {
        note.offAt = at;
        this.released.add(note);
      }
      const key = channelKey(note.portKey, note.channel);
      channels.set(key, Math.max(at, channels.get(key) ?? 0));
    }
    return channels;
  }

  /** Forget the released notes whose note-off has reached the port. */
  private dropDelivered(now: number): void {
    for (const note of this.released) if (note.offAt <= now) this.released.delete(note);
  }

  private sendOff(note: Sounding, at: number): boolean {
    const sent = this.deps.send(note.portId, [0x80 | note.channel, note.pitch, 0x40], at);
    if (!sent) this.orphan(note);
    return sent;
  }

  private sendAllNotesOff(key: string, at: number): void {
    const { portKey, channel } = parseChannelKey(key);
    const port = this.findPort(portKey);
    if (port) this.deps.send(port.id, [0xb0 | channel, CC_ALL_NOTES_OFF, 0], at);
  }

  private sendCc(state: CcState, value: number, at: number): void {
    state.pending = undefined;
    const port = this.findPort(state.portKey);
    if (!port || !this.deps.send(port.id, [0xb0 | state.channel, state.cc, value], at)) return;
    state.sent = value;
    state.sentAt = at;
  }

  private orphan(note: Sounding): void {
    let owed = this.orphans.get(note.portKey);
    if (!owed) this.orphans.set(note.portKey, (owed = []));
    owed.push(note.channel * 128 + note.pitch);
  }

  private flushOrphans(): void {
    for (const [portKey, owed] of this.orphans) {
      const port = this.findPort(portKey);
      if (!port) continue;
      const channels = new Set<number>();
      let delivered = true;
      for (const code of owed) {
        const channel = code >> 7;
        channels.add(channel);
        delivered = this.deps.send(port.id, [0x80 | channel, code & 127, 0x40]) && delivered;
      }
      for (const channel of channels) this.deps.send(port.id, [0xb0 | channel, CC_ALL_NOTES_OFF, 0]);
      if (delivered) this.orphans.delete(portKey);
    }
  }

  private findPort(key: string | null): { id: string; key: string } | undefined {
    return key === null ? undefined : this.deps.ports().find((p) => p.key === key);
  }

  private toDom(audioTime: number): number {
    return this.timeMap ? this.timeMap.audioToDom(audioTime) : performance.now();
  }

  private horizon(): number {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
      ? HIDDEN_HORIZON_MS
      : OFF_HORIZON_MS;
  }

  private ccHorizon(noteHorizon: number): number {
    return noteHorizon === HIDDEN_HORIZON_MS ? noteHorizon : 1;
  }

  private schedule(now: number, horizon: number): void {
    let next = Infinity;
    for (const note of this.notes) next = Math.min(next, note.offSent ? note.offAt : note.offAt - horizon);
    const ccHorizon = this.ccHorizon(horizon);
    for (const state of this.ccs.values()) if (state.pending) next = Math.min(next, state.pending.at - ccHorizon);
    this.clearTimer();
    if (next !== Infinity) this.timer = setTimeout(() => this.pump(), Math.max(1, next - now));
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private signalActivity(track: TrackKey, at: number): void {
    if (this.activityListeners.size === 0) return;
    setTimeout(() => {
      for (const listener of this.activityListeners) listener(track);
    }, Math.max(0, at - performance.now()));
  }
}
