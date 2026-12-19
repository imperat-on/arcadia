"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const main = fs.readFileSync(path.join(__dirname, "../electron/main.js"), "utf8")

test("atualização agenda relaunch preservando argumentos antes de sair", async () => {
  const start = main.indexOf('  ipcMain.handle("update:apply",')
  const end = main.indexOf("\n  // Canal empacotado", start)
  let handler
  const calls = []
  const args = ["electron", "/app", "--no-sandbox", "--force-desktop"]
  const context = {
    ipcMain: { handle: (name, fn) => { assert.equal(name, "update:apply"); handler = fn } },
    updater: { aplicar: async () => ({ ok: true, sha: "abcdef0" }) },
    BrowserWindow: { fromWebContents: () => null },
    app: {
      relaunch: (options) => calls.push({ relaunch: Array.from(options.args) }),
      quit: () => calls.push({quit:true}),
    },
    process: { argv: args },
  }
  vm.runInNewContext(main.slice(start, end), context)
  const result = await handler({sender:{}})
  assert.equal(result.reiniciou, true)
  assert.deepEqual(calls, [{relaunch:args.slice(1)}, {quit:true}])
  context.updater.aplicar = async () => ({ ok: false, error: "build falhou" })
  calls.length = 0
  assert.equal((await handler({sender:{}})).ok, false)
  assert.equal(calls.length, 0)
  context.updater.aplicar = async () => ({ok:true})
  context.app.relaunch = () => { throw new Error("relaunch failed") }
  assert.equal((await handler({sender:{}})).reiniciou, false)
  assert.equal(calls.length, 0)
})

test("isolamento do Electron é configurado antes do lock de instância", () => {
  const start = main.indexOf("if (process.env.ARCADIA_DATA_DIR) {")
  const end = main.indexOf("const lockUnico", start)
  const calls = []
  vm.runInNewContext(main.slice(start, end), {
    process: {env:{ARCADIA_DATA_DIR:"/test/data"}},
    app: { setPath: (name, value) => calls.push([name, value]) },
    require: (name) => name === "./runtime-paths" ? {getDataDir:()=>"/test/data"} : name === "fs" ? {mkdirSync(){}} : require(name),
  })
  assert.deepEqual(calls, [["userData",path.join("/test/data", "electron")],["sessionData",path.join("/test/data", "electron")]])
})

test("poll Steam Linux mantém o último sinal durante uma sessão de 30 minutos", () => {
  const start = main.indexOf('        execFile("pgrep", ["-f", PADRAO_JOGO], (err) => {')
  const end = main.indexOf("\n      }\n    }", start)
  const snap = {startedAt:1_800_000_000_000, ultimoSinalEm:1_800_000_000_000}
  const time = {now:snap.startedAt}
  let alive = true
  let confirmed = 0
  let absent = 0
  const context = {
    execFile: (_cmd, _args, callback) => callback(alive ? null : new Error("absent")),
    PADRAO_JOGO: "steamapps", runningGameGeneration:1, generation:1, runningGameInterval:1,
    processoJogoVisto:false, ultimoJogoAtivo:snap, jogoAtivo:null, jogoEncerrando:null,
    sessaoArmadaEm:time.now, MAX_INICIO_STEAM_MS:60_000, Date:{now:()=>time.now},
    sinalDeVida:0, marcar:(value)=>{if(value)confirmed++}, finalizarSeAusente:()=>absent++,
  }
  const tick = () => vm.runInNewContext(main.slice(start,end),context)
  for(let minutes=1;minutes<=30;minutes++) { time.now=snap.startedAt+minutes*60_000; tick() }
  assert.equal(confirmed,30)
  assert.equal(snap.ultimoSinalEm-snap.startedAt,1_800_000)
  assert.equal(snap.maxSessionMs,1_800_000)
  alive=false
  time.now+=3000
  tick()
  assert.equal(absent,1)
  assert.equal(snap.ultimoSinalEm-snap.startedAt,1_800_000)
})
