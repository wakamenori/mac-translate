import { z } from 'zod'
export const keyPhraseSchema = z.object({
  term: z.string(),
  phonetic: z.string(),
  partOfSpeech: z.string(),
  meaning: z.string(),
  example: z.string(),
  exampleTranslation: z.string(),
  synonyms: z.array(z.string()).max(3),
})
