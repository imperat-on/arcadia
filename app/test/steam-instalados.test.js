"use strict"

// Detecção de jogo instalado pela Steam, em QUALQUER biblioteca/SSD.
//
// Regressão que este teste trava: o app só marcava `installed: true` para o que
// ele mesmo baixava (pending_games.json). Jogo instalado direto pela Steam — em
// C:, em D:\SteamLibrary, em qualquer pasta — continuava aparecendo como não
// instalado, e a página só oferecia "Baixar". Além disso `steamLibraries()` só
// tinha caminhos de Linux e no Windows devolvia só a biblioteca principal.

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

const sp = require(path.join(__dirname, "..", "electron", "steam-path.js"))
const store = require(path.join(__dirname, "..", "electron", "steamstore.js"))

function acf({ appid, name, installdir, state = 4, size = 0 }) {
  return [
    '"AppState"',
    "{",
    `\t"appid"\t\t"${appid}"`,
    `\t"name"\t\t"${name}"`,
    `\t"StateFlags"\t\t"${state}"`,
    `\t"installdir"\t\t"${installdir}"`,
    `\t"SizeOnDisk"\t\t"${size}"`,
    "}",
    "",
  ].join("\n")
}

function montar() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-instalados-"))
  const principal = path.join(temp, "Steam")
  const extra = path.join(temp, "SteamLibrary")
  fs.mkdirSync(path.join(principal, "steamapps", "common", "Portal"), { recursive: true })
  fs.mkdirSync(path.join(extra, "steamapps", "common", "007 First Light"), { recursive: true })

  fs.writeFileSync(
    path.join(principal, "steamapps", "appmanifest_400.acf"),
    acf({ appid: 400, name: "Portal", installdir: "Portal", size: 4 * 1024 ** 3 }),
  )
  // Segunda biblioteca: era exatamente esta que se perdia no Windows.
  fs.writeFileSync(
    path.join(extra, "steamapps", "appmanifest_3768760.acf"),
    acf({
      appid: 3768760,
      name: "007 First Light",
      installdir: "007 First Light",
      size: 57296773253,
    }),
  )
  fs.writeFileSync(
    path.join(principal, "steamapps", "libraryfolders.vdf"),
    [
      '"libraryfolders"',
      "{",
      '\t"0"',
      "\t{",
      `\t\t"path"\t\t"${principal.replace(/\\/g, "\\\\")}"`,
      "\t}",
      '\t"1"',
      "\t{",
      `\t\t"path"\t\t"${extra.replace(/\\/g, "\\\\")}"`,
      "\t}",
      "}",
      "",
    ].join("\n"),
  )
  return { temp, principal, extra }
}

test("varre o .acf de todas as bibliotecas, não só da principal", () => {
  const { temp, principal, extra } = montar()
  const antes = process.env.STEAM_DIR
  process.env.STEAM_DIR = principal
  try {
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    const mapa = store.steamInstalledApps({ fresco: true })

    assert.ok(mapa.has("400"), "acha o jogo da biblioteca principal")
    const jogo = mapa.get("3768760")
    assert.ok(jogo, "acha o jogo da biblioteca extra (o bug)")
    assert.equal(jogo.name, "007 First Light")
    assert.equal(jogo.path, path.join(extra, "steamapps", "common", "007 First Light"))
    assert.equal(jogo.state_flags, 4, "lê o StateFlags")
    assert.equal(jogo.arcadia, false, "não confunde com download do Arcadia")
  } finally {
    if (antes === undefined) delete process.env.STEAM_DIR
    else process.env.STEAM_DIR = antes
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test("steamLibraries inclui as bibliotecas extras e reporta espaço livre", () => {
  const { temp, principal, extra } = montar()
  const antes = process.env.STEAM_DIR
  process.env.STEAM_DIR = principal
  try {
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    const libs = store.steamLibraries()
    const caminhos = libs.map((l) => l.path)
    assert.ok(caminhos.includes(path.join(principal, "steamapps")), "biblioteca principal")
    assert.ok(caminhos.includes(path.join(extra, "steamapps")), "biblioteca do outro disco/SSD")
    for (const l of libs) {
      assert.equal(typeof l.free, "number", `free numérico em ${l.path}`)
      assert.ok(l.free >= 0)
    }
  } finally {
    if (antes === undefined) delete process.env.STEAM_DIR
    else process.env.STEAM_DIR = antes
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test("gameInstallDir resolve o caminho real do jogo na biblioteca extra", () => {
  const { temp, principal, extra } = montar()
  const antes = process.env.STEAM_DIR
  process.env.STEAM_DIR = principal
  try {
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    const dir = store.gameInstallDir({ id: "steam:3768760", launcher: "steam" })
    assert.equal(dir, path.join(extra, "steamapps", "common", "007 First Light"))
  } finally {
    if (antes === undefined) delete process.env.STEAM_DIR
    else process.env.STEAM_DIR = antes
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test("carimbo muda quando um .acf aparece, para invalidar o cache da biblioteca", () => {
  const { temp, principal, extra } = montar()
  const antes = process.env.STEAM_DIR
  process.env.STEAM_DIR = principal
  try {
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    const antesCarimbo = store.carimboInstalados()
    fs.writeFileSync(
      path.join(extra, "steamapps", "appmanifest_730.acf"),
      acf({ appid: 730, name: "Counter-Strike 2", installdir: "Counter-Strike Global Offensive" }),
    )
    store.invalidarInstalados()
    const depoisCarimbo = store.carimboInstalados()
    assert.notEqual(antesCarimbo, depoisCarimbo, "carimbo reflete a instalação nova")
    assert.ok(depoisCarimbo.includes("730"))
  } finally {
    if (antes === undefined) delete process.env.STEAM_DIR
    else process.env.STEAM_DIR = antes
    sp.invalidarCacheSteam()
    store.invalidarInstalados()
    fs.rmSync(temp, { recursive: true, force: true })
  }
})
