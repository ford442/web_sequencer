import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ExportModalProps } from '../ExportModal';
import type { StemExportOptions, StemExportReport } from '../../utils/stemExport';

/**
 * A 303 part that did not sound through the voice it selected is said so in
 * the follow-up toast after the export, not left to be found in metadata.json.
 */

const harness = vi.hoisted(() => ({ report: null as unknown }));

vi.mock('../../utils/stemExport', () => ({
    masterNeedsAnnouncement: () => false,
    exportStemsDownload: vi.fn((_input: unknown, options: StemExportOptions) => {
        options.onReport?.(harness.report as StemExportReport);
        return Promise.resolve();
    }),
}));

import { ExportModal } from '../ExportModal';
import { exportStemsDownload } from '../../utils/stemExport';
import { tempoMapStore } from '../../stores/tempoMapStore';

const report = (voices303: StemExportReport['voices303']): StemExportReport => ({
    sampleRate: 44100,
    sampleRatePref: 'native',
    bitDepth: 16,
    routing: 'live-patch',
    routingNote: '',
    offlineGraph: null,
    vocalOffline: [],
    mixBus: { engine: 'js', reason: null, dryMasterPeaks: [] },
    automation: { applied: [], notRendered: [] },
    master: {
        channels: 2, dualMono: false, ceilingDbtp: -1, ceilingAction: 'limited',
        incoming: { truePeakDbtp: -3, samplePeakDb: -4, clippedSamples: 0 },
        encoded: { truePeakDbtp: -3, samplePeakDb: -4, clippedSamples: 0 },
    },
    voices303,
} as StemExportReport);

function props(onShowToast: ExportModalProps['onShowToast']): ExportModalProps {
    return {
        isOpen: true,
        onClose: vi.fn(),
        onShowToast,
        songStructure: [],
        trackStorage: {} as ExportModalProps['trackStorage'],
        currentPattern: {
            partA: { steps: [] }, partB: { steps: [] }, bass2: { steps: [] }, kick: { steps: [] },
            snare: { steps: [] }, closedHat: { steps: [] }, openHat: { steps: [] },
            sampler: Array.from({ length: 8 }, () => ({ steps: [] })),
        } as unknown as ExportModalProps['currentPattern'],
        tempo: 120,
        params: {
            sampler: Array.from({ length: 8 }, (_, i) => ({ sampleName: `bank_${i}`, mode: 'loop' })),
        } as unknown as ExportModalProps['params'],
        sampleBuffers: [],
    };
}

async function exportAndCollectToasts(): Promise<string[]> {
    const onShowToast = vi.fn();
    render(<ExportModal {...props(onShowToast)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download ZIP' }));
    await waitFor(() => expect(onShowToast).toHaveBeenCalledWith(expect.stringContaining('Stem ZIP downloaded'), 'success'));
    return onShowToast.mock.calls.map((call: unknown[]) => String(call[0]));
}

describe('ExportModal in a song whose tempo changes', () => {
    afterEach(() => tempoMapStore.reset());

    it('renders on the song\'s tempo map', async () => {
        harness.report = report([]);
        const map = { tempo: [{ id: 'a', beat: 16, bpm: 90, curve: 'step' as const }], meter: [] };
        tempoMapStore.set(map);
        await exportAndCollectToasts();
        expect(exportStemsDownload).toHaveBeenLastCalledWith(expect.objectContaining({ tempo: 120, tempoMap: map }), expect.anything());
    });
});

describe('ExportModal 303 voice report', () => {
    beforeEach(() => {
        harness.report = null;
    });

    it('names each 303 part that fell back to the generic synth, or sounded through another voice', async () => {
        harness.report = report([
            { track: 'partB', voice: 'openrb338-2.0', route: 'generic-synth', renderedBy: 'generic-synth', degraded: true, notes: ['a note FX chain is active'] },
            { track: 'bass2', voice: 'jc303', route: '303-offline', renderedBy: 'stock-open303', degraded: true, notes: ['jc303 freezes through stock-open303'] },
            { track: 'partA', voice: 'rebirth-2.0', route: '303-offline', renderedBy: 'rebirth-2.0', degraded: false, notes: [] },
        ]);
        const toasts = await exportAndCollectToasts();
        expect(toasts).toContain(
            '2 303 parts were not rendered through the selected voice: SYNTH B (openrb338-2.0) used the generic synth, '
            + 'BASS 2 (jc303) rendered as stock-open303 — see metadata.json.',
        );
    });

    it('says "was" for one part', async () => {
        harness.report = report([
            { track: 'partA', voice: 'stock-open303', route: 'generic-synth', renderedBy: 'generic-synth', degraded: true, notes: ['step 3 is a rest'] },
        ]);
        const toasts = await exportAndCollectToasts();
        expect(toasts.some((t) => t.startsWith('1 303 part was not rendered through the selected voice: SYNTH A (stock-open303)'))).toBe(true);
    });

    it('says nothing when every 303 part sounded through its voice, or there are none', async () => {
        harness.report = report([
            { track: 'partA', voice: 'rebirth-2.0', route: '303-offline', renderedBy: 'rebirth-2.0', degraded: false, notes: [] },
        ]);
        expect((await exportAndCollectToasts()).some((t) => t.includes('selected voice'))).toBe(false);
    });

    it('is tolerant of a report without the field', async () => {
        harness.report = report(undefined as unknown as StemExportReport['voices303']);
        expect((await exportAndCollectToasts()).some((t) => t.includes('selected voice'))).toBe(false);
    });
});
