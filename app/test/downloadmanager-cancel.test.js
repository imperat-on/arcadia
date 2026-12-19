"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const os = require("node:os")
const vm = require("node:vm")
const { EventEmitter } = require("node:events")

function fixture(t, { steamstore } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-cancel-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const calls = []
  const signals = []
  const children = []
  const context = {
    module: { exports: {} }, console, setTimeout, clearTimeout, setInterval, clearInterval,
    process: {
      platform: "linux", env: {},
      kill: (pid, signal) => {
        signals.push({ pid, signal })
        if (signal === "SIGKILL") queueMicrotask(() => {
          const child = children.find((c) => c.pid === -pid)
          child.exitCode = 137
          child.emit("close", 137, signal)
        })
      },
    },
    require: (name) => {
      if (name === "./steamstore" && steamstore) return steamstore
      if (name === "./runtime-paths") return { getDataDir: () => root }
      if (name === "./runners/download") return { RUNNERS_DIR: root, ensureLegendary: async () => {} }
      if (name === "child_process") return {
        spawn: (cmd, args) => {
          calls.push(args)
          const child = new EventEmitter()
          Object.assign(child, { pid: 100 + children.length, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter() })
          children.push(child)
          if (args[0] === "uninstall") queueMicrotask(() => child.emit("close", 0))
          return child
        },
        execFile: (_cmd, _args, _opts, callback) => callback?.(null, "0"),
      }
      return require(name.startsWith(".") ? path.resolve(__dirname, "../electron", name) : name)
    },
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../electron/downloadmanager.js"), "utf8"), context)
  return { root, api: context.module.exports, calls, signals, children }
}

test("cancelar Portal na fila preserva PortalReloaded e o download ativo", async (t) => {
  const {root, api, calls, signals} = fixture(t)
  await api.install({ appid: "epic:active", title: "Active" })
  const base = path.join(root, "games")
  const sibling = path.join(base, "PortalReloaded")
  fs.mkdirSync(sibling)
  fs.writeFileSync(path.join(sibling, "game.dat"), "installed")
  api.getQueue().push({ appid: "epic:portal", appName: "portal", title: "Portal", installPath: base, status: "paused" })
  api.resume("epic:portal")
  assert.equal(api.getQueue().find((it) => it.appid === "epic:portal").status, "queued")
  await api.cancel("epic:portal")
  assert.equal(fs.readFileSync(path.join(sibling, "game.dat"), "utf8"), "installed")
  assert.equal(calls.length, 1)
  assert.equal(signals.length, 0)
  assert.equal(api.getQueue()[0].status, "downloading")
})

test("cancelar Steam que nunca iniciou preserva a pasta já instalada", async (t) => {
  const {root, api, signals} = fixture(t)
  const base = path.join(root, "games")
  const installDir = path.join(base, "Portal")
  fs.mkdirSync(installDir, {recursive:true})
  fs.writeFileSync(path.join(installDir, "game.dat"), "installed")
  api.getQueue().push({ appid: "steam:400", appName: "400", engine: "steam", installPath: base, installDir, status: "queued" })
  await api.cancel("steam:400")
  assert.equal(fs.readFileSync(path.join(installDir, "game.dat"), "utf8"), "installed")
  assert.equal(signals.length, 0)
})

for (const existing of [false, true]) {
  test(`cancelamento de tarefa ativa preserva instalação prévia=${existing}`, async (t) => {
    const {root, api, calls, children} = fixture(t)
    const base = path.join(root, "games")
    const installDir = path.join(base, "Portal")
    if (existing) {
      fs.mkdirSync(installDir, {recursive:true})
      fs.writeFileSync(path.join(installDir, "game.dat"), "installed")
    }
    await api.install({ appid: "epic:portal", title: "Portal" })
    fs.mkdirSync(installDir, {recursive:true})
    children[0].stdout.emit("data", `Install path: ${installDir}\n`)
    await api.cancel("epic:portal")
    assert.equal(fs.existsSync(installDir), existing)
    assert.equal(calls.some((args) => args[0] === "uninstall"), !existing)
  })
}


test("preparação Steam reserva a fila e callbacks antigos não criam dois processos", async (t) => {
  const pending = []
  let prepared = 0
  const steamstore = {
    sanitizeInstallDir: (value) => value,
    getManifest: () => new Promise((resolve) => pending.push(resolve)),
    prepareDownload: () => { prepared++; return {ok:true, cmds:[{cmd:"dotnet",args:["depot"],depotId:"1"}]} },
  }
  const {root, api, calls} = fixture(t, { steamstore })
  await api.installSteam({appid:"400",title:"Portal",installdir:"Portal",steamDir:root})
  await api.install({appid:"epic:other",title:"Other"})
  assert.equal(calls.length,0)
  api.pause("steam:400")
  assert.equal(calls.length,1)
  await api.cancel("epic:other")
  api.resume("steam:400")
  assert.equal(pending.length,2)
  pending[0]({ok:true,depots:[{depotId:"1",size:10}]})
  await new Promise(setImmediate)
  assert.equal(prepared,0)
  pending[1]({ok:true,depots:[{depotId:"1",size:10}]})
  await new Promise(setImmediate)
  assert.equal(prepared,1)
  assert.equal(calls.length,2)
  api.pause("steam:400")
  api.killActive()
  await new Promise(setImmediate)
})
