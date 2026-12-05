# openrb-338: licence decision

Status: **decision: GPL-3.0-or-later; openrb-338 ships in the default build.** Owner signed off 2026-12-04; default inclusion 2026-12-04. Input for #1544.

*Engineering decision record, not legal advice. The repository owner makes the final call, and
anyone shipping a commercial build should get a lawyer's read first.*

## Facts

| Item | Position |
|------|----------|
| openrb-338 | **GPL-3.0-only**: no "or later", no exception. "Copyright (C) 2026 the OpenRB-338 authors." Pinned at `88a1770c` (see [openrb338/README.md](../../openrb338/README.md)). |
| What is in this repo | `openrb338/` is a standalone Rust crate with its own `LICENSE`. `tb303.rs`, `tables.rs`, `pcf_lp.rs` are upstream code with modification notices. `voice.rs`, `lowpass.rs`, `ffi.rs`, `resample.rs` are Hyphon's adapter written against that code, so they are a derived work and GPL-3.0-only too. |
| What is not | The built `openrb338.wasm` is gitignored. It is produced by `pnpm run build:wasm:openrb338` and bundled into the default dist by the Vite plugin in `scripts/openrb338-flavour.mjs`. |
| Hyphon itself | **GPL-3.0-or-later** (root `LICENSE` + `package.json` `"license"` field). Compatible with Rubber Band and openrb-338. |
| Existing copyleft | **Rubber Band** (GPL-2.0-or-later, `rubberband/COPYING`) is built by `build:native` into `public/rubberband.wasm` and loaded by the rubberband / sustain worklets. Its README also says distribution under non-GPL terms, including through the Apple App Store, needs a commercial licence. No commercial licence is held. |
| Permissive code | Open303 / jc303 (MIT), Plaits / stmlib (MIT, listed in [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)). All are GPL-3.0-compatible. |
| Web delivery | Hyphon runs client-side. Serving JS and WASM to a browser **is distribution** of that code. Running it as a hosted service does not avoid the GPL, because the code is copied to every visitor. (Only the AGPL has a network clause; this is not about that.) |
| Provenance | `tables.rs` and `tb303.rs` follow ReBirth.dll "instruction by instruction" (upstream's own wording). Upstream's GPL covers upstream's authorship. It says nothing about Propellerhead / Reason Studios' rights in the original. Upstream's drum samples are expressly proprietary (see the drums spike). |

## What is and is not allowed

**Allowed**

- Developing against openrb-338 and building `openrb338.wasm` for private use. The GPL only
  binds on conveying.
- Keeping `openrb338/` in this repository under its own GPL-3.0 `LICENSE` with its modification notices.
- Shipping `openrb338.wasm` in a build offered under GPL-3.0 terms (the project licence). The
  licence text, the complete corresponding source of the combined work, and notices travel with it.
  Rubber Band (GPL-2.0-or-later) and the MIT code can be conveyed under GPL-3.0 in the same bundle.

**Not allowed**

- Shipping `openrb338.wasm` (or a C++ / TypeScript translation of the code) in a build
  distributed under proprietary, "all rights reserved" or permissive-only terms.
- Relicensing openrb-derived code under anything but GPL-3.0-only. Translating it to another
  language does not remove the obligation.
- Linking it into `hyphon_native.wasm`. Every voice, drum and FX path shares that binary, so it
  would become one GPL-3.0-only work. (It stays a separate `.wasm` module.)
- Distributing it through stores whose terms conflict with GPL-3.0 (Apple App Store).
- Shipping Propellerhead's samples (`Standard.rbm`) on the strength of the GPL; the GPL does not
  license them.

**What must stay GPL-3.0-only:** `openrb338/` in full; the built `openrb338.wasm`; any code
derived from openrb, including ports; and, in a shipped build, the combined work. A module the
worklet instantiates and calls through a C ABI is treated as part of one program.

## Options (historical)

| Option | Licence effect | Verdict |
|--------|----------------|---------|
| **A. Separate optional module, not shipped** | Default build stays free of GPL-3.0-only code. The voices fall back to Stock Open303. | Superseded. |
| **B. Separate module, shipped only in a GPL flavour** | The flavour is GPL-3.0 with source. | Superseded by default inclusion. |
| **C. Bring-your-own module** | The user builds or downloads `openrb338.wasm` and loads it. | Not selected. |
| **D. Merge into `hyphon_native.wasm`** | Whole native binary becomes GPL-3.0-only. | **No.** |
| **E. Clean-room reimplementation** | Free of the GPL, but cannot be bit-exact by copying. | Fallback only. |
| **F. Ask upstream for a licence exception / dual licence** | Possible if every contributor agrees. | Worth asking in parallel. |

## Current strategy

1. **Keep the module isolated.** `openrb338/` stays its own crate and its own build
   (`build:wasm:openrb338`), outside `hyphon_native.wasm`.
2. **Ship it in the default build.** The project is GPL-3.0-or-later, so the module is bundled
   by default. An opt-out remains available via `HYPHON_OPENRB338=0` for local experiments.
3. **Notices:** the GPL-3.0 text (`licenses/openrb338-GPL-3.0.txt`) and the openrb-338 section
   in `THIRD_PARTY_NOTICES.md` are written into `dist/` by the Vite plugin when the module is
   included. `check-release-dist.mjs` enforces their presence.
4. **Provenance:** the ReBirth.dll-derived tables question remains open (ask upstream). It does
   not block shipping under the project GPL.
5. **Drums:** same position as the 303, plus no Propellerhead audio in any build or repo. Engine
   only, user-supplied kit.

## Decision checklist (owner)

- [x] Hyphon is released under GPL-3.0-or-later
- [x] A commercial Rubber Band licence is not held
- [ ] Upstream contacted about the exception and the table provenance
- [x] openrb-338 module is included in the default build (Vite plugin + release scripts)
