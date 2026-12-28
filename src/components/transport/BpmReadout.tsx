import { memo } from 'react'
import { useSongTempoMap } from '../../stores/tempoMapStore'
import { useTransportTempo } from '../../stores/transportTempo'

/**
 * The transport's BPM, at the playhead when the song's tempo changes (#1828).
 * On its own, so a ramp re-renders these digits and not the transport bar.
 */
export const BpmReadout = memo(function BpmReadout({ external = null, className }: {
    /** Tempo of an outside clock, shown in place of ours. */
    external?: number | null
    className: string
}) {
    const tempo = useTransportTempo()
    const { hasTempoEvents } = useSongTempoMap()
    const shown = external ?? tempo
    return (
        // A tempo that moves by itself is not read out.
        <span className={className} role="status" aria-live={hasTempoEvents ? 'off' : 'polite'} aria-label={`Tempo: ${shown} BPM`}>
            {shown}
        </span>
    )
})
