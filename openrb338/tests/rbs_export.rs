//! The `.rbs` Hyphon exports, read back by OpenRB-338's own parser (#1815).
//! `src/__tests__/RbsExportFixture.test.ts` writes the fixtures from a song
//! that uses everything the export writes; the values here are stated from
//! that song and the knob laws, not read from Hyphon's encoder.

use rbs_reader::json::song_to_json;
use rbs_reader::{MixChannel, Song};

fn load(name: &str) -> Song {
    let path = format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    let song = Song::parse(&std::fs::read(path).expect("fixture")).expect("parses");
    // Refuses any event or value the original engine would drop at load.
    song_to_json(&song).expect("plays as written");
    song
}

/// The values controller `ctrl` of a track takes, as (position in 32nds, value).
fn moves(song: &Song, track: usize, ctrl: u8) -> Vec<(u32, u8)> {
    song.tracks[track]
        .events
        .iter()
        .filter(|e| e.ctrl == ctrl)
        .map(|e| (e.pos, e.value))
        .collect()
}

fn channel(level: u8, pan: u8, delay_send: u8, dist: u8) -> MixChannel {
    MixChannel {
        enabled: 1,
        level,
        pan,
        delay_send,
        dist,
    }
}

const MIXER: usize = 0;
const TB303_1: usize = 1;
const TR808: usize = 3;
const TR909: usize = 4;

/// Both files: the 303s, their mixer channels and lanes.
fn check_303s(song: &Song) {
    // SYNTH A: -6 dB, panned half left, half send, distortion on.
    assert_eq!(song.mixer.channels[0], channel(84, 32, 111, 1));
    // SYNTH B: hard right.
    assert_eq!(song.mixer.channels[1], channel(100, 127, 0, 0));
    // In song mode the tick-0 events are what plays.
    assert_eq!(moves(song, MIXER, 6), [(0, 84)]);
    assert_eq!(moves(song, MIXER, 7), [(0, 32)]);
    assert_eq!(moves(song, MIXER, 8), [(0, 111)]);
    assert_eq!(moves(song, MIXER, 9), [(0, 1)]);
    // The cutoff lane, at steps 1 and 9 of both bars.
    assert_eq!(
        moves(song, TB303_1, 3),
        [(0, 0), (16, 127), (32, 0), (48, 127)]
    );
    // SYNTH B's pan lane.
    assert_eq!(
        moves(song, MIXER, 13),
        [(0, 0), (16, 127), (32, 0), (48, 127)]
    );
}

#[test]
fn tr808_rack() {
    let song = load("full_rack_808.rbs");
    check_303s(&song);
    assert_eq!(song.mixer.channels[2], channel(100, 96, 94, 0));
    assert_eq!(song.mixer.channels[3], channel(100, 64, 0, 0));
    // Bass drum at -12 dB: half the knob. The snare's lane opens at 100.
    assert_eq!(song.tr808.params[3], 50);
    assert_eq!(song.tr808.params[6], 100);
    assert_eq!(
        moves(&song, TR808, 6),
        [(0, 100), (16, 0), (32, 100), (48, 0)]
    );
    assert_eq!(song.tr808.patterns[0].steps[0][1], 1);
    assert_eq!(song.tr909.patterns[0].steps[0][1], 0);
}

#[test]
fn tr909_rack() {
    let song = load("full_rack_909.rbs");
    check_303s(&song);
    assert_eq!(song.mixer.channels[2], channel(100, 64, 0, 0));
    assert_eq!(song.mixer.channels[3], channel(100, 96, 94, 0));
    assert_eq!(song.tr909.params[3], 50);
    assert_eq!(
        moves(&song, TR909, 7),
        [(0, 100), (16, 0), (32, 100), (48, 0)]
    );
    assert_eq!(song.tr909.patterns[0].steps[0][1], 1);
    assert_eq!(song.tr808.patterns[0].steps[0][1], 0);
}
