# Mobile UX Guide

Hyphon’s compact layout targets **phone portrait** use (iPhone / Android Chrome) without breaking desktop workflows.

## Compact layout

| Control | Behavior |
|---------|----------|
| **FIT / CMP** (transport header) | Toggles compact touch layout. Preference stored in `localStorage` (`hyphon:compact-layout`). |
| **Auto** | Compact activates when viewport &lt; 768px or `(pointer: coarse)`. |

Compact mode:

- Stacks sequencer + rack with viewport-relative heights
- Boosts sequencer zoom to **2.2×** once (if still at default 1.0)
- Shrinks knob labels and widens rack knob hit zones
- Shows **mobile transport dock** (play, rec, BPM, song, panic) above the bottom bar

## Touch targets (44px goal)

- **Sequencer steps**: transparent `step-hit-target` rects expand SVG hit area; pinch/double-tap zoom on timeline.
- **Pattern slots**: `track-slot-hit` padding rects.
- **Rack knobs**: `findHitKnobIndex()` — closest knob wins, 44px min radius, label zone included.
- **Song mode cells**: 48×44px in compact mode; `pointerdown` handlers (no 300ms mouse delay).
- **Transport dock**: 44px minimum tap targets (`mobile-tap-target`).

## Touch on steps

A mouse edits a step the moment it is pressed. A finger can't: it lands on steps every time it scrolls or pinches the grid, so on touch a step decides when the finger lifts (`src/components/sequencer/stepTouchGesture.ts`). This covers the step-grid rows (`SvgStep`); melodic sampler steps (`MelodicStep`) keep their own pointer handling and still add a note when a finger lands.

| Gesture | What it does |
|---------|--------------|
| **Tap** (lift within 10 px, before 0.5 s) | Same as a click: adds a note on an empty step, selects a filled one |
| **Long-press** (hold still 0.5 s, short buzz where supported) | Holds the step. Turn a knob with another finger to lock it on that step ([automation.md](../automation.md#parameter-locks)); lift without turning one: same as Alt + click (slide on a synth note, the phoneme painter on a sampler step) |
| **Drag** (move past 10 px first) | Scrolls the grid with the finger; edits nothing |
| **Two fingers** | Pinch-zoom (and nothing else): every step under a finger is left as it was, whichever finger landed first and wherever, until every finger lifts. Two exceptions, both for parameter locks: a finger landing on a knob or the lock bar holds the step under the first finger at once, and with a step already held, another step touched joins it |

A quick double tap on empty timeline space still resets the zoom; two quick taps on steps no longer do (they are two step edits).

Steps keep `touch-action: none` so the timeline's pinch-zoom gets every pointer; a one-finger drag therefore scrolls the nearest scrollable ancestors itself. iOS's text-selection callout is off on steps so a long-press doesn't pop a magnifier. Mouse and pen are unchanged. Not on touch yet: length drag (Shift + drag), range select and pitch drag (right-drag) — use a mouse, the keyboard or the piano roll.

## Touch-action map

| Surface | `touch-action` |
|---------|----------------|
| Main scroll (`hyphon-main-scroll`) | `pan-y` |
| Sequencer (`hyphon-sequencer-scroll`) | `pan-x pinch-zoom` |
| Sequencer steps (`svg-step`) | `none` (gestures above) |
| Rack (`hyphon-rack-surface`) | `none` (prevents scroll during knob drag) |
| Song mode panel | `pan-x pan-y` |

## Manual test checklist (device or DevTools)

1. **Init** — Open app, tap **INITIALIZE SYSTEM**, confirm audio starts.
2. **Sequencer** — Tap kick steps on rows 1–4 (each tap adds one step); swipe across the grid and confirm it scrolls without adding steps; long-press a SYNTH A note and confirm its slide toggles; pinch to zoom and confirm no step changed.
3. **Knobs** — Open SYNTH A rack; drag filter/volume knobs; verify no page scroll while dragging rack.
4. **Transport** — Use bottom dock: play/stop, REC, BPM ±, SONG toggle.
5. **Song mode** — Open SONG; tap cells to toggle patterns; scroll grid horizontally on narrow width.
6. **Portrait** — Rotate phone; confirm sequencer + one synth panel usable without label overlap (toggle CMP if needed).

## Emulator tips

- Chrome DevTools → device toolbar → iPhone 14 / Pixel 7
- Enable **Touch** in Sensors panel
- Throttle CPU slightly to catch jank during knob drag + playback

## Related

- `src/hooks/useCompactLayout.ts` — layout preference
- `src/utils/touchHitTesting.ts` — rack knob hit testing
- `src/components/sequencer/stepHitGeometry.ts` — step/slot hit rects
- `src/components/sequencer/stepTouchGesture.ts` — tap / long-press / scroll on steps
- `src/accessibility.css` — global touch-target rules
