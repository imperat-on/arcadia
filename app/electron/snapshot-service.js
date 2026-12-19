"use strict"

const fsDefault = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")
const os = require("node:os")

const SNAPSHOT_VERSION = 2
const MAX_LABEL_LENGTH = 120

function safePart(value, fallback = "item") {
  const clean = String(value || "")
    .replace(/[^a-z0-9._-]/gi, "_")
    .replace(/^\.+$/, "")
    .slice(0, 160)
  return clean || fallback
}

function absoluteDirectory(value) {
  if (typeof value !== "string" || !value.trim()) return ""
  const resolved = path.resolve(value)
  return resolved === path.parse(resolved).root ? "" : resolved
}

function inside(parent, child) {
  const relative = path.relative(parent, child)
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function createSnapshotService({ snapshotsDir, fsImpl = fsDefault, now = () => new Date() } = {}) {
  if (!snapshotsDir) throw new Error("snapshotsDir é obrigatório")
  const root = path.resolve(snapshotsDir)
  const selectedTargets = new WeakMap()
  const backupTargets = new WeakMap()

  function existingDirectory(directory) {
    try {
      const stat = fsImpl.lstatSync(directory)
      return stat.isDirectory() && !stat.isSymbolicLink() ? fsImpl.realpathSync(directory) : ""
    } catch {
      return ""
    }
  }

  function validTarget(target) {
    if (!target || target === path.parse(target).root) return false
    const storage = existingDirectory(root) || root
    const home = existingDirectory(os.homedir()) || os.homedir()
    const temp = existingDirectory(os.tmpdir()) || os.tmpdir()
    return ![storage, home, temp].some((directory) => path.relative(directory, target) === "") &&
      !inside(storage, target) && !inside(target, storage) && !inside(target, home) && !inside(target, temp)
  }

  function authorizeTarget(gameId, directory, owner, account = null) {
    const target = existingDirectory(absoluteDirectory(directory))
    if (!gameId || !owner || !validTarget(target)) return { ok: false }
    selectedTargets.set(owner, { gameId: String(gameId), target, account })
    return { ok: true, path: target }
  }

  function gameDir(gameId) {
    return path.join(root, safePart(gameId, "unknown"))
  }

  function inventory(directory) {
    const files = []
    function visit(current, relative = "") {
      for (const name of fsImpl.readdirSync(current).sort()) {
        const entry = path.join(current, name)
        const key = relative ? `${relative}/${name}` : name
        const stat = fsImpl.lstatSync(entry)
        if (stat.isSymbolicLink()) throw new Error("snapshot_link_invalido")
        if (stat.isDirectory()) visit(entry, key)
        else if (stat.isFile()) files.push({ path: key, size: stat.size, sha256: crypto.createHash("sha256").update(fsImpl.readFileSync(entry)).digest("hex") })
        else throw new Error("snapshot_arquivo_invalido")
      }
    }
    visit(directory)
    return files
  }

  function readManifest(file) {
    try {
      const manifest = JSON.parse(fsImpl.readFileSync(file, "utf8"))
      if (
        ![1, SNAPSHOT_VERSION].includes(manifest?.version) ||
        (manifest.version === SNAPSHOT_VERSION && !Array.isArray(manifest.files)) ||
        typeof manifest.id !== "string" ||
        typeof manifest.gameId !== "string" ||
        typeof manifest.created_at !== "string"
      ) return null
      return {
        version: manifest.version,
        id: manifest.id,
        gameId: manifest.gameId,
        created_at: manifest.created_at,
        label: typeof manifest.label === "string" ? manifest.label : "",
        files: manifest.files,
        source_name: typeof manifest.source_name === "string" ? manifest.source_name : "",
      }
    } catch {
      return null
    }
  }

  function list(gameId) {
    const directory = gameDir(gameId)
    try {
      return fsImpl
        .readdirSync(directory, { withFileTypes: true })
        .map((entry) => {
          if (!entry.isDirectory()) return null
          return readManifest(path.join(directory, entry.name, "manifest.json"))
        })
        .filter((manifest) => manifest && manifest.gameId === String(gameId))
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
    } catch {
      return []
    }
  }

  function create({ gameId, sourceDir, label = "" } = {}) {
    const source = absoluteDirectory(sourceDir)
    let sourceStat
    try { sourceStat = source ? fsImpl.lstatSync(source) : null } catch { sourceStat = null }
    if (!gameId || !sourceStat || !sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
      return { ok: false, error: "origem_invalida" }
    }
    const safeGame = safePart(gameId, "unknown")
    const id = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
    const directory = path.join(root, safeGame, id)
    const temporary = `${directory}.tmp`
    try {
      fsImpl.mkdirSync(path.join(root, safeGame), { recursive: true })
      fsImpl.rmSync(temporary, { recursive: true, force: true })
      fsImpl.mkdirSync(temporary, { recursive: true })
      fsImpl.cpSync(source, path.join(temporary, "data"), {
        recursive: true,
        force: false,
        dereference: false,
        filter: (entry) => !fsImpl.lstatSync(entry).isSymbolicLink(),
      })
      const manifest = {
        version: SNAPSHOT_VERSION,
        id,
        gameId: String(gameId),
        created_at: now().toISOString(),
        label: String(label || "").trim().slice(0, MAX_LABEL_LENGTH),
        source_name: path.basename(source),
        files: inventory(path.join(temporary, "data")),
      }
      fsImpl.writeFileSync(path.join(temporary, "manifest.json"), JSON.stringify(manifest, null, 2))
      fsImpl.renameSync(temporary, directory)
      return { ok: true, snapshot: manifest }
    } catch (error) {
      try { fsImpl.rmSync(temporary, { recursive: true, force: true }) } catch {}
      return { ok: false, error: String(error.message || error) }
    }
  }

  function restore({ gameId, snapshotId, targetDir, backup = true } = {}, { owner, account = null } = {}) {
    const requested = absoluteDirectory(targetDir)
    const existing = existingDirectory(requested)
    const target = existing || requested
    const selected = owner && selectedTargets.get(owner)
    const allowed = owner
      ? Boolean(existing && selected?.account === account && selected.gameId === String(gameId) && path.relative(selected.target, target) === "")
      : Boolean(target && [os.homedir(), os.tmpdir()].some((directory) => inside(existingDirectory(directory) || directory, target)))
    const id = safePart(snapshotId, "")
    const directory = path.join(gameDir(gameId), id)
    if (!allowed || !validTarget(target) || !id || id !== snapshotId || !inside(root, directory)) {
      return { ok: false, error: "snapshot_invalido" }
    }
    const data = path.join(directory, "data")
    const manifest = readManifest(path.join(directory, "manifest.json"))
    if (!manifest || manifest.id !== id || manifest.gameId !== String(gameId)) {
      return { ok: false, error: "snapshot_invalido" }
    }
    if (!existingDirectory(data)) return { ok: false, error: "snapshot_sem_dados" }

    const temporary = `${target}.arcadia-restore-${crypto.randomUUID().slice(0, 8)}`
    let previousPath = ""
    let backupPath = ""
    try {
      if (fsImpl.existsSync(target) && !existing) return { ok: false, error: "snapshot_invalido" }
      fsImpl.rmSync(temporary, { recursive: true, force: true })
      fsImpl.cpSync(data, temporary, {
        recursive: true,
        force: false,
        dereference: false,
        filter: (entry) => !fsImpl.lstatSync(entry).isSymbolicLink(),
      })
      // Valida a cópia completa antes de mover os saves ativos. Snapshots legados
      // continuam legíveis, mas precisam conter pelo menos um arquivo regular.
      const copied = inventory(temporary)
      if (manifest.files !== undefined) {
        if (!Array.isArray(manifest.files) || JSON.stringify(copied) !== JSON.stringify(manifest.files)) throw new Error("snapshot_integridade_invalida")
      } else if (!copied.length) throw new Error("snapshot_sem_dados")
      if (fsImpl.existsSync(target)) {
        const suffix = crypto.randomUUID().slice(0, 8)
        previousPath = backup ? `${target}.arcadia-backup-${Date.now()}-${suffix}` : `${target}.arcadia-rollback-${suffix}`
        fsImpl.renameSync(target, previousPath)
        if (backup) backupPath = previousPath
      }
      fsImpl.renameSync(temporary, target)
      if (previousPath && !backup) {
        try { fsImpl.rmSync(previousPath, { recursive: true, force: true }) } catch {}
      }
      if (owner && backupPath) backupTargets.set(owner, { account, gameId: String(gameId), path: backupPath })
      return { ok: true, backupPath, snapshot: manifest }
    } catch (error) {
      try { fsImpl.rmSync(temporary, { recursive: true, force: true }) } catch {}
      // If the final rename failed, put the previous save back before exposing
      // the error. A failed restore must never leave the user's target absent.
      if (previousPath && !fsImpl.existsSync(target) && fsImpl.existsSync(previousPath)) {
        try { fsImpl.renameSync(previousPath, target) } catch {}
      }
      return { ok: false, error: String(error.message || error), backupPath: backupPath && fsImpl.existsSync(backupPath) ? backupPath : "" }
    }
  }

  function remove({ gameId, snapshotId } = {}) {
    const id = safePart(snapshotId, "")
    const directory = path.join(gameDir(gameId), id)
    const manifest = readManifest(path.join(directory, "manifest.json"))
    if (!id || !inside(root, directory) || !manifest || manifest.gameId !== String(gameId)) {
      return { ok: false, error: "snapshot_invalido" }
    }
    try {
      fsImpl.rmSync(directory, { recursive: true, force: true })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error.message || error) }
    }
  }

  function backupFor(gameId, owner, account = null) {
    const record = owner && backupTargets.get(owner)
    return record?.account === account && record.gameId === String(gameId) && existingDirectory(record.path) === record.path ? record.path : ""
  }

  return { create, list, restore, remove, authorizeTarget, backupFor, safePart }
}

module.exports = { SNAPSHOT_VERSION, createSnapshotService, safePart }
