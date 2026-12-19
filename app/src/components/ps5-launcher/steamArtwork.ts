/** URLs oficiais alternativas para capas Steam. O header da loja é publicado
 * para mais appids que a capsule vertical, por isso tem prioridade. */
export function steamArtworkCandidates(rawAppId: string): string[] {
  const appid = String(rawAppId || "").replace(/^steam:/, "")
  if (!/^\d+$/.test(appid)) return []
  return [
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/header.jpg`,
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_hero_2x.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/library_hero_2x.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_hero.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/library_hero.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`,
  ]
}
