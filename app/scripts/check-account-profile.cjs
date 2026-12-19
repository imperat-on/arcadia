"use strict"
// Execute com Electron. O perfil de teste e o armazenamento são temporários.
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const flags = process.platform === "linux" ? ["--no-sandbox", "--ozone-platform=headless"] : []
  const result = spawnSync(require("electron"), [...flags, __filename], { env, stdio: "inherit" })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { build } = require("esbuild")
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "arcadia-profile-test-"))
app.setPath("userData", path.join(temp, "data"))
app.disableHardwareAcceleration()
const deadline = setTimeout(() => { console.error("account profile integration timed out"); app.exit(1) }, 30_000)
app.whenReady().then(async () => {
  const bundle = await build({ entryPoints: [path.join(__dirname, "fixtures/account-profile-test.tsx")], bundle: true, write: false, format: "iife", define: { "process.env.NODE_ENV": '"development"' } })
  const html = path.join(temp, "index.html")
  fs.writeFileSync(path.join(temp, "test.js"), bundle.outputFiles[0].contents)
  fs.writeFileSync(html, '<!doctype html><html><body><script src="test.js"></script></body></html>')
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } })
  await win.loadFile(html)
  const result = await win.webContents.executeJavaScript("window.__profileTestPromise")
  for (const check of result.checks) console.log(`PASS ${check}`)
  console.log(`${result.checks.length} verificações de integração passaram`)
  clearTimeout(deadline)
  win.destroy()
  app.exit(0)
}).catch((error) => { console.error(error); clearTimeout(deadline); app.exit(1) })
app.on("quit", () => { fs.rmSync(temp, { recursive: true, force: true }) })
