"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const { enrichFriendProfileArtwork, storeArtworkForTitle } = require("../electron/supabase/friend-profile-artwork")

test("perfil de amigo substitui URL Steam legada pela arte atual do catálogo", async () => {
  const original = { ok: true, games: [{ appid: "steam:3751950", cover: "https://cdn.cloudflare.steamstatic.com/steam/apps/3751950/header.jpg" }] }
  const result = await enrichFriendProfileArtwork(original, {
    steamItems: async (ids) => ({ mapa: new Map([[ids[0], { capa: "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3751950/current/library_capsule.jpg", heroi: "https://example.test/hero.jpg" }]]) }),
  })
  assert.match(result.games[0].cover, /store_item_assets/)
  assert.equal(result.games[0].hero, "https://example.test/hero.jpg")
  assert.match(original.games[0].cover, /cdn\.cloudflare/)
})

test("perfil de amigo busca arte retrô só quando o RPC não trouxe imagem", async () => {
  let calls = 0
  const result = await enrichFriendProfileArtwork({ ok: true, games: [
    { appid: "retro:ps2:launchbox:3931", title: "Bully" },
    { appid: "retro:ps2:2", title: "Outro", cover: "https://example.test/existing.jpg" },
  ] }, {
    retroGame: async () => { calls++; return { cover: "https://images.launchbox-app.com/bully.jpg" } },
  })
  assert.equal(calls, 1)
  assert.equal(result.games[0].cover, "https://images.launchbox-app.com/bully.jpg")
  assert.equal(result.games[1].cover, "https://example.test/existing.jpg")
})

test("falha ao consultar arte mantém o perfil disponível", async () => {
  const original = { ok: true, games: [{ appid: "steam:123", title: "Game" }] }
  const result = await enrichFriendProfileArtwork(original, { steamItems: async () => { throw Error("offline") } })
  assert.deepEqual(result.games, original.games)
})

test("arte Steam retrô aceita edição claramente identificada e rejeita busca ambígua", () => {
  const results = [
    { title: "Bully: Scholarship Edition", cover: "https://cdn.example.test/bully.jpg" },
    { title: "Bully Online", cover: "https://cdn.example.test/other.jpg" },
  ]
  assert.equal(storeArtworkForTitle("Bully", results).cover, results[0].cover)
  assert.equal(storeArtworkForTitle("Bully", [...results, { title: "Bully: Anniversary Edition", cover: "https://cdn.example.test/another.jpg" }]), null)
  assert.equal(storeArtworkForTitle("Bully", [{ title: "Bully Online", cover: "https://cdn.example.test/other.jpg" }]), null)
})
