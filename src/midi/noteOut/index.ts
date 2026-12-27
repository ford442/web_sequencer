/**
 * The app's MIDI note output (#1798): `MidiNoteOut` wired to the Web MIDI
 * ports, the routing store, the transport, mute / solo and the page.
 */

import { TRACK_KEYS } from '../../constants';
import type { AutomationTarget, TrackKey } from '../../types';
import { midiOutStore } from '../../stores/midiOutStore';
import { trackMuteSoloStore } from '../../stores/trackMuteSoloStore';
import { transportClockController } from '../clock/TransportClockController';
import { midiPortManager } from '../MidiPortManager';
import { MidiNoteOut } from './MidiNoteOut';
import { trackOfCcTarget, type MidiDestination } from './routing';

export const midiNoteOut = new MidiNoteOut({
  routes: () => midiOutStore.getSnapshot().routes,
  ports: () => midiOutStore.getSnapshot().ports,
  delay: (portKey) => midiOutStore.portDelay(portKey),
  send: (portId, data, timestamp) => midiPortManager.sendTo(portId, data, timestamp),
});

midiOutStore.scheduler = midiNoteOut;

/** Where the track plays. `internal` whenever no track is routed to MIDI. */
export function midiDestination(track: TrackKey): MidiDestination {
  return midiOutStore.active ? midiOutStore.getSnapshot().routes[track].destination : 'internal';
}

/** A knob moved (0–1): send it if its parameter is mapped to a CC. */
export function midiKnob(target: AutomationTarget, param: string, value: number): void {
  if (!midiOutStore.active) return;
  const track = trackOfCcTarget(target);
  if (track) midiNoteOut.cc(track, param, value);
}

let lastRoutes = midiOutStore.getSnapshot().routes;
let lastPorts = midiOutStore.getSnapshot().ports;
midiOutStore.subscribe(() => {
  const { routes, ports } = midiOutStore.getSnapshot();
  if (ports !== lastPorts) {
    lastPorts = ports;
    midiNoteOut.portsChanged();
  }
  if (routes !== lastRoutes) {
    lastRoutes = routes;
    midiNoteOut.routesChanged();
  }
});

trackMuteSoloStore.subscribe(() => {
  if (midiNoteOut.soundingCount === 0) return;
  for (const track of TRACK_KEYS) {
    if (!trackMuteSoloStore.isAudible(track)) midiNoteOut.releaseTrack(track);
  }
});

transportClockController.onStop(() => midiNoteOut.stopAll());

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => midiNoteOut.unload());
  document.addEventListener('visibilitychange', () => midiNoteOut.pump());
}
