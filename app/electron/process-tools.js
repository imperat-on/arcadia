"use strict"

const { execFileSync, execFile } = require("child_process")

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  if (process.platform === "win32") {
    try {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf-8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      // tasklist exits 0 even when the PID does not exist, returning
      // "INFO: No tasks are running which match the specified criteria."
      // Only a non-empty CSV line containing the PID means the process is alive.
      return out.trim().length > 0 && out.includes(String(pid))
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function killProcessTree(pid, signal = "SIGTERM") {
  if (!Number.isInteger(pid) || pid <= 1) return false
  if (process.platform === "win32") {
    try {
      const force = signal === "SIGKILL" || signal === 9
      execFileSync("taskkill", ["/PID", String(pid), "/T", force ? "/F" : ""].filter(Boolean), {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return true
    } catch {
      return false
    }
  }
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

function isProcessRunning(pattern) {
  if (process.platform === "win32") {
    try {
      // Use tasklist (available on all Windows versions) instead of wmic (deprecated)
      const out = execFileSync("tasklist", [
        "/FI", `IMAGENAME eq ${pattern}`,
        "/FO", "CSV", "/NH"
      ], { encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] })
      return out.toLowerCase().includes(pattern.toLowerCase())
    } catch {
      return false
    }
  }
  try {
    execFileSync("pgrep", ["-f", pattern], { stdio: "ignore", timeout: 3000 })
    return true
  } catch {
    return false
  }
}

function isSteamRunning() {
  if (process.platform === "win32") {
    return isProcessRunning("steam.exe")
  }
  try {
    execFileSync("pgrep", ["-x", "steam"], { stdio: "ignore", timeout: 2000 })
    return true
  } catch {
    return false
  }
}

// No Windows, verifica se algum processo do jogo Steam ainda está rodando
// sob steamapps\common. A Steam client fica na bandeja e isSteamRunning
// retorna true mesmo depois do jogo fechar — o que impedia o playtime de
// ser creditado (a sessão nunca finalizava). Este check é mais específico.
//
// IMPORTANTE: isto é a versão SÍNCRONA e cada chamada custa ~350ms no main
// process (medido), o que trava a UI. Use `isSteamGameRunningAsync` dentro do
// poll; esta fica só para caminhos que já são síncronos por contrato.
function isSteamGameRunning() {
  if (process.platform !== "win32") return false
  try {
    const out = String(execFileSync("powershell", [
      "-NoProfile", "-NonInteractive", "-Command",
      "& { (Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*steamapps\\common*' }).Count }"
    ], { timeout: 3000, encoding: "utf8" })).trim()
    return Number(out) > 0
  } catch {
    return false
  }
}

// A Steam marca HKCU\Software\Valve\Steam\Apps\<appid>\Running = 1 enquanto o
// jogo está aberto. É a fonte mais confiável que existe: específica por appid
// (não confunde dois jogos), gratuita (leitura de registro ~0,1ms) e escrita
// pela própria Steam, que é quem sabe.
//
// A varredura por `ExecutablePath -like '*steamapps\common*'` falhava em campo:
// `ExecutablePath` vem vazio para processos elevados/de outro usuário, então o
// jogo rodando contava como zero e a sessão nunca era confirmada — daí o tempo
// de jogo nunca ser gravado.
function isSteamAppRunning(appid) {
  const id = String(appid || "").replace(/\D/g, "")
  if (!id) return false
  if (process.platform !== "win32") return false
  try {
    const out = String(execFileSync("reg", [
      "query",
      `HKCU\\Software\\Valve\\Steam\\Apps\\${id}`,
      "/v", "Running",
    ], { timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))
    return /Running\s+REG_DWORD\s+0x1/i.test(out) || /Running\s+REG_SZ\s+1/i.test(out)
  } catch {
    return false
  }
}

// Versão assíncrona com cache curto, para o poll de sessão. O PowerShell leva
// ~350ms; rodar isso a cada tick no main congelava a janela. Aqui o custo sai
// da thread de UI e chamadas repetidas dentro da janela de cache são grátis.
let _steamGameCache = { quando: 0, valor: false }
let _steamGameEmVoo = null
const STEAM_GAME_CACHE_MS = 2500

function isSteamGameRunningAsync() {
  if (process.platform !== "win32") return Promise.resolve(false)
  const agora = Date.now()
  if (agora - _steamGameCache.quando < STEAM_GAME_CACHE_MS) {
    return Promise.resolve(_steamGameCache.valor)
  }
  if (_steamGameEmVoo) return _steamGameEmVoo
  _steamGameEmVoo = new Promise((resolve) => {
    try {
      const child = execFile(
        "powershell",
        [
          "-NoProfile", "-NonInteractive", "-Command",
          "& { (Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*steamapps\\common*' }).Count }",
        ],
        { timeout: 3000, encoding: "utf8" },
        (err, stdout) => {
          // Falha de leitura NÃO é "jogo fechou": devolver false encerraria a
          // sessão e zeraria o tempo de jogo por um erro transitório.
          const valor = err ? _steamGameCache.valor : Number(String(stdout).trim()) > 0
          _steamGameCache = { quando: err ? 0 : Date.now(), valor }
          _steamGameEmVoo = null
          resolve(valor)
        },
      )
      child.on?.("error", () => {
        _steamGameEmVoo = null
        resolve(_steamGameCache.valor)
      })
    } catch {
      _steamGameEmVoo = null
      resolve(_steamGameCache.valor)
    }
  })
  return _steamGameEmVoo
}

module.exports = {
  isProcessAlive, killProcessTree, isProcessRunning, isSteamRunning,
  isSteamGameRunning, isSteamGameRunningAsync, isSteamAppRunning,
  // Só para teste: força a próxima chamada a ir ao processo de novo.
  __resetSteamGameCache: () => { _steamGameCache = { quando: 0, valor: false }; _steamGameEmVoo = null },
}
