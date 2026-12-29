/**
 * Searchable in-app help catalog.
 * Powers the Help modal command palette and contextual ? tooltips.
 */

export type HelpCategory =
  | 'engine'
  | 'automation'
  | 'sampler'
  | 'import'
  | 'song'
  | 'voice'
  | 'general';

export interface HelpTopic {
  id: string;
  title: string;
  /** One-line answer for search results and tooltips. */
  summary: string;
  /** Expanded guidance (plain text, short paragraphs separated by blank lines). */
  body: string;
  keywords: string[];
  category: HelpCategory;
  /** Ordered steps for workflow topics. */
  steps?: string[];
  /** External or in-repo doc path. */
  docLink?: string;
}

export const HELP_CATEGORY_LABELS: Record<HelpCategory, string> = {
  engine: 'Engines & synthesis',
  automation: 'Automation',
  sampler: 'Sampler & TTS',
  import: 'Import & export',
  song: 'Song mode',
  voice: 'Voice designer',
  general: 'General',
};

export const HELP_TOPICS: HelpTopic[] = [
  {
    id: 'engine-303-switch',
    title: '303 Voice selector (Open303 / JC303 / high-fid)',
    summary:
      'Pick a 303 waveform, then choose a voice in the 303 Voice panel — Stock Open303, Authentic JC303, character profiles, or offline high-fidelity.',
    body:
      'Each 303 track (SYNTH A lead, SYNTH B, BASS 2) picks a voice independently via the 303 Voice selector.\n\n' +
      'Realtime voices: Stock Open303, Authentic JC303, and open303 coefficient profiles (1ink303, Experimental, ReBirth-inspired, MB33, Raveolution).\n\n' +
      'Offline high-fid voices (amber Offline badge): High-Fidelity CPU and GPU High-Fidelity. Live playback stays on Stock Open303; the selected id is used for freeze / export / multisample. Without WebGPU, a No GPU badge appears and GPU High-Fidelity falls back to High-Fidelity CPU.',
    keywords: [
      '303',
      'jc303',
      'open303',
      'tb-303',
      'authentic',
      'engine',
      'switch',
      'bass',
      'synth',
      'voice',
      'highfid',
      'high-fidelity',
      'gpu',
      'offline',
      'hifid',
    ],
    category: 'engine',
    steps: [
      'Select SYNTH A, SYNTH B, or BASS 2 in the rack.',
      'Choose a 303-saw or 303-sqr waveform variant.',
      'In 303 Voice, tap Stock Open303, Authentic JC303, a character profile, or an Offline high-fid voice.',
      'Play for realtime; use freeze / export / multisample to hear high-fid engines.',
    ],
    docLink: 'docs/audio-engine/303-gpu-highfid.md',
  },
  {
    id: 'highfid-303-offline',
    title: 'High-fidelity 303 (offline)',
    summary:
      'Opt-in High-Fidelity CPU / GPU voices for freeze, export, and multisample — live play stays latency-safe on Stock Open303.',
    body:
      'High-fidelity models close authenticity gaps with a diode-ladder topology (CPU OpenMP or WebGPU WGSL). They are offline-only so the AudioWorklet never regresses.\n\n' +
      'Select High-Fidelity CPU (offline) or GPU High-Fidelity (offline) in 303 Voice. Status shows the effective offline engine; No GPU means WebGPU is missing and GPU selections fall back to CPU. Engine HUD (Ctrl+Shift+E) shows Offline 303 oversample, threads, and GPU telemetry.',
    keywords: [
      'highfid',
      'high-fidelity',
      'gpu-highfid',
      'webgpu',
      'offline',
      'freeze',
      'export',
      'multisample',
      'oversample',
      'diode',
      'ladder',
      '303',
    ],
    category: 'engine',
    steps: [
      'Open SYNTH A, SYNTH B, or BASS 2 and select a 303-* waveform.',
      'In 303 Voice, choose High-Fidelity CPU (offline) or GPU High-Fidelity (offline).',
      'Confirm the status line (offline engine + live uses Stock Open303).',
      'Run freeze, WAV export, or 303 multisample generation to use the authenticity tier.',
    ],
    docLink: 'docs/audio-engine/303-gpu-highfid.md',
  },
  {
    id: 'highfid-303-live',
    title: 'Live high-fidelity 303',
    summary:
      'Play the diode-ladder high-fid voice in real time — it steps back to Stock Open303 rather than glitching when CPU runs short.',
    body:
      'Live High-Fidelity runs the same diode-ladder topology as the offline high-fid voices, inside the AudioWorklet at 1x oversample, so you can A/B authenticity while the sequencer plays.\n\n' +
      'A CPU meter watches the voice on the audio thread. If it uses too much of the audio budget for too long, or causes repeated underruns, it hands playback back to Stock Open303 and tells you why — check Engine HUD (Ctrl+Shift+E) under Live 303 path to see which engine is audible. Freeze and export of the same part render through High-Fidelity CPU, so a bounce matches what you heard.\n\n' +
      'A/B vs stock plays Stock Open303 (A) and the diode ladder (B) from the same notes: flip between them or blend with the slider while the sequence runs. The blend is saved with the song and can be automated; a freeze records the side the blend favours. Under Diode ladder you can edit transistor mismatch, decay curve, accent coupling and keyboard tracking — the song keeps them and freezes use them; Canonical puts the reference voice back.',
    keywords: [
      'live',
      'a/b',
      'blend',
      'coefficients',
      'mismatch',
      'realtime',
      'highfid',
      'high-fidelity',
      'live-highfid',
      'diode',
      'ladder',
      'cpu',
      'budget',
      'degrade',
      'fallback',
      '303',
    ],
    category: 'engine',
    steps: [
      'Open SYNTH A, SYNTH B, or BASS 2 and select a 303-* waveform.',
      'In 303 Voice, choose Live High-Fidelity (amber Live pill).',
      'Play — Engine HUD shows LIVE HIFID and the rolling CPU share.',
      'If it shows stock (degraded), the CPU gate stepped in; the reason is listed next to it.',
      'Optional: press A/B vs stock to compare against Stock Open303, and open Diode ladder to edit the coefficients.',
    ],
    docLink: 'docs/audio-engine/303-realtime-highfid.md',
  },
  {
    id: 'prophecy-formants',
    title: 'Prophecy formant waveforms',
    summary: 'Select prophecy-* waves on SYNTH A/B, then use the Vowel / Formant / Portamento panel.',
    body:
      'Prophecy-style formant oscillators (prophecy-saw, prophecy-sqr, prophecy-tri, prophecy-pulse) route through the Prophecy worklet in hyphon_native.wasm.\n\n' +
      'After selecting a prophecy waveform, the Prophecy panel appears with vowel presets (A/E/I/O/U), formant shift, and portamento.',
    keywords: [
      'prophecy', 'formant', 'vowel', 'portamento', 'korg', 'voice', 'synth',
    ],
    category: 'engine',
    steps: [
      'On SYNTH A or SYNTH B, pick an oscillator type that includes Prophecy variants.',
      'Select a prophecy-* waveform.',
      'Adjust Vowel buttons for formant character.',
      'Use Formant Shift and Portamento sliders for expression.',
    ],
    docLink: 'docs/audio-engine/jc303-prophecy.md',
  },
  {
    id: 'macro-engine',
    title: 'Macro engine (24 models, 8 voices)',
    summary: 'Pick MAC on SYNTH A/B, choose a model, then shape it with HARMONICS / TIMBRE / MORPH.',
    body:
      'The macro family is 24 synthesis models built from the Plaits source code (MIT): virtual analog, waveshaping, FM, ' +
      'granular formant, additive, wavetable, chords, speech, swarm, noise, particle, physical models, analog drums, and the ' +
      'extended bank (filtered VA, phase distortion, 6-op FM, wave terrain, string machine, chiptune).\n\n' +
      'Each model reads the same three knobs — HARMONICS, TIMBRE and MORPH — with a meaning of its own (hover a model button). ' +
      'DECAY and COLOUR shape the low-pass gate: GATE mode holds it open for the note length, PING strikes it like the module. ' +
      'Parts play up to 8 voices, so step chords sound as chords; MONO makes slid steps glide legato. ' +
      'Every macro knob is MIDI-learnable and automatable. If this build cannot run the engine, the part plays a plain ' +
      'oscillator instead and the Engine HUD says so.',
    keywords: [
      'macro', 'plaits', 'fm', 'wavetable', 'granular', 'modal', 'string', 'speech', 'chords', 'polyphony', 'harmonics', 'timbre', 'morph',
    ],
    category: 'engine',
    steps: [
      'On SYNTH A or SYNTH B, choose the MAC oscillator family.',
      'Pick one of the 24 models in the Model grid (or load a patch).',
      'Turn HARMONICS, TIMBRE and MORPH; DECAY / COLOUR shape the gate.',
      'Choose GATE or PING and the number of voices in the Macro panel.',
    ],
    docLink: 'docs/audio-engine/macro-voices.md',
  },
  {
    id: 'automation-filter',
    title: 'Automate a filter (or any knob)',
    summary: 'Right-click a hardware knob → enable lane, press Play, move the knob while REC AUTO is on.',
    body:
      'Hardware knobs on each rack module support per-parameter automation lanes stored in the song.\n\n' +
      'Enable a lane from the knob context menu, turn on REC AUTO in the bottom bar while playing, then move the knob to record movement. Use AUTO VIEW to see ghost curves on knobs.',
    keywords: [
      'automate', 'automation', 'filter', 'cutoff', 'lane', 'record', 'knob', 'pcf',
    ],
    category: 'automation',
    steps: [
      'Open the rack module (e.g. SYNTH A) and find the target knob.',
      'Right-click the knob → Toggle lane (or use the panel AUTO button).',
      'Press Play, then enable REC AUTO in the bottom bar.',
      'Move the knob while the sequencer runs — points are captured per step.',
      'Toggle AUTO VIEW to preview curves; Alt+drag nudges points at the playhead.',
    ],
    docLink: 'docs/automation.md',
  },
  {
    id: 'parameter-locks',
    title: 'Parameter locks — hold a step, turn a knob',
    summary: 'Hold a step for half a second, then turn any knob: that step remembers the value.',
    body:
      'A lock sets a knob for one step only; the patch comes back on the next step. Locks are saved with the pattern and win over automation lanes. Steps with locks have an amber mark.\n\n' +
      'With REC + PLAY on, a knob you turn writes a lock on every step it crosses.',
    keywords: ['parameter lock', 'p-lock', 'motion sequence', 'motion', 'step', 'knob', 'hold', 'per step'],
    category: 'automation',
    steps: [
      'Hold a step for half a second (or hold Enter / Space on it). On touch, keep the finger down.',
      'Turn a knob. Click more steps to set them together.',
      'Use the lock bar to clear a lock or make it glide (SMOOTH).',
      'Press Escape or DONE to finish.',
    ],
    docLink: 'docs/automation.md',
  },
  {
    id: 'modulators',
    title: 'Modulators — knobs that move on their own',
    summary: 'MOD in the transport: LFOs, envelope followers and random values that turn knobs for you.',
    body:
      'A song has up to eight sources, each moving up to four knobs. A source moves a knob from wherever it stands: your setting, its automation lane or a parameter lock. It never changes any of them.\n\n' +
      'A modulated knob has a pink ring over the range it covers, and a dot where it is right now. A follower set to KICK with a negative amount on a bass fader is sidechain ducking.',
    keywords: ['modulation', 'modulator', 'lfo', 'mod matrix', 'envelope follower', 'sidechain', 'ducking', 'random', 'sample and hold', 'wobble'],
    category: 'automation',
    steps: [
      'Press MOD in the transport and add an LFO, FOLLOWER or RANDOM source.',
      'Press ASSIGN on it. The panel folds away.',
      'Turn a knob or a mixer fader: how far you turn it is how far the source moves it. The knob itself stays put.',
      'Press DONE or Escape.',
    ],
    docLink: 'docs/automation.md',
  },
  {
    id: 'automation-rec-auto',
    title: 'REC AUTO — live automation recording',
    summary: 'Bottom bar REC AUTO arms capture while the transport is playing.',
    body:
      'REC AUTO records knob movements into enabled automation lanes during playback. Lanes must be armed first (per knob or via the module header AUTO control).\n\n' +
      'Recording is disabled when stopped — start playback first.',
    keywords: ['rec auto', 'record', 'automation', 'live', 'lane'],
    category: 'automation',
    steps: [
      'Enable automation lanes on the parameters you want to move.',
      'Press Play.',
      'Click REC AUTO in the bottom bar (it pulses while active).',
      'Twist hardware knobs — values are written per sequencer step.',
      'Click REC AUTO again to stop capturing.',
    ],
  },
  {
    id: 'rbs-import',
    title: 'Import ReBirth .rbs files',
    summary: 'Bottom bar → Import .rbs opens the RBS import wizard for RB-338 patterns.',
    body:
      'Hyphon can import ReBirth Song (.rbs) files, mapping TB-303 patterns, drum tracks, and automation into Hyphon lanes.\n\n' +
      'Use the import modal to preview patterns, choose PCF→automation conversion, and review the import report before applying.',
    keywords: ['rbs', 'rebirth', 'rb-338', 'import', '338', 'rebirth'],
    category: 'import',
    steps: [
      'Click Import .rbs in the bottom bar.',
      'Choose a .rbs file from disk.',
      'Review pattern mapping and automation options.',
      'Confirm import — patterns load into the current song slots.',
    ],
    docLink: 'docs/automation.md',
  },
  {
    id: 'smf-import',
    title: 'Import / export Standard MIDI (.mid) files',
    summary: 'Bottom bar → Import .mid opens the Standard MIDI File import dialog.',
    body:
      'Hyphon can import format 0/1 Standard MIDI Files (.mid), quantizing notes onto the 32-step grid and routing channels ' +
      'to tracks (ch.1→Synth A, ch.2→Synth B, ch.3→Bass2, ch.10→drums via GM note numbers). Export writes a .mid back out, ' +
      'one track per Hyphon track, either the current pattern or the full song arrangement. Tempo and time signature changes ' +
      'go both ways: they become points and markers in the Arrangement view.\n\n' +
      'This is the generic DAW-interchange path — use .rbs import/export for ReBirth-native round-tripping instead.',
    keywords: ['midi', 'smf', 'mid', 'standard midi file', 'import', 'export', 'daw'],
    category: 'import',
    steps: [
      'Click Import .mid in the bottom bar, or drag a .mid file onto the dialog.',
      'Review the import report — unmapped notes, tempo/time-signature warnings, drum GM misses.',
      'Confirm import — patterns load into the current song slots (or a full song arrangement for multi-pattern files).',
    ],
  },
  {
    id: 'ai-song-import',
    title: 'Import AI-generated songs',
    summary: 'Bottom bar → Import AI Song accepts JSON from Claude, Gemini, and other AI composers.',
    body:
      'The AI Song modal validates and converts structured JSON into Hyphon patterns, parameters, and metadata.\n\n' +
      'Paste or upload JSON, review track statistics, then import into the current project.',
    keywords: ['ai', 'import', 'song', 'claude', 'gemini', 'json'],
    category: 'import',
    steps: [
      'Click Import AI Song in the bottom bar.',
      'Paste JSON or pick a file.',
      'Review validation and track breakdown.',
      'Import — patterns merge into the active project.',
    ],
  },
  {
    id: 'sampler-tts',
    title: 'Sampler text-to-speech (TTS)',
    summary: 'Select a bank, type a phrase, press GEN. Each of 8 banks stores its own phrase.',
    body:
      'Supertonic ONNX TTS runs in-browser when models are installed (see docs/tts). Each sample bank has an independent TTS phrase saved with your project.\n\n' +
      'The green LED beside GEN means the engine is ready. Use EDIT to open the Voice Designer for timbre shaping.',
    keywords: ['tts', 'text', 'speech', 'sampler', 'supertonic', 'voice', 'gen', 'phrase'],
    category: 'sampler',
    steps: [
      'Select the Sampler track and pick a bank (1–8).',
      'Type text in the phrase field.',
      'Wait for the green ready LED (models load on first use).',
      'Press GEN — audio is rendered into the active bank.',
      'Trigger from the sequencer or live keyboard.',
    ],
    docLink: 'docs/tts/TTS_DEPLOYMENT.md',
  },
  {
    id: 'voice-designer',
    title: 'Voice Designer',
    summary: 'Sampler → EDIT opens the real-time voice parameter editor with GPU DSP.',
    body:
      'The Voice Designer provides sharpen, echo, tremolo, jitter, and geometric transforms on TTS output.\n\n' +
      'Changes apply to the active bank and are saved with your project.',
    keywords: ['voice', 'designer', 'edit', 'dsp', 'gpu', 'timbre'],
    category: 'voice',
    steps: [
      'Open the Sampler rack module.',
      'Click EDIT next to the TTS controls.',
      'Adjust parameters — preview updates in real time.',
      'Close the editor — settings persist per bank.',
    ],
    docLink: 'docs/tts/TTS_VISUAL_GUIDE.md',
  },
  {
    id: 'song-mode',
    title: 'Song mode — arrange patterns',
    summary: 'Transport SONG button opens the arrangement grid across measures and tracks.',
    body:
      'Song mode lets you place pattern slot numbers (1–8) into a measure × track grid for full arrangements.\n\n' +
      'Toggle Song Mode Active to follow the song structure during playback instead of looping a single pattern.',
    keywords: ['song', 'mode', 'arrange', 'pattern', 'measure', 'structure'],
    category: 'song',
    steps: [
      'Click SONG in the transport toolbar.',
      'Click cells to assign pattern slot numbers per track.',
      'Use arrow keys to navigate; Enter toggles values.',
      'Enable Song Mode Active to play the arrangement.',
      'Export to XM from the song panel when finished.',
    ],
  },
  {
    id: 'session-launcher',
    title: 'Session / clip launcher',
    summary: 'CLIP opens a scene grid. Launch clips per track or whole scenes, quantized to the audio clock.',
    body:
      'Session is a live clip launcher. It uses the same transport as the sequencer — launches wait for the selected quantization (step, beat, bar, 2/4 bars) on the audio timeline.\n\n' +
      'CAPTURE records your launches as clips on the arrangement timeline (ARR). Right-click a cell to MIDI-learn. Gamepad D-pad navigates; Attack launches a clip, Jump launches a scene.\n\n' +
      'See docs/session-launcher.md for conflict rules and control ids.',
    keywords: ['session', 'clip', 'launcher', 'scene', 'live', 'quantize', 'capture'],
    category: 'song',
    steps: [
      'Click CLIP in the transport toolbar.',
      'Load a starter pack or use clips mapped to pattern slots.',
      'Press Play, then launch a scene or individual clips.',
      'Optional: CAPTURE, then replay from Song Mode.',
    ],
    docLink: 'docs/session-launcher.md',
  },
  {
    id: 'midi-learn',
    title: 'MIDI learn & mapping',
    summary: 'Toolbar MIDI toggles learn mode; touch a knob then move a controller to bind.',
    body:
      'MIDI Learn maps CCs and notes to hardware knobs and master sliders. Open MAP in the toolbar for an overview and to clear bindings.',
    keywords: ['midi', 'learn', 'map', 'controller', 'cc'],
    category: 'general',
    steps: [
      'Enable MIDI in the transport toolbar.',
      'Touch or long-press a knob to select it as the learn target.',
      'Move a MIDI control — binding is stored automatically.',
      'Open MAP to review or clear mappings.',
    ],
  },
  {
    id: 'midi-out',
    title: 'MIDI out — play external synths and drum machines',
    summary: 'MAP → MIDI OUT sends any track to a MIDI port: internal, MIDI, or both.',
    body:
      'Each of the eight tracks can play internally, on MIDI, or both, on its own port and channel. Drum tracks send one note per sound (General MIDI: kick 36, snare 38, closed hat 42, open hat 46). Note FX, mute and solo, probability, ratchets, swing, session clips and the arrangement all apply.\n\n' +
      'Slide (303 language): the slid step\'s note-on goes out before the previous note-off, so the two overlap; a slide to the same pitch is a tie. Accent: a synth note with a velocity above the accent threshold (default 100, as the built-in 303) is sent at velocity 127.\n\n' +
      'CC out sends a knob or automation lane as a controller. The port delay, in ms, lines external gear up with the internal sound and also moves MIDI clock sent to that port. Routing is saved on this computer by port name, not in the song.\n\n' +
      'PANIC (here or on the transport) sends note-offs and All Notes Off on every output. Microtuning, TUNE knobs and sampler effects are not sent.',
    keywords: ['midi', 'out', 'output', 'external', 'hardware', 'tb-303', 'drum machine', 'slide', 'accent', 'cc', 'panic', 'latency'],
    category: 'general',
    steps: [
      'Connect the instrument, then open MAP in the toolbar.',
      'Under MIDI OUT, set a track to MIDI or Both and choose its port and channel.',
      'Press Play; the light next to the track flashes with each note.',
      'If the instrument sounds early, raise the delay of its port.',
    ],
  },
  {
    id: 'stage',
    title: 'STAGE and video export',
    summary: 'Full-screen visuals played by the song itself, and the same as an MP4 clip.',
    body: 'STAGE draws the notes, slides, accents, filter lanes and lyrics as they sound; Esc leaves. Flashes are held to three per second, and CALM has none. Export Video renders the same scenes frame by frame with the offline master as sound.',
    keywords: ['stage', 'video', 'visuals', 'export', 'mp4', 'clip'],
    category: 'general',
  },
  {
    id: 'media-keys-awake',
    title: 'Media keys, lock screen and keeping the screen on',
    summary: 'Play and pause from your keyboard, headphones or lock screen; the screen stays on while the song plays.',
    body:
      'The play / pause / stop keys of a keyboard, headphones, Bluetooth controller or the system media panel press the transport button. Previous / next switch every track to the neighbouring pattern slot that holds something (not in song mode, where the arrangement picks the patterns). The panel shows the song\'s name once something has named it. The controls appear after the first PLAY.\n\n' +
      'The screen is kept on while the transport plays, STAGE is open, a take is being recorded, or a render or video export is running. AWAKE in the bottom toolbar turns this off; the button is missing where the browser cannot do it.',
    keywords: ['media', 'keys', 'lock screen', 'headphones', 'bluetooth', 'play', 'pause', 'wake', 'awake', 'screen', 'sleep', 'dim'],
    category: 'general',
  },
  {
    id: 'shortcuts-overview',
    title: 'Keyboard shortcuts',
    summary: 'Press ? or click Help in the bottom bar. Space = play, Ctrl+C/V = copy/paste steps.',
    body: 'Open the Shortcuts tab in Help for the full list grouped by area.',
    keywords: ['keyboard', 'shortcut', 'help', 'hotkey', '?'],
    category: 'general',
  },
];

export function getHelpTopic(id: string): HelpTopic | undefined {
  return HELP_TOPICS.find((t) => t.id === id);
}

export function searchHelpTopics(query: string): HelpTopic[] {
  const q = query.trim().toLowerCase();
  if (!q) return HELP_TOPICS;
  return HELP_TOPICS.filter((topic) => {
    const haystack = [
      topic.title,
      topic.summary,
      topic.body,
      ...topic.keywords,
      HELP_CATEGORY_LABELS[topic.category],
    ]
      .join(' ')
      .toLowerCase();
    return q.split(/\s+/).every((word) => haystack.includes(word));
  });
}

/** Checklist items shown in the dismissible What's New banner. */
export const WHATS_NEW_ITEMS = [
  { id: 'highfid-303-offline', label: 'High-fidelity 303 (offline CPU / GPU)' },
  { id: 'engine-303-switch', label: '303 Voice selector (Open303 / JC303 / high-fid)' },
  { id: 'prophecy-formants', label: 'Prophecy formant oscillators' },
  { id: 'automation-filter', label: 'Knob automation lanes + REC AUTO' },
  { id: 'rbs-import', label: 'ReBirth .rbs import' },
  { id: 'sampler-tts', label: 'Per-bank sampler TTS' },
  { id: 'voice-designer', label: 'Voice Designer DSP editor' },
  { id: 'song-mode', label: 'Song mode arrangement' },
] as const;

/** Bump when adding major features to re-show the What's New banner. */
export const HELP_WHATS_NEW_VERSION = '2026.07-highfid';
