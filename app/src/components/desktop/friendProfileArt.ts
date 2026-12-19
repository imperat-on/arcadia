import type { Game } from "../ps5-launcher/types"

export interface FriendProfileGame {
  appid: string
  title: string
  minutes?: number
  cover?: string | null
  hero?: string | null
  icon?: string | null
}

export function gameFromFriendProfile(item: FriendProfileGame, local?: Game): Game {
  const id = String(item.appid || "")
  const steamMatch = id.match(/^(?:steam:)?(\d+)$/)
  const launcher = local?.launcher || (steamMatch ? "steam" : id.startsWith("epic:") ? "epic" : id.startsWith("retro:") ? "retro" : "custom")
  const appid = steamMatch?.[1] || id
  const cover = item.cover || local?.cover || (steamMatch ? `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900.jpg` : "")
  return {
    ...(local || {}),
    id: local?.id || id,
    appid,
    title: item.title || local?.title || id,
    launcher,
    installed: false,
    cover,
    ...(item.hero ? { hero: item.hero } : {}),
    ...(item.icon ? { icon: item.icon } : {}),
    playtime_minutes: Number(item.minutes || 0),
  } as Game
}
