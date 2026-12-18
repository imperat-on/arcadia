"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { createSnapshotService } = require("../electron/snapshot-service")

test("snapshot cria, lista e restaura dados com backup", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-snapshots-"))
  const source = path.join(root, "source")
  const snapshots = path.join(root, "snapshots")
  const target = path.join(root, "target")
  fs.mkdirSync(source, { recursive: true })
  fs.writeFileSync(path.join(source, "save.dat"), "v1")
  try {
    const service = createSnapshotService({ snapshotsDir: snapshots, now: () => new Date("2026-01-01T00:00:00.000Z") })
    const created = service.create({ gameId: "steam:440", sourceDir: source, label: "Antes" })
    assert.equal(created.ok, true)
    assert.equal(created.snapshot.label, "Antes")
    assert.equal(service.list("steam:440").length, 1)
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, "old.dat"), "old")
    const restored = service.restore({ gameId: "steam:440", snapshotId: created.snapshot.id, targetDir: target })
    assert.equal(restored.ok, true)
    assert.equal(fs.readFileSync(path.join(target, "save.dat"), "utf8"), "v1")
    assert.equal(fs.existsSync(restored.backupPath), true)
    assert.equal(fs.readFileSync(path.join(restored.backupPath, "old.dat"), "utf8"), "old")
    assert.equal(service.remove({ gameId: "steam:440", snapshotId: created.snapshot.id }).ok, true)
    assert.equal(service.list("steam:440").length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("restauração aceita a pasta autorizada, vinculada à janela, ao jogo e à conta", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-snapshot-picker-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dirs = Object.fromEntries(["home", "tmp", "external", "different"].map((name) => [name, path.join(root, name)]))
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir)
  t.mock.method(os, "homedir", () => dirs.home)
  t.mock.method(os, "tmpdir", () => dirs.tmp)
  fs.writeFileSync(path.join(dirs.external, "save.dat"), "original")
  const service = createSnapshotService({ snapshotsDir: path.join(root, "snapshots") })
  const gameId = "steam:440"
  const { snapshot } = service.create({ gameId, sourceDir: dirs.external })
  const payload = { gameId, snapshotId: snapshot.id, targetDir: dirs.external }
  const owner = {}
  assert.equal(service.restore(payload, { owner, account: "alice" }).ok, false)
  assert.equal(service.authorizeTarget(gameId, dirs.external, owner, "alice").ok, true)
  assert.equal(service.restore(payload, { owner: {}, account: "alice" }).ok, false)
  assert.equal(service.restore(payload, { owner, account: "bob" }).ok, false)
  assert.equal(service.restore({ ...payload, gameId: "steam:441" }, { owner, account: "alice" }).ok, false)
  assert.equal(service.restore({ ...payload, targetDir: dirs.different }, { owner, account: "alice" }).ok, false)
  fs.writeFileSync(path.join(dirs.external, "save.dat"), "changed")
  const restored = service.restore(payload, { owner, account: "alice" })
  assert.equal(restored.ok, true)
  assert.equal(fs.readFileSync(path.join(dirs.external, "save.dat"), "utf8"), "original")
  assert.equal(fs.readFileSync(path.join(restored.backupPath, "save.dat"), "utf8"), "changed")
})

test("restauração em diretório novo não informa um backup inexistente", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-snapshot-new-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, "source")
  const target = path.join(root, "new")
  fs.mkdirSync(source)
  fs.writeFileSync(path.join(source, "save.dat"), "save")
  const service = createSnapshotService({ snapshotsDir: path.join(root, "snapshots") })
  const { snapshot } = service.create({ gameId: "steam:440", sourceDir: source })
  const restored = service.restore({ gameId: "steam:440", snapshotId: snapshot.id, targetDir: target })
  assert.equal(restored.ok, true)
  assert.equal(restored.backupPath, "")
  assert.equal(fs.readFileSync(path.join(target, "save.dat"), "utf8"), "save")
})

test("snapshot rejeita origem, versão e traversal inválidos", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-snapshots-"))
  try {
    const service = createSnapshotService({ snapshotsDir: path.join(root, "snapshots") })
    assert.deepEqual(service.create({ gameId: "steam:1", sourceDir: "/does/not/exist" }), { ok: false, error: "origem_invalida" })
    const link = path.join(root, "source-link")
    fs.symlinkSync(path.join(root, "missing"), link)
    assert.deepEqual(service.create({ gameId: "steam:1", sourceDir: link }), { ok: false, error: "origem_invalida" })
    assert.deepEqual(service.restore({ gameId: "steam:1", snapshotId: "../../etc", targetDir: path.join(root, "target") }), { ok: false, error: "snapshot_invalido" })
    assert.deepEqual(service.remove({ gameId: "steam:1", snapshotId: "missing" }), { ok: false, error: "snapshot_invalido" })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
