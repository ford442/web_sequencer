# SET mode

Several saved songs in one mix (#1818). Built so far: phase 1, the set file and
its panel. Rendering, preview, STAGE video and the cue sheet are later phases.

Code: `src/set/`. The panel opens with **SET** in the bottom bar and is a lazy
chunk (`setChunkMaxBytes` in `dist-budget.json`).

## Songs

A set points at projects in the `ProjectStore`. The app itself only writes the
autosave and room projects there, so the panel makes its own: **ADD OPEN SONG**
saves a copy of the open song, samples included, as project `song-<uuid>` with a
name (`saveProject(id, song, { name })`).

- It is a copy. Later edits to the open song do not change the set, and nothing
  in SET mode writes to the open project.
- The autosave is not offered: it becomes another song as soon as one is opened.
- Room projects are offered, but not deleted from here. They change with the room.
- A project that was deleted, or cannot be read, shows as *missing* under the
  name it was added with. The layout skips it.

## The file

`hyphon-sets/main/set.json`, over the same backends as the projects (OPFS,
IndexedDB, memory). There is one set for now.

```jsonc
{
  "version": 1,
  "songs": [{ "projectId": "song-…", "name": "Warm up", "fromBar": 0, "toBar": 64 }],
  "transitions": [] // one per join: { "bars": 16, "style": "cut" | "fade" | "bassSwap" }
}
```

- Bars count from 0 and `toBar` is exclusive. The panel shows them from 1, both
  inclusive.
- `transitions[i]` joins `songs[i]` and `songs[i + 1]`. It belongs to the join:
  moving a song leaves the transitions in place, and removing one takes the
  transition into it along.
- `normalizeSet` reads the file: broken songs are dropped, other bad values
  repaired.

## Layout

`layoutSet` (`setModel.ts`) gives the start and end of every song and transition
in seconds. The panel's total comes from it, and later phases should use it for
their joins and cue times.

- A song is as long as its offline render: up to the end of the last clip, in its
  own meter, rounded up to a whole bar. Without clips it is one pass of the
  pattern.
- Outside transitions a song runs at its own tempo, and at its own tempo map when it
  has one (#1828): `SongInfo.seconds(from, to)` comes from it.
- In a transition both songs play the same number of bars while the bar length
  goes from one song's to the other's at an even rate of change per bar
  (`rampSeconds`, the closed-form integral). It counts bars, not beats, so songs
  in different meters keep their bar lines together.
- A transition is shortened when a song around it is too short. A song never fades
  out before it has finished fading in.

The two ends of that ramp are the bar lengths the songs have there: the outgoing
song's where the transition begins, the incoming one's where it ends. A tempo change
inside a transition gives way to the ramp.

`rampSeconds` is the only tempo curve that is the set's own. It is even per bar
because the two songs may be in different meters; the ramps of a song's tempo map are
even per beat, which is the same thing within one meter. The render of a transition
must use `rampSeconds`, so that the times shown and the audio agree.

## Tests

`src/set/__tests__/`: the model and its layout, song lengths, storage, and the
panel over the real stores on the memory backend.
