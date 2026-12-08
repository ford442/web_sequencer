/**
 * Duration priors for phoneme alignment taken from the sampler's syllable
 * steps: each note on a bank is one sung syllable, and the gap to the next
 * note is how long that syllable lasts. The aligner wants one weight per
 * phoneme of `g2pText(text)`, so syllables are split into phonemes here.
 */
import type { Note } from '../../types'
import { g2pText, isArpabetVowel } from '../../engines/rubberband/alignment/g2p'

/** Share of a syllable's duration given to each consonant; the vowel holds the rest. */
const CONSONANT_SHARE = 0.12
/** The vowel never gets less than this share of its syllable. */
const MIN_VOWEL_SHARE = 0.3

/**
 * Length in steps of each syllable note on a lane, in step order: the gap to
 * the next note, and for the last note its own length (or the rest of the loop).
 */
export function syllableStepDurations(steps: ReadonlyArray<Note | null | undefined>): number[] {
    const at: number[] = []
    steps.forEach((note, i) => { if (note) at.push(i) })
    return at.map((step, k) => {
        if (k < at.length - 1) return at[k + 1] - step
        const own = steps[step]?.length
        return Math.max(1, own && own > 0 ? own : steps.length - step)
    })
}

/**
 * Per-phoneme duration weights for `text`, or `undefined` when there is
 * nothing to go on (no notes, no vowels). Phonemes are grouped into syllables
 * around their vowels (consonants lead into the next vowel; trailing ones close
 * the last syllable). If the phrase has more or fewer syllables than the lane
 * has notes, syllables are spread across the notes in order.
 */
export function syllablePriors(text: string, stepDurations: readonly number[]): number[] | undefined {
    if (stepDurations.length === 0) return undefined
    const phonemes = g2pText(text)
    const vowelAt = phonemes.map((p) => isArpabetVowel(p))
    const syllableCount = vowelAt.filter(Boolean).length
    if (syllableCount === 0) return undefined

    // syllableOf[i]: the syllable phoneme i belongs to.
    const syllableOf: number[] = []
    let seen = 0
    for (let i = 0; i < phonemes.length; i++) {
        syllableOf.push(Math.min(seen, syllableCount - 1))
        if (vowelAt[i]) seen++
    }

    const consonants = Array<number>(syllableCount).fill(0)
    syllableOf.forEach((s, i) => { if (!vowelAt[i]) consonants[s]++ })

    const durationOf = (s: number): number => {
        const idx = syllableCount === stepDurations.length
            ? s
            : Math.min(stepDurations.length - 1, Math.floor((s * stepDurations.length) / syllableCount))
        return stepDurations[idx]
    }

    return phonemes.map((_, i) => {
        const s = syllableOf[i]
        const d = durationOf(s)
        const consonantShare = Math.min(CONSONANT_SHARE, (1 - MIN_VOWEL_SHARE) / Math.max(1, consonants[s]))
        return vowelAt[i] ? d * (1 - consonantShare * consonants[s]) : d * consonantShare
    })
}

/** A phrase worth rendering: non-empty and not the untouched placeholder. */
export function hasVocalPhrase(phrase: string | undefined): phrase is string {
    const text = phrase?.trim()
    return !!text && text !== 'Hello World'
}
