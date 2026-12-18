// O contador não pode depender só da detecção de "jogo fechou".
//
// Bug de campo: jogo fechado, `overrides.json` sem nenhuma entrada de tempo, e a
// tela presa em "0min" — o crédito era feito uma única vez, no encerramento, e
// nenhum caminho até ali gravou nada. Agora há checkpoint a cada minuto, e este
// teste trava três propriedades dele: grava, não conta duas vezes, e sobrevive
// ao encerramento.
"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

const main = fs.readFileSync(path.join(__dirname, "../electron/main.js"), "utf8")

const comeco = main.indexOf("function creditarSessaoParcial(")
const fim = main.indexOf("const finalizarSessao = () => {")
assert.ok(comeco > 0 && fim > comeco, "achei o bloco de crédito de sessão")
const bloco = main.slice(comeco, fim)

function montar({ agoraRef = { t: 1_800_000_000_000 }, inicial = {}, desativado = false } = {}) {
  let overrides = JSON.parse(JSON.stringify(inicial))
  const enviados = []
  const arquivos = []
  const ctx = {
    readConfig: () => ({ disable_playtime_tracking: desativado }),
    caminhoConta: (f) => f,
    OVERRIDES: "overrides.json",
    readOverrides: () => overrides,
    setOverride: (arquivo, id, patch) => {
      arquivos.push(arquivo)
      const next = { ...(overrides[id] || {}), ...patch }
      for (const k of Object.keys(next)) {
        if (next[k] === null || next[k] === undefined) delete next[k]
      }
      overrides[id] = next
    },
    require: () => ({ agendarPush() {} }),
    win: { isDestroyed: () => false, webContents: { send: (_c, d) => enviados.push(d) } },
    Date: { now: () => agoraRef.t },
    Math,
    console,
  }
  const creditar = vm.runInNewContext(`${bloco}\ncreditarSessaoParcial`, ctx)
  return { creditar, overrides: () => overrides, enviados, arquivos, agoraRef }
}

const GAME = "steam:3768760"

test("checkpoint grava o tempo e envia o total para a tela", () => {
  const m = montar()
  const snap = { gameId: GAME, startedAt: m.agoraRef.t - 120_000, ultimoSinalEm: m.agoraRef.t }
  const s = m.creditar(snap)
  assert.equal(s, 120)
  assert.equal(m.overrides()[GAME].playtime_added_seconds, 120)
  assert.equal(m.enviados[0].gameId, GAME)
  assert.equal(m.enviados[0].minutes, 2)
})

test("checkpoint move o marco: dois créditos seguidos não contam duas vezes", () => {
  const m = montar()
  const snap = { gameId: GAME, startedAt: m.agoraRef.t - 120_000, ultimoSinalEm: m.agoraRef.t }
  m.creditar(snap) // 120s
  // Avança 60s de jogo
  m.agoraRef.t += 60_000
  snap.ultimoSinalEm = m.agoraRef.t
  assert.equal(m.creditar(snap), 60)
  assert.equal(m.overrides()[GAME].playtime_added_seconds, 180, "120 + 60, não 120 + 180")
})

test("checkpoint curto não grava (evita escrita a cada tick)", () => {
  const m = montar()
  const snap = { gameId: GAME, startedAt: m.agoraRef.t - 10_000, ultimoSinalEm: m.agoraRef.t }
  assert.equal(m.creditar(snap, { final: false }), 0)
  assert.equal(m.overrides()[GAME], undefined)
})

test("crédito final aceita sessão curta de 10s", () => {
  const m = montar()
  const snap = { gameId: GAME, startedAt: m.agoraRef.t - 10_000, ultimoSinalEm: m.agoraRef.t }
  assert.equal(m.creditar(snap, { final: true }), 10)
})

test("checkpoint após encerramento soma ao total já gravado", () => {
  // Sessão 1: 5 min por checkpoint. Sessão 2: 3 min. Total 8 min.
  const m = montar()
  const s1 = { gameId: GAME, startedAt: m.agoraRef.t - 300_000, ultimoSinalEm: m.agoraRef.t }
  m.creditar(s1)
  m.agoraRef.t += 1000
  const s2 = { gameId: GAME, startedAt: m.agoraRef.t - 180_000, ultimoSinalEm: m.agoraRef.t }
  m.creditar(s2)
  assert.equal(m.overrides()[GAME].playtime_added_seconds, 480)
})

test("campo legado em minutos é absorvido sem duplicar", () => {
  const m = montar({ inicial: { [GAME]: { playtime_added_minutes: 30 } } })
  const snap = { gameId: GAME, startedAt: m.agoraRef.t - 60_000, ultimoSinalEm: m.agoraRef.t }
  m.creditar(snap)
  assert.equal(m.overrides()[GAME].playtime_added_minutes, undefined)
  assert.equal(m.overrides()[GAME].playtime_added_seconds, 30 * 60 + 60)
})

test("opção desativada impede crédito final e checkpoint", () => {
  const m = montar({ desativado: true })
  const snap = { gameId: GAME, startedAt: m.agoraRef.t - 120_000, ultimoSinalEm: m.agoraRef.t }
  assert.equal(m.creditar(snap), 0)
  assert.equal(m.creditar(snap, { final: true }), 0)
  assert.deepEqual(m.arquivos, [])
  assert.deepEqual(m.enviados, [])
})

test("crédito fica no perfil que iniciou o jogo após troca de conta", () => {
  const m = montar()
  const snap = { gameId: GAME, startedAt: m.agoraRef.t - 120_000, ultimoSinalEm: m.agoraRef.t, playtimeFile: "perfil-original.json" }
  assert.equal(m.creditar(snap, { final: true }), 120)
  assert.deepEqual(m.arquivos, ["perfil-original.json"])
  assert.deepEqual(m.enviados, [])
})
