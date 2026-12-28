import { memo, useEffect, useRef, useState } from 'react'
import {
    COUNT_IN_BARS, METRONOME_MODES, metronomeSettings, updateMetronome, type CountInBars, type MetronomeMode,
} from '../../audio/metronome/settings'
import { useValueStore } from '../../stores/valueStore'
import { TapTempoButton } from './TapTempoButton'

const MODE_LABELS: Record<MetronomeMode, string> = { off: 'Off', record: 'When recording', always: 'Always' }
const COUNT_LABELS: Record<CountInBars, string> = { 0: 'None', 1: '1 bar', 2: '2 bars', 4: '4 bars' }

const buttonClass =
    'h-7 px-2 font-mono text-[10px] font-bold tracking-wide rounded-md border transition-all duration-150 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-40 disabled:pointer-events-none'
const idleClass = 'bg-zinc-950 text-cyan-300 border-zinc-800 hover:bg-zinc-900'
const rowClass = 'flex items-center justify-between gap-3 text-[10px] text-gray-400 font-mono uppercase tracking-wider'
const selectClass =
    'h-7 px-1 bg-zinc-950 border border-zinc-800 rounded-md font-mono text-cyan-300 text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500'

/** TAP and CLICK: tap tempo, and a panel with the metronome, its level and the count-in. */
export const MetronomeControls = memo(function MetronomeControls({ tempoLocked = false }: { tempoLocked?: boolean }) {
    const { mode, countInBars, level } = useValueStore(metronomeSettings)
    const [open, setOpen] = useState(false)
    const rootRef = useRef<HTMLDivElement>(null)
    const buttonRef = useRef<HTMLButtonElement>(null)

    useEffect(() => {
        if (!open) return
        const onPointer = (e: PointerEvent) => {
            if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
        }
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return
            setOpen(false)
            buttonRef.current?.focus()
        }
        document.addEventListener('pointerdown', onPointer)
        document.addEventListener('keydown', onKey)
        return () => {
            document.removeEventListener('pointerdown', onPointer)
            document.removeEventListener('keydown', onKey)
        }
    }, [open])

    return (
        <div ref={rootRef} className="relative flex items-center gap-1" data-testid="metronome-controls">
            <TapTempoButton disabled={tempoLocked} className={`${buttonClass} ${idleClass}`}>TAP</TapTempoButton>
            <button
                ref={buttonRef}
                type="button"
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-label={`Metronome: ${MODE_LABELS[mode]}`}
                title="Metronome and count-in"
                onClick={() => setOpen((v) => !v)}
                className={`${buttonClass} ${mode === 'always' ? 'bg-cyan-900/60 text-cyan-200 border-cyan-600' : idleClass}`}
            >
                CLICK
            </button>
            {open && (
                <div
                    role="dialog"
                    aria-label="Metronome"
                    className="absolute left-0 top-full mt-1 z-50 w-56 p-3 flex flex-col gap-2 bg-[#0d1014] border border-zinc-700 rounded-md shadow-xl"
                >
                    <label className={rowClass}>
                        Click
                        <select
                            aria-label="Metronome clicks"
                            value={mode}
                            onChange={(e) => updateMetronome({ mode: e.target.value as MetronomeMode })}
                            className={selectClass}
                        >
                            {METRONOME_MODES.map((m) => <option key={m} value={m}>{MODE_LABELS[m]}</option>)}
                        </select>
                    </label>
                    <label className={rowClass}>
                        Count-in
                        <select
                            aria-label="Count-in before recording"
                            value={countInBars}
                            onChange={(e) => updateMetronome({ countInBars: Number(e.target.value) as CountInBars })}
                            className={selectClass}
                        >
                            {COUNT_IN_BARS.map((bars) => <option key={bars} value={bars}>{COUNT_LABELS[bars]}</option>)}
                        </select>
                    </label>
                    <label className={rowClass}>
                        Level
                        <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.01}
                            value={level}
                            aria-label="Metronome level"
                            onChange={(e) => updateMetronome({ level: Number(e.target.value) })}
                            className="w-28 accent-cyan-500"
                        />
                    </label>
                </div>
            )}
        </div>
    )
})
