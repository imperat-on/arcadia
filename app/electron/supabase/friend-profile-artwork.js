"use strict"

function storeArtworkForTitle(title, games) {
  const normalize = (value) => String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").trim().toLocaleLowerCase()
  const wanted = normalize(title)
  if (!wanted) return null
  const matches = (Array.isArray(games) ? games : []).filter((game) => {
    const candidate = normalize(game?.title)
    return candidate === wanted || candidate.startsWith(`${wanted}: `) || candidate.startsWith(`${wanted} - `)
  })
  return matches.length === 1 && matches[0].cover ? matches[0] : null
}

/** Preenche arte ausente ou legada no perfil público sem alterar a biblioteca do amigo. */
async function enrichFriendProfileArtwork(result, { steamItems, retroGame } = {}) {
  if (!result?.ok || !Array.isArray(result.games)) return result
  const games = result.games
  const steamIds = [...new Set(games
    .map((game) => String(game?.appid || "").match(/^steam:(\d+)$/)?.[1])
    .filter(Boolean))]
  let steamMap = new Map()
  if (steamIds.length && steamItems) {
    try {
      const response = await steamItems(steamIds)
      steamMap = response?.mapa instanceof Map ? response.mapa : new Map()
    } catch { /* o perfil segue com a arte que já veio do servidor */ }
  }

  const retroArt = new Map()
  if (retroGame) {
    await Promise.all(games.filter((game) => String(game?.appid || "").startsWith("retro:") && !game.cover && !game.hero && !game.icon)
      .map(async (game) => {
        try {
          const art = await retroGame(String(game.appid), String(game.title || ""))
          if (art && typeof art === "object") retroArt.set(game.appid, art)
        } catch { /* o perfil segue sem interromper por falha no catálogo */ }
      }))
  }

  return {
    ...result,
    games: games.map((game) => {
      const steamId = String(game?.appid || "").match(/^steam:(\d+)$/)?.[1]
      const art = steamId ? steamMap.get(steamId) : retroArt.get(game?.appid)
      if (!art) return game
      const cover = art.capa || art.cover
      const hero = art.heroi || art.hero
      return {
        ...game,
        ...(cover ? { cover } : {}),
        ...(hero ? { hero } : {}),
        ...(art.icon ? { icon: art.icon } : {}),
      }
    }),
  }
}

module.exports = { enrichFriendProfileArtwork, storeArtworkForTitle }
