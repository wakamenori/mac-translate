import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  formatStudyMarkdown,
  mergeStudyState,
  studyCaptureSchema,
  studyReviewEventSchema,
  summarizeStudy,
  type ReviewOutcome,
  type StudyCapture,
  type StudyItem,
  type StudyReviewEvent,
  type StudyStatus,
  type StudySummary,
} from '../shared/study'

const capturesFileSchema = z.strictObject({
  version: z.literal(1),
  captures: z.array(studyCaptureSchema),
})

const reviewsFileSchema = z.strictObject({
  version: z.literal(1),
  reviews: z.array(studyReviewEventSchema),
})

function readJsonFile<T>(file: string, schema: z.ZodType<T>, fallback: T): T {
  try {
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return fallback
    throw error
  }
}

export class StudyStore {
  readonly capturesPath: string
  readonly reviewsPath: string
  readonly logPath: string

  constructor(private readonly baseDir: string) {
    this.capturesPath = join(baseDir, 'captures.json')
    this.reviewsPath = join(baseDir, 'reviews.sqlite')
    this.logPath = join(baseDir, 'study-log.md')
  }

  private writeAtomic(target: string, content: string) {
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 })
    const temp = `${target}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, target)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {}
      throw error
    }
  }

  private readCaptures(): StudyCapture[] {
    return readJsonFile(this.capturesPath, capturesFileSchema, { version: 1, captures: [] })
      .captures
  }

  private readReviews(db?: DatabaseSync): StudyReviewEvent[] {
    const { reviews } = readJsonFile(join(this.baseDir, 'reviews.json'), reviewsFileSchema, {
      version: 1,
      reviews: [],
    })
    if (db?.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'reviews'").get()) {
      for (const row of db.prepare('SELECT event FROM reviews ORDER BY rowid').all()) {
        reviews.push(studyReviewEventSchema.parse(JSON.parse(z.string().parse(row.event))))
      }
    }
    return reviews
  }

  listItems(): StudyItem[] {
    using db = existsSync(this.reviewsPath)
      ? new DatabaseSync(this.reviewsPath, { readOnly: true, timeout: 5000 })
      : undefined
    return mergeStudyState(this.readCaptures(), this.readReviews(db))
  }

  private updateLog(event?: StudyReviewEvent): StudyItem[] {
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 })
    writeFileSync(this.reviewsPath, '', { flag: 'a', mode: 0o600 })
    using db = new DatabaseSync(this.reviewsPath, { timeout: 5000 })
    db.exec('BEGIN IMMEDIATE')
    const captures = this.readCaptures()
    if (event) {
      if (!captures.some((item) => item.id === event.itemId && !item.deletedAt)) return []
      db.exec('CREATE TABLE IF NOT EXISTS reviews (event TEXT NOT NULL)')
      db.prepare('INSERT INTO reviews (event) VALUES (?)').run(JSON.stringify(event))
    }
    const items = mergeStudyState(captures, this.readReviews(db))
    this.writeAtomic(this.logPath, formatStudyMarkdown(items))
    db.exec('COMMIT')
    return items
  }

  summary(): StudySummary {
    return summarizeStudy(this.listItems(), this.logPath)
  }

  ensureMarkdown(): string {
    this.updateLog()
    return this.logPath
  }

  addCapture(
    input: Omit<StudyCapture, 'id' | 'createdAt' | 'deletedAt'> & {
      id?: string
      createdAt?: string
    },
  ): StudyItem {
    const capture = studyCaptureSchema.parse({
      ...input,
      id: input.id ?? randomUUID(),
      createdAt: input.createdAt ?? new Date().toISOString(),
    })
    const captures = this.readCaptures()
    this.writeAtomic(
      this.capturesPath,
      JSON.stringify({ version: 1, captures: [...captures, capture] }, null, 2),
    )
    const items = this.updateLog()
    const added = items.find((item) => item.id === capture.id)
    if (!added) throw new Error('Captured study item missing after merge')
    return added
  }

  deleteCapture(itemId: string): boolean {
    const captures = this.readCaptures()
    let updated = false
    const deletedAt = new Date().toISOString()
    const next = captures.map((capture) => {
      if (capture.id !== itemId || capture.deletedAt !== undefined) return capture
      updated = true
      return { ...capture, deletedAt }
    })
    if (!updated) return false
    this.writeAtomic(this.capturesPath, JSON.stringify({ version: 1, captures: next }, null, 2))
    this.updateLog()
    return true
  }

  recordReview(input: {
    itemId: string
    outcome: ReviewOutcome
    status?: StudyStatus
    note?: string
    reviewedAt?: string
  }): StudyItem | null {
    const event = studyReviewEventSchema.parse({
      id: randomUUID(),
      itemId: input.itemId,
      reviewedAt: input.reviewedAt ?? new Date().toISOString(),
      outcome: input.outcome,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    })
    const items = this.updateLog(event)
    return items.find((item) => item.id === input.itemId) ?? null
  }
}
