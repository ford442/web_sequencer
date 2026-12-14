// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyphon contributors.

//! Checks, from `openrb338.wasm` itself, that no call the 303 worklet makes on the audio thread
//! can grow the module's memory (#1729, "Memory" in docs/audio-engine/openrb338-voice.md):
//!
//! ```text
//! cargo run --release --example render_path -- pkg/openrb338.wasm <same build, unstripped>
//! ```
//!
//! It builds the module's static call graph and walks it from each export. `process()` makes
//! the "audio" calls; the message handler makes the "setup" ones. The shipped module is stripped,
//! so the second file is the same build with its symbol names kept (`build.sh --verify` makes
//! it): the check first proves the two code sections are byte-identical, then uses the names.
//!
//! The walk stops at Rust's panic machinery (`core::panicking` / `std::panicking`): the crate is
//! built with `panic = "abort"`, so a panic ends in a trap whatever the handler does (it calls the
//! panic hook indirectly, and the hook formats a message, which can allocate). The host contains
//! that trap. Everywhere else an indirect call makes every function in the table reachable, and
//! no function an audio export reaches may contain `memory.grow`. The setup exports are expected
//! to reach it (they allocate), which also shows the walk finds it. For each export the panic
//! entries it can reach are listed: they are the only ways it can trap.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use wasmparser::{
    ElementItems, ExternalKind, KnownCustom, Name, Operator, Parser, Payload, TypeRef,
};

/// What process() calls: render, and the events it applies between render calls.
const AUDIO: &[&str] = &[
    "openrb303_render",
    "openrb303_note_on",
    "openrb303_note_off",
    "openrb303_set_param",
    "openrb303_set_mode",
    "openrb303_all_notes_off",
    "openrb303_rest",
    "openrb303_rest_slide",
    "openrb303_is_bit_exact",
    "openrb303_abi_version",
];
/// What the message handler calls when a part picks or leaves the voice.
const SETUP: &[&str] = &["openrb303_create", "openrb303_buffer", "openrb303_destroy"];

#[derive(Default)]
struct Func {
    calls: Vec<u32>,
    indirect: bool,
    grows: u32,
}

#[derive(Default)]
struct Module {
    imported: u32,
    exports: BTreeMap<String, u32>,
    table: Vec<u32>,
    funcs: Vec<Func>,
    code: Vec<u8>,
    names: HashMap<u32, String>,
}

fn parse(path: &str) -> Module {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let mut m = Module::default();
    for payload in Parser::new(0).parse_all(&bytes) {
        match payload.expect("valid wasm") {
            Payload::ImportSection(reader) => {
                for import in reader {
                    if let TypeRef::Func(_) = import.expect("import").ty {
                        m.imported += 1;
                    }
                }
            }
            Payload::ExportSection(reader) => {
                for export in reader {
                    let export = export.expect("export");
                    if export.kind == ExternalKind::Func {
                        m.exports.insert(export.name.to_string(), export.index);
                    }
                }
            }
            Payload::ElementSection(reader) => {
                for element in reader {
                    match element.expect("element").items {
                        ElementItems::Functions(fs) => m
                            .table
                            .extend(fs.into_iter().map(|f| f.expect("function index"))),
                        ElementItems::Expressions(..) => {
                            panic!("element expressions: extend this check")
                        }
                    }
                }
            }
            Payload::CodeSectionStart { range, .. } => m.code = bytes[range].to_vec(),
            Payload::CodeSectionEntry(body) => {
                let mut f = Func::default();
                let mut ops = body.get_operators_reader().expect("operators");
                while !ops.eof() {
                    match ops.read().expect("operator") {
                        Operator::Call { function_index }
                        | Operator::ReturnCall { function_index } => f.calls.push(function_index),
                        Operator::CallIndirect { .. }
                        | Operator::ReturnCallIndirect { .. }
                        | Operator::CallRef { .. }
                        | Operator::ReturnCallRef { .. } => f.indirect = true,
                        Operator::MemoryGrow { .. } => f.grows += 1,
                        _ => {}
                    }
                }
                m.funcs.push(f);
            }
            Payload::CustomSection(section) => {
                if let KnownCustom::Name(reader) = section.as_known() {
                    for name in reader {
                        if let Name::Function(map) = name.expect("name") {
                            for naming in map {
                                let naming = naming.expect("function name");
                                m.names.insert(naming.index, naming.name.to_string());
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    m
}

/// What one export can reach, the walk stopping at the panic machinery.
struct Reach {
    funcs: usize,
    grows: u32,
    panics: BTreeSet<String>,
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [shipped, named] = args.as_slice() else {
        eprintln!("usage: render_path <openrb338.wasm> <the same build, unstripped>");
        std::process::exit(2);
    };
    let m = parse(shipped);
    let names = parse(named).names;
    let named_code = parse(named).code;
    assert_eq!(m.imported, 0, "openrb338.wasm has no imports");
    assert!(
        !m.code.is_empty() && m.code == named_code,
        "{named} is not the same build as {shipped} (code sections differ)"
    );
    let is_panic = |i: u32| names.get(&i).is_some_and(|n| n.contains("panicking"));

    let reach = |root: u32| {
        let mut seen = HashSet::new();
        let mut stack = vec![root];
        let mut table_added = false;
        let mut r = Reach {
            funcs: 0,
            grows: 0,
            panics: BTreeSet::new(),
        };
        while let Some(i) = stack.pop() {
            if !seen.insert(i) {
                continue;
            }
            if is_panic(i) {
                r.panics.insert(short(&names[&i]));
                continue;
            }
            r.funcs += 1;
            let f = &m.funcs[(i - m.imported) as usize];
            r.grows += f.grows;
            stack.extend(&f.calls);
            if f.indirect && !table_added {
                table_added = true;
                stack.extend(&m.table);
            }
        }
        r
    };

    let mut failed = false;
    println!(
        "{:<26} {:>6} {:>12}  panic entries (the only traps)",
        "export", "funcs", "memory.grow"
    );
    for (group, list) in [("audio", AUDIO), ("setup", SETUP)] {
        for name in list.iter() {
            let Some(&index) = m.exports.get(*name) else {
                println!("{name:<26} (not exported)");
                continue;
            };
            let r = reach(index);
            let panics: Vec<_> = r.panics.into_iter().collect();
            println!(
                "{name:<26} {:>6} {:>12}  [{group}] {}",
                r.funcs,
                r.grows,
                if panics.is_empty() {
                    "none".into()
                } else {
                    panics.join(", ")
                }
            );
            if group == "audio" && r.grows > 0 {
                failed = true;
                println!("FAIL: {name} can reach memory.grow");
            }
        }
    }
    if reach(m.exports["openrb303_create"]).grows == 0 {
        failed = true;
        println!(
            "FAIL: openrb303_create allocates but no memory.grow was found: the walk is broken"
        );
    }
    if failed {
        std::process::exit(1);
    }
    println!(
        "PASS: no audio-thread export of {shipped} can reach memory.grow outside a panic (which aborts)"
    );
}

/// `core::panicking::panic_bounds_check` from a v0 mangled symbol: the crate, `panicking`, then
/// the path's next identifiers up to the first non-path item (at most two).
fn short(mangled: &str) -> String {
    let Some(at) = mangled.find("9panicking") else {
        return mangled.to_string();
    };
    let head = &mangled[..at];
    let krate = if head.ends_with("4core") {
        "core"
    } else if head.ends_with("3std") {
        "std"
    } else {
        "?"
    };
    let mut parts = vec![krate.to_string(), "panicking".to_string()];
    let rest = &mangled[at + "9panicking".len()..];
    let b = rest.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_digit() && parts.len() < 4 {
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let len: usize = rest[start..i].parse().unwrap_or(0);
        if len == 0 || i + len > b.len() {
            break;
        }
        parts.push(rest[i..i + len].to_string());
        i += len;
    }
    parts.join("::")
}
