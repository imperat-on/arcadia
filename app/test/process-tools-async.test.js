// A checagem de jogo Steam no Windows não pode bloquear o main process.
//
// O sintoma real: `isSteamGameRunning` usava `execFileSync` (~350ms medidos) e
// era chamado a cada 3s no poll de sessão — a janela do Arcadia congelava
// enquanto o jogo rodava. A versão assíncrona existe para isso, e este teste
// prova duas coisas: ela RESPONDE (não cai no catch por API faltando) e o event
// loop continua girando durante a leitura.
"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")

const pt = require("../electron/process-tools")

test("a checagem assíncrona resolve com boolean de verdade", async () => {
  const r = await pt.isSteamGameRunningAsync()
  assert.equal(typeof r, "boolean", "resolve boolean, não undefined")
})

test("a checagem assíncrona não bloqueia o event loop", async () => {
  // Sem cache: a primeira chamada real spawna o PowerShell.
  pt.__resetSteamGameCache?.()
  let ticks = 0
  const iv = setInterval(() => ticks++, 10)
  await pt.isSteamGameRunningAsync()
  clearInterval(iv)
  assert.ok(
    ticks > 3,
    `event loop girou durante a leitura (ticks=${ticks}); se for 0, a chamada bloqueou`,
  )
})

test("chamadas dentro da janela de cache não spawnam de novo", async () => {
  pt.__resetSteamGameCache?.()
  const t = Date.now()
  await pt.isSteamGameRunningAsync()
  const primeira = Date.now() - t
  const t2 = Date.now()
  await pt.isSteamGameRunningAsync()
  const segunda = Date.now() - t2
  // Em cache é praticamente instantâneo; a primeira paga o custo do processo.
  assert.ok(segunda < Math.max(50, primeira / 2), `cache deveria evitar o spawn (${segunda}ms vs ${primeira}ms)`)
})

test("exports mantêm a versão síncrona (usada fora do poll)", () => {
  assert.equal(typeof pt.isSteamGameRunning, "function")
  assert.equal(typeof pt.isSteamGameRunningAsync, "function")
})
