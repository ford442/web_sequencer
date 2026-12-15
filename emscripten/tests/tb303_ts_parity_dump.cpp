/**
 * tb303_ts_parity_dump.cpp
 *
 * Writes the C++ side of the open303 TS-parity fixture: a fixed event script
 * played through the live open303 voice (emscripten/open303_wrapper.cpp,
 * immediate C API — what open303-processor.ts calls), and the measurements
 * of each render. src/audio/offline/__tests__/OfflineOpen303Engine.vca.test.ts
 * replays the same script (read from the fixture) through the TypeScript port
 * (src/audio/offline/OfflineOpen303Engine.ts) and compares.
 *
 * What is compared, and why not samples: the C++ voice runs in float32 and the
 * port in float64, so phase and slide coefficients drift apart and saw edges
 * land a sample apart within a few steps. The measurements are the ones that
 * drift does not move: RMS per 512-frame block (the VCA / envelope), RMS of
 * the first difference per block (brightness: the filter envelope), RMS per
 * step, and the exact runs of non-zero samples (silence before the first
 * note-on and after the envelope's 1e-6 floor is exact zero).
 *
 * Usage:
 *   g++ -std=c++17 -O2 -I emscripten/tests/emscripten_stub \
 *       emscripten/tests/tb303_ts_parity_dump.cpp -o /tmp/tb303_ts_parity_dump
 *   /tmp/tb303_ts_parity_dump src/audio/offline/__tests__/fixtures/open303CppParity.json
 *
 * run_offline_voices_test.sh regenerates it and requires it to match the
 * committed fixture (check_open303_parity_fixture.mjs), so a change to the
 * C++ voice cannot leave the TS port's reference stale.
 */

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "../open303_wrapper.cpp"

namespace {

constexpr int BLOCK       = 128;   // render quantum, as the worklet
constexpr int STAT_FRAMES = 512;   // measurement block
constexpr int PRE_ROLL    = 256;   // frames rendered before the first event
constexpr int STEPS       = 20;
constexpr double STEP_SECONDS = 0.125;  // 16ths at 120 BPM

struct Case { const char* model; int oversample; float sampleRate; };
const Case kCases[] = {
    { "stock-open303", 1, 44100.0f },
    { "stock-open303", 2, 44100.0f },
    { "1ink303-v1",    1, 44100.0f },  // saw drive (sawDrive > 0 path)
    { "raveolution",   4, 48000.0f },
};

struct Event { int frame; std::string kind; int a; float b; };

double toDb(double rms) { return 20.0 * std::log10(rms); }

void writeDbArray(std::FILE* f, const std::vector<double>& rms) {
    std::fputc('[', f);
    for (size_t i = 0; i < rms.size(); ++i) {
        if (i) std::fputc(',', f);
        if (rms[i] > 0.0) std::fprintf(f, "%.3f", toDb(rms[i]));
        else std::fputs("null", f);  // exact digital silence
    }
    std::fputc(']', f);
}

void renderCase(const Case& c, std::FILE* f, bool last) {
    const int stepFrames = static_cast<int>(std::lround(STEP_SECONDS * c.sampleRate));
    const int total = PRE_ROLL + STEPS * stepFrames;

    const uintptr_t h = open303_create();
    open303_init(h, c.sampleRate, BLOCK);
    if (open303_set_model_by_id(h, c.model) != 1) {
        std::fprintf(stderr, "unknown open303-family model %s\n", c.model);
        std::exit(1);
    }
    open303_set_oversample(h, c.oversample);

    std::vector<Event> events;
    auto param = [&](int frame, int id, float v) { open303_set_param(h, id, v); events.push_back({ frame, "param", id, v }); };
    int held = -1;
    auto on = [&](int frame, int note, float vel) { open303_note_on(h, note, vel); held = note; events.push_back({ frame, "on", note, vel }); };
    auto off = [&](int frame) {
        if (held < 0) return;
        open303_note_off(h, held);
        events.push_back({ frame, "off", held, 0.0f });
        held = -1;
    };

    // Every knob the TS engine reads, set explicitly (the two sides' defaults differ).
    param(0, 0,  0.0f);   // waveform: saw
    param(0, 2,  0.35f);  // cutoff
    param(0, 3,  0.70f);  // resonance
    param(0, 4,  0.55f);  // env mod
    param(0, 5,  0.50f);  // decay
    param(0, 6,  0.70f);  // accent
    param(0, 7,  0.80f);  // volume
    param(0, 10, 0.03f);  // accent decay
    param(0, 11, 0.33f);  // slide time
    param(0, 13, 0.25f);  // square drive

    std::vector<float> out;
    out.reserve(total);
    std::vector<float> block(BLOCK);
    auto render = [&](int frames) {
        while (frames > 0) {
            const int n = frames < BLOCK ? frames : BLOCK;
            open303_process(h, reinterpret_cast<uintptr_t>(block.data()), n);
            out.insert(out.end(), block.begin(), block.begin() + n);
            frames -= n;
        }
    };

    render(PRE_ROLL);  // no note yet: must be exact zero
    for (int s = 0; s < STEPS; ++s) {
        const int fr = PRE_ROLL + s * stepFrames;
        switch (s) {
            case 0:  on(fr, 36, 90.0f); break;
            case 1:  off(fr); on(fr, 36, 120.0f); break;           // accent
            case 2:  on(fr, 39, 90.0f); break;                     // slide (gate still open)
            case 3:  off(fr); break;                               // rest: no note-on
            case 4:  on(fr, 43, 120.0f); break;                    // accent after a rest
            case 5:  off(fr); param(fr, 5, 0.0f); on(fr, 36, 90.0f); break;  // decay 0, held to step 10
            case 10: off(fr); param(fr, 0, 1.0f); on(fr, 48, 120.0f); break; // square, accent
            case 11: on(fr, 46, 90.0f); break;                     // slide down
            case 12: off(fr); break;                               // then nothing: tail to the floor
            default: break;
        }
        render(stepFrames);
    }
    open303_destroy(h);

    std::vector<double> blockRms, blockDiffRms, stepRms;
    for (int a = 0; a < total; a += STAT_FRAMES) {
        const int z = std::min(total, a + STAT_FRAMES);
        double s = 0.0, d = 0.0;
        for (int i = a; i < z; ++i) {
            s += static_cast<double>(out[i]) * out[i];
            const double di = static_cast<double>(out[i]) - (i > 0 ? out[i - 1] : 0.0f);
            d += di * di;
        }
        blockRms.push_back(std::sqrt(s / (z - a)));
        blockDiffRms.push_back(std::sqrt(d / (z - a)));
    }
    for (int s = -1; s < STEPS; ++s) {  // -1: the pre-roll
        const int a = s < 0 ? 0 : PRE_ROLL + s * stepFrames;
        const int z = s < 0 ? PRE_ROLL : a + stepFrames;
        double acc = 0.0;
        for (int i = a; i < z; ++i) acc += static_cast<double>(out[i]) * out[i];
        stepRms.push_back(std::sqrt(acc / (z - a)));
    }
    std::vector<std::pair<int, int>> spans;  // [start, end) runs of non-zero samples
    for (int i = 0; i < total; ++i) {
        if (out[i] == 0.0f) continue;
        if (!spans.empty() && spans.back().second == i) spans.back().second = i + 1;
        else spans.emplace_back(i, i + 1);
    }

    std::fprintf(f, "    {\n      \"model\": \"%s\",\n      \"oversample\": %d,\n      \"sampleRate\": %d,\n",
                 c.model, c.oversample, static_cast<int>(c.sampleRate));
    std::fprintf(f, "      \"stepFrames\": %d,\n      \"preRollFrames\": %d,\n      \"totalFrames\": %d,\n",
                 stepFrames, PRE_ROLL, total);
    std::fputs("      \"events\": [", f);
    for (size_t i = 0; i < events.size(); ++i) {
        const Event& e = events[i];
        if (i) std::fputc(',', f);
        if (e.kind == "off") std::fprintf(f, "\n        [\"off\", %d, %d]", e.frame, e.a);
        else std::fprintf(f, "\n        [\"%s\", %d, %d, %g]", e.kind.c_str(), e.frame, e.a, static_cast<double>(e.b));
    }
    std::fputs("\n      ],\n      \"stepRmsDb\": ", f);
    writeDbArray(f, stepRms);
    std::fputs(",\n      \"blockRmsDb\": ", f);
    writeDbArray(f, blockRms);
    std::fputs(",\n      \"blockDiffRmsDb\": ", f);
    writeDbArray(f, blockDiffRms);
    std::fputs(",\n      \"nonzeroSpans\": [", f);
    for (size_t i = 0; i < spans.size(); ++i) std::fprintf(f, "%s[%d, %d]", i ? ", " : "", spans[i].first, spans[i].second);
    std::fprintf(f, "]\n    }%s\n", last ? "" : ",");
}

}  // namespace

int main(int argc, char** argv) {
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
    std::fputs("  \"generatedBy\": \"emscripten/tests/tb303_ts_parity_dump.cpp (open303_wrapper.cpp, immediate C API)\",\n", f);
    std::fputs("  \"regenerate\": \"see the usage comment in emscripten/tests/tb303_ts_parity_dump.cpp\",\n", f);
    std::fprintf(f, "  \"blockFrames\": %d,\n  \"statFrames\": %d,\n  \"cases\": [\n", BLOCK, STAT_FRAMES);
    const int n = static_cast<int>(sizeof(kCases) / sizeof(kCases[0]));
    for (int i = 0; i < n; ++i) renderCase(kCases[i], f, i == n - 1);
    std::fputs("  ]\n}\n", f);
    std::fclose(f);
    std::printf("tb303_ts_parity_dump: %d cases -> %s\n", n, argv[1]);
    return 0;
}
