// Prova ponta a ponta do contador: sessão criada -> poll confirma -> encerra ->
// tempo aparece no overrides.json e na tela.
//
// Este teste existe porque as partes passavam isoladas e o número na tela
// continuava 0. Ele monta o caminho REAL (a mesma sequência de main.js, com as
// funções extraídas do arquivo), então uma quebra em qualquer elo aparece aqui.
"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

const main = fs.readFileSync(path.join(__dirname, "../electron/main.js"), "utf8")

function extrair(inicio, fim) {
  const a = main.indexOf(inicio)
  const b = main.indexOf(fim)
  assert.ok(a > 0 && b > a, `não achei o bloco ${inicio}`)
  return main.slice(a, b)
}

// Tudo o que o caminho de crédito toca.
const bloco = [
  extrair("function creditarSessaoParcial(", "const finalizarSessao = () => {"),
  extrair("const finalizarSessao = () => {", "const marcar = (rodando, forcar = false)"),
].join("\n")

test("sessão completa: launch grava, encerramento credita, tela recebe", () => {
  const agora = { t: 1_800_000_000_000 }
  let overrides = {}
  const enviados = []

  const snap = {
    gameId: "steam:3768760",
    startedAt: agora.t,
    ultimoSinalEm: agora.t,
    launchSession: null,
  }

  const ctx = {
    readConfig: () => ({}),
    caminhoConta: (f) => f,
    OVERRIDES: "overrides.json",
    readOverrides: () => overrides,
    setOverride: (_f, id, patch) => {
      const next = { ...(overrides[id] || {}), ...patch }
      for (const k of Object.keys(next)) {
        if (next[k] === null || next[k] === undefined) delete next[k]
      }
      overrides[id] = next
    },
    require: (id) => (id === "./supabase/biblioteca" ? { agendarPush() {} } : { log() {} }),
    win: { isDestroyed: () => false, webContents: { send: (canal, d) => enviados.push({ canal, ...d }) } },
    Date: { now: () => agora.t },
    Math,
    console,
    // Estado de sessão que o finalizarSessao lê/escreve.
    ultimoJogoAtivo: snap,
    jogoAtivo: snap,
    jogoEncerrando: null,
    lancamentoAtual: null,
    minimizarTimer: null,
    processoJogoVisto: false, // caminho de campo: nenhum tick confirmou o jogo
    postGameScript: "",
    grupoDoJogoVivo: () => false,
    marcar: () => {},
    pararCheckpoint: () => {},
    restaurarFocoArcadia: () => {},
    releaseLaunch: () => {},
    launchInFlight: false,
    enviarHorasDaSteam: () => {},
    spawn: () => ({ on() {}, unref() {} }),
    __getPodeCreditar: () => typeof podeCreditar !== "undefined" ? podeCreditar : undefined,
  }

  const api = vm.runInNewContext(`${bloco}\n;({ finalizarSessao, creditarSessaoParcial })`, ctx)

  // Jogou 25 minutos. O poll NUNCA confirmou o processo (o bug de campo).
  agora.t += 25 * 60_000
  snap.ultimoSinalEm = agora.t

  // Checkpoint também não rodou (o poll nunca viu o jogo).
  api.finalizarSessao()

  assert.deepEqual(
    overrides["steam:3768760"]?.playtime_added_seconds,
    25 * 60,
    "25 min de jogo devem virar 1500s mesmo sem o poll confirmar o processo",
  )
  const playtime = enviados.filter((e) => e.canal === "playtime:changed")
  assert.equal(playtime.length, 1, "a tela precisa saber do número novo")
  assert.equal(playtime[0].minutes, 25)
  assert.equal(playtime[0].gameId, "steam:3768760")
})

test("sessão sem nenhum tempo decorrido não grava nada", () => {
  const agora = { t: 1_800_000_000_000 }
  let overrides = {}
  const snap = {
    gameId: "steam:3768760",
    startedAt: agora.t,
    ultimoSinalEm: agora.t,
    launchSession: null,
  }
  const ctx = {
    readConfig: () => ({}),
    caminhoConta: (f) => f,
    OVERRIDES: "o.json",
    readOverrides: () => overrides,
    setOverride: (_f, id, patch) => { overrides[id] = { ...(overrides[id] || {}), ...patch } },
    require: () => ({ agendarPush() {} }),
    win: { isDestroyed: () => false, webContents: { send() {} } },
    Date: { now: () => agora.t },
    Math, console,
    ultimoJogoAtivo: snap, jogoAtivo: snap, jogoEncerrando: null,
    lancamentoAtual: null, minimizarTimer: null, processoJogoVisto: false,
    postGameScript: "", grupoDoJogoVivo: () => false, marcar: () => {},
    pararCheckpoint: () => {}, restaurarFocoArcadia: () => {},
    releaseLaunch: () => {}, launchInFlight: false,
    enviarHorasDaSteam: () => {}, spawn: () => ({ on() {}, unref() {} }),
  }
  const api = vm.runInNewContext(`${bloco}\n;({ finalizarSessao })`, ctx)
  api.finalizarSessao()
  assert.equal(overrides["steam:3768760"], undefined)
})
