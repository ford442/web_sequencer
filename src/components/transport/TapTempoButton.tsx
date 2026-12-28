import { memo, useState, type ReactNode } from 'react'
import { transportMixStore } from '../../stores/transportMixStore'
import { TapTempo } from '../../utils/tapTempo'

interface TapTempoButtonProps {
    /** The tempo is somebody else's (MIDI clock slave). */
    disabled?: boolean
    className: string
    label?: string
    children: ReactNode
}

/**
 * Sets the song tempo from taps. It counts on the press, not the click, and by
 * the event's own time, so a slow frame does not bend the tempo.
 */
export const TapTempoButton = memo(function TapTempoButton({
    disabled = false, className, label = 'Tap tempo', children,
}: TapTempoButtonProps) {
    const [taps] = useState(() => new TapTempo())
    const tap = (ms: number) => {
        const bpm = taps.tap(ms)
        if (bpm !== null) transportMixStore.setTempo(bpm)
    }
    return (
        <button
            type="button"
            disabled={disabled}
            onPointerDown={(e) => tap(e.timeStamp)}
            onKeyDown={(e) => {
                if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return
                e.preventDefault()
                e.stopPropagation()
                tap(e.timeStamp)
            }}
            aria-label={label}
            title="Tap tempo: tap in time, twice or more"
            className={className}
        >
            {children}
        </button>
    )
})
