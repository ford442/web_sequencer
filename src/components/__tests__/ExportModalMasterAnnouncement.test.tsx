import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ExportModalProps } from '../ExportModal';
import type { StemExportOptions, StemExportReport } from '../../utils/stemExport';

/**
 * What the export dialog tells the user about the master, and when: the default
 * is the limited live-patch master, a dry fallback is announced with its
 * measured true peak *before* the ZIP is downloaded, and the unlimited dry
 * master is an explicit, labelled choice.
 */

const harness = vi.hoisted(() => ({
    report: null as unknown,
    options: null as unknown,
    download: vi.fn(),
}));

vi.mock('../../utils/stemExport', () => ({
    masterNeedsAnnouncement: (report: { routing: string }) => report.routing === 'dry-exclusive-fallback',
    exportStemsDownload: vi.fn(async (_input: unknown, options: StemExportOptions) => {
        harness.options = options;
        const report = harness.report as StemExportReport;
        options.onReport?.(report);
        if (options.beforeDownload && !(await options.beforeDownload(report))) {
            throw new DOMException('Export cancelled', 'AbortError');
        }
        harness.download();
    }),
}));

import { ExportModal } from '../ExportModal';

const master = (over: Partial<StemExportReport['master']> = {}): StemExportReport['master'] => ({
    channels: 1,
    dualMono: true,
    ceilingDbtp: -1,
    ceilingAction: 'limited',
    incoming: { truePeakDbtp: 8.7, samplePeakDb: 6.4, clippedSamples: 88200 },
    encoded: { truePeakDbtp: -1.4, samplePeakDb: -1.5, clippedSamples: 0 },
    ...over,
});

const report = (over: Partial<StemExportReport> = {}): StemExportReport => ({
    sampleRate: 44100,
    sampleRatePref: 'native',
    bitDepth: 16,
    routing: 'live-patch',
    routingNote: '',
    offlineGraph: null,
    vocalOffline: [],
    mixBus: { engine: 'js', reason: null, dryMasterPeaks: [] },
    automation: { applied: [], notRendered: [] },
    master: master(),
    ...over,
} as StemExportReport);

const FALLBACK_NOTE =
    'The live-patch master bounce failed (no OfflineAudioContext). The master stem is the dry sum — '
    + 'no master FX — as a mono file. The dry sum measured +8.7 dBTP with 88,200 samples at or past '
    + 'full scale; it was limited to −1.0 dBTP for the file (−1.4 dBTP measured).';

function props(overrides: Partial<ExportModalProps> = {}): ExportModalProps {
    return {
        isOpen: true,
        onClose: vi.fn(),
        onShowToast: vi.fn(),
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
        ...overrides,
    };
}

const clickDownloadZip = () => fireEvent.click(screen.getByRole('button', { name: 'Download ZIP' }));

describe('ExportModal master announcement', () => {
    beforeEach(() => {
        harness.download.mockClear();
        harness.options = null;
        harness.report = report();
    });

    it('defaults to the live-patch master and says it is held to −1 dBTP', async () => {
        render(<ExportModal {...props()} />);

        expect(screen.getByLabelText(/Bounce master through the live patch/)).toBeChecked();
        expect(screen.getByText(/held to −1 dBTP/)).toBeInTheDocument();
        expect(screen.queryByText(/Unlimited master/)).toBeNull();

        clickDownloadZip();
        await waitFor(() => expect(harness.download).toHaveBeenCalledTimes(1));
        expect((harness.options as StemExportOptions).masterChain).toBe('live-patch');
    });

    it('labels the unlimited dry master as unlimited when it is chosen', () => {
        render(<ExportModal {...props()} />);

        fireEvent.click(screen.getByLabelText(/Bounce master through the live patch/));

        expect(screen.getByText(/Unlimited master: no limiter and no ceiling/)).toBeInTheDocument();
    });

    it('announces a dry fallback with the measured true peak and holds the download until accepted', async () => {
        harness.report = report({ routing: 'dry-exclusive-fallback', routingNote: FALLBACK_NOTE });
        const onShowToast = vi.fn();
        render(<ExportModal {...props({ onShowToast })} />);

        clickDownloadZip();

        const alert = await screen.findByRole('alert', { name: 'Master stem is a dry fallback' });
        expect(alert).toHaveTextContent('Master is the dry sum, not the live patch');
        expect(alert).toHaveTextContent('no OfflineAudioContext');
        expect(alert).toHaveTextContent('+8.7 dBTP');
        expect(alert).toHaveTextContent('−1.4 dBTP');
        expect(alert).toHaveTextContent('mono');
        // Nothing has been handed to the browser yet.
        expect(harness.download).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Download with dry master' }));

        await waitFor(() => expect(harness.download).toHaveBeenCalledTimes(1));
        expect(onShowToast).toHaveBeenCalledWith(expect.stringContaining('dry master · mono · −1.4 dBTP'), 'success');
    });

    it('does not download when the fallback is declined', async () => {
        harness.report = report({ routing: 'dry-exclusive-fallback', routingNote: FALLBACK_NOTE });
        render(<ExportModal {...props()} />);

        clickDownloadZip();
        await screen.findByRole('alert', { name: 'Master stem is a dry fallback' });
        fireEvent.click(screen.getByRole('button', { name: 'Don’t download' }));

        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
        expect(harness.download).not.toHaveBeenCalled();
        expect(screen.getByText('Export cancelled')).toBeInTheDocument();
    });

    it('does not interrupt a healthy live-patch export', async () => {
        const onShowToast = vi.fn();
        render(<ExportModal {...props({ onShowToast })} />);

        clickDownloadZip();

        await waitFor(() => expect(harness.download).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('alert')).toBeNull();
        expect(onShowToast).toHaveBeenCalledWith(expect.stringContaining('live-patch master · mono · −1.4 dBTP'), 'success');
    });
});
