/** Dados de apresentação. Este cache nunca guarda sessão nem autoriza acesso. */
export interface PerfilOnline {
  username: string | null
  avatar_url: string | null
  display_name?: string | null
  summary?: string | null
  country?: string | null
  city?: string | null
  showcase?: string[]
  background_url?: string | null
  banner_url?: string | null
}

type ProfileStorage = Pick<Storage, "getItem" | "setItem">
const PREFIX = "arcadia.account-profile.v1."
const TEXT_FIELDS = ["username", "avatar_url", "display_name", "summary", "country", "city", "background_url", "banner_url"] as const

function storageOrDefault(storage?: ProfileStorage): ProfileStorage {
  return storage ?? window.localStorage
}

function sanitizeProfile(value: unknown): PerfilOnline | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  if (!("username" in source) || !("avatar_url" in source)) return null
  const profile: Record<string, unknown> = {}
  for (const field of TEXT_FIELDS) {
    const text = source[field]
    if (text === undefined) continue
    if (text !== null && (typeof text !== "string" || text.length > 32_768)) return null
    profile[field] = text
  }
  if (source.showcase !== undefined) {
    if (!Array.isArray(source.showcase) || source.showcase.length > 100 || source.showcase.some((item) => typeof item !== "string" || item.length > 1024)) return null
    profile.showcase = [...source.showcase]
  }
  return profile as unknown as PerfilOnline
}

export function readCachedProfile(userId: string, storage?: ProfileStorage): PerfilOnline | null {
  if (!userId) return null
  try {
    const raw = storageOrDefault(storage).getItem(PREFIX + encodeURIComponent(userId))
    if (!raw || raw.length > 400_000) return null
    const entry = JSON.parse(raw)
    if (entry?.version !== 1 || entry.userId !== userId) return null
    return sanitizeProfile(entry.profile)
  } catch {
    // Armazenamento indisponível/corrompido não pode bloquear a abertura.
    return null
  }
}

export function writeCachedProfile(userId: string, profile: PerfilOnline, storage?: ProfileStorage): void {
  if (!userId) return
  try {
    const safe = sanitizeProfile(profile)
    if (safe) storageOrDefault(storage).setItem(PREFIX + encodeURIComponent(userId), JSON.stringify({ version: 1, userId, profile: safe }))
  } catch {
    // Quota esgotada ou disco indisponível. O perfil continua em memória.
  }
}
