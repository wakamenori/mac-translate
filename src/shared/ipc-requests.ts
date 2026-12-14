import { z } from 'zod'
import { channels, type RequestChannel } from './ipc'
import { accountIdSchema, settingsUpdateSchema } from './settings-schema'
import { studyItemIdSchema, studySelectionSchema } from './study'

const translationText = z.string().max(1000000)
const generation = z.int().nonnegative()
const side = z.enum(['source', 'target'])
const sentenceId = z.string().regex(/^(?:all|s[1-9]\d*)$/)
const sessionMode = z.enum(['translate', 'read'])
const studyAction = z.enum(['copy-prompt', 'copy-mcp', 'open-log'])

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
  [channels.startRead]: translationText,
  [channels.mode]: z.strictObject({ generation, mode: sessionMode }),
  [channels.inspect]: z.string().min(1).max(64).nullable(),
  [channels.display]: z.undefined(),
  [channels.abort]: generation,
  [channels.copy]: side,
  [channels.explain]: z.strictObject({
    generation,
    sentenceId,
    selection: studySelectionSchema.optional(),
  }),
  [channels.removeStudy]: z.strictObject({
    itemId: studyItemIdSchema,
    generation: generation.optional(),
  }),
  [channels.studyAction]: studyAction,
  [channels.permissions]: z.undefined(),
  [channels.link]: z.url().regex(/^https?:\/\//i),
  [channels.selection]: z.strictObject({ id: z.int().positive(), text: translationText }),
  [channels.recording]: z.strictObject({ id: z.uuid(), active: z.boolean() }),
}

export type IPCInput<K extends RequestChannel> = z.input<(typeof catalog)[K]>
export type IPCRequest<K extends RequestChannel> = z.output<(typeof catalog)[K]>
export type Side = z.infer<typeof side>
export type Direction = Record<Side, 'en' | 'ja'>
export type StudyAction = z.infer<typeof studyAction>
export const requestSchemas: { [K in RequestChannel]: z.ZodType<IPCRequest<K>> } = catalog
