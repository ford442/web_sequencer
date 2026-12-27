/**
 * MIDI OUT (#1798), inside the MAP panel: where each track plays, the port
 * delays, PANIC, and an activity light per track.
 */

import { memo, useEffect, useState } from 'react';
import {
  CC_PARAMS,
  DRUM_TRACKS,
  MAX_PORT_DELAY_MS,
  SYNTH_TRACKS,
  type MidiDestination,
  type TrackRoute,
} from '../../midi/noteOut/routing';
import { midiOutStore, useMidiOutStore, webMidiSupported, type MidiOutState } from '../../stores/midiOutStore';
import type { TrackKey } from '../../types';
import { HelpIconButton } from '../help/HelpTip';

const LABELS: Record<TrackKey, string> = {
  partA: 'SYNTH A',
  partB: 'SYNTH B',
  bass2: 'BASS 2',
  kick: 'KICK',
  snare: 'SNARE',
  closedHat: 'CL HAT',
  openHat: 'OP HAT',
  sampler: 'SAMPLER',
};

const CONTROL =
  'bg-zinc-900 border border-gray-700 rounded px-1 py-0.5 text-[11px] text-gray-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-500';
const BUTTON =
  'px-2 py-0.5 text-[10px] font-bold rounded border border-purple-900/50 text-purple-400 hover:bg-purple-950/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-500';

/** A number field that only commits values inside its range. */
function NumberField({ label, value, min, max, onCommit }: {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
}) {
  return (
    <input
      type="number"
      aria-label={label}
      title={label}
      className={`${CONTROL} w-14`}
      min={min}
      max={max}
      value={value}
      onChange={(e) => {
        const next = Number(e.target.value);
        if (e.target.value !== '' && Number.isInteger(next) && next >= min && next <= max) onCommit(next);
      }}
    />
  );
}

function CcEditor({ track, route }: { track: TrackKey; route: TrackRoute }) {
  const free = CC_PARAMS[track].filter((p) => !route.ccs.some((m) => m.param === p));
  const [param, setParam] = useState('');
  const chosen = free.includes(param) ? param : free[0];
  const set = (ccs: TrackRoute['ccs']) => midiOutStore.setRoute(track, { ccs });

  return (
    <div className="flex flex-wrap items-center gap-1 pl-4 text-[11px] text-gray-400">
      <span>CC out:</span>
      {route.ccs.map((m) => (
        <span key={m.param} className="flex items-center gap-1 border border-gray-800 rounded px-1">
          {m.param}
          <NumberField
            label={`${LABELS[track]} CC number for ${m.param}`}
            value={m.cc}
            min={0}
            max={119}
            onCommit={(cc) => set(route.ccs.map((x) => (x.param === m.param ? { ...x, cc } : x)))}
          />
          <button
            type="button"
            className="text-red-400 hover:text-red-300 px-1"
            aria-label={`Remove ${LABELS[track]} CC mapping for ${m.param}`}
            onClick={() => set(route.ccs.filter((x) => x.param !== m.param))}
          >
            ✕
          </button>
        </span>
      ))}
      {chosen !== undefined && (
        <>
          <select aria-label={`${LABELS[track]} parameter to send as CC`} className={CONTROL} value={chosen} onChange={(e) => setParam(e.target.value)}>
            {free.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
          {/* 74 is the usual cutoff controller; the number is editable afterwards. */}
          <button
            type="button"
            className={BUTTON}
            aria-label={`Add ${LABELS[track]} CC mapping`}
            onClick={() => set([...route.ccs, { param: chosen, cc: chosen === 'filterCutoff' ? 74 : chosen === 'filterResonance' ? 71 : 1 }])}
          >
            ADD
          </button>
        </>
      )}
    </div>
  );
}

const TrackRow = memo(function TrackRow({ track, route, ports, lit }: {
  track: TrackKey;
  route: TrackRoute;
  ports: MidiOutState['ports'];
  lit: boolean;
}) {
  const label = LABELS[track];
  const external = route.destination !== 'internal';
  const missing = external && route.port !== null && !ports.some((p) => p.key === route.port);

  return (
    <li className="bg-gray-900/40 border border-gray-800 rounded px-2 py-1 space-y-1">
      <div className="flex flex-wrap items-center gap-1">
        <span
          data-testid={`midi-activity-${track}`}
          data-lit={lit}
          aria-hidden="true"
          className={`w-2 h-2 rounded-full shrink-0 ${lit ? 'bg-green-400 shadow-[0_0_6px_rgba(74,222,128,0.9)]' : 'bg-gray-700'}`}
        />
        <span className="w-16 text-[11px] font-bold text-gray-300">{label}</span>
        <select
          aria-label={`${label} destination`}
          className={CONTROL}
          value={route.destination}
          onChange={(e) => {
            const destination = e.target.value as MidiDestination;
            midiOutStore.setRoute(track, {
              destination,
              ...(destination !== 'internal' && route.port === null && ports[0] ? { port: ports[0].key } : {}),
            });
          }}
        >
          <option value="internal">Internal</option>
          <option value="midi">MIDI</option>
          <option value="both">Both</option>
        </select>
        {external && (
          <>
            <select
              aria-label={`${label} MIDI port`}
              className={`${CONTROL} max-w-[10rem]`}
              value={route.port ?? ''}
              onChange={(e) => midiOutStore.setRoute(track, { port: e.target.value || null })}
            >
              <option value="">Choose a port…</option>
              {ports.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
              {missing && <option value={route.port ?? ''}>{route.port} (not connected)</option>}
            </select>
            <label className="flex items-center gap-1 text-[10px] text-gray-500">
              CH
              <select
                aria-label={`${label} MIDI channel`}
                className={CONTROL}
                value={route.channel}
                onChange={(e) => midiOutStore.setRoute(track, { channel: Number(e.target.value) })}
              >
                {Array.from({ length: 16 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
              </select>
            </label>
            {DRUM_TRACKS.includes(track) && (
              <label className="flex items-center gap-1 text-[10px] text-gray-500">
                NOTE
                <NumberField label={`${label} note number`} value={route.note} min={0} max={127} onCommit={(note) => midiOutStore.setRoute(track, { note })} />
              </label>
            )}
            {SYNTH_TRACKS.includes(track) && (
              <label className="flex items-center gap-1 text-[10px] text-gray-500">
                ACCENT &gt;
                <NumberField label={`${label} accent threshold`} value={route.accentThreshold} min={0} max={127} onCommit={(accentThreshold) => midiOutStore.setRoute(track, { accentThreshold })} />
              </label>
            )}
          </>
        )}
      </div>
      {missing && <p className="text-[10px] text-amber-400 pl-4">Port not connected: nothing is sent.</p>}
      {external && <CcEditor track={track} route={route} />}
    </li>
  );
});

/** Which tracks sent a note in the last moment. */
function useActivity(): ReadonlySet<TrackKey> {
  const [lit, setLit] = useState<ReadonlySet<TrackKey>>(() => new Set());
  useEffect(() => {
    const timers = new Map<TrackKey, ReturnType<typeof setTimeout>>();
    const stop = midiOutStore.scheduler?.onActivity((track) => {
      setLit((prev) => new Set(prev).add(track));
      clearTimeout(timers.get(track));
      timers.set(track, setTimeout(() => {
        setLit((prev) => {
          const next = new Set(prev);
          next.delete(track);
          return next;
        });
      }, 90));
    });
    return () => {
      stop?.();
      timers.forEach((t) => clearTimeout(t));
    };
  }, []);
  return lit;
}

export const MidiOutSection = memo(function MidiOutSection() {
  const { routes, ports, delays, access } = useMidiOutStore();
  // Read off the snapshot: importing TRACK_KEYS into this lazy panel makes the bundler split a
  // chunk out of the entry (dist-budget.json).
  const tracks = Object.keys(routes) as TrackKey[];
  const lit = useActivity();
  const supported = webMidiSupported();

  useEffect(() => {
    void midiOutStore.connect();
  }, []);

  const delayPorts = [...new Set([
    ...ports.map((p) => p.key),
    ...tracks.flatMap((t) => (routes[t].destination !== 'internal' && routes[t].port !== null ? [routes[t].port] : [])),
  ])];

  return (
    <section aria-labelledby="midi-out-title" className="space-y-2 border-t border-gray-800 pt-3">
      <div className="flex items-center gap-2">
        <h3 id="midi-out-title" className="text-sm font-orbitron font-bold text-purple-400 tracking-widest">MIDI OUT</h3>
        <HelpIconButton topicId="midi-out" label="Help: MIDI out" />
        <button
          type="button"
          onClick={() => midiOutStore.scheduler?.panic()}
          disabled={!supported}
          title="Note-offs and All Notes Off on every channel of every output"
          className="ml-auto px-3 py-1 text-[10px] font-bold font-orbitron rounded border border-red-700 text-red-300 hover:bg-red-950/50 disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
        >
          PANIC
        </button>
      </div>

      {!supported ? (
        <p role="alert" className="text-xs text-amber-300">
          This browser has no Web MIDI, so Hyphon cannot send notes to external gear. Chrome, Edge and Firefox support it.
        </p>
      ) : (
        <>
          {access === 'denied' && (
            <p role="alert" className="text-xs text-amber-300">
              MIDI access was refused. Allow MIDI for this site in the browser, then reload.
            </p>
          )}
          {access === 'granted' && ports.length === 0 && (
            <p className="text-xs text-gray-500">No MIDI output connected.</p>
          )}
          <ul className="space-y-1">
            {tracks.map((track) => (
              <TrackRow key={track} track={track} route={routes[track]} ports={ports} lit={lit.has(track)} />
            ))}
          </ul>
          {delayPorts.map((key) => (
            <label key={key} className="flex items-center gap-2 text-[11px] text-gray-400">
              <span className="truncate">Delay {key}</span>
              <NumberField label={`Delay in ms for ${key}`} value={delays[key] ?? 0} min={0} max={MAX_PORT_DELAY_MS} onCommit={(ms) => midiOutStore.setPortDelay(key, ms)} />
              ms
            </label>
          ))}
          <p className="text-[10px] text-gray-500">
            Slide: a slid step&apos;s note starts before the previous one ends (a tie if the pitch is the same).
            Accent: synth notes with a velocity above the threshold are sent at 127.
          </p>
        </>
      )}
    </section>
  );
});
