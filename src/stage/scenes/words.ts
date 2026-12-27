/** WORDS: the lyric, letter by letter as it is sung, each letter shaped by its phoneme. */
import { lastAt, stageRandom, type StageTimeline } from '../timeline';
import type { StageLetter, StageWord } from '../words';
import { drawRibbons, drawRoom } from './acid';
import { WHITE, blend, clamp01, drawText, flashLevel, hue, mix, scale, sectionHue, smooth, softStart } from './common';
import type { Rgb, SceneFrame, SceneView } from './draw';

const MAX_SIZE = 0.62;
/** Lines already sung that stay readable above the current word. */
const HISTORY = 3;

/** One colour per way a sound is made. */
const KIND_HUE: Record<StageLetter['kind'], number> = {
  vowel: 0, liquid: 25, nasal: -30, fricative: 60, plosive: -70, consonant: 40,
};

function drawLetter(tl: StageTimeline, frame: SceneFrame, view: SceneView, letter: StageLetter, id: number, x: number, y: number, size: number, t: number, fade: number, room: number): void {
  const age = t - letter.t;
  if (age < 0) return;
  const { base, glow } = frame;
  const index = view.glyphs.chars.indexOf(letter.char);
  const held = Math.max(0.03, letter.end - letter.t);
  const sounding = t < letter.end ? 1 : Math.exp((letter.end - t) / 0.18);
  const p = clamp01(age / held);
  const start = softStart(age, view);
  const color: Rgb = blend(hue(room + KIND_HUE[letter.kind] + 360), WHITE, 0.25 + 0.4 * sounding);
  let hx = size;
  let hy = size;
  let dx = 0;
  let dy = 0;
  let rot = 0;
  let soft = 0;
  const motion = view.calm ? 0 : 1;
  switch (letter.kind) {
    case 'vowel': // the mouth opens and holds
      hy *= 1 + 0.32 * Math.sin(Math.PI * Math.sqrt(p)) * motion;
      hx *= 1 + 0.1 * Math.sin(Math.PI * p) * motion;
      base.glow(x, y, size * 1.6, size * 1.8, scale(color, 0.35 * sounding * start * fade));
      break;
    case 'plosive': // shut, then burst
      hx *= 1 + 0.7 * Math.exp(-age / 0.05) * motion;
      hy *= 1 + 0.7 * Math.exp(-age / 0.05) * motion;
      if (motion && age < 0.4) base.arc(x, y, size * (0.5 + 3 * (1 - Math.exp(-age * 7))), 0.012, 0, Math.PI * 2, scale(color, 2 * Math.exp(-age / 0.09) * fade), { add: 1 });
      break;
    case 'fricative': // air: the edge frays
      soft = 0.25 * sounding;
      for (let k = 0; motion && k < 3; k++) {
        const n = stageRandom(tl, id, k, Math.floor(t * 30)) - 0.5;
        base.glyph(index, x + n * size * 0.5 * sounding, y, hx, hy, scale(color, 0.5 * sounding * fade), { add: 1, soft: 0.4 });
      }
      break;
    case 'nasal': // hum
      dy = Math.sin(age * 34) * 0.05 * size * sounding * motion;
      base.glow(x, y - size * 0.8, size * 1.4, size * 0.5, scale(color, 0.4 * sounding * start * fade));
      break;
    case 'liquid': // it flows into the next one
      rot = Math.sin(p * Math.PI) * -0.16 * motion;
      dx = Math.sin(p * Math.PI) * size * 0.12 * motion;
      break;
    case 'consonant':
      hy *= 1 + 0.25 * Math.exp(-age / 0.07) * motion;
  }
  const lit = scale(color, mix(0.55, 1.6, sounding) * fade * start);
  base.glyph(index, x + dx, y + dy, hx, hy, lit, { rot, soft, add: 0, alpha: fade * start });
  if (sounding > 0.05) glow.glyph(index, x + dx, y + dy, hx, hy, scale(color, 0.7 * sounding * start), { rot, add: 1 });
}

const textOf = (word: StageWord): string => word.letters.map((l) => l.char).join('');

export function wordsScene(tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame): void {
  drawRoom(tl, t, view, frame, 0.6);
  const words = tl.words;
  const i = lastAt(words, t);
  const word = i >= 0 ? words[i] : null;
  drawRibbons(tl, t, view, frame, { y: 0, height: 0.95, gain: words.length > 0 ? 0.16 : 1, width: 0.012 });
  if (word) {
    const room = sectionHue(tl, t);
    const { chars, advance } = view.glyphs;
    const em = word.letters.map((l) => (advance[chars.indexOf(l.char)] ?? 0.7) + 0.04);
    const width = em.reduce((a, b) => a + b, 0);
    const size = Math.min(MAX_SIZE, (view.aspect * 1.75) / width);
    // Past its end the word lets go and drifts up; it never blinks out.
    const gone = clamp01((t - word.end) / 0.6);
    const fade = 1 - smooth(gone);
    const y = 0.02 + word.pitch * 0.012 + (view.calm ? 0 : gone * 0.12);
    let x = (-width * size) / 2;
    if (fade > 0) {
      word.letters.forEach((letter, k) => {
        drawLetter(tl, frame, view, letter, i * 32 + k, x + (em[k] * size) / 2, y, size / 2, t, fade, room);
        x += em[k] * size;
      });
    }
    for (let back = 1; back <= HISTORY && i - back >= 0; back++) {
      const old = words[i - back];
      const alpha = 0.34 / back ** 1.4 * (1 - clamp01((t - old.end - 4) / 2));
      if (alpha > 0.01) drawText(frame.base, view, textOf(old), 0, 0.5 + back * 0.11 + (1 - smooth((t - word.t) / 0.25)) * -0.11, 0.09, blend(hue(room), WHITE, 0.45), { alpha });
    }
  }
  frame.trail = view.calm ? { keep: 0.002, grow: 0, drift: 0, gain: 0.2 } : { keep: 0.004, grow: 1.6, drift: 0, gain: 0.07 };
  frame.exposure = 1 + 0.45 * flashLevel(tl, t, view);
  frame.bloom = 0.7;
}
