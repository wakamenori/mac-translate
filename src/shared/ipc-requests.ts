import { z } from 'zod'
import { channels, type RequestChannel } from './ipc'
import { settingsUpdateSchema } from './settings-schema'

const translationText = z.string().max(1000000)
const generation = z.int().nonnegative()

const catalog = {
  [channels.get]: z.undefined(),
  [channels.settings]: settingsUpdateSchema,
  [channels.start]: translationText,
  [channels.display]: z.undefined(),
  [channels.abort]: generation,
  [channels.copy]: z.undefined(),
  [channels.permissions]: z.undefined(),
  [channels.link]: z.url().regex(/^https?:\/\//i),
  [channels.selection]: z.strictObject({ id: z.int().positive(), text: translationText }),
  [channels.recording]: z.strictObject({ id: z.uuid(), active: z.boolean() }),
}

export type IPCInput<K extends RequestChannel> = z.input<(typeof catalog)[K]>
export type IPCRequest<K extends RequestChannel> = z.output<(typeof catalog)[K]>
export const requestSchemas: { [K in RequestChannel]: z.ZodType<IPCRequest<K>> } = catalog
