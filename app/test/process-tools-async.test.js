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

test("a consulta Windows permite outros eventos, compartilha requisições e usa cache", async () => {
  const fs = require("node:fs")
  const vm = require("node:vm")
  const { EventEmitter } = require("node:events")
  let finish
  let spawns = 0
  const context = {
    module: { exports: {} },
    process: { platform: "win32" },
    Date,
    require: (name) => {
      assert.equal(name, "child_process")
      return {
        execFileSync: () => assert.fail("consulta bloqueou o event loop"),
        execFile: (_cmd, _args, _opts, callback) => { spawns++; finish = callback; return new EventEmitter() },
      }
    },
  }
  vm.runInNewContext(fs.readFileSync(require.resolve("../electron/process-tools"), "utf8"), context)
  const api = context.module.exports
  const first = api.isSteamGameRunningAsync()
  assert.equal(api.isSteamGameRunningAsync(), first)
  let settled = false
  first.then(() => { settled = true })
  await new Promise(setImmediate)
  assert.equal(settled, false)
  finish(null, "1")
  assert.equal(await first, true)
  assert.equal(await api.isSteamGameRunningAsync(), true)
  assert.equal(spawns, 1)
})

test("exports mantêm a versão síncrona (usada fora do poll)", () => {
  assert.equal(typeof pt.isSteamGameRunning, "function")
  assert.equal(typeof pt.isSteamGameRunningAsync, "function")
})
