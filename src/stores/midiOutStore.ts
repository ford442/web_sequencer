/**
 * MIDI note output settings (#1798): per-track routes and per-port delays,
 * kept in local storage, plus the loaded song's hint.
 *
 * Nothing here asks for Web MIDI access unless a track is already routed to
 * MIDI (or the MIDI OUT panel asks).
 */

import { useSyncExternalStore } from 'react';
import { TRACK_KEYS } from '../constants';
import type { TrackKey } from '../types';
import { midiPortManager } from '../midi/MidiPortManager';
import {
  MAX_PORT_DELAY_MS,
  keyPorts,
  resolveRoutes,
  sanitizeDelays,
  sanitizeHints,
  sanitizeOverride,
  sanitizeOverrides,
  type MidiRouteOverrides,
  type MidiRoutes,
  type SongMidiOutHints,
  type TrackRoute,
} from '../midi/noteOut/routing';
import type { MidiNoteOut } from '../midi/noteOut/MidiNoteOut';

export const MIDI_OUT_STORAGE_KEY = 'hyphon-midi-out';

export type MidiAccessState = 'idle' | 'granted' | 'denied';

export interface MidiOutState {
  routes: MidiRoutes;
  /** Delay in ms by port key. */
  delays: Record<string, number>;
  ports: { id: string; key: string; name: string }[];
  access: MidiAccessState;
}

export function webMidiSupported(): boolean {
  return typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator;
}

function loadStored(): { overrides: MidiRouteOverrides; delays: Record<string, number> } {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(MIDI_OUT_STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as { tracks?: unknown; delays?: unknown };
      return { overrides: sanitizeOverrides(parsed.tracks), delays: sanitizeDelays(parsed.delays) };
    }
  } catch {
    // Unreadable storage: start from the defaults.
  }
  return { overrides: {}, delays: {} };
}

class MidiOutStore {
  private overrides: MidiRouteOverrides;
  private hints: SongMidiOutHints = {};
  private state: MidiOutState;
  private listeners = new Set<() => void>();
  private watching = false;
  /**
   * The panel's way to the scheduler, attached by `midi/noteOut`. The lazy panel must not import
   * that module: doing so makes the bundler split the entry chunk, past the budget in
   * dist-budget.json.
   */
  scheduler: Pick<MidiNoteOut, 'panic' | 'onActivity'> | null = null;
  /** True when some track is routed to MIDI: the step handler's one check. */
  active = false;

  constructor() {
    const stored = loadStored();
    this.overrides = stored.overrides;
    this.state = { routes: resolveRoutes(this.overrides, this.hints), delays: stored.delays, ports: [], access: 'idle' };
    this.update({});
  }

  getSnapshot = (): MidiOutState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setRoute(track: TrackKey, patch: Partial<TrackRoute>): void {
    this.overrides = { ...this.overrides, [track]: { ...this.overrides[track], ...sanitizeOverride(patch) } };
    this.persist();
    this.update({ routes: resolveRoutes(this.overrides, this.hints) });
  }

  setSongHints(value: unknown): void {
    this.hints = sanitizeHints(value);
    this.update({ routes: resolveRoutes(this.overrides, this.hints) });
  }

  setPortDelay(portKey: string, ms: number): void {
    const delays = { ...this.state.delays };
    if (Number.isFinite(ms) && ms > 0) delays[portKey] = Math.min(MAX_PORT_DELAY_MS, ms);
    else delete delays[portKey];
    this.update({ delays });
    this.persist();
  }

  portDelay(portKey: string): number {
    return this.state.delays[portKey] ?? 0;
  }

  /** The delay of a port by Web MIDI id; null: the first output, as the clock picks it. */
  portDelayById(portId: string | null): number {
    if (Object.keys(this.state.delays).length === 0) return 0;
    const ports = this.readPorts();
    const port = ports.find((p) => p.id === portId) ?? ports[0];
    return port ? this.portDelay(port.key) : 0;
  }

  /** Ask for Web MIDI access and follow the ports. */
  async connect(): Promise<void> {
    if (!webMidiSupported()) return;
    if (!this.watching) {
      this.watching = true;
      midiPortManager.onStateChange(() => this.refreshPorts());
    }
    const access = await midiPortManager.ensureAccess();
    this.update({ access: access ? 'granted' : 'denied' });
    this.refreshPorts();
  }

  refreshPorts(): void {
    this.update({ ports: this.readPorts() });
  }

  /** Test seam: forget everything and reread storage. */
  reset(): void {
    const stored = loadStored();
    this.overrides = stored.overrides;
    this.hints = {};
    this.update({ routes: resolveRoutes(this.overrides, this.hints), delays: stored.delays, ports: [], access: 'idle' });
  }

  private readPorts(): MidiOutState['ports'] {
    return keyPorts(midiPortManager.getConnectedOutputs());
  }

  private update(patch: Partial<MidiOutState>): void {
    const wasActive = this.active;
    this.state = { ...this.state, ...patch };
    this.active = webMidiSupported() && TRACK_KEYS.some((t) => this.state.routes[t].destination !== 'internal');
    if (this.active && !wasActive) void this.connect();
    for (const listener of this.listeners) listener();
  }

  private persist(): void {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(MIDI_OUT_STORAGE_KEY, JSON.stringify({ tracks: this.overrides, delays: this.state.delays }));
    } catch {
      // Quota or private browsing: the settings last for this tab.
    }
  }
}

export const midiOutStore = new MidiOutStore();

export function useMidiOutStore(): MidiOutState {
  return useSyncExternalStore(midiOutStore.subscribe, midiOutStore.getSnapshot);
}
