import { z } from 'zod'
import { channels, type RequestChannel } from './ipc'
import { settingsUpdateSchema } from './settings-schema'

const translationText = z.string().max(1000000)
const generation = z.int().nonnegative()
const language = z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
const sentence = z.string().max(20000)

const catalog = {
  [channels.get]: z.undefined(),
  [channels.settings]: settingsUpdateSchema,
  [channels.start]: translationText,
  [channels.display]: z.undefined(),
  [channels.abort]: generation,
  [channels.copy]: translationText.optional(),
  [channels.sentence]: z.strictObject({
    id: z.int().positive(),
    direction: z.strictObject({ source: language, target: language }),
    text: sentence.min(1),
    before: z.array(z.strictObject({ source: sentence, target: sentence })).max(4),
    after: z.array(z.strictObject({ source: sentence, target: sentence })).max(4),
  }),
  [channels.permissions]: z.undefined(),
  [channels.link]: z.url().regex(/^https?:\/\//i),
  [channels.selection]: z.strictObject({ id: z.int().positive(), text: translationText }),
  [channels.recording]: z.strictObject({ id: z.uuid(), active: z.boolean() }),
}

export type IPCInput<K extends RequestChannel> = z.input<(typeof catalog)[K]>
export type IPCRequest<K extends RequestChannel> = z.output<(typeof catalog)[K]>
export const requestSchemas: { [K in RequestChannel]: z.ZodType<IPCRequest<K>> } = catalog
