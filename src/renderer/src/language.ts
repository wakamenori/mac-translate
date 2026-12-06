const displayLanguage = new Intl.DisplayNames(['ja'], { type: 'language' })
export function languageName(code: string) {
  try {
    return displayLanguage.of(code) ?? code
  } catch {
    return code
  }
}
export const isEnglish = (code?: string | null) => code?.split('-')[0] === 'en'
