/**
 * Import loads the song locally first; the cloud upload runs in the background
 * and never holds the song on "Importing…".
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AISongModal } from '../AISongModal';
import { AISongImporter } from '../../importers/ai-song';
import minimal from '../../../test-fixtures/ai-song/minimal.json';

afterEach(() => vi.restoreAllMocks());

describe('AISongModal — import does not wait on the cloud', () => {
  it('loads and closes while the upload is still pending, then reports it', async () => {
    let finishUpload: (value: Awaited<ReturnType<AISongImporter['uploadToCloud']>>) => void = () => {};
    const upload = vi.spyOn(AISongImporter.prototype, 'uploadToCloud').mockImplementation(
      () => new Promise((resolve) => { finishUpload = resolve; }),
    );
    const onImport = vi.fn();
    const onClose = vi.fn();
    const onShowToast = vi.fn();
    render(<AISongModal isOpen onClose={onClose} onImport={onImport} onShowToast={onShowToast} audioEngine={{}} />);

    fireEvent.change(screen.getByLabelText(/Or paste JSON directly/i), { target: { value: JSON.stringify(minimal) } });
    await screen.findByText('Valid AI Song', undefined, { timeout: 3000 });
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });

    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(onClose).toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(onShowToast).not.toHaveBeenCalledWith(expect.stringContaining('uploaded to cloud'), 'success');

    finishUpload({ success: false, error: { type: 'STORAGE_ERROR', message: 'timeout' } });
    await waitFor(() => expect(onShowToast).toHaveBeenCalledWith(expect.stringContaining('Cloud upload failed'), 'info'));
  });
});
