import type { AISamplerBankData } from './types';

/**
 * Each bank's `ttsText` becomes that bank's TTS phrase, so the vocal can be
 * generated without retyping it. Banks with no `ttsText` get an empty phrase
 * (nothing to sing). A song with no `ttsText` at all carries no phrases and
 * loads with the defaults.
 */
export function ttsPhrasesFor(banks: AISamplerBankData[] | undefined): { ttsPhrases?: string[] } {
  const phrases = Array<string>(8).fill('');
  let any = false;
  for (const bank of banks ?? []) {
    const text = bank.ttsText?.trim();
    if (!text || bank.bankIndex < 0 || bank.bankIndex > 7 || phrases[bank.bankIndex]) continue;
    phrases[bank.bankIndex] = text;
    any = true;
  }
  return any ? { ttsPhrases: phrases } : {};
}
