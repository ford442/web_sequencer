/** What an export left out, one line each: the toast only has room for a count. */

import { useFocusTrap } from '../hooks/useFocusTrap'
import { OverlayPortal } from './OverlayPortal'

export interface ExportReportDialogProps {
    title: string
    warnings: readonly string[]
    onClose: () => void
}

export function ExportReportDialog({ title, warnings, onClose }: ExportReportDialogProps) {
    const modalRef = useFocusTrap(true, onClose)
    return (
        <OverlayPortal>
            <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
                <div
                    ref={modalRef}
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="export-report-title"
                    className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-lg border border-cyan-900 bg-gray-950 p-4 text-gray-200 shadow-2xl"
                    onClick={(event) => event.stopPropagation()}
                >
                    <h2 id="export-report-title" className="font-mono text-sm uppercase tracking-widest text-cyan-400">{title}</h2>
                    <p className="mt-2 text-xs text-gray-400">The file was saved. This part of the song is not in it, or not as it plays here:</p>
                    <ul className="mt-3 flex-1 list-disc overflow-y-auto pl-5 text-sm leading-relaxed">
                        {warnings.map((warning) => <li key={warning}>{warning}</li>)}
                    </ul>
                    <button
                        type="button"
                        onClick={onClose}
                        className="mt-4 self-end rounded border border-cyan-700 px-4 py-1 font-mono text-xs uppercase tracking-widest text-cyan-300 hover:bg-cyan-900/40"
                    >
                        Close
                    </button>
                </div>
            </div>
        </OverlayPortal>
    )
}

export default ExportReportDialog
