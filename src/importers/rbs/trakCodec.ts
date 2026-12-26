/**
 * The on-disk `TRAK` chunk (RBSFormat42.txt, "TRAK chunk layout").
 *
 * A u32 big-endian event count, then per event a MIDI-style variable-length
 * delta, a controller byte and a value byte. The position unit is a 32nd note
 * (32 per bar); ReBirth's engine tick is `position × 24`, which is the unit
 * Hyphon keeps in memory (`TICKS_PER_BAR` = 768).
 */

/** Engine ticks per TRAK position (one 32nd note). */
export const TICKS_PER_TRAK_POSITION = 24;

/** An event at an absolute engine tick. */
export interface TrakTickEvent {
  tick: number;
  ctrl: number;
  value: number;
}

function encodeDelta(delta: number): number[] {
  const bytes = [delta & 0x7f];
  for (let rest = delta >>> 7; rest > 0; rest >>>= 7) bytes.unshift((rest & 0x7f) | 0x80);
  return bytes;
}

/** Encode a `TRAK` payload. Events are sorted by tick; ticks round to the nearest 32nd. */
export function encodeTrakPayload(events: readonly TrakTickEvent[]): Uint8Array {
  const sorted = [...events].sort((a, b) => a.tick - b.tick);
  const bytes: number[] = [];
  let previous = 0;
  for (const event of sorted) {
    const position = Math.max(0, Math.round(event.tick / TICKS_PER_TRAK_POSITION));
    bytes.push(...encodeDelta(position - previous), event.ctrl & 0xff, event.value & 0xff);
    previous = position;
  }
  const payload = new Uint8Array(4 + bytes.length);
  new DataView(payload.buffer).setUint32(0, sorted.length, false);
  payload.set(bytes, 4);
  return payload;
}

/**
 * Decode a `TRAK` payload. Stops at `maxEvents` or at the first event that runs
 * past the chunk, so a damaged file yields the events before the damage.
 */
export function decodeTrakPayload(payload: Uint8Array, maxEvents: number): TrakTickEvent[] {
  if (payload.length < 4) return [];
  const count = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false);
  const events: TrakTickEvent[] = [];
  let pos = 4;
  let position = 0;
  for (let e = 0; e < Math.min(count, maxEvents); e++) {
    let delta = 0;
    let byte: number;
    do {
      if (pos >= payload.length) return events;
      byte = payload[pos++];
      delta = ((delta << 7) | (byte & 0x7f)) >>> 0;
    } while (byte & 0x80);
    if (pos + 2 > payload.length) return events;
    position = (position + delta) >>> 0;
    events.push({ tick: position * TICKS_PER_TRAK_POSITION, ctrl: payload[pos], value: payload[pos + 1] });
    pos += 2;
  }
  return events;
}
