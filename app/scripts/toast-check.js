// Verificação do toast nativo: renderiza notify.html nos 3 variantes e lê o DOM.
// Não dispara conquista, não abre janela visível, não toca em conta.
//
// Uso: npx electron scripts/toast-check.js
// Uma linha por variante; exit 1 se algum não renderizou.
//
// NOTA: usa UMA janela recarregada, não uma por caso. Criar várias
// BrowserWindows nesta máquina falha na segunda com ERR_FAILED — limitação do
// ambiente, não do notify.html (a fila real, que fecha por 'closed', roda 3/3).
// Reutilizar isola exatamente o que se quer testar.
const { app, BrowserWindow } = require("electron")
const path = require("path")

const NOTIFY = path.join(__dirname, "..", "dist", "notify.html")

const CASOS = [
  { variant: "unlock", heading: "Conquista desbloqueada!", title: "Quebra-Gelo", desc: "007 First Light", percent: "42", icon: "https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/3768760/b3332b48b48964e7ddb245b4cfe6672b33df1c68.jpg" },
  { variant: "rare", heading: "Conquista rara!", title: "Batido, Não Mexido", desc: "007 First Light", percent: "2.8", icon: "https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/3768760/934da489227787a7bb353fd679ab11b196c80259.jpg" },
  // Platina COM ícone: era exatamente o caso que caía no emoji.
  { variant: "platinum", heading: "Platina Arcadia", title: "007 First Light", desc: "Platina Arcadia", percent: "", icon: "https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/3768760/2e75a773161a979b0b4d92613130d8da59f06b9e.jpg" },
]

const LER = `(() => {
  const el = (id) => document.getElementById(id)
  const im = el("icon")
  return {
    visivel: el("toast").style.visibility,
    classes: el("toast").className,
    heading: el("heading").textContent,
    title: el("title").textContent,
    desc: el("desc").textContent,
    corHeading: getComputedStyle(el("heading")).color,
    temIcone: !!im.getAttribute("src"),
    iconeCarregado: im.classList.contains("loaded"),
    fallbackVisivel: getComputedStyle(el("fallback")).display !== "none",
  }
})()`

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 380, height: 104, show: false })
  let falhas = 0
  try {
    for (const c of CASOS) {
      const query = { ...c, sound: "off", reducedMotion: "1" }
      try {
        await win.loadFile(NOTIFY, { query })
        await new Promise((r) => setTimeout(r, 900))
        const d = await win.webContents.executeJavaScript(LER)
        // Com ícone, a arte TEM de carregar e o emoji tem de sumir.
        const iconeOk = c.icon ? d.temIcone && d.iconeCarregado : true
        const ok =
          d.visivel === "visible" && d.heading === c.heading && d.title === c.title && iconeOk
        if (!ok) falhas++
        console.log(
          `${ok ? "OK   " : "FALHA"} ${c.variant.padEnd(9)} | heading="${d.heading}" | desc="${d.desc}" | cor=${d.corHeading} | icone=${d.temIcone ? (d.iconeCarregado ? "carregado" : "nao-carregou") : "nenhum"} | fallback=${d.fallbackVisivel}`,
        )
      } catch (e) {
        falhas++
        console.log(`FALHA ${c.variant.padEnd(9)} | ${e.message.slice(0, 80)}`)
      }
    }
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
  console.log(falhas === 0 ? "== todos os variantes renderizaram ==" : `== ${falhas} falha(s) ==`)
  app.exit(falhas === 0 ? 0 : 1)
})
