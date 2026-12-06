import { z } from 'zod'
import { channels, type RequestChannel } from './ipc'
import { settingsUpdateSchema } from './settings-schema'

const translationText = z.string().max(1000000)
const generation = z.int().nonnegative()
const language = z.enum(['en', 'ja'])
const sentencePair = z.strictObject({ source: translationText, target: translationText })

const catalog = {
  [channels.get]: z.undefined(),
  [channels.settings]: settingsUpdateSchema,
  [channels.start]: translationText,
  [channels.display]: z.undefined(),
  [channels.abort]: generation,
  [channels.copy]: translationText.optional(),
  [channels.sentence]: z.strictObject({
    id: z.int().positive(),
    direction: z
      .strictObject({ source: language, target: language })
      .refine(({ source, target }) => source !== target),
    text: translationText.min(1),
    before: z.array(sentencePair).max(4),
    after: z.array(sentencePair).max(4),
  }),
  [channels.permissions]: z.undefined(),
  [channels.link]: z.url().regex(/^https?:\/\//i),
  [channels.selection]: z.strictObject({ id: z.int().positive(), text: translationText }),
  [channels.recording]: z.strictObject({ id: z.uuid(), active: z.boolean() }),
}

export type IPCInput<K extends RequestChannel> = z.input<(typeof catalog)[K]>
export type IPCRequest<K extends RequestChannel> = z.output<(typeof catalog)[K]>
export type Direction = IPCRequest<typeof channels.sentence>['direction']
export const requestSchemas: { [K in RequestChannel]: z.ZodType<IPCRequest<K>> } = catalog
