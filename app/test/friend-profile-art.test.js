"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const ts = require("typescript")
const source = fs.readFileSync(path.join(__dirname, "../src/components/desktop/friendProfileArt.ts"), "utf8")
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
const exportsObject = {}
vm.runInNewContext(output, { exports: exportsObject })
const { gameFromFriendProfile } = exportsObject
const plain = (value) => JSON.parse(JSON.stringify(value))

test("perfil de amigo usa capa e arte portátil entregues pelo servidor", () => {
  const game = gameFromFriendProfile({ appid: "steam:440", title: "Team Fortress 2", minutes: 60, cover: "https://cdn.example.test/tf2.jpg", hero: "https://cdn.example.test/tf2-hero.jpg" })
  assert.equal(game.launcher, "steam")
  assert.equal(game.id, "steam:440")
  assert.equal(game.appid, "440")
  assert.equal(game.cover, "https://cdn.example.test/tf2.jpg")
  assert.equal(game.hero, "https://cdn.example.test/tf2-hero.jpg")
})

test("jogo Steam sem capa remota reutiliza a capa local ou URL retrato conhecida", () => {
  const local = { id: "steam:570", title: "Dota 2", launcher: "steam", cover: "https://local.example.test/dota.jpg", launch_cmd: [] }
  assert.equal(gameFromFriendProfile({ appid: "steam:570", title: "Dota 2" }, local).cover, local.cover)
  assert.equal(gameFromFriendProfile({ appid: "570", title: "Dota 2" }).cover, "https://cdn.cloudflare.steamstatic.com/steam/apps/570/library_600x900.jpg")
  const profilePage = fs.readFileSync(path.join(__dirname, "../src/components/ps5-launcher/ProfilePage.tsx"), "utf8")
  assert.match(profilePage, /onError=\{\(\) => setSourceIndex/)
  assert.match(profilePage, /Math\.min\(current \+ 1, candidates\.length\)/)
  assert.match(profilePage, /!g\.hidden && \(readOnly \|\| g\.cover\)/)
})

test("IDs Epic, retrô e customizados não ganham capas Steam inventadas", () => {
  for (const [appid, launcher] of [["epic:AlanWake2", "epic"], ["retro:snes:123", "retro"], ["custom:local", "custom"]]) {
    const game = gameFromFriendProfile({ appid, title: "Jogo" })
    assert.equal(game.launcher, launcher)
    assert.equal(game.cover, "")
    assert.equal(game.appid, appid)
  }
})

test("capa local portátil tem prioridade sobre fallback e jogo não é instalável no perfil do amigo", () => {
  const local = { id: "steam:10", title: "Game", launcher: "steam", cover: "file:///local.jpg", launch_cmd: [] }
  const game = gameFromFriendProfile({ appid: "steam:10", title: "Game", cover: "https://cdn.example.test/game.jpg", minutes: 30 }, local)
  assert.equal(game.cover, "https://cdn.example.test/game.jpg")
  assert.equal(game.installed, false)
  assert.equal(game.playtime_minutes, 30)
})


test("fallback Steam prioriza header oficial e oferece hosts/assets redundantes", () => {
  const artPath = path.join(__dirname, "../src/components/ps5-launcher/steamArtwork.ts")
  const js = ts.transpileModule(fs.readFileSync(artPath, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const api = {}
  vm.runInNewContext(js, { exports: api })
  const urls = api.steamArtworkCandidates("steam:570")
  assert.equal(urls.length, 9)
  assert.ok(urls[0].endsWith("/570/header.jpg"))
  assert.ok(urls[1].includes("cdn.akamai.steamstatic.com"))
  assert.ok(urls[2].includes("shared.akamai.steamstatic.com"))
  assert.ok(urls[3].endsWith("/570/library_hero_2x.jpg"))
  assert.ok(urls[7].endsWith("/570/library_600x900.jpg"))
  assert.deepEqual(plain(api.steamArtworkCandidates("epic:game")), [])
})
