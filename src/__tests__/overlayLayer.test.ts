/**
 * A `fixed inset-0` overlay mounted inside `<main>` covers only `<main>`'s
 * layer: the bottom bar lies over it (and inside a 3D panel it covers only the
 * panel). So every such overlay is either drawn through `<OverlayPortal>`, or
 * its component is listed below as one that is mounted outside `<main>`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');

/** Mounted by App or ModalHosts, beside `<main>` rather than in it. */
const MOUNTED_OUTSIDE_MAIN = new Set([
    'components/AISongImportOverlay.tsx',
    'components/AISongModal.tsx',
    'components/CloudLibrary.tsx',
    'components/ExportModal.tsx',
    'components/GamepadDebugger.tsx',
    'components/LoadingOverlay.tsx',
    'components/MidiMapPanel.tsx',
    'components/RbsImportModal.tsx',
    'components/SessionLauncher.tsx',
    'components/ShortcutsHelp.tsx',
    'components/SmfImportModal.tsx',
    'components/StartOverlay.tsx',
    'components/VoiceEditor.tsx',
    'components/appParts/ModalHosts.tsx',
    'components/ui/VisualStyleShowcase.tsx',
]);

/** A string literal holding both classes, in either order. */
const OVERLAY_CLASSES = /(["'`])(?=(?:(?!\1)[^\n])*(?<![\w-])fixed(?![\w-]))(?=(?:(?!\1)[^\n])*(?<![\w-])inset-0(?![\w-]))(?:(?!\1)[^\n])*\1/g;

function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
        return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
    });
}

/** Offsets of the overlays in `code` that no `<OverlayPortal>` element encloses. */
function unportalled(code: string): number[] {
    const portals = [...code.matchAll(/<OverlayPortal>[\s\S]*?<\/OverlayPortal>/g)]
        .map((m) => [m.index, m.index + m[0].length]);
    return [...code.matchAll(OVERLAY_CLASSES)]
        .map((m) => m.index)
        .filter((at) => !portals.some(([from, to]) => at > from && at < to));
}

describe('overlay layer', () => {
    const offenders = sources(SRC).flatMap((path) => {
        const file = relative(SRC, path).split(sep).join('/');
        const code = readFileSync(path, 'utf8');
        return unportalled(code).map((at) => ({ file, line: code.slice(0, at).split('\n').length }));
    });

    it('has no fixed inset-0 overlay that could be mounted inside <main>', () => {
        const inMain = offenders
            .filter(({ file }) => !MOUNTED_OUTSIDE_MAIN.has(file))
            .map(({ file, line }) => `${file}:${line} — wrap it in <OverlayPortal> (components/OverlayPortal.tsx)`);
        expect(inMain).toEqual([]);
    });

    it('lists only files that still have such an overlay', () => {
        const found = new Set(offenders.map(({ file }) => file));
        expect([...MOUNTED_OUTSIDE_MAIN].filter((file) => !found.has(file))).toEqual([]);
    });

    it('tells a portalled overlay from a bare one', () => {
        expect(unportalled('<div className="fixed inset-0" />')).toHaveLength(1);
        expect(unportalled('<div className={`inset-0 z-modal fixed ${x}`} />')).toHaveLength(1);
        expect(unportalled('<OverlayPortal><div className="fixed inset-0" /></OverlayPortal>')).toHaveLength(0);
        expect(unportalled('<div className="absolute inset-0" />')).toHaveLength(0);
    });
});
