// Atualização do próprio Arcadia, pelo Git.
//
// O app não é empacotado: o install.sh clona o repositório em
// ~/.local/share/arcadia e o arcadia.sh reconstrói o front-end quando algum
// fonte fica mais novo que o dist/. Então "atualizar" é `git pull` + rebuild —
// não há instalador nem AppImage envolvidos.
//
// Descobrir que há novidade não exige git nenhum: a API pública do GitHub
// compara dois commits e devolve, numa chamada só, quantos faltam, as
// mensagens deles e a lista de arquivos alterados.

const fs = require("fs")
const path = require("path")
const { execFile } = require("child_process")
const { fetchRede } = require("./httpfetch")

const RAIZ = path.resolve(__dirname, "../..")
const APP = path.join(RAIZ, "app")
const REPO = "imperat-on/arcadia"
const BRANCH = "master"
const API = `https://api.github.com/repos/${REPO}`

// Qual `git` usar.
//
// No Windows o PATH pode conter um `git.exe` que existe mas NÃO pode ser
// spawnado (shim de MSYS/ucrt64 de outro programa, antivírus bloqueando,
// instalação quebrada). `execFile("git", ...)` então lança EPERM — e como o
// throw é SÍNCRONO, não passa pelo callback e vira rejeição do IPC
// `update:state`, que o renderer mostra como diálogo de erro.
//
// Aqui a ordem é: override explícito, os caminhos conhecidos do Git for
// Windows (existem e rodam), e só então o PATH.
let gitCache = null

function candidatosGit() {
  const out = []
  if (process.env.ARCADIA_GIT) out.push(process.env.ARCADIA_GIT)
  if (process.platform === "win32") {
    for (const pf of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (pf) out.push(path.join(pf, "Git", "cmd", "git.exe"))
    }
    out.push("C:\\Program Files\\Git\\cmd\\git.exe")
    out.push("C:\\Program Files (x86)\\Git\\cmd\\git.exe")
    out.push(path.join(process.env.LOCALAPPDATA || "", "Programs", "Git", "cmd", "git.exe"))
  } else {
    out.push("/usr/bin/git", "/usr/local/bin/git")
  }
  out.push("git")
  return out
}

function gitBin() {
  if (gitCache) return gitCache
  for (const c of candidatosGit()) {
    if (c === "git") continue // o PATH é o último recurso, testado em run()
    try {
      if (!fs.existsSync(c)) continue
      require("child_process").execFileSync(c, ["--version"], {
        timeout: 5000,
        windowsHide: true,
        stdio: "ignore",
      })
      gitCache = c
      return c
    } catch {
      /* existe mas não roda: próximo candidato */
    }
  }
  gitCache = "git"
  return gitCache
}

/** Roda um comando e devolve { ok, saida, erro }, sem nunca lançar. */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    // O `execFile` lança EPERM/ENOENT de forma SÍNCRONA em alguns casos — fora
    // do callback. Sem este try, o throw escapa do executor da Promise e o IPC
    // que chamou recebe uma rejeição em vez de um resultado. Já aconteceu:
    // `update:state` virava diálogo "Error invoking remote method".
    let chamado = null
    try {
      chamado = execFile(
        cmd,
        args,
        { cwd: RAIZ, timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, ...opts },
        (e, stdout, stderr) => {
          resolve({
            ok: !e,
            saida: String(stdout || "").trim(),
            erro: e ? String(stderr || e.message || "").trim() : "",
          })
        },
      )
    } catch (e) {
      resolve({ ok: false, saida: "", erro: String(e.message || e) })
      return
    }
    chamado?.on?.("error", (e) => {
      resolve({ ok: false, saida: "", erro: String(e.message || e) })
    })
  })
}

const git = (...args) => run(gitBin(), args)

const NPM_ARGS = {
  version: ["--version"],
  deps: ["install", "--no-audit", "--no-fund"],
  build: ["run", "build"],
}

function runNpm(step) {
  const args = NPM_ARGS[step]
  const opts = { cwd: APP, windowsHide: true }
  // No Windows, o npm padrão é npm.cmd. execFile só executa binários nativos.
  // O texto entregue ao cmd é composto exclusivamente pelos argumentos acima.
  if (process.platform === "win32") {
    const cmd = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe")
    return run(cmd, ["/d", "/s", "/c", `npm ${args.join(" ")}`], opts)
  }
  return run("npm", args, opts)
}

/**
 * Este clone pode receber atualização automática?
 *
 * As travas não são teóricas: a máquina de quem desenvolve o Arcadia usa o
 * MESMO clone que o app. Sem elas, o próprio app daria `git pull` por cima de
 * trabalho em andamento.
 */
async function estado() {
  if (!fs.existsSync(path.join(RAIZ, ".git"))) {
    return { podeAtualizar: false, motivo: "sem-git" }
  }

  const branch = await git("rev-parse", "--abbrev-ref", "HEAD")
  // Falha de git (não roda, não é repo, timeout) é resposta, não exceção: quem
  // chamou precisa de um objeto para mostrar, nunca de uma rejeição de IPC.
  if (!branch.ok) return { podeAtualizar: false, motivo: "sem-git" }
  if (branch.saida !== BRANCH) {
    return { podeAtualizar: false, motivo: "branch", detalhe: branch.saida }
  }

  // `-uno`: só alteração em arquivo VERSIONADO bloqueia. Arquivo solto que o
  // usuário deixou na pasta não atrapalha um fast-forward — e contá-lo travava
  // a atualização de quem nunca mexeu em código nenhum.
  const sujo = await git("status", "--porcelain", "-uno")
  if (sujo.ok && sujo.saida) {
    const n = sujo.saida.split("\n").length
    return { podeAtualizar: false, motivo: "sujo", detalhe: String(n) }
  }

  // Commit local ainda não enviado: puxar por cima daria divergência, e o
  // trabalho de quem desenvolve viraria um merge no meio de uma partida.
  const naoEnviado = await git("rev-list", "--count", "@{u}..HEAD")
  if (naoEnviado.ok && Number(naoEnviado.saida) > 0) {
    return { podeAtualizar: false, motivo: "nao-enviado", detalhe: naoEnviado.saida }
  }

  return { podeAtualizar: true }
}

async function shaLocal() {
  const r = await git("rev-parse", "HEAD")
  return r.ok ? r.saida : ""
}

/**
 * Há commits novos no GitHub? Uma chamada resolve tudo.
 *
 * Atenção ao `ahead_by`, que parece o campo errado e não é: no `compare` a
 * base somos nós e a cabeça é o master, então quem está "à frente" é o
 * repositório — `behind_by` fica sempre em zero. Conferi na resposta real.
 *
 * O `files` diz se as dependências mudaram antes mesmo de puxar, e é o que
 * deixa o `npm install` rodar só quando é mesmo necessário.
 */
async function verificar() {
  const local = await shaLocal()
  if (!local) return { ok: false, error: "não é um clone git" }
  try {
    const r = await fetchRede(`${API}/compare/${local}...${BRANCH}`, {
      headers: { "User-Agent": "arcadia" },
      signal: AbortSignal.timeout(15000),
    })
    if (!r.ok) throw new Error(`GitHub HTTP ${r.status}`)
    const d = await r.json()
    const commits = (d.commits || [])
      .map((c) => ({
        sha: String(c.sha || "").slice(0, 7),
        titulo: String(c.commit?.message || "").split("\n")[0],
      }))
      .reverse() // o mais novo primeiro, que é a ordem que se lê
    return {
      ok: true,
      local: local.slice(0, 7),
      atrasado: Number(d.ahead_by) || 0,
      commits,
      depsMudaram: (d.files || []).some((f) => f.filename === "app/package-lock.json"),
    }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
}

/**
 * Puxa, instala dependências se preciso e reconstrói. Quem reinicia é o main.
 *
 * Cada passo avisa pelo `onProgresso` para a tela não ficar muda: o pull de
 * uma atualização grande e o `npm install` levam dezenas de segundos.
 */
async function aplicar(onProgresso, depsMudaram = false) {
  const passo = (etapa) => onProgresso?.({ etapa })

  const st = await estado()
  if (!st.podeAtualizar) return { ok: false, error: `bloqueado: ${st.motivo}`, ...st }

  const npmVersion = await runNpm("version")
  if (!npmVersion.ok) return { ok: false, error: npmVersion.erro || "npm indisponível" }

  passo("pull")
  // --ff-only de propósito: se não avançar limpo, é para PARAR. Um merge ou
  // um reset automático aqui poderia descartar coisa do usuário.
  const pull = await git("pull", "--ff-only")
  if (!pull.ok) return { ok: false, error: pull.erro || "git pull falhou" }

  if (depsMudaram) {
    passo("deps")
    const npm = await runNpm("deps")
    if (!npm.ok) return { ok: false, error: npm.erro || "npm install falhou" }
  }

  passo("build")
  const build = await runNpm("build")
  // Build quebrado não pode virar reinício: o app continua de pé com o dist/
  // anterior e quem decide o que fazer é o usuário, vendo o erro.
  if (!build.ok) return { ok: false, error: build.erro || "build falhou" }

  passo("pronto")
  return { ok: true, sha: (await shaLocal()).slice(0, 7) }
}

module.exports = { estado, verificar, aplicar, shaLocal, RAIZ }
