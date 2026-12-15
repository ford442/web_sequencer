/**
 * tb303_live_event_dump.cpp
 *
 * Writes the reference for the "rendered 303 = live 303" test (#1773): a step
 * pattern played through the live open303 voice exactly as the worklet plays
 * it — the event path (open303_push_event + open303_render), i.e.
 * NativeVoice<MonoNoteEngine<Open303Engine>> — with the events the app sends
 * for that pattern:
 *
 *   - the part's knobs before the first note (Open303Manager.apply*Params);
 *   - a lane value as a param record on its step's frame (AutomationScheduler);
 *   - a note-on on its step's frame (playSynth), and its note-off `length`
 *     steps later unless the note is slid into (playSynth gives a slid-into
 *     note no note-off);
 *   - nothing on a rest step (rest records reach the openrb voice only).
 *
 * The step grid is the stem export's (exact: frame = round(i * step * rate)).
 * src/audio/offline/__tests__/open303LiveEventParity.test.ts renders the same
 * pattern through the stem export's 303 route (renderOffline303Pattern) and
 * compares per-step level, brightness and pitch, plus the silent runs.
 *
 * Compared to tb303_ts_parity_dump.cpp, which drives the engine through the
 * immediate C API (where a note-on over a held note glides), this goes
 * through the wrapper the worklet uses — the one that retriggers.
 *
 * Usage:
 *   g++ -std=c++17 -O2 -I emscripten/tests/emscripten_stub \
 *       emscripten/tests/tb303_live_event_dump.cpp -o /tmp/tb303_live_event_dump
 *   /tmp/tb303_live_event_dump src/audio/offline/__tests__/fixtures/open303LiveEventParity.json
 *
 * run_offline_voices_test.sh regenerates it and requires it to match the
 * committed fixture (check_open303_parity_fixture.mjs).
 */

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "../open303_wrapper.cpp"

namespace {

constexpr int BLOCK = 128;               // render quantum, as the worklet
constexpr double STEP_SECONDS = 0.125;   // 16ths at 120 BPM
constexpr int PITCH_OFFSET = 512;        // frames into a step before the pitch window
constexpr int PITCH_WINDOW = 2048;
// Fundamentals 50–200 Hz (the pattern's notes are 65–156 Hz). A wider range
// lets the resonant filter's ringing win over the note.
constexpr double MIN_PITCH_HZ = 50.0;
constexpr double MAX_PITCH_HZ = 200.0;
constexpr double PITCH_LOWPASS_HZ = 300.0;  // 4 one-poles before the autocorrelation

struct Step {
    int note = 0;       // MIDI
    int velocity = 0;   // MIDI velocity; accent above 100
    bool rest = false;
    bool slide = false; // slid into: no note-off of its own
    double length = 1;  // steps to the note-off
};

struct ParamChange { int step; int id; float value; const char* field; };

struct Case {
    const char* model;
    float sampleRate;
    float waveform;
    std::vector<ParamChange> lanes;
};

// Param ids (OPEN303_PARAM_IDS) and the Offline303Params field each sets.
struct Knob { int id; float value; const char* field; };
const Knob kKnobs[] = {
    { 2, 0.35f, "cutoff" },
    { 3, 0.70f, "resonance" },
    { 4, 0.55f, "envMod" },
    { 5, 0.50f, "decay" },
    { 6, 0.70f, "accent" },
    { 7, 0.80f, "volume" },
};

/** A bassline the way songs write it: rests, two slides, a long note, accents, a tail. */
std::vector<Step> pattern()
{
    auto n = [](int note, int vel) { Step s; s.note = note; s.velocity = vel; return s; };
    auto rest = []() { Step s; s.rest = true; return s; };
    auto slide = [&](int note, int vel) { Step s = n(note, vel); s.slide = true; return s; };
    std::vector<Step> p = {
        n(36, 90),  n(36, 120), rest(),      n(48, 90),        // octave, rest between
        slide(51, 90), rest(), n(43, 120),  slide(39, 90),     // slide up, rest, accent, slide down
        n(36, 90),  rest(),     rest(),      n(41, 114),       // two rests: a long tail
        n(36, 90),  n(36, 127), n(39, 90),   n(43, 90),
        n(36, 90),  rest(),     n(46, 120),  rest(),
        rest(),     rest(),     rest(),      rest(),           // the tail to the floor
    };
    p[11].length = 2;  // held into the next step's note-on (MonoNoteEngine releases it)
    return p;
}

const Case kCases[] = {
    { "stock-open303", 44100.0f, 0.0f, { { 8, 5, 0.0f, "decay" }, { 12, 5, 0.5f, "decay" } } },
    { "1ink303-v1",    44100.0f, 0.0f, { { 4, 2, 0.6f, "cutoff" }, { 16, 3, 0.9f, "resonance" } } },
    { "raveolution",   48000.0f, 1.0f, { { 12, 4, 0.9f, "envMod" } } },
};

double toDb(double rms) { return 20.0 * std::log10(rms); }

void writeDbArray(std::FILE* f, const std::vector<double>& rms)
{
    std::fputc('[', f);
    for (size_t i = 0; i < rms.size(); ++i) {
        if (i) std::fputc(',', f);
        if (rms[i] > 0.0) std::fprintf(f, "%.3f", toDb(rms[i]));
        else std::fputs("null", f);
    }
    std::fputc(']', f);
}

/**
 * The signal through four one-pole low-passes at PITCH_LOWPASS_HZ (double
 * precision, state from frame 0), so the fundamental dominates the resonant
 * filter's ringing in the autocorrelation. Mirrored in the TS test.
 */
std::vector<float> pitchLowpass(const std::vector<float>& x, double sampleRate)
{
    const double a = 1.0 - std::exp(-2.0 * M_PI * PITCH_LOWPASS_HZ / sampleRate);
    double y[4] = { 0, 0, 0, 0 };
    std::vector<float> out(x.size());
    for (size_t i = 0; i < x.size(); ++i) {
        double v = x[i];
        for (double& s : y) { s += a * (v - s); v = s; }
        out[i] = static_cast<float>(v);
    }
    return out;
}

/**
 * Pitch of [start, start + PITCH_WINDOW) of the low-passed signal: the normalised autocorrelation's
 * first local maximum within 95% of its peak over lags
 * [round(rate / MAX_PITCH_HZ), round(rate / MIN_PITCH_HZ)], as rate / lag.
 * 0 when the window is silent. Mirrored in the TS test.
 */
double pitchAt(const std::vector<float>& x, int start, double sampleRate)
{
    const int MIN_LAG = static_cast<int>(std::lround(sampleRate / MAX_PITCH_HZ));
    const int MAX_LAG = static_cast<int>(std::lround(sampleRate / MIN_PITCH_HZ));
    if (start + PITCH_WINDOW + MAX_LAG > static_cast<int>(x.size())) return 0.0;
    double e0 = 0.0;
    for (int i = 0; i < PITCH_WINDOW; ++i) e0 += static_cast<double>(x[start + i]) * x[start + i];
    if (e0 < 1e-12) return 0.0;
    std::vector<double> r(MAX_LAG + 1, 0.0);
    double best = -1.0;
    for (int lag = MIN_LAG; lag <= MAX_LAG; ++lag) {
        double c = 0.0, el = 0.0;
        for (int i = 0; i < PITCH_WINDOW; ++i) {
            const double a = x[start + i], b = x[start + i + lag];
            c += a * b;
            el += b * b;
        }
        r[lag] = el > 0.0 ? c / std::sqrt(e0 * el) : 0.0;
        if (r[lag] > best) best = r[lag];
    }
    for (int lag = MIN_LAG + 1; lag < MAX_LAG; ++lag) {
        if (r[lag] >= 0.95 * best && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) return sampleRate / lag;
    }
    return 0.0;
}

void renderCase(const Case& c, std::FILE* f, bool last)
{
    const std::vector<Step> steps = pattern();
    const int nSteps = static_cast<int>(steps.size());
    auto frameOf = [&](double step) { return static_cast<int64_t>(std::llround(step * STEP_SECONDS * c.sampleRate)); };
    const int total = static_cast<int>(frameOf(nSteps));

    const uintptr_t h = open303_create();
    open303_init(h, c.sampleRate, BLOCK);
    if (open303_set_model_by_id(h, c.model) != 1) {
        std::fprintf(stderr, "unknown open303-family model %s\n", c.model);
        std::exit(1);
    }

    auto push = [&](int64_t frame, int type, int target, float value) {
        if (open303_push_event(h, static_cast<double>(frame), type, target, value, 0, 0, 0, 0) != 1) {
            std::fprintf(stderr, "event ring refused an event at frame %lld\n", static_cast<long long>(frame));
            std::exit(1);
        }
    };

    // The part's knobs, as apply*Params sends them before the first note.
    push(0, hyphon::kParam, 0, c.waveform);
    for (const Knob& k : kKnobs) push(0, hyphon::kParam, k.id, k.value);

    // Events by step, as the app sends them. Pushed in frame order of their
    // step so the ring never holds more than a few steps' worth.
    std::vector<float> out;
    out.reserve(total);
    int64_t rendered = 0;
    auto renderTo = [&](int64_t target) {
        while (rendered < target) {
            const int n = static_cast<int>(std::min<int64_t>(BLOCK, target - rendered));
            const float* buf = reinterpret_cast<const float*>(open303_render(h, static_cast<double>(rendered), n));
            if (!buf) { std::fprintf(stderr, "render refused a block\n"); std::exit(1); }
            out.insert(out.end(), buf, buf + n);
            rendered += n;
        }
    };

    bool playedAny = false;
    for (int i = 0; i < nSteps; ++i) {
        const int64_t at = frameOf(i);
        for (const ParamChange& p : c.lanes) {
            if (p.step == i) push(at, hyphon::kParam, p.id, p.value);
        }
        const Step& s = steps[i];
        if (!s.rest) {
            const bool slidInto = s.slide && playedAny;
            push(at, hyphon::kNoteOn, s.note, static_cast<float>(s.velocity));
            if (!slidInto) push(frameOf(i + s.length), hyphon::kNoteOff, s.note, 0.0f);
            playedAny = true;
        }
        renderTo(frameOf(i + 1));
    }
    open303_destroy(h);

    const std::vector<float> low = pitchLowpass(out, c.sampleRate);
    std::vector<double> stepRms, stepDiffRms, stepPitch;
    for (int i = 0; i < nSteps; ++i) {
        const int a = static_cast<int>(frameOf(i));
        const int z = static_cast<int>(frameOf(i + 1));
        double s = 0.0, d = 0.0;
        for (int k = a; k < z; ++k) {
            s += static_cast<double>(out[k]) * out[k];
            const double dk = static_cast<double>(out[k]) - (k > 0 ? out[k - 1] : 0.0f);
            d += dk * dk;
        }
        stepRms.push_back(std::sqrt(s / (z - a)));
        stepDiffRms.push_back(std::sqrt(d / (z - a)));
        stepPitch.push_back(pitchAt(low, a + PITCH_OFFSET, c.sampleRate));
    }
    std::vector<std::pair<int, int>> spans;
    for (int i = 0; i < total; ++i) {
        if (out[i] == 0.0f) continue;
        if (!spans.empty() && spans.back().second == i) spans.back().second = i + 1;
        else spans.emplace_back(i, i + 1);
    }

    std::fprintf(f, "    {\n      \"model\": \"%s\",\n      \"sampleRate\": %d,\n      \"stepSeconds\": %g,\n      \"totalFrames\": %d,\n",
                 c.model, static_cast<int>(c.sampleRate), STEP_SECONDS, total);
    std::fprintf(f, "      \"knobs\": { \"waveform\": %g", static_cast<double>(c.waveform));
    for (const Knob& k : kKnobs) std::fprintf(f, ", \"%s\": %g", k.field, static_cast<double>(k.value));
    std::fputs(" },\n      \"lanes\": [", f);
    for (size_t i = 0; i < c.lanes.size(); ++i) {
        std::fprintf(f, "%s{ \"step\": %d, \"field\": \"%s\", \"value\": %g }", i ? ", " : "",
                     c.lanes[i].step, c.lanes[i].field, static_cast<double>(c.lanes[i].value));
    }
    std::fputs("],\n      \"steps\": [", f);
    for (int i = 0; i < nSteps; ++i) {
        const Step& s = steps[i];
        std::fputs(i ? ",\n        " : "\n        ", f);
        if (s.rest) std::fputs("{ \"rest\": true }", f);
        else std::fprintf(f, "{ \"note\": %d, \"velocity\": %d%s, \"length\": %g }", s.note, s.velocity,
                          s.slide ? ", \"slide\": true" : "", s.length);
    }
    std::fputs("\n      ],\n      \"stepRmsDb\": ", f);
    writeDbArray(f, stepRms);
    std::fputs(",\n      \"stepDiffRmsDb\": ", f);
    writeDbArray(f, stepDiffRms);
    std::fputs(",\n      \"stepPitchHz\": [", f);
    for (size_t i = 0; i < stepPitch.size(); ++i) std::fprintf(f, "%s%.3f", i ? "," : "", stepPitch[i]);
    std::fputs("],\n      \"nonzeroSpans\": [", f);
    for (size_t i = 0; i < spans.size(); ++i) std::fprintf(f, "%s[%d, %d]", i ? ", " : "", spans[i].first, spans[i].second);
    std::fprintf(f, "]\n    }%s\n", last ? "" : ",");
}

}  // namespace

int main(int argc, char** argv)
{
    if (argc < 2) {
        std::fprintf(stderr, "usage: %s <out.json>\n", argv[0]);
        return 2;
    }
    std::FILE* f = std::fopen(argv[1], "w");
    if (!f) {
        std::perror(argv[1]);
        return 2;
    }
    std::fputs("{\n", f);
    std::fputs("  \"generatedBy\": \"emscripten/tests/tb303_live_event_dump.cpp (open303_wrapper.cpp, event path: NativeVoice<MonoNoteEngine>)\",\n", f);
    std::fputs("  \"regenerate\": \"see the usage comment in emscripten/tests/tb303_live_event_dump.cpp\",\n", f);
    std::fprintf(f, "  \"pitch\": { \"offset\": %d, \"window\": %d, \"minHz\": %g, \"maxHz\": %g, \"lowpassHz\": %g },\n",
                 PITCH_OFFSET, PITCH_WINDOW, MIN_PITCH_HZ, MAX_PITCH_HZ, PITCH_LOWPASS_HZ);
    std::fputs("  \"cases\": [\n", f);
    const int n = static_cast<int>(sizeof(kCases) / sizeof(kCases[0]));
    for (int i = 0; i < n; ++i) renderCase(kCases[i], f, i == n - 1);
    std::fputs("  ]\n}\n", f);
    std::fclose(f);
    std::printf("tb303_live_event_dump: %d cases -> %s\n", n, argv[1]);
    return 0;
}
