## openrb-338 — TB-303 voice and PCF low-pass (GPL-3.0-only)

This section is appended to `THIRD_PARTY_NOTICES.md` only in a build made with
`HYPHON_OPENRB338=1` (the openrb flavour). The default build does not contain
this module.

- **Used by:** the `openrb338-vintage` and `openrb338-2.0` 303 voices and the
  patch bay's openrb low-pass mode, as the separate module `openrb338.wasm`.
  It is not linked into `hyphon_native.wasm`.
- **Source:** <https://github.com/pingw33n/openrb-338>, revision
  `88a1770c645a8d29688f4941ed5672e81d1f8cf7`. Hyphon's modified copy (the
  extracted TB-303 core, its tables, the PCF low-pass, and Hyphon's adapter and
  C ABI) is in the `openrb338/` directory of the Hyphon source; each vendored
  file states its modifications.
- **Licence:** GNU General Public License, version 3 only. The full text ships
  with this build as `licenses/openrb338-GPL-3.0.txt`.
- **Copyright:** Copyright (C) 2026 the OpenRB-338 authors; Hyphon's adapter
  Copyright (C) 2026 Hyphon contributors.

**Corresponding source.** A build that contains `openrb338.wasm` is conveyed
as a GPL-3.0 work as a whole (see `docs/audio-engine/openrb338-licensing.md`
in the Hyphon source). The complete corresponding source for this build is the
Hyphon source tree at the commit it was built from, including `openrb338/`;
the release that carries this build links to it. Rebuild the module with
`pnpm run build:wasm:openrb338` and the bundle with
`HYPHON_OPENRB338=1 pnpm run build`.
