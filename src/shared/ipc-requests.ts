import { z } from 'zod'
import { channels, type RequestChannel } from './ipc'
import { accountIdSchema, settingsUpdateSchema } from './settings-schema'

const translationText = z.string().max(1000000)
const generation = z.int().nonnegative()
const side = z.enum(['source', 'target'])
const sentenceAddress = { generation, sentenceId: z.string().regex(/^(?:all|s[1-9]\d*)$/) }

const catalog = {
  [channels.get]: z.undefined(),
  [channels.settings]: settingsUpdateSchema,
  [channels.signIn]: z.strictObject({ accountId: accountIdSchema.optional() }),
  [channels.cancelSignIn]: z.undefined(),
  [channels.signOut]: accountIdSchema,
  [channels.unlock]: z.undefined(),
  [channels.forget]: accountIdSchema,
  [channels.models]: accountIdSchema,
  [channels.start]: translationText,
  [channels.display]: z.undefined(),
  [channels.abort]: generation,
  [channels.copy]: side,
  [channels.sentence]: z.strictObject({
    ...sentenceAddress,
    side,
    text: translationText,
  }),
  [channels.undo]: z.strictObject(sentenceAddress),
  [channels.permissions]: z.undefined(),
  [channels.link]: z.url().regex(/^https?:\/\//i),
  [channels.selection]: z.strictObject({ id: z.int().positive(), text: translationText }),
  [channels.recording]: z.strictObject({ id: z.uuid(), active: z.boolean() }),
}

export type IPCInput<K extends RequestChannel> = z.input<(typeof catalog)[K]>
export type IPCRequest<K extends RequestChannel> = z.output<(typeof catalog)[K]>
export type Side = z.infer<typeof side>
export type Direction = Record<Side, 'en' | 'ja'>
export const requestSchemas: { [K in RequestChannel]: z.ZodType<IPCRequest<K>> } = catalog
