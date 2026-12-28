import { memo, useSyncExternalStore } from 'react'
import { usePatternStore } from '../../stores/patternStore'
import type { TrackKey } from '../../types'
import { clearHeldLocks, clearParamLocks, clearPatternLocks, heldLocks, toggleLockSmooth } from '../../sequencer/paramLocks/knobCapture'
import { OverlayPortal } from '../OverlayPortal'
import { stepHold } from '../../sequencer/paramLocks/stepHold'

const TRACK_LABELS: Record<TrackKey, string> = {
  partA: 'SYNTH A', partB: 'SYNTH B', bass2: 'BASS 2', kick: 'KICK', snare: 'SNARE',
  closedHat: 'CL HAT', openHat: 'OP HAT', sampler: 'SAMPLER',
}

/** `filterCutoff` → `FILTER CUTOFF`. */
const paramLabel = (param: string) => param.replace(/([A-Z])/g, ' $1').toUpperCase()

const BUTTON = 'px-2 min-h-[28px] [@media(pointer:coarse)]:min-h-[44px] rounded border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400'

/**
 * Shown while a step is held: what it has locked, and the lock edits
 * (docs/automation.md, "Parameter locks"). Not mounted otherwise.
 */
export const ParamLockBar = memo(() => {
  useSyncExternalStore(stepHold.subscribe, stepHold.version)
  return stepHold.shown().length > 0 ? <HeldStepLocks /> : null
})

function HeldStepLocks() {
  usePatternStore()
  const held = stepHold.shown()
  const locks = heldLocks()
  const steps = [...new Set(held.map((h) => h.step + 1))].sort((a, b) => a - b).join(', ')
  return (
    <OverlayPortal>
      <div
        data-lock-surface=""
        data-testid="param-lock-bar"
        role="group"
        aria-label={`Parameter locks, step ${steps}`}
        className="fixed left-1/2 bottom-[calc(var(--hyphon-bottom-bar-h,2.5rem)+4.5rem)] sm:bottom-[calc(var(--hyphon-bottom-bar-h,2.5rem)+0.5rem)] -translate-x-1/2 z-popover max-w-[96vw] select-none flex flex-wrap items-center gap-2 px-3 py-2 rounded-lg bg-zinc-950/95 border border-amber-500/60 shadow-xl text-[11px] font-mono text-amber-200"
      >
        <span className="font-bold whitespace-nowrap">LOCK · STEP {steps}</span>
        {locks.length === 0 && <span className="text-zinc-400">turn a knob to lock it</span>}
        {locks.map(({ track, param, value, smooth }) => {
          const name = `${TRACK_LABELS[track]} ${paramLabel(param)}`
          return (
            <span key={`${track}:${param}`} data-testid={`param-lock-${track}-${param}`} className="flex items-center gap-1 whitespace-nowrap">
              <span>{name} {Math.round(value * 100)}</span>
              <button type="button" className={BUTTON} aria-pressed={smooth} title="Glide between this parameter's locks, or hold each for its step only" aria-label={`Smooth ${name}`} onClick={() => toggleLockSmooth(track, param)}>
                {smooth ? 'SMOOTH' : 'STEP'}
              </button>
              <button type="button" className={BUTTON} title="Clear this lock on the held steps" aria-label={`Clear ${name} here`} onClick={() => clearHeldLocks({ track, param })}>×</button>
              <button type="button" className={BUTTON} title="Clear this parameter's locks on every step" aria-label={`Clear ${name} on every step`} onClick={() => clearParamLocks(track, param)}>× ALL</button>
            </span>
          )
        })}
        <button type="button" className={BUTTON} disabled={locks.length === 0} onClick={() => clearHeldLocks()}>CLEAR STEP</button>
        <button type="button" className={BUTTON} onClick={() => clearPatternLocks()}>CLEAR PATTERN</button>
        <button type="button" className={BUTTON} onClick={() => stepHold.clear()}>DONE</button>
      </div>
    </OverlayPortal>
  )
}

export default ParamLockBar
