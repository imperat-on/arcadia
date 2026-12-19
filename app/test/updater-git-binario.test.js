"use strict"

// `updater.estado()` nunca pode lançar — o IPC `update:state` transforma uma
// rejeição num diálogo "Error invoking remote method 'update:state'", que o
// renderer mostra como se fosse falha de lançamento de jogo.
//
// Regressão real: `execFile("git", ...)` lança EPERM de forma SÍNCRONA quando o
// `git` do PATH existe mas não pode ser spawnado (shim de MSYS/ucrt64, AV,
// instalação quebrada). O throw escapava do executor da Promise.

const test = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")
const fs = require("node:fs")
const os = require("node:os")
const { execFileSync } = require("node:child_process")

const updater = require(path.join(__dirname, "..", "electron", "updater.js"))

test("estado() devolve objeto, nunca rejeita, mesmo com git inutilizável", async () => {
  const antes = process.env.ARCADIA_GIT
  // Caminho que existe como string mas não é executável: reproduz o EPERM.
  process.env.ARCADIA_GIT = path.join(__dirname, "fixture-git-inexistente")
  try {
    const r = await updater.estado()
    assert.equal(typeof r, "object", "estado() devolveu objeto")
    assert.ok(r !== null)
    assert.equal(typeof r.podeAtualizar, "boolean")
    // Bloqueado é resposta válida; rejeição não é.
    if (!r.podeAtualizar) assert.equal(typeof r.motivo, "string")
  } finally {
    if (antes === undefined) delete process.env.ARCADIA_GIT
    else process.env.ARCADIA_GIT = antes
  }
})

test("o fonte não chama execFile('git') direto pelo PATH", () => {
  const fonte = fs.readFileSync(path.join(__dirname, "..", "electron", "updater.js"), "utf8")
  // O binário passa por gitBin(); um `run("git", ...)` cru voltaria o EPERM.
  assert.ok(!/run\(\s*["']git["']/.test(fonte), "execFile não usa 'git' literal")
  assert.ok(/function gitBin\(/.test(fonte), "existe resolução de binário")
  assert.ok(/ARCADIA_GIT/.test(fonte), "override explícito disponível")
})

test("run() de binário inexistente devolve erro, não lança", async () => {
  const fonte = fs.readFileSync(path.join(__dirname, "..", "electron", "updater.js"), "utf8")
  // O try/catch síncrono em volta do execFile é o que impede o throw de escapar.
  assert.ok(
    /try\s*\{[^}]*execFile\(/s.test(fonte),
    "execFile está dentro de try (throw síncrono)",
  )
})

function fixture(t) {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-updater-"))
  t.after(() => fs.rmSync(raiz, { recursive: true, force: true }))
  const remoto = path.join(raiz, "upstream")
  const clone = path.join(raiz, "clone")
  fs.mkdirSync(path.join(remoto, "app"), { recursive: true })
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  git(remoto, "init", "-b", "master")
  git(remoto, "config", "user.email", "fixture@example.invalid")
  git(remoto, "config", "user.name", "Arcadia Test")
  git(remoto, "config", "commit.gpgsign", "false")
  fs.writeFileSync(path.join(remoto, "app", "package.json"), JSON.stringify({
    name: "arcadia-updater-fixture",
    version: "1.0.0",
    scripts: { build: "node build.js" },
  }))
  const buildScript = (version) => `const fs = require("node:fs"); fs.mkdirSync("dist", {recursive:true}); fs.writeFileSync("dist/index.html", "${version}")`
  fs.writeFileSync(path.join(remoto, "app", "build.js"), buildScript("v1"))
  git(remoto, "add", "app")
  git(remoto, "commit", "-m", "Initial package")
  git(raiz, "clone", remoto, clone)
  fs.mkdirSync(path.join(clone, "app", "dist"))
  fs.writeFileSync(path.join(clone, "app", "dist", "index.html"), "v1")
  fs.mkdirSync(path.join(clone, "app", "node_modules"))
  fs.writeFileSync(path.join(clone, "app", "node_modules", "existing"), "keep")

  const pastaElectron = path.join(clone, "app", "electron")
  fs.mkdirSync(pastaElectron)
  fs.copyFileSync(path.join(__dirname, "..", "electron", "updater.js"), path.join(pastaElectron, "updater.js"))
  fs.writeFileSync(path.join(pastaElectron, "httpfetch.js"), "exports.fetchRede = () => { throw Error('sem rede no teste') }")
  const isolado = require(path.join(pastaElectron, "updater.js"))
  return { raiz, remoto, clone, git, isolado, buildScript }
}

test("aplicar prepara o build antes de avançar e calcula dependências pelos commits", { timeout: 30000 }, async (t) => {
  const {remoto, clone, git, isolado, buildScript} = fixture(t)
  fs.writeFileSync(path.join(remoto, "app", "build.js"), buildScript("v2"))
  git(remoto, "commit", "-am", "Update build")
  const etapas = []
  const resultado = await isolado.aplicar(({ etapa }) => etapas.push(etapa), true)
  assert.equal(resultado.ok, true, resultado.error)
  assert.deepEqual(etapas, ["pull", "build", "pronto"])
  assert.equal(git(clone, "rev-parse", "HEAD"), git(remoto, "rev-parse", "HEAD"))
  assert.equal(fs.readFileSync(path.join(clone, "app", "dist", "index.html"), "utf8"), "v2")
})


test("falha no build preserva HEAD, dependências e dist anteriores", { timeout: 30000 }, async (t) => {
  const {raiz, remoto, clone, git, isolado} = fixture(t)
  const previous = git(clone, "rev-parse", "HEAD")
  fs.writeFileSync(path.join(remoto, "app", "build.js"), 'const fs = require("node:fs"); fs.mkdirSync("dist", {recursive:true}); fs.writeFileSync("dist/index.html", "broken"); process.exit(1)')
  git(remoto, "commit", "-am", "Broken build")
  const result = await isolado.aplicar()
  assert.equal(result.ok, false)
  assert.equal(git(clone, "rev-parse", "HEAD"), previous)
  assert.equal(fs.readFileSync(path.join(clone, "app", "dist", "index.html"), "utf8"), "v1")
  assert.equal(fs.readFileSync(path.join(clone, "app", "node_modules", "existing"), "utf8"), "keep")
  assert.equal(fs.readdirSync(raiz).some((name) => name.startsWith(".arcadia-update-")), false)
})

test("falha ao ativar o Git recupera o dist e preserva arquivos locais", { timeout: 30000 }, async (t) => {
  const {remoto, clone, git, isolado, buildScript} = fixture(t)
  const previous = git(clone, "rev-parse", "HEAD")
  fs.writeFileSync(path.join(clone, "collision.txt"), "local")
  fs.writeFileSync(path.join(remoto, "collision.txt"), "remote")
  fs.writeFileSync(path.join(remoto, "app", "build.js"), buildScript("v2"))
  git(remoto, "add", ".")
  git(remoto, "commit", "-m", "Collision")
  const result = await isolado.aplicar()
  assert.equal(result.ok, false)
  assert.equal(git(clone, "rev-parse", "HEAD"), previous)
  assert.equal(fs.readFileSync(path.join(clone, "collision.txt"), "utf8"), "local")
  assert.equal(fs.readFileSync(path.join(clone, "app", "dist", "index.html"), "utf8"), "v1")
})

test("mudança real no pacote instala dependências mesmo com flag falsa", { timeout: 30000 }, async (t) => {
  const {remoto, clone, git, isolado, buildScript} = fixture(t)
  const pkg = path.join(remoto, "app", "package.json")
  const manifest = JSON.parse(fs.readFileSync(pkg))
  manifest.version = "1.0.1"
  fs.writeFileSync(pkg, JSON.stringify(manifest))
  fs.writeFileSync(path.join(remoto, "app", "build.js"), buildScript("v2"))
  git(remoto, "commit", "-am", "New package")
  const steps = []
  const applying = isolado.aplicar(({etapa}) => steps.push(etapa), false)
  assert.equal((await isolado.aplicar()).ok, false)
  const result = await applying
  assert.equal(result.ok, true, result.error)
  assert.ok(steps.includes("deps"))
  assert.equal(fs.existsSync(path.join(clone, "app", "node_modules", "existing")), false)
  assert.equal(fs.readFileSync(path.join(clone, "app", "dist", "index.html"), "utf8"), "v2")
})


test("dependência ausente não altera a versão instalada", { timeout: 30000 }, async (t) => {
  const {remoto, clone, git, isolado} = fixture(t)
  const previous = git(clone, "rev-parse", "HEAD")
  const pkg = path.join(remoto, "app", "package.json")
  const manifest = JSON.parse(fs.readFileSync(pkg))
  manifest.dependencies = { "fixture-missing": "file:./does-not-exist.tgz" }
  fs.writeFileSync(pkg, JSON.stringify(manifest))
  git(remoto, "commit", "-am", "Missing dependency")
  const result = await isolado.aplicar()
  assert.equal(result.ok, false)
  assert.equal(git(clone, "rev-parse", "HEAD"), previous)
  assert.equal(fs.readFileSync(path.join(clone, "app", "dist", "index.html"), "utf8"), "v1")
  assert.equal(fs.readFileSync(path.join(clone, "app", "node_modules", "existing"), "utf8"), "keep")
})
