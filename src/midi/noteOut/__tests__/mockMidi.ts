/**
 * A MIDI bus for tests: ports that can be unplugged, delivery by timestamp
 * (as `MIDIOutput.send` does), and what the gear on the other end would hear.
 */

import { TRACK_KEYS } from '../../../constants';
import { MidiNoteOut } from '../MidiNoteOut';
import { defaultRoute, type MidiRoutes, type TrackRoute } from '../routing';
import type { TrackKey } from '../../../types';

export interface Sent {
  port: string;
  data: number[];
  /** When the device gets it: the timestamp, or the send time if that passed. */
  at: number;
  seq: number;
}

export class MockMidi {
  routes = Object.fromEntries(TRACK_KEYS.map((t) => [t, defaultRoute(t)])) as MidiRoutes;
  plugged = new Set<string>(['A', 'B']);
  delays: Record<string, number> = {};
  sent: Sent[] = [];
  private seq = 0;

  readonly out = new MidiNoteOut({
    routes: () => this.routes,
    ports: () => [...this.plugged].map((key) => ({ id: `id-${key}`, key })),
    delay: (key) => this.delays[key] ?? 0,
    send: (id, data, timestamp) => {
      const port = id.slice(3);
      if (!this.plugged.has(port)) return false;
      const now = performance.now();
      this.sent.push({ port, data: [...data], at: Math.max(now, timestamp ?? now), seq: this.seq++ });
      return true;
    },
  });

  route(track: TrackKey, patch: Partial<TrackRoute>): void {
    this.routes = { ...this.routes, [track]: { ...this.routes[track], ...patch } };
    this.out.routesChanged();
  }

  /** Pull the cable: what the browser still had queued for the port is lost. */
  unplug(port: string): void {
    const now = performance.now();
    this.plugged.delete(port);
    this.sent = this.sent.filter((m) => m.port !== port || m.at <= now);
    this.out.portsChanged();
  }

  plug(port: string): void {
    this.plugged.add(port);
    this.out.portsChanged();
  }

  /** Messages in the order the devices get them. */
  delivered(): Sent[] {
    return [...this.sent].sort((a, b) => a.at - b.at || a.seq - b.seq);
  }

  noteOns(): Sent[] {
    return this.delivered().filter((m) => (m.data[0] & 0xf0) === 0x90);
  }

  noteOffs(): Sent[] {
    return this.delivered().filter((m) => (m.data[0] & 0xf0) === 0x80);
  }

  /** Notes still sounding once everything is delivered. */
  stuck(): string[] {
    const sounding = new Map<string, number>();
    for (const { port, data } of this.delivered()) {
      const kind = data[0] & 0xf0;
      const key = `${port}:${(data[0] & 0x0f) + 1}:${data[1]}`;
      if (kind === 0x90) sounding.set(key, (sounding.get(key) ?? 0) + 1);
      else if (kind === 0x80) sounding.set(key, Math.max(0, (sounding.get(key) ?? 0) - 1));
    }
    return [...sounding].filter(([, n]) => n > 0).map(([key]) => key);
  }
}
