// Testes do contador de horas: sessão curta conta, tempo parado não.
//
// Dois bugs reais que estes testes travam:
//   1. `Math.round(ms/60000)` + `if (min >= 1)` descartava toda sessão de até
//      30 segundos — jogar em sessões curtas registrava ZERO;
//   2. a duração era `agora - startedAt`, então um encerramento tardio (app
//      aberto com o jogo fechado, máquina dormindo) creditava horas fantasma.
"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const vm = require("node:vm")

const main = fs.readFileSync(path.join(__dirname, "../electron/main.js"), "utf8")

// Extrai o bloco de finalizarSessao + a função de crédito que ele usa.
// O crédito mora em creditarSessaoParcial; extrair só finalizarSessao deixaria
// a chamada órfã e o teste passaria a medir outra coisa.
const inicioCredito = main.indexOf("function creditarSessaoParcial(")
const inicio = main.indexOf("const finalizarSessao = () => {")
const fim = main.indexOf("const marcar = (rodando, forcar = false)")
assert.ok(inicioCredito > 0 && inicio > 0 && fim > inicio, "achei os blocos de sessão")
const bloco = main.slice(inicioCredito, inicio) + main.slice(inicio, fim)

function rodar({ duracaoMs, ultimoSinalAtrasMs, minutosLegado = 0 }) {
  const agora = 1_800_000_000_000
  let overrides = minutosLegado
    ? { "steam:570": { playtime_added_minutes: minutosLegado } }
    : {}
  const snap = {
    gameId: "steam:570",
    startedAt: agora - duracaoMs,
    ultimoSinalEm: agora - (ultimoSinalAtrasMs ?? 0),
    launchSession: null,
  }

  const finalizar = vm.runInNewContext(
    `${bloco}\nfinalizarSessao`,
    {
      ultimoJogoAtivo: snap,
      jogoAtivo: snap,
      jogoEncerrando: null,
      lancamentoAtual: null,
      minimizarTimer: null,
      processoJogoVisto: true,
      postGameScript: "",
      caminnhoConta: (f) => f,
      readConfig: () => ({}),
      caminhoConta: (f) => f,
      OVERRIDES: "overrides.json",
      grupoDoJogoVivo: () => false,
      marcar: () => {},
      restaurarFocoArcadia: () => {},
      releaseLaunch: () => {},
      launchInFlight: false,
      readOverrides: () => overrides,
      setOverride: (_f, id, patch) => {
        const atual = overrides[id] || {}
        const next = { ...atual, ...patch }
        for (const k of Object.keys(next)) {
          if (next[k] === null || next[k] === undefined) delete next[k]
        }
        overrides[id] = next
      },
      require: (id) => {
        if (id === "./supabase/biblioteca") return { agendarPush() {} }
        if (id === "./debug") return { log() {} }
        return {}
      },
      enviarHorasDaSteam: () => {},
      win: { isDestroyed: () => false, webContents: { send() {} } },
      spawn: () => ({ on() {}, unref() {} }),
      Date: { now: () => agora },
      console,
      Math,
    },
  )

  finalizar()
  return overrides["steam:570"] || {}
}

test("sessão de 45 segundos é contada (antes virava 0 por arredondamento)", () => {
  const o = rodar({ duracaoMs: 45_000, ultimoSinalAtrasMs: 0 })
  assert.equal(o.playtime_added_seconds, 45, "45s devem ser creditados")
})

test("sessão curta não é descartada: várias somam", () => {
  assert.equal(rodar({ duracaoMs: 25_000 }).playtime_added_seconds, 25)
})

test("tempo sem jogo rodando não é creditado (duração usa o último sinal)", () => {
  // Sessão armada há 3h, mas o jogo só existiu nos primeiros 5 min: o último
  // sinal ficou 2h55 atrás. Antes, `agora - startedAt` creditava as 3 horas.
  const o = rodar({ duracaoMs: 3 * 3600_000, ultimoSinalAtrasMs: 2 * 3600_000 + 55 * 60_000 })
  assert.equal(o.playtime_added_seconds, 300, "credita só os 5 min com jogo vivo")
})

test("campo legado em minutos é migrado para segundos, sem contar duas vezes", () => {
  const o = rodar({ duracaoMs: 60_000, minutosLegado: 90 })
  assert.equal(o.playtime_added_minutes, undefined, "campo em minutos sai na migração")
  assert.equal(o.playtime_added_seconds, 90 * 60 + 60, "90 min antigos + 1 min novo")
})

test("sessão abaixo de 10s não polui o acumulador", () => {
  const o = rodar({ duracaoMs: 3_000 })
  assert.equal(o.playtime_added_seconds, undefined)
})
