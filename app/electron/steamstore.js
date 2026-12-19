// Loja Steam (estilo Acella): catálogo Hubcap + download via DepotDownloader
// (.NET) + registro do jogo na Steam (appmanifest.acf + SLSsteam config).
// Tudo é subprocess + parsing de texto — sem dependências novas de npm.

const fs = require("fs")
const { fetchRede } = require("./httpfetch")
const { catalogGet } = require("./catalog")
const path = require("path")
const os = require("os")
const { spawn, execFile } = require("child_process")
const { getDataDir } = require("./runtime-paths")
const { createDepotDownloaderManager } = require("./depotdownloader")
const {
  createLocalSearchIndex,
  CATALOG_SOURCE,
  buildEntry,
  matchesFilters,
} = require("./local-search")

const DATA_DIR = getDataDir()
const BIN_DIR = path.join(DATA_DIR, "bin")
// O catálogo servido pelo backend é paginado e cada rota/query tem um espelho
// próprio em catalog_espelho/. Este índice leve junta as páginas já vistas em
// uma busca offline determinística; nunca contém URIs de fontes Hydra.
const CATALOG_SEARCH_INDEX = path.join(DATA_DIR, "catalog_search_index.json")
const catalogSearchIndex = createLocalSearchIndex({ indexPath: CATALOG_SEARCH_INDEX })
let catalogSearchHydrated = false

function garantirIndiceCatalogo() {
  if (catalogSearchHydrated) return
  catalogSearchHydrated = true
  // A leitura é lazy: boot não deve parsear caches grandes antes da primeira
  // ida à loja. Um espelho inválido/antigo só é ignorado, sem derrubar a UI.
  catalogSearchIndex.hydrateCacheFiles(DATA_DIR, { persist: true })
}

function indexarCatalogo(itens, options = {}) {
  garantirIndiceCatalogo()
  catalogSearchIndex.upsert(itens, { source: CATALOG_SOURCE, persist: true, ...options })
}

function buscarCatalogoLocal(query, limit = 24, options = {}) {
  garantirIndiceCatalogo()
  if (limit && typeof limit === "object") {
    options = limit
    limit = options.limit
  }
  const max = options.limit === undefined ? limit : options.limit
  return catalogSearchIndex.search(query, { ...options, source: CATALOG_SOURCE, limit: max })
}

function paginaCatalogoLocal(options = {}) {
  garantirIndiceCatalogo()
  return catalogSearchIndex.page({ ...options, source: CATALOG_SOURCE })
}

function metadadosCatalogoLocal(options = {}) {
  garantirIndiceCatalogo()
  return {
    index: catalogSearchIndex.metadata(),
    facets: catalogSearchIndex.facets({ ...options, source: CATALOG_SOURCE }),
  }
}

// Filters are intentionally applied after normalizing each item.  This keeps
// remote pages, old mirrors and the persisted index on the exact same facet
// semantics; absent fields never accidentally pass a requested facet.
function possuiFiltrosCatalogo(options = {}) {
  const keys = ["launcher", "genre", "genres", "genero", "tag", "tags", "installed", "instalado"]
  if (keys.some((key) => Object.prototype.hasOwnProperty.call(options || {}, key))) return true
  for (const key of ["filters", "filtros", "facets", "facetas"]) {
    const nested = options?.[key]
    if (
      nested &&
      typeof nested === "object" &&
      keys.some((name) => Object.prototype.hasOwnProperty.call(nested, name))
    )
      return true
  }
  return false
}

function filtrarCatalogo(itens, options = {}) {
  if (!possuiFiltrosCatalogo(options)) return Array.isArray(itens) ? itens : []
  return (Array.isArray(itens) ? itens : []).filter((item) => {
    const entry = buildEntry(item, CATALOG_SOURCE)
    return entry && matchesFilters(entry, options)
  })
}
const DEPS_DIR = path.join(BIN_DIR, "deps", "depotdownloader")
const TMP_DIR = path.join(BIN_DIR, "tmp")
const LOG_DIR = path.join(DATA_DIR, "logs")
const CONFIG = path.join(DATA_DIR, "config.json")
const depotDownloader = createDepotDownloaderManager({ depsDir: DEPS_DIR, tmpDir: TMP_DIR })

const STEAM_LANG_MAP = {
  "pt-BR": "portuguese",
  "en-US": "english",
  "es-ES": "spanish",
}

function steamLang() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf-8"))
    return STEAM_LANG_MAP[cfg.language] || "english"
  } catch {
    return "english"
  }
}

const HUBCAP_BASE = "https://hubcapmanifest.com/api/v1"
// URLs dos provedores de manifesto, num lugar só: a busca (para saber se o
// jogo existe) e o download usam exatamente as mesmas — se divergirem, a busca
// promete um jogo que o download não consegue trazer.
const RYUU_URL = (appid) => `http://167.235.229.108/${appid}`
const SUSHI_URL = (appid) =>
  `https://raw.githubusercontent.com/sushi-dev55-alt/sushitools-games-repo-alt/refs/heads/main/${appid}.zip`
const TWENTYTWO_URL = (appid) => `https://api.twentytwocloud.com/download?appid=${appid}`

// Log diagnóstico da loja (restart de Steam, etc) em logs/store.log.
function storeLog(msg) {
  try {
    fs.mkdirSync(path.join(BIN_DIR, "..", "logs"), { recursive: true })
    fs.appendFileSync(
      path.join(BIN_DIR, "..", "logs", "store.log"),
      `[${new Date().toISOString()}] ${msg}\n`,
    )
  } catch {}
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG, "utf-8"))
  } catch {
    return {}
  }
}

// Todo acesso de rede da loja passa por aqui. O timeout padrão é a rede de
// segurança: sem ele um provedor que aceita a conexão e nunca responde
// pendura o handler IPC e a tela fica esperando para sempre. Quem precisa de
// mais tempo (download de zip) passa o próprio signal.
async function gh(url, opts = {}) {
  // fetchRede = pilha de rede do Chromium (cacheia DNS e conexões). Ver
  // httpfetch.js: com o fetch do Node, cada chamada após alguns segundos
  // ociosos pagava ~3s só de resolução de nome.
  return fetchRede(url, {
    signal: AbortSignal.timeout(30000),
    ...opts,
    headers: { "User-Agent": "arcadia", ...(opts.headers || {}) },
  })
}

// ---------- .NET / DepotDownloader ----------

function dotnetBin() {
  const ext = process.platform === "win32" ? ".exe" : ""
  const local = path.join(BIN_DIR, "dotnet", `dotnet${ext}`)
  if (fs.existsSync(local)) return local
  return `dotnet${ext}` // PATH do sistema
}

function dotnetRuntimeCompativel(stdout) {
  const versoes = [...String(stdout || "").matchAll(/^Microsoft\.NETCore\.App\s+(\d+)/gm)]
  return versoes.some((m) => Number(m[1]) >= 9)
}

async function ensureDotnet(onProgress) {
  const ext = process.platform === "win32" ? ".exe" : ""
  const local = path.join(BIN_DIR, "dotnet", `dotnet${ext}`)
  if (fs.existsSync(local)) return { ok: true, path: local }
  try {
    const ok = await new Promise((res) =>
      execFile(`dotnet${ext}`, ["--list-runtimes"], (e, stdout) => {
        res(!e && dotnetRuntimeCompativel(stdout))
      }),
    )
    if (ok) return { ok: true, path: `dotnet${ext}` }
  } catch {}
  // Windows: guide user to install .NET manually
  if (process.platform === "win32") {
    return { ok: false, error: ".NET 9+ runtime não encontrado. Instale em https://dotnet.microsoft.com/download" }
  }
  // Linux: install via dotnet-install.sh
  const dir = path.join(BIN_DIR, "dotnet")
  fs.mkdirSync(dir, { recursive: true })
  const script = path.join(TMP_DIR, "dotnet-install.sh")
  fs.mkdirSync(TMP_DIR, { recursive: true })
  const r = await fetchRede("https://dot.net/v1/dotnet-install.sh")
  if (!r.ok) return { ok: false, error: `dotnet-install.sh HTTP ${r.status}` }
  fs.writeFileSync(script, Buffer.from(await r.arrayBuffer()))
  fs.chmodSync(script, 0o755)
  onProgress?.("Instalando .NET 9 (pode demorar)…")
  const code = await new Promise((res) => {
    const c = spawn(
      "bash",
      [script, "--channel", "9.0", "--runtime", "dotnet", "--install-dir", dir],
      { stdio: "ignore" },
    )
    c.on("close", res)
    c.on("error", () => res(1))
  })
  const bin = path.join(dir, "dotnet")
  return code === 0 && fs.existsSync(bin)
    ? { ok: true, path: bin }
    : { ok: false, error: "falha ao instalar o .NET" }
}

function depsOk() {
  return depotDownloader.installed()
}

// O runtime fica em DATA_DIR (e não dentro do checkout/AppImage). Isso permite
// atualizar o launcher sem perder o downloader e também funciona em AppImage.
async function ensureDepotDownloader() {
  return depotDownloader.ensure()
}

// ---------- Disponibilidade entre provedores ----------
// A busca antes só enxergava o catálogo do Hubcap: um jogo que existe no Ryuu
// ou no Sushi aparecia como indisponível (ou nem aparecia), mesmo com o
// download funcionando. Aqui descobrimos em QUAIS provedores cada appid existe.

// O repositório do Sushi é um repo git plano de <appid>.zip: uma única chamada
// à árvore lista os ~5.800 de uma vez, muito mais barato que sondar um a um.
const SUSHI_TREE =
  "https://api.github.com/repos/sushi-dev55-alt/sushitools-games-repo-alt/git/trees/main"
const SUSHI_TTL = 6 * 60 * 60 * 1000 // 6h: o repo muda devagar
let sushiCache = { at: 0, ids: null }
// O índice também vai para disco: em memória ele nascia vazio a cada abertura
// do app, e a PRIMEIRA visita à loja pagava a árvore inteira do GitHub (~5.800
// entradas) antes de desenhar qualquer coisa.
const SUSHI_CACHE = path.join(DATA_DIR, "store_sushi_cache.json")

function lerSushiDisco() {
  const c = lerCache(SUSHI_CACHE)
  if (!c || !Array.isArray(c.ids) || Date.now() - (c.at || 0) >= SUSHI_TTL) return null
  return { at: c.at, ids: new Set(c.ids) }
}

async function sushiIds() {
  if (sushiCache.ids && Date.now() - sushiCache.at < SUSHI_TTL) return sushiCache.ids
  const remoto = await catalogGet("/catalog/v1/sushi")
  const idsRemotos = remoto.data?.data?.ids
  if (Array.isArray(idsRemotos)) {
    sushiCache = { at: Date.now(), ids: new Set(idsRemotos.map(String)) }
    gravarCache(SUSHI_CACHE, { at: sushiCache.at, ids: [...sushiCache.ids] })
    return sushiCache.ids
  }
  if (!sushiCache.ids) {
    const disco = lerSushiDisco()
    if (disco) {
      sushiCache = disco
      return disco.ids
    }
  }
  try {
    const r = await gh(SUSHI_TREE)
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const d = await r.json()
    const ids = new Set()
    for (const n of d.tree || []) {
      const m = /^(\d+)\.zip$/.exec(n.path || "")
      if (m) ids.add(m[1])
    }
    // Árvore truncada devolveria um índice incompleto, marcando jogos que
    // existem como indisponíveis. Melhor não cachear e sondar por HEAD.
    if (d.truncated) throw new Error("árvore truncada")
    sushiCache = { at: Date.now(), ids }
    gravarCache(SUSHI_CACHE, { at: sushiCache.at, ids: [...ids] })
    return ids
  } catch (e) {
    storeLog(`sushi: falha ao indexar (${e.message}) — caindo para HEAD`)
    return null
  }
}

// Sonda barata: HEAD devolve 200/404 sem baixar o zip. Cacheada por processo
// e em disco: a sondagem é o gargalo da loja e raramente muda.
const MANIFEST_CACHE = path.join(DATA_DIR, "store_manifest_cache.json")
const MANIFEST_TTL = 7 * 24 * 60 * 60 * 1000 // 7 dias: um jogo não muda de provedor da noite pro dia
const headCache = new Map()

function lerManifestCache() {
  try {
    const c = JSON.parse(fs.readFileSync(MANIFEST_CACHE, "utf-8"))
    if (c && typeof c === "object") return c
  } catch {}
  return {}
}

function gravarManifestCache(dados) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    // Limpa entradas vencidas para o arquivo não crescer para sempre.
    const agora = Date.now()
    for (const k of Object.keys(dados)) {
      if (agora - (dados[k].at || 0) > MANIFEST_TTL) delete dados[k]
    }
    const tmp = `${MANIFEST_CACHE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(dados))
    fs.renameSync(tmp, MANIFEST_CACHE)
  } catch {}
}

const manifestDiskCache = { at: 0, dados: {} }
function getManifestCache() {
  // Recarrega do disco a cada minuto para absorver outras instâncias/processos.
  if (Date.now() - manifestDiskCache.at > 60_000) {
    manifestDiskCache.dados = lerManifestCache()
    manifestDiskCache.at = Date.now()
  }
  return manifestDiskCache.dados
}

// Dedup de sondagens em voo: o prefetch em background e uma abertura manual
// da loja podem cair na mesma URL ao mesmo tempo — sem isto, cada um dispara
// seu próprio HEAD em vez de compartilhar a mesma requisição pendente.
const emVoo = new Map()

// Não escreve no disco aqui (isso era um `gravarManifestCache()` do arquivo
// INTEIRO por sondagem individual, síncrono, travando o processo principal a
// cada miss). Devolve `{ ok, mudou, entrada }`; quem chama acumula as
// entradas novas de uma página inteira e grava tudo de uma vez só.
async function existe(url, timeoutMs = 6000) {
  // Teto de entradas (mesmo padrão do sugCache/buscaCache): sondar vitrines
  // inteiras enchia o Map sem limite. O cache em disco (manifest) absorve o
  // clear sem custo de rede.
  if (headCache.size > 500) headCache.clear()
  if (headCache.has(url)) return { ok: headCache.get(url), mudou: false }
  const guardado = getManifestCache()[url]
  if (guardado && Date.now() - (guardado.at || 0) < MANIFEST_TTL) {
    headCache.set(url, guardado.ok)
    return { ok: guardado.ok, mudou: false }
  }
  if (emVoo.has(url)) return emVoo.get(url)
  const promessa = (async () => {
    let ok = false
    let cacheavel = false
    try {
      const r = await gh(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) })
      ok = r.ok
      cacheavel = true
    } catch {
      ok = false
    }
    headCache.set(url, ok)
    return cacheavel ? { ok, mudou: true, entrada: { at: Date.now(), ok } } : { ok, mudou: false }
  })()
  emVoo.set(url, promessa)
  try {
    return await promessa
  } finally {
    emVoo.delete(url)
  }
}

// Roda as tarefas com concorrência limitada — 12 resultados × N provedores em
// paralelo total estouraria o servidor do Ryuu e travaria a busca.
async function emLotes(itens, limite, fn) {
  const out = []
  for (let i = 0; i < itens.length; i += limite) {
    out.push(...(await Promise.all(itens.slice(i, i + limite).map(fn))))
  }
  return out
}

// ── Tipo e capa oficiais (IStoreBrowseService) ─────────────────────────────
// É o endpoint que a própria loja da Steam usa. Público, aceita centenas de
// appids numa chamada e devolve, por item, o tipo (jogo, DLC, demo…) e o bloco
// de assets — inclusive a capa retrato COM o hash do caminho novo, que não dá
// para montar só com o appid.
const ITENS_URL = "https://api.steampowered.com/IStoreBrowseService/GetItems/v1/"
const ITENS_ASSETS = "https://shared.akamai.steamstatic.com/store_item_assets/"
const ITENS_CACHE = path.join(DATA_DIR, "store_items_cache.json")
// Pré-popula o cache local de items com os appids dos stubs pending que o
// pull de biblioteca vai criar (jogos steam: vindos do servidor). Depois, o
// itensDaLoja do pull acha no cache local e o stub nasce com arte real — sem
// rede na hora do pull, sidebar renderiza o ícone desde a primeira montagem.
// fetchItems: injetavel nos testes (default itensDaLoja do mesmo escopo).
async function popularItens(appids, fetchItems = itensDaLoja) {
  const ids = [...new Set(appids.map((a) => String(a)).filter(Boolean))]
  if (!ids.length) return
  const cache = lerCache(ITENS_CACHE) || {}
  const agora = Date.now()
  // Só busca o que não está no cache local como item de loja com tipo
  // definido. Cache "negativo" (resposta "não existe") tem at mas não tipo:
  // vale refetch — o jogo pode ter entrado na loja depois.
  const faltando = ids.filter((id) => {
    const it = cache[id]
    if (it && typeof it.tipo === "number" && agora - it.at < ITENS_TTL) return false
    return !it || typeof it.tipo !== "number" || agora - it.at >= ITENS_TTL
  })
  if (!faltando.length) return
  try {
    await fetchItems(faltando)
  } catch {
    /* fallback: stub nasce com arte chutada, curada depois */
  }
}
const ITENS_TTL = 7 * 24 * 60 * 60 * 1000
const ITENS_MAX = 4000
const ITENS_LOTE = 100

// Enumeração da Steam. Só o 0 é um jogo que se instala; o resto é DLC (4),
// demo (1), software (6), trilha sonora (11), vídeo (12) e afins.
const TIPO_JOGO = 0

function urlDeAsset(a, nome) {
  if (!a?.asset_url_format || !nome) return ""
  return ITENS_ASSETS + a.asset_url_format.replace("${FILENAME}", nome)
}

// Capa retrato (600x900) e arte larga do herói. A 2x tem 3840x1240 — a faixa
// do herói ocupa a largura da tela, e a versão simples já chega esticada.
const capaDeAssets = (a) => urlDeAsset(a, a?.library_capsule)
const heroiDeAssets = (a) => urlDeAsset(a, a?.library_hero_2x || a?.library_hero)
// Ícone quadrado do jogo (lista estilo Hydra na sidebar).
const iconeDeAssets = (a) => urlDeAsset(a, a?.icon || a?.community_icon)

/**
 * Tipo e capa retrato de vários appids, em lote.
 *
 * Devolve `{ mapa, respondidos }`. `respondidos` são os ids sobre os quais
 * temos uma resposta confiável — os que estão nele mas fora do mapa são os que
 * a Steam não reconhece (jogo removido da loja). A distinção existe porque um
 * lote que falhou por rede não pode ser confundido com "não existe".
 */
async function itensDaLoja(appids) {
  const ids = [...new Set(appids.map((a) => String(a)).filter(Boolean))]
  const mapa = new Map()
  const respondidos = new Set()
  if (!ids.length) return { mapa, respondidos }

  const cache = lerCache(ITENS_CACHE) || {}
  const agora = Date.now()
  let mudou = false
  const remoto = await catalogGet(`/catalog/v1/items?appids=${encodeURIComponent(ids.join(","))}`)
  const itensRemotos = remoto.data?.data
  if (itensRemotos && typeof itensRemotos === "object") {
    for (const [id, it] of Object.entries(itensRemotos)) {
      if (!ids.includes(id) || typeof it?.tipo !== "number") continue
      const dado = {
        tipo: it.tipo,
        capa: it.capa || "",
        heroi: it.heroi || "",
        icon: it.icon || "",
      }
      mapa.set(id, dado)
      respondidos.add(id)
      cache[id] = { ...dado, at: agora }
      mudou = true
    }
  }
  const faltando = []
  for (const id of ids) {
    if (respondidos.has(id)) continue
    const it = cache[id]
    if (it && agora - it.at < ITENS_TTL) {
      respondidos.add(id)
      if (typeof it.tipo === "number")
        mapa.set(id, {
          tipo: it.tipo,
          capa: it.capa || "",
          heroi: it.heroi || "",
          icon: it.icon || "",
        })
    } else faltando.push(id)
  }
  if (!faltando.length) {
    if (mudou) gravarCache(ITENS_CACHE, cache)
    return { mapa, respondidos }
  }

  for (let i = 0; i < faltando.length; i += ITENS_LOTE) {
    const lote = faltando.slice(i, i + ITENS_LOTE)
    try {
      const input = {
        ids: lote.map((id) => ({ appid: Number(id) })),
        context: { language: steamLang(), country_code: "BR", steam_realm: 1 },
        data_request: { include_assets: true },
      }
      const r = await gh(`${ITENS_URL}?input_json=${encodeURIComponent(JSON.stringify(input))}`, {
        signal: AbortSignal.timeout(20000),
      })
      if (!r.ok) continue
      const j = await r.json()
      // O lote respondeu: tudo que pedimos nele tem veredito, inclusive quem
      // voltou sem tipo (fora da loja) e quem não voltou.
      for (const id of lote) {
        respondidos.add(id)
        cache[id] = { at: agora }
      }
      for (const it of j?.response?.store_items || []) {
        const id = String(it.appid || "")
        if (!id || typeof it.type !== "number") continue
        const dado = {
          tipo: it.type,
          capa: capaDeAssets(it.assets),
          heroi: heroiDeAssets(it.assets),
          icon: iconeDeAssets(it.assets),
        }
        mapa.set(id, dado)
        cache[id] = { ...dado, at: agora }
      }
      mudou = true
    } catch {
      // Rede fora ou timeout: estes ids ficam SEM veredito e passam pelo
      // filtro. É melhor deixar um DLC escapar do que esvaziar a tela porque
      // uma consulta não respondeu.
    }
  }

  if (mudou) {
    const chaves = Object.keys(cache)
    if (chaves.length > ITENS_MAX) {
      chaves
        .sort((a, b) => (cache[a].at || 0) - (cache[b].at || 0))
        .slice(0, chaves.length - ITENS_MAX)
        .forEach((k) => delete cache[k])
    }
    gravarCache(ITENS_CACHE, cache)
  }
  return { mapa, respondidos }
}

/**
 * Prepara uma página de resultados: completa a capa retrato, tira o que não é
 * jogo e sonda os manifestos. Itens (tipo/capa) e disponibilidade (sushi +
 * manifests) são duas idas de rede independentes e rodam em paralelo; a batch
 * de manifestos cobre todos os appids da página de uma vez (no caminho de
 * busca a página já vem cortada em BUSCA_MAX), então incluir DLCs nela não
 * gera requisição extra.
 *
 * Só remove quem a Steam classificou explicitamente como outra coisa. Se a
 * consulta falhar, a lista passa inteira.
 */
async function preparar(jogos, jaTem = new Set()) {
  // Tipo/capa (itens) e disponibilidade (sushi + manifests) são duas idas de
  // rede independentes: em série custavam ~1,2s + ~1,1s com o servidor lento.
  const appids = jogos.map((g) => g.appid)
  const [{ mapa, respondidos }, disponibilidade] = await Promise.all([
    itensDaLoja(appids),
    carregarDisponibilidade(appids),
  ])
  const filtrados = []
  for (const g of jogos) {
    const id = String(g.appid)
    const it = mapa.get(id)
    if (it) {
      if (it.tipo !== TIPO_JOGO) continue // DLC, demo, trilha sonora, software…
      if (it.capa) g.capa = it.capa
      if (it.heroi) g.heroi = it.heroi
    } else if (respondidos.has(id)) {
      continue // a Steam respondeu e não conhece: removido da loja
    }
    filtrados.push(g)
  }
  await marcarDisponibilidade(filtrados, jaTem, disponibilidade)
  return filtrados
}

// Busca da rede o que a disponibilidade precisa (índice Sushi + manifests em
// lote), sem aplicar. Separado para poder rodar em paralelo com itensDaLoja.
// Uma chamada batch de manifests para a página inteira (em vez de um por jogo
// = N handshakes TLS). O servidor devolve { appid: { url: { ok } } }.
async function carregarDisponibilidade(appids) {
  const ids = (appids || []).filter(Boolean)
  const [sushi, batch] = await Promise.all([
    sushiIds(),
    ids.length
      ? catalogGet(`/catalog/v1/manifests?appids=${encodeURIComponent(ids.join(","))}`)
      : Promise.resolve({ data: null }),
  ])
  return { sushi, geral: batch.data?.data || {} }
}

// Marca cada jogo com os provedores onde o manifesto existe.
// `jaTem` traz os appids que o Hubcap já confirmou (não precisam de sonda).
async function marcarDisponibilidade(jogos, jaTem = new Set(), pre = null) {
  const { sushi, geral } = pre || (await carregarDisponibilidade(jogos.map((g) => g.appid)))
  // Sondagens novas (fallback local p/ appids que o batch nao cobriu),
  // acumuladas para UMA escrita em disco no final.
  const novasLocal = {}

  for (const g of jogos) {
    const fontes = []
    if (jaTem.has(g.appid)) fontes.push("Morrenus")
    const disponibilidade = geral[g.appid]
    if (disponibilidade && typeof disponibilidade === "object") {
      if (disponibilidade[SUSHI_URL(g.appid)]?.ok) fontes.push("Sushi")
      if (disponibilidade[RYUU_URL(g.appid)]?.ok) fontes.push("Ryuu")
      if (disponibilidade[TWENTYTWO_URL(g.appid)]?.ok) fontes.push("TwentyTwo Cloud")
    } else {
      // Sem dados do batch (cold start falhou p/ este appid): cai na sondagem
      // local como antes (HEAD direto, sem depender do servidor).
      if (sushi) {
        if (sushi.has(g.appid)) fontes.push("Sushi")
      } else {
        const r = await existe(SUSHI_URL(g.appid))
        if (r.mudou) novasLocal[SUSHI_URL(g.appid)] = r.entrada
        if (r.ok) fontes.push("Sushi")
      }
      const r2 = await existe(RYUU_URL(g.appid))
      if (r2.mudou) novasLocal[RYUU_URL(g.appid)] = r2.entrada
      if (r2.ok) fontes.push("Ryuu")
    }
    g.fontes = fontes
    g.manifest = fontes.length > 0
  }

  if (Object.keys(novasLocal).length) {
    // Merge contra o estado ATUAL (não sobrescrita cega): `getManifestCache()`
    // pode ter recarregado do disco no meio da sondagem (janela de 60s) e
    // trocado a referência do objeto por baixo dos pés.
    const cache = getManifestCache()
    Object.assign(cache, novasLocal)
    gravarManifestCache(cache)
  }
  return jogos
}

// ---------- Hubcap (catálogo + manifestos) ----------

function mapJogos(data) {
  return (data.games || [])
    .map((g) => ({
      appid: String(g.game_id || ""),
      title: g.game_name || "",
      cover: g.header_image || "",
      manifest: Boolean(g.manifest_available),
    }))
    .filter((g) => g.appid && g.title)
}

// Relevância: a Steam devolve por popularidade, o que joga o jogo exato para
// baixo quando ele tem DLCs/trilhas. Ordenamos por quão bem o título casa com
// o que foi digitado, e só então por disponibilidade de manifesto.
function relevancia(titulo, q) {
  const t = titulo.toLowerCase().trim()
  const s = q.toLowerCase().trim()
  if (t === s) return 0
  if (t.startsWith(s)) return 1
  if (new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(t)) return 2
  if (t.includes(s)) return 3
  return 4
}

// Conteúdo que não é jogo jogável: some no meio dos resultados e raramente é o
// que se procura, então vai para o fim (nunca é escondido).
const ACESSORIO =
  /\b(ost|soundtrack|artbook|art book|digital (comic|artbook|deluxe)|wallpaper|demo|playtest|beta|trilha sonora|skin|costume|avatar|emote|upgrade pack)\b/i

function ordenar(jogos, q) {
  return jogos.sort((a, b) => {
    const ac = ACESSORIO.test(a.title) ? 1 : 0
    const bc = ACESSORIO.test(b.title) ? 1 : 0
    if (ac !== bc) return ac - bc
    const ar = relevancia(a.title, q)
    const br = relevancia(b.title, q)
    if (ar !== br) return ar - br
    return Number(b.manifest) - Number(a.manifest)
  })
}

// Sugestões enquanto digita: SÓ a lista de títulos da Steam, sem sondar
// provedor nenhum. A busca completa leva 1–2s porque confere a disponibilidade
// de cada resultado; usá-la a cada tecla disparava dezenas de requisições ao
// Ryuu e as respostas chegavam fora de ordem. Aqui é uma chamada só.
// Teto de resultados devolvidos pela busca (ver o corte em `search`).
const BUSCA_MAX = 24

const sugCache = new Map()

// Cache do resultado COMPLETO da busca (já sondado). Disponibilidade de
// manifesto muda devagar; 5 min equilibra frescor e latência. Mesmo padrão
// de sugCache/sugEmVoo: cache por termo + dedup de requisição em voo.
const buscaCache = new Map()
const buscaEmVoo = new Map()
const BUSCA_TTL = 5 * 60 * 1000

// A PRIMEIRA chamada a store.steampowered.com de cada processo custa ~3s só de
// DNS + handshake TLS; as seguintes, ~250ms. Isso caía inteiro na primeira
// tecla digitada na busca. `aquecer()` paga esse custo antes, quando a aba da
// loja abre, e mantém o socket vivo. Deduplicado e no máximo 1x por minuto.
let aquecendo = null
let aquecidoEm = 0
async function aquecer() {
  if (aquecendo) return aquecendo
  if (Date.now() - aquecidoEm < 60000) return { ok: true, cache: true }
  aquecendo = (async () => {
    try {
      const r = await gh("https://store.steampowered.com/api/storesearch/?term=a&cc=br", {
        signal: AbortSignal.timeout(8000),
      })
      // Consumir o corpo é obrigatório: sem isso a conexão fica ocupada e a
      // requisição seguinte abre um socket novo — refazendo o handshake que
      // este aquecimento existe justamente para evitar.
      await r.arrayBuffer()
      // O índice do Sushi também é o gargalo da PRIMEIRA busca (a sondagem de
      // disponibilidade). Aqui ele já entra no cache de disco/memória.
      sushiIds().catch(() => {})
      // Os provedores de manifesto são hosts diferentes: cada um paga a própria
      // resolução de nome na primeira sondagem. Abrimos os dois em paralelo,
      // sem esperar — quem chegar antes da busca do usuário já economiza.
      for (const url of [RYUU_URL(730), SUSHI_URL(730)]) {
        gh(url, { method: "HEAD", signal: AbortSignal.timeout(8000) }).catch(() => {})
      }
      aquecidoEm = Date.now()
      return { ok: true }
    } catch (e) {
      return { ok: false, error: String(e.message || e) }
    } finally {
      aquecendo = null
    }
  })()
  return aquecendo
}

// Pré-carrega o catálogo completo do "Em alta" (popular) no espelho local:
// baixa popular, depois items + manifests de TODOS os jogos, em background.
// O usuário troca de aba sem rede na hora — o espelho já tem tudo. Dedup em
// voo; nunca bloqueia.
let precarregando = null
// Requisições em voo por termo: o renderer pode pedir o mesmo termo duas vezes
// (foco + tecla repetida) e sem isto seriam duas idas à Steam.
const sugEmVoo = new Map()

async function suggest(query) {
  const q = query.trim()
  if (q.length < 2) return { ok: true, jogos: [] }
  const chave = q.toLowerCase()
  if (sugCache.has(chave)) return { ok: true, jogos: sugCache.get(chave), cache: true }
  if (sugEmVoo.has(chave)) return sugEmVoo.get(chave)
  const pedido = suggestDaSteam(q, chave).finally(() => sugEmVoo.delete(chave))
  sugEmVoo.set(chave, pedido)
  return pedido
}

async function suggestDaSteam(q, chave) {
  // Sugestão local primeiro: evita seis segundos de timeout quando o app está
  // sem rede e reaproveita exatamente o mesmo índice/ranking da busca completa.
  const locais = buscarCatalogoLocal(q, 8).map((jogo) => ({
    appid: String(jogo.appid || jogo.id || ""),
    title: String(jogo.title || ""),
    cover: jogo.cover || jogo.capa || "",
  }))
  if (locais.length) return { ok: true, jogos: locais, cache: true }

  // As sugestões do dropdown vêm da Steam viva (storesearch) — as MESMAS que a
  // Steam mostra, rápidas (~0.3s) e na ordem de popularidade dela. O catálogo
  // do servidor ficava como fallback (sem DLCs, mas pode estar frio). O filtro
  // por `tipo` usa o cache de items local para tirar DLCs/demos das sugestões
  // reais da Steam.
  let jogos = null
  try {
    const r = await gh(
      `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&cc=br&l=${steamLang()}`,
      { signal: AbortSignal.timeout(6000) },
    )
    if (r.ok) {
      const data = await r.json()
      const crus = (data.items || []).map((g) => ({
        appid: String(g.id || ""),
        title: g.name || "",
        cover: g.tiny_image || `https://cdn.cloudflare.steamstatic.com/steam/apps/${g.id}/header.jpg`,
      }))
      // Filtra DLCs/demos/trilhas (tipo != 0) usando SÓ o cache de items
      // local. Nada de rede aqui: o dropdown responde a cada tecla e um fetch
      // por appid faria o usuário esperar. Appid sem tipo no cache passa —
      // melhor sugerir um item duvidoso do que atrasar a digitação.
      const tipos = lerCache(ITENS_CACHE) || {}
      jogos = crus.filter((g) => {
        const it = tipos[g.appid]
        if (it && it.tipo !== 0) return false // DLC/demo/trilha/software
        return true
      })
      jogos = jogos.slice(0, 8)
    }
  } catch {
    /* cai no fallback abaixo */
  }

  if (!jogos || !jogos.length) {
    // Fallback: catálogo do servidor (sem DLCs, mas pode estar frio).
    const remoto = await catalogGet(`/catalog/v1/search?q=${encodeURIComponent(q)}`)
    const itens = Array.isArray(remoto.data?.itens) ? remoto.data.itens : []
    jogos = itens
      .slice(0, 8)
      .map((g) => ({ appid: String(g.appid), title: g.title, cover: g.cover }))
  }

  // Digitar volta atrás (backspace) e repetir termos é comum; o cache evita
  // repetir a chamada. Limitado para não crescer sem fim numa sessão longa.
  if (sugCache.size > 100) sugCache.clear()
  sugCache.set(chave, jogos)
  return { ok: true, jogos }
}

// Busca unindo TODAS as fontes. Antes o catálogo do Hubcap era a única lista
// consultada, então um jogo presente no Ryuu/Sushi não aparecia — mesmo com o
// download funcionando perfeitamente por eles. Agora a Steam dá a lista de
// títulos (catálogo completo, sem key) e cada resultado é conferido contra
// todos os provedores.
function normalizarOpcoesBusca(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) return {}
  return { ...options }
}

function chaveOpcoesBusca(options = {}) {
  const out = {}
  for (const key of [
    "launcher",
    "genre",
    "genres",
    "genero",
    "tag",
    "tags",
    "installed",
    "instalado",
    "filters",
    "filtros",
    "facets",
    "facetas",
    "offset",
    "limit",
  ]) {
    if (!Object.prototype.hasOwnProperty.call(options, key)) continue
    const value = options[key]
    if (Array.isArray(value)) out[key] = [...value].map(String).sort()
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    } else out[key] = value
  }
  return JSON.stringify(out)
}

function metadadosBusca(options = {}) {
  const local = metadadosCatalogoLocal(options)
  return { indice: local.index, index: local.index, facets: local.facets, facetas: local.facets }
}

async function search(query, options = {}) {
  if (typeof options === "number") options = { limit: options }
  const filtros = normalizarOpcoesBusca(options)
  const chaveBase = String(query || "")
    .trim()
    .toLowerCase()
  const chave = `${chaveBase}|${chaveOpcoesBusca(filtros)}`
  if (chaveBase.length >= 2) {
    const hit = buscaCache.get(chave)
    if (hit && Date.now() - hit.at < BUSCA_TTL) return { ...hit.res, cache: true }
    if (buscaEmVoo.has(chave)) return buscaEmVoo.get(chave)
    const pedido = _searchReal(query, chaveBase, filtros, chave).finally(() =>
      buscaEmVoo.delete(chave),
    )
    buscaEmVoo.set(chave, pedido)
    return pedido
  }
  return _searchReal(query, chaveBase, filtros, chave)
}

async function _searchReal(query, chaveBase, options = {}, cacheKey = chaveBase) {
  const buscaOffset =
    Number.isSafeInteger(Number(options.offset)) && Number(options.offset) >= 0
      ? Number(options.offset)
      : 0
  const buscaLimit =
    Number.isSafeInteger(Number(options.limit)) && Number(options.limit) > 0
      ? Number(options.limit)
      : BUSCA_MAX
  const catalogLimit =
    Number.isSafeInteger(Number(options.limit)) && Number(options.limit) > 0
      ? Number(options.limit)
      : 40
  // Primeiro tenta o índice local persistido. A busca fica útil mesmo sem
  // servidor/DNS e não espera o timeout de rede para devolver uma página já
  // conhecida. A atualização do índice acontece quando uma página remota é
  // recebida (ou no warm-up/paginação da loja).
  const locais = buscarCatalogoLocal(query, BUSCA_MAX, options)
  if (locais.length) {
    const meta = metadadosBusca(options)
    const res = { ok: true, jogos: locais, fonte: "local", avisos: [], cache: true, ...meta }
    if (chaveBase.length >= 2) {
      if (buscaCache.size > 50) buscaCache.clear()
      buscaCache.set(cacheKey, { at: Date.now(), res })
    }
    return res
  }

  // Sem hit local, consulta o catálogo do servidor (85k jogos Steam com appid
  // real + capa). Resultados recebidos também entram no índice para a próxima
  // busca offline; o payload público continua { ok, jogos, fonte, avisos }.
  try {
    const remoto = await catalogGet(`/catalog/v1/search?q=${encodeURIComponent(query)}`)
    const itens = Array.isArray(remoto.data?.itens) ? remoto.data.itens : []
    if (itens.length) {
      indexarCatalogo(itens)
      const filtrados = filtrarCatalogo(itens, options)
      const selecionados = filtrados.slice(buscaOffset, buscaOffset + catalogLimit)
      const jogos = selecionados.length ? await preparar(selecionados) : []
      const meta = metadadosBusca(options)
      const res = { ok: true, jogos, fonte: "catalogo", avisos: [], ...meta }
      if (chaveBase.length >= 2) {
        if (buscaCache.size > 50) buscaCache.clear()
        buscaCache.set(cacheKey, { at: Date.now(), res })
      }
      return res
    }
  } catch {
    // se falhar, segue para a rede normalmente
  }
  const cfg = readConfig()
  const porId = new Map()
  const erros = []
  const comHubcap = new Set()

  // As duas fontes vão JUNTAS. Em série, a busca somava as duas latências
  // (~3s cada partindo do Brasil) antes mesmo de começar a sondar
  // disponibilidade — em paralelo custa o tempo da mais lenta.
  //
  // 1) Hubcap: melhores metadados (capa oficial) e já diz o que ele tem.
  // 2) Steam: catálogo completo e sem chave. É o que garante encontrar jogos
  //    que o Hubcap não indexa mas os outros provedores servem.
  const pHubcap = cfg.hubcap_api_key
    ? gh(`${HUBCAP_BASE}/library?search=${encodeURIComponent(query)}`, {
        headers: { Authorization: `Bearer ${cfg.hubcap_api_key}` },
        signal: AbortSignal.timeout(12000),
      })
    : null
  const pSteam = gh(
    `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&cc=br&l=${steamLang()}`,
    { signal: AbortSignal.timeout(12000) },
  )
  const [rHubcap, rSteam] = await Promise.allSettled([pHubcap, pSteam])

  if (pHubcap) {
    try {
      if (rHubcap.status !== "fulfilled") throw rHubcap.reason
      if (!rHubcap.value.ok) throw new Error(`HTTP ${rHubcap.value.status}`)
      for (const g of mapJogos(await rHubcap.value.json())) {
        if (g.manifest) comHubcap.add(g.appid)
        porId.set(g.appid, g)
      }
    } catch (e) {
      erros.push(`Hubcap: ${e.message}`)
    }
  }

  try {
    if (rSteam.status !== "fulfilled") throw rSteam.reason
    if (!rSteam.value.ok) throw new Error(`HTTP ${rSteam.value.status}`)
    const data = await rSteam.value.json()
    for (const g of data.items || []) {
      const appid = String(g.id || "")
      if (!appid || !g.name || porId.has(appid)) continue
      porId.set(appid, {
        appid,
        title: g.name,
        // O `tiny_image` é pequeno, mas vem com o hash do asset — para jogos
        // do esquema novo é a ÚNICA arte alcançável sem uma chamada extra.
        // O caminho antigo, montado só com o appid, fica de reserva.
        cover:
          g.tiny_image || `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`,
        preco: precoBusca(g.price),
        manifest: false,
      })
    }
  } catch (e) {
    erros.push(`Steam: ${e.message}`)
  }

  const jogos = filtrarCatalogo([...porId.values()], options)
  if (jogos.length) indexarCatalogo(jogos)
  if (!jogos.length) {
    return { ok: false, error: erros.join(" · ") || "nenhum resultado" }
  }
  // Ordena ANTES de preparar e corta em BUSCA_MAX: sondar disponibilidade
  // custa 2 requisições por jogo, e a busca trazia até 40 resultados dos quais
  // ninguém olha o final. Ordenando por relevância primeiro, o corte cai só na
  // cauda irrelevante.
  ordenar(jogos, query)
  const encontrados = await preparar(jogos.slice(buscaOffset, buscaOffset + buscaLimit), comHubcap)
  ordenar(encontrados, query)
  const meta = metadadosBusca(options)
  const res = { ok: true, jogos: encontrados, fonte: "multi", avisos: erros, ...meta }
  if (chaveBase.length >= 2) {
    if (buscaCache.size > 50) buscaCache.clear()
    buscaCache.set(cacheKey, { at: Date.now(), res })
  }
  return res
}

// "Mais baixados/em alta" (o Hubcap não tem ranking): SteamSpy top 100 das
// últimas 2 semanas — sem API key.
// Cache em disco do "Em alta": a lista custa ~3s (SteamSpy + 24 sondagens de
// disponibilidade) e mudava a cada abertura da aba, deixando a tela vazia. Em
// disco, e não em memória, para sobreviver ao fechar o app — é justamente a
// primeira abertura que doía.
const POPULAR_CACHE = path.join(DATA_DIR, "store_popular_cache.json")
const POPULAR_TTL = 6 * 60 * 60 * 1000 // 6h: "top da quinzena" muda devagar

function lerPopularCache() {
  try {
    const c = JSON.parse(fs.readFileSync(POPULAR_CACHE, "utf-8"))
    // `buscarPopular` grava { at, completa }; formatos antigos gravavam
    // { at, jogos }. Aceitar os dois: exigir só `jogos` fazia o cache novo
    // ser sempre descartado e a aba refazia a busca do SteamSpy a cada
    // abertura (~7s de espera com a grade em esqueleto).
    if (Array.isArray(c.completa) && c.completa.length) return c
    if (Array.isArray(c.jogos) && c.jogos.length) return c
  } catch {}
  return null
}

async function buscarPopular(lista = "top100in2weeks") {
  const r = await gh(`https://steamspy.com/api.php?request=${lista}`, {
    signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) throw new Error(`SteamSpy HTTP ${r.status}`)
  const data = await r.json()
  const completa = ordenarPorPopularidade(Object.values(data))
    .map((g) => ({
      appid: String(g.appid || ""),
      title: g.name || "",
      cover: `https://cdn.akamai.steamstatic.com/steam/apps/${g.appid}/header.jpg`,
      manifest: false,
    }))
    .filter((g) => g.appid && g.title)
  // Cache guarda a lista COMPLETA (dump SteamSpy inteiro). A sondagem —
  // parte cara — acontece só na fatia servida por popular(), não aqui.
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(POPULAR_CACHE, JSON.stringify({ at: Date.now(), completa }))
  } catch {}
  indexarCatalogo(completa)
  return completa
}

// Entrega o cache na hora e, se estiver velho, atualiza em segundo plano
// (stale-while-revalidate): a aba abre instantânea e o conteúdo se renova
// sozinho para a próxima vez, em vez de fazer o usuário esperar.
// `lista` escolhe entre a quinzena (Em alta) e o acumulado (Mais jogados).
let popularEmVoo = null
function normalizarArgsPopular(lista, limite, offset, options) {
  if (lista && typeof lista === "object") {
    const arg = lista
    return {
      lista: arg.lista || "top100in2weeks",
      limite: arg.limite ?? arg.limit ?? 40,
      offset: arg.offset ?? 0,
      options: { ...arg, ...(options || {}) },
    }
  }
  if (offset && typeof offset === "object") {
    return {
      lista: lista || "top100in2weeks",
      limite,
      offset: 0,
      options: { ...offset, ...(options || {}) },
    }
  }
  return { lista: lista || "top100in2weeks", limite, offset, options: options || {} }
}

function paginaComMeta(jogos, offset, limit, options = {}) {
  const itens = Array.isArray(jogos) ? jogos : []
  const off = Math.max(0, Number(offset) | 0)
  const lim = Math.max(1, Number(limit) | 0)
  const fatia = itens.slice(off, off + lim)
  return {
    jogos: fatia,
    offset: off,
    total: itens.length,
    limit: lim,
    has_more: off + fatia.length < itens.length,
    next_offset: off + fatia.length < itens.length ? off + fatia.length : null,
    ...metadadosBusca(options),
  }
}

async function popular(lista = "top100in2weeks", limite = 40, offset = 0, options = {}) {
  const args = normalizarArgsPopular(lista, limite, offset, options)
  lista = args.lista
  limite = args.limite
  offset = args.offset
  const filtros = args.options
  const off = Math.max(0, Number(offset) | 0)
  const lim = Math.max(1, Number(limite) | 0)

  // Catálogo infinito: "all" (o desktop) navega os ~100.000+ jogos da Steam
  // (coletados via SteamSpy por gênero, com NOME real) paginados — como a
  // Steam/Hydra. O servidor já devolve nome+arte (capa) por página; SEM
  // chamar preparar (que re-buscaria items+manifests = 2 chamadas extras por
  // página, ~1.1s). O renderer só precisa de appid/title/cover.
  if (lista === "all") {
    const remoto = await catalogGet(`/catalog/v1/catalog?offset=${off}&limite=${lim}`)
    if (Array.isArray(remoto.data?.itens)) {
      indexarCatalogo(remoto.data.itens)
      const itens = filtrarCatalogo(remoto.data.itens, filtros)
      const meta = metadadosBusca(filtros)
      return {
        ok: true,
        jogos: itens,
        offset: off,
        total: possuiFiltrosCatalogo(filtros)
          ? itens.length
          : Number(remoto.data.total) || itens.length,
        limit: lim,
        has_more: off + itens.length < (Number(remoto.data.total) || itens.length),
        next_offset:
          off + itens.length < (Number(remoto.data.total) || itens.length)
            ? off + itens.length
            : null,
        cache: Boolean(remoto.fallback),
        ...meta,
      }
    }
    // Se esta página ainda não tem espelho, o índice pode ter sido alimentado
    // por outra página/execução. Entrega uma fatia local determinística em vez
    // de transformar a aba em uma tela vazia offline.
    garantirIndiceCatalogo()
    const localPage = paginaCatalogoLocal({ offset: off, limit: lim, ...filtros })
    if (localPage.total)
      return {
        ok: true,
        jogos: localPage.itens,
        offset: localPage.offset,
        total: localPage.total,
        limit: localPage.limit,
        has_more: localPage.has_more,
        next_offset: localPage.next_offset,
        cache: true,
        offline: true,
        facets: localPage.facets,
        facetas: localPage.facets,
        index: localPage.index,
        indice: localPage.index,
      }
    // fallback: se o catalog falhar, cai no fluxo antigo abaixo
  }

  // As listas alternativas (top100forever, etc.) vivem no cache genérico,
  // uma entrada por lista, com prefixo "__" para não colidir com gêneros.
  if (lista !== "top100in2weeks") {
    const remoto = await catalogGet(`/catalog/v1/genre?lista=${encodeURIComponent(lista)}`)
    const dadosRemotos = remoto.data?.data
    const listaRemota = Array.isArray(dadosRemotos)
      ? dadosRemotos
      : dadosRemotos?.completa || dadosRemotos?.jogos
    if (Array.isArray(listaRemota) && listaRemota.length) {
      indexarCatalogo(listaRemota)
      const filtrada = filtrarCatalogo(listaRemota, filtros)
      const fatia = await preparar(filtrada.slice(off, off + lim))
      return { ok: true, ...paginaComMeta(filtrada, off, lim, filtros), jogos: fatia }
    }
    const cache = lerCache(GENERO_CACHE) || {}
    const chave = `__${lista}`
    const guardado = cache[chave]
    let completa =
      guardado && Date.now() - (guardado.at || 0) < GENERO_TTL && Array.isArray(guardado.completa)
        ? guardado.completa
        : null
    if (!completa) {
      try {
        completa = await buscarSteamSpyCompleta(`https://steamspy.com/api.php?request=${lista}`)
        cache[chave] = { at: Date.now(), completa }
        gravarCache(GENERO_CACHE, cache)
      } catch (e) {
        if (guardado && Array.isArray(guardado.jogos)) {
          const filtrada = filtrarCatalogo(guardado.jogos, filtros)
          const pagina = paginaComMeta(filtrada, off, lim, filtros)
          return { ok: true, ...pagina, cache: true, velho: true }
        }
        return { ok: false, error: String(e.message || e) }
      }
    }
    indexarCatalogo(completa)
    const filtrada = filtrarCatalogo(completa, filtros)
    const fatia = await preparar(filtrada.slice(off, off + lim))
    return { ok: true, ...paginaComMeta(filtrada, off, lim, filtros), jogos: fatia }
  }
  const remoto = await catalogGet("/catalog/v1/popular?limite=1000&offset=0")
  if (Array.isArray(remoto.data?.itens) && remoto.data.itens.length) {
    indexarCatalogo(remoto.data.itens)
    const filtrada = filtrarCatalogo(remoto.data.itens, filtros)
    const fatia = await preparar(filtrada.slice(off, off + lim))
    const pagina = paginaComMeta(filtrada, off, lim, filtros)
    return {
      ok: true,
      ...pagina,
      jogos: fatia,
      total: possuiFiltrosCatalogo(filtros)
        ? pagina.total
        : Number(remoto.data.total) || pagina.total,
      cache: Boolean(remoto.fallback),
    }
  }
  // "Em alta": cache dedicado com stale-while-revalidate. Guardamos a lista
  // completa e paginamos aqui; a revalidação em voo continua invisível.
  const c = lerPopularCache()
  const velho = !c || Date.now() - (c.at || 0) > POPULAR_TTL
  const servir = async (completa) => {
    indexarCatalogo(completa)
    const filtrada = filtrarCatalogo(completa, filtros)
    const fatia = await preparar(filtrada.slice(off, off + lim))
    const pagina = paginaComMeta(filtrada, off, lim, filtros)
    return { ...pagina, jogos: fatia }
  }
  const completaDo = (c) =>
    Array.isArray(c?.completa) ? c.completa : Array.isArray(c?.jogos) ? c.jogos : null
  const completaLocal = completaDo(c)
  if (completaLocal?.length) indexarCatalogo(completaLocal)
  if (c && !velho) {
    const completa = completaDo(c)
    if (completa) {
      const s = await servir(completa)
      return { ok: true, ...s, cache: true }
    }
  }
  if (!popularEmVoo) {
    popularEmVoo = buscarPopular().finally(() => {
      popularEmVoo = null
    })
  }
  const completaCache = completaDo(c)
  if (completaCache) {
    popularEmVoo.catch(() => {}) // renova em segundo plano; erro não interessa
    const s = await servir(completaCache)
    return { ok: true, ...s, cache: true, revalidando: true }
  }
  try {
    const completa = await popularEmVoo
    const s = await servir(completa)
    return { ok: true, ...s }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
}

// O SteamSpy devolve um OBJETO indexado por appid. Chaves que parecem inteiro
// são reordenadas numericamente pelo JS, então Object.values() entregava a
// lista em ordem de appid — o "Em alta" abria com Counter-Strike (10) e
// Half-Life (70), não com o que está sendo jogado. `ccu` é o número de
// jogadores simultâneos, que é exatamente o critério que se quer.
function ordenarPorPopularidade(lista) {
  return [...lista].sort((a, b) => (Number(b.ccu) || 0) - (Number(a.ccu) || 0))
}

// ---------- Loja do modo console ----------
// Cache em disco parametrizado. O "Em alta" acima já tinha o seu; com três
// caches diferentes (populares, detalhes, gêneros), copiar a lógica em cada um
// só convida a divergirem.
function lerCache(arquivo) {
  try {
    return JSON.parse(fs.readFileSync(arquivo, "utf-8"))
  } catch {
    return null
  }
}

function gravarCache(arquivo, dados) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const tmp = `${arquivo}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(dados))
    fs.renameSync(tmp, arquivo) // atômico: nunca deixa o cache pela metade
  } catch {}
}

// Os itens do featuredcategories usam `id`/`name`, e não `appid`/`title` como o
// resto da loja. Normalizar aqui evita que o carrossel receba capa vazia.
// Preço em centavos + moeda ISO, como o featuredcategories devolve. Vem na
// moeda da região, então não precisamos converter nada — só formatar.
function precoDestaque(centavos, moeda) {
  if (typeof centavos !== "number" || !moeda) return ""
  if (centavos === 0) return "Gratuito"
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: moeda }).format(
      centavos / 100,
    )
  } catch {
    return ""
  }
}

// O storesearch usa outro formato de preço: { currency, initial, final }.
function precoBusca(p) {
  if (!p) return ""
  return precoDestaque(p.final, p.currency)
}

const GENERO_CACHE = path.join(DATA_DIR, "store_genre_cache.json")
const GENERO_TTL = 12 * 60 * 60 * 1000

// Busca o dump inteiro de um endpoint SteamSpy e retorna a lista completa
// (sem sondar). Usado por popular() para separar "busca +
// cache" de "sondagem da fatia servida" — a sondagem é o custo real
// (um HEAD por jogo em cada provedor), então só rodamos na página pedida.
async function buscarSteamSpyCompleta(url) {
  const r = await gh(url, { signal: AbortSignal.timeout(25000) })
  if (!r.ok) throw new Error(`SteamSpy HTTP ${r.status}`)
  const data = await r.json()
  return ordenarPorPopularidade(Object.values(data))
    .map((g) => ({
      appid: String(g.appid || ""),
      title: g.name || "",
      cover: `https://cdn.akamai.steamstatic.com/steam/apps/${g.appid}/header.jpg`,
      manifest: false,
    }))
    .filter((g) => g.appid && g.title)
}

// Pasta de instalação do jogo.
function steamAppsDirs() {
  const home = os.homedir()
  const dirs = new Map()
  // Windows compara caminho sem case; o registro e o libraryfolders.vdf
  // discordam na capitalização e o mesmo steamapps entrava duas vezes.
  const chave = (p) => (process.platform === "win32" ? p.toLowerCase() : p)
  const add = (p) => dirs.set(chave(p), p)
  if (process.platform === "win32") {
    const { findSteamDir } = require("./steam-path")
    const base = findSteamDir()
    const main = path.join(base, "steamapps")
    add(main)
    try {
      const vdf = fs.readFileSync(path.join(main, "libraryfolders.vdf"), "utf-8")
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) {
        add(path.join(m[1].replace(/\\\\/g, "/").replace(/\//g, "\\"), "steamapps"))
      }
    } catch {}
    return [...dirs.values()]
  }
  const bases = process.env.STEAM_DIR ? [process.env.STEAM_DIR] : [
    path.join(home, ".steam", "steam"),
    path.join(home, ".local", "share", "Steam"),
    path.join(home, ".var", "app", "com.valvesoftware.Steam", ".local", "share", "Steam"),
  ]
  for (const base of bases) {
    const main = path.join(base, "steamapps")
    add(main)
    try {
      const vdf = fs.readFileSync(path.join(main, "libraryfolders.vdf"), "utf-8")
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) {
        add(path.join(m[1].replace(/\\\\/g, "/"), "steamapps"))
      }
    } catch {}
  }
  return [...dirs.values()]
}

function gameInstallDir(g) {
  const appid = String(g?.id || "").replace(/^steam:/, "")
  if (g?.launcher === "custom" && g.exe) return path.dirname(g.exe)
  if (g?.launcher === "steam" || String(g?.id || "").startsWith("steam:")) {
    for (const dir of steamAppsDirs()) {
      const acf = path.join(dir, `appmanifest_${appid}.acf`)
      if (fs.existsSync(acf)) {
        const m = /"installdir"\s+"([^"]+)"/.exec(fs.readFileSync(acf, "utf-8"))
        if (m) return path.join(dir, "common", m[1])
      }
    }
  }
  if (g?.launcher === "epic") {
    const legendaryCfg = process.platform === "win32"
      ? path.join(home, "AppData", "Local", "legendary")
      : path.join(home, ".config", "legendary")
    try {
      const inst = JSON.parse(
        fs.readFileSync(path.join(legendaryCfg, "installed.json"), "utf-8"),
      )
      const app = String(g.id).replace(/^epic:/, "")
      if (inst[app]?.install_path) return inst[app].install_path
    } catch {}
  }
  return ""
}

// Provedores de manifesto (estilo luatools): tentados EM ORDEM até um
// devolver depots. Todos devolvem um zip no formato SteamTools (.lua+manifest).
const PROVEDORES = [
  {
    // "Morrenus" virou "Hubcap" (mesmo serviço, domínio novo). A chave vai
    // SÓ no header de autorizacao — antes ela tambem ia na query
    // (`?api_key=`), o que a deixava registrada em log de proxy/CDN.
    nome: "Hubcap",
    url: (appid) => `${HUBCAP_BASE}/manifest/${appid}`,
    headers: (cfg) => ({ Authorization: `Bearer ${cfg.hubcap_api_key}` }),
    precisaKey: true,
  },
  { nome: "Ryuu", url: (appid) => RYUU_URL(appid), headers: () => ({}) },
  { nome: "Sushi", url: (appid) => SUSHI_URL(appid), headers: () => ({}) },
  // Último da fila: o host não respondia nos testes (timeout, sem HTTP algum).
  // Fica como último recurso para o caso de voltar, nunca atrasando os outros.
  { nome: "TwentyTwo Cloud", url: (appid) => TWENTYTWO_URL(appid), headers: () => ({}) },
]

// Extrai um provedor num outDir isolado (subdiretório por nome). Devolve
// {ok, dados?, erro?} — a validação de zip/JSON/rede fica encapsulada aqui.
async function extrairProvedor(p, appid, cfg, outDir) {
  try {
    // Sem teto de tempo, um provedor lento (o Ryuu chegou a 100s nos testes)
    // segura o pedido inteiro e o usuário fica olhando para uma tela parada.
    const r = await gh(p.url(appid, cfg), {
      headers: { "User-Agent": "arcadia", ...p.headers(cfg) },
      signal: AbortSignal.timeout(45000),
    })
    if (!r.ok) return { ok: false, erro: `HTTP ${r.status}` }
    const buf = Buffer.from(await r.arrayBuffer())
    // Zip válido começa com PK — alguns provedores devolvem HTML/erro com 200.
    if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
      return { ok: false, erro: "resposta não é zip" }
    }
    const zipPath = path.join(TMP_DIR, `manifest_${appid}_${p.nome.replace(/\s+/g, "_")}.zip`)
    fs.writeFileSync(zipPath, buf)
    fs.rmSync(outDir, { recursive: true, force: true })
    fs.mkdirSync(outDir, { recursive: true })
    await new Promise((resolve, reject) => {
      if (process.platform === "win32") {
        execFile("powershell", [
          "-NoProfile", "-Command",
          `Expand-Archive -Path "${zipPath}" -DestinationPath "${outDir}" -Force`
        ], (error) => {
          if (!error) return resolve()
          reject(new Error(String(error?.message || error)))
        })
      } else {
        execFile("python3", ["-m", "zipfile", "-e", zipPath, outDir], (error) => {
          if (!error) return resolve()
          reject(new Error(String(error?.message || error)))
        })
      }
    })
    try {
      fs.rmSync(zipPath, { force: true })
    } catch {}
    const dados = lerLuas(outDir, appid)
    if (!dados.depots.length) return { ok: false, erro: "zip sem depots" }
    return { ok: true, dados }
  } catch (e) {
    return { ok: false, erro: String(e) }
  }
}

// Baixa o zip do appid de VÁRIOS provedores e monta um outDir final com o
// melhor conjunto de .manifest disponíveis, cobrindo o caso em que nenhum
// provedor sozinho tem tudo. Early-exit quando
// o primeiro provedor já traz o pacote completo, para não gastar rede à toa.
//
// Estratégia:
//   1) Percorrer PROVEDORES na ordem, extraindo cada um num outDir separado.
//   2) Se o primeiro tem .manifest para 100% dos seus depots, ganha e sai.
//   3) Se não, seguir. Depois de percorrer todos, escolher para cada depot
//      encontrado a MELHOR fonte de .manifest disponível — preferindo a versão
//      do provedor "líder" (o primeiro que respondeu), caindo em qualquer
//      versão disponível nos outros. Um .manifest antigo de um depot ainda
//      instala uma versão funcional do jogo — o DepotDownloader aceita.
async function getManifest(appid) {
  const cfg = readConfig()
  fs.mkdirSync(TMP_DIR, { recursive: true })
  const outDirFinal = path.join(TMP_DIR, `manifest_${appid}`)

  const respostas = [] // {nome, outDir, dados}
  const erros = []

  for (const p of PROVEDORES) {
    if (p.precisaKey && !cfg.hubcap_api_key) continue
    const outDir = path.join(TMP_DIR, `manifest_${appid}_${p.nome.replace(/\s+/g, "_")}`)
    const r = await extrairProvedor(p, appid, cfg, outDir)
    if (!r.ok) {
      erros.push(`${p.nome}: ${r.erro}`)
      continue
    }
    respostas.push({ nome: p.nome, outDir, dados: r.dados })

    // Early-exit: se o primeiro provedor a responder cobre TODOS os seus
    // depots com .manifest binário, ele ganha e cortamos a cascata aqui —
    // é o caminho normal (Morrenus completo, indies etc).
    const comManifest = r.dados.depots.filter((d) =>
      fs.existsSync(path.join(outDir, `${d.depotId}_${d.manifestId}.manifest`)),
    ).length
    if (respostas.length === 1 && comManifest === r.dados.depots.length) {
      fs.rmSync(outDirFinal, { recursive: true, force: true })
      fs.renameSync(outDir, outDirFinal)
      storeLog(
        `manifesto ${appid}: ${p.nome} (${r.dados.depots.length} depots, todos com .manifest)`,
      )
      const ret = { ok: true, appid: String(appid), ...r.dados, outDir: outDirFinal, fonte: p.nome }
      await enriquecerMetadata(appid, r.dados.depots, ret)
      return ret
    }
  }

  if (!respostas.length) {
    return { ok: false, error: erros.join(" · ") || "nenhum provedor disponível" }
  }

  // Merge entre os provedores que responderam. Líder = primeiro a responder;
  // ele define a lista base de depots + token/dlcs preferidos.
  const lider = respostas[0]
  fs.rmSync(outDirFinal, { recursive: true, force: true })
  fs.mkdirSync(outDirFinal, { recursive: true })

  const depotsFinais = []
  const pulados = []
  const contribuidores = new Set()
  const depotsVistos = new Set()

  // Percorre depots na ordem do líder e depois os que só aparecem nos outros.
  const iterar = [lider, ...respostas.filter((r) => r !== lider)]
  for (const resp of iterar) {
    for (const d of resp.dados.depots) {
      if (depotsVistos.has(d.depotId)) continue
      depotsVistos.add(d.depotId)

      let escolha = null
      // 1ª preferência: a versão que o líder aponta, se o .manifest está no zip dele.
      const noLider = lider.dados.depots.find((x) => x.depotId === d.depotId)
      if (noLider) {
        const mf = path.join(lider.outDir, `${noLider.depotId}_${noLider.manifestId}.manifest`)
        if (fs.existsSync(mf)) {
          escolha = {
            manifestId: noLider.manifestId,
            key: noLider.key,
            size: noLider.size,
            mfPath: mf,
            fonte: lider.nome,
          }
        }
      }
      // 2ª preferência: qualquer provedor com o MESMO depot cujo .manifest
      // binário exista. O manifest_id pode ser mais antigo — ainda funciona.
      if (!escolha) {
        for (const outra of respostas) {
          const cand = outra.dados.depots.find((x) => x.depotId === d.depotId)
          if (!cand) continue
          const mf = path.join(outra.outDir, `${cand.depotId}_${cand.manifestId}.manifest`)
          if (fs.existsSync(mf)) {
            // A chave é constante por depot; se este provedor não tiver,
            // pega de qualquer .lua que mencione o depot.
            const key =
              cand.key ||
              respostas
                .map((r) => r.dados.depots.find((x) => x.depotId === d.depotId)?.key)
                .find(Boolean) ||
              ""
            escolha = {
              manifestId: cand.manifestId,
              key,
              size: cand.size,
              mfPath: mf,
              fonte: outra.nome,
            }
            break
          }
        }
      }
      if (!escolha) {
        pulados.push(d.depotId)
        continue
      }
      // Copia o .manifest escolhido para o outDir final com o nome
      // <depot>_<manifest>.manifest que prepareDownload já espera.
      const destMf = path.join(outDirFinal, `${d.depotId}_${escolha.manifestId}.manifest`)
      fs.copyFileSync(escolha.mfPath, destMf)
      depotsFinais.push({
        depotId: d.depotId,
        manifestId: escolha.manifestId,
        key: escolha.key,
        size: escolha.size,
      })
      contribuidores.add(escolha.fonte)
    }
  }

  // Limpa os outDirs individuais — só o outDirFinal fica.
  for (const r of respostas) {
    try {
      fs.rmSync(r.outDir, { recursive: true, force: true })
    } catch {}
  }

  if (!depotsFinais.length) {
    // Nada colável — devolve a mesma mensagem detalhada que o usuário já vê.
    const detalhes = respostas.map(
      (r) => `${r.nome}: ${r.dados.depots.length} depot(s), 0 com .manifest`,
    )
    return { ok: false, error: [...erros, ...detalhes].join(" · ") }
  }

  // Token e DLCs: preferir líder; se ele não tem, cair em qualquer que tenha.
  const token = lider.dados.token || respostas.find((r) => r.dados.token)?.dados.token || ""
  const dlcs = lider.dados.dlcs.length
    ? lider.dados.dlcs
    : respostas.find((r) => r.dados.dlcs.length)?.dados.dlcs || []

  const extras = [...contribuidores].filter((f) => f !== lider.nome)
  const fonteStr = extras.length ? `${lider.nome} (+manifests de ${extras.join(",")})` : lider.nome
  storeLog(
    `manifesto ${appid}: ${fonteStr} (${depotsFinais.length} depots${pulados.length ? `, ${pulados.length} pulado(s)` : ""})`,
  )
  const ret = {
    ok: true,
    appid: String(appid),
    depots: depotsFinais,
    token,
    dlcs,
    outDir: outDirFinal,
    fonte: fonteStr,
  }
  await enriquecerMetadata(appid, depotsFinais, ret)
  return ret
}

// Muta o array de depots adicionando os/language/dlcAppid/name via api.steamcmd.net.
// Sem isso o UI não sabe agrupar e a lista de depots vira só IDs numéricos.
async function enriquecerMetadata(appid, depots, resultado) {
  try {
    const info = await fetchAppInfo(appid)
    if (!info) {
      storeLog(`meta ${appid}: api.steamcmd.net devolveu vazio`)
      return
    }
    if (resultado && info.installdir) resultado.installdir = info.installdir
    const meta = info.depotsMeta
    const gameName = info.name || ""
    for (const d of depots) {
      const m = meta[String(d.depotId)]
      if (!m) continue
      d.os = m.os || ""
      d.language = m.language || ""
      d.dlcAppid = m.dlcAppid || ""
      d.shared = !!m.shared
      d.optional = !!m.optional
      d.name = m.name || gameName || String(d.depotId)
    }
    // Cruzar com extended.listofdlc: muitos DLCs (Phantom Liberty, etc) são
    // appids separados e seus depots aparecem no manifesto do jogo base SEM
    // dlcappid tag. Buscar appinfo de cada DLC para saber quais depotIds
    // pertencem a ele + o nome do DLC.
    for (const dlcId of info.listofdlc || []) {
      try {
        const dlc = await fetchAppInfo(dlcId)
        if (!dlc) continue
        const dlcName = dlc.name || `DLC ${dlcId}`
        for (const d of depots) {
          const dm = dlc.depotsMeta[String(d.depotId)]
          if (!dm) continue
          d.dlcAppid = dlcId
          d.name = dlcName
          if (!d.os) d.os = dm.os || ""
          if (!d.language) d.language = dm.language || ""
        }
      } catch {}
    }
    // Nomes dos DLCs marcados originalmente (via config.dlcappid).
    const dlcDireto = [
      ...new Set(depots.map((d) => d.dlcAppid).filter((a) => a && !info.listofdlc.includes(a))),
    ]
    if (dlcDireto.length) {
      const nomes = await Promise.all(dlcDireto.map((a) => fetchAppName(a).catch(() => "")))
      const mapa = {}
      dlcDireto.forEach((a, i) => {
        if (nomes[i]) mapa[a] = nomes[i]
      })
      for (const d of depots) {
        if (d.dlcAppid && mapa[d.dlcAppid]) d.name = mapa[d.dlcAppid]
      }
    }
    const enriched = depots.filter((d) => d.os || d.language || d.dlcAppid).length
    storeLog(
      `meta ${appid}: ${enriched}/${depots.length} depots enriquecidos (${info.listofdlc.length} DLCs)`,
    )
  } catch (e) {
    storeLog(`meta ${appid}: ${e.message || e}`)
  }
}

// api.steamcmd.net expõe PICS público: common.name, depots[].config.oslist,
// config.language, dlcappid, sharedinstall, optional.
async function fetchAppInfo(appid) {
  const r = await fetchRede(`https://api.steamcmd.net/v1/info/${appid}`, {
    signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) return null
  const j = await r.json()
  const app = j?.data?.[String(appid)]
  if (!app) return null
  const raw = app.depots
  const out = {}
  if (raw && typeof raw === "object") {
    for (const [id, v] of Object.entries(raw)) {
      if (!v || typeof v !== "object") continue
      const cfg = v.config || {}
      out[id] = {
        name: v.name || "",
        os: cfg.oslist || "",
        language: cfg.language || "",
        dlcAppid: v.dlcappid || "",
        shared: !!v.sharedinstall,
        optional: !!v.optional,
      }
    }
  }
  const listofdlc = String(app?.extended?.listofdlc || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const installdir = app?.config?.installdir || ""
  return { depotsMeta: out, name: app?.common?.name || "", listofdlc, installdir }
}

async function fetchAppName(appid) {
  const r = await fetchRede(`https://api.steamcmd.net/v1/info/${appid}`, {
    signal: AbortSignal.timeout(10000),
  })
  if (!r.ok) return ""
  const j = await r.json()
  return j?.data?.[String(appid)]?.common?.name || ""
}

// Lê os .lua extraídos: addappid(id, ..., "depotkey"), setManifestid(depot,
// "id"), addtoken("..."). Separado de getManifest para a cascata poder validar
// cada provedor antes de aceitá-lo.
function lerLuas(outDir, appid) {
  const depots = []
  const dlcs = []
  let token = ""
  for (const f of fs.readdirSync(outDir)) {
    if (!f.endsWith(".lua")) continue
    const lua = fs.readFileSync(path.join(outDir, f), "utf-8")
    const keyRe = /addappid\(\s*(\d+)\s*,\s*\d+\s*,\s*"([0-9a-f]+)"\s*\)/g
    let m
    const keys = {}
    while ((m = keyRe.exec(lua))) keys[m[1]] = m[2]
    const manRe = /setManifestid\(\s*(\d+)\s*,\s*"(\d+)"\s*(?:,\s*(\d+))?/g
    while ((m = manRe.exec(lua))) {
      depots.push({
        depotId: m[1],
        manifestId: m[2],
        key: keys[m[1]] || "",
        size: Number(m[3] || 0),
      })
    }
    const tokRe = /addtoken\(\s*"([^"]+)"\s*\)/
    const t = tokRe.exec(lua)
    if (t) token = t[1]
    const dlcRe = /addappid\(\s*(\d+)\s*\)/g
    while ((m = dlcRe.exec(lua))) {
      if (m[1] !== String(appid) && !dlcs.includes(m[1])) dlcs.push(m[1])
    }
  }
  return { depots, token, dlcs }
}

// ---------- Download via DepotDownloader ----------

// `installdir` chega do renderer via IPC (store:install) já sanitizado no
// front-end (useStoreActions.ts), mas isso é só cosmético: qualquer coisa com
// acesso ao bridge do preload pode invocar o handler direto com um valor
// arbitrário. Sem revalidar aqui, um `installdir` tipo "../../../tmp/evil"
// sobrevive ao path.join e escreve fora de steamapps/common (path traversal).
function sanitizeInstallDir(installdir) {
  return (
    String(installdir || "")
      // SEGURANCA: o regex abaixo deixa '.' passar = '..' sobrevive e faz
      // path traversal para fora de steamapps/common. Remove '..' explicitamente.
      .replace(/[^A-Za-z0-9._ -]/g, "")
      .replace(/\.\./g, "")
      .trim() || "jogo"
  )
}

// Monta o spawn do download de um appid. Retorna { cmd, args, env }.
async function prepareDownload({ appid, installdir, depots, steamDir }) {
  if (!depsOk()) {
    const runtime = await ensureDepotDownloader()
    if (!runtime.ok) return runtime
  }
  // O .NET também pode ser instalado pelo launcher. Sem esta guarda, uma
  // instalação nova só descobriria a ausência quando o spawn retornasse ENOENT.
  const dotnet = await ensureDotnet()
  if (!dotnet.ok) return dotnet
  installdir = sanitizeInstallDir(installdir)
  const keysFile = path.join(TMP_DIR, `keys_${appid}.vdf`)
  const linhas = depots.filter((d) => d.key).map((d) => `${d.depotId};${d.key}`)
  fs.writeFileSync(keysFile, linhas.join("\n"))
  const dest = path.join(steamDir, "steamapps", "common", installdir)
  fs.mkdirSync(dest, { recursive: true })
  // UM comando por depot, como o Acella faz. Antes empilhávamos todos os
  // depots num único comando, repetindo -manifestfile: esse parâmetro do
  // DepotDownloader aceita um só valor, então todos os depots menos um
  // acabavam apontando para o manifesto errado. Com jogos de 1 depot passava
  // despercebido; com os de 8, 13 ou 59 o download quebrava.
  const cmds = []
  const pulados = []
  for (const d of depots) {
    if (!d.manifestId) {
      pulados.push(String(d.depotId))
      continue
    }
    const args = [
      path.join(DEPS_DIR, "DepotDownloader.dll"),
      "-app",
      String(appid),
      "-depot",
      String(d.depotId),
      "-manifest",
      String(d.manifestId),
    ]
    // Sem o .manifest local o DepotDownloader precisa pedir um "manifest
    // request code" à Steam, e a conta anônima não recebe código para
    // manifesto antigo: responde 401 e aborta. Esses depots (em geral OST,
    // artbook e afins, que vêm no .lua mas não no zip) são pulados — tentá-los
    // é falha garantida.
    const manFile = path.join(TMP_DIR, `manifest_${appid}`, `${d.depotId}_${d.manifestId}.manifest`)
    if (!fs.existsSync(manFile)) {
      pulados.push(String(d.depotId))
      continue
    }
    args.push("-manifestfile", manFile)
    args.push("-depotkeys", keysFile, "-max-downloads", "20", "-dir", dest, "-validate")
    cmds.push({ cmd: dotnetBin(), args, depotId: String(d.depotId) })
  }
  if (!cmds.length) {
    return {
      ok: false,
      error: "nenhum depot com .manifest local — o provedor entregou o .lua sem os manifestos",
    }
  }
  if (pulados.length)
    storeLog(
      `download ${appid}: ${pulados.length} depot(s) pulado(s) sem .manifest: ${pulados.join(",")}`,
    )
  return { ok: true, cmds, dest, pulados }
}

// ---------- Registro na Steam (acf + SLSsteam) ----------

// Raiz da Steam resolvida num helper compartilhado (steam-path.js) — a mesma
// lista de candidatos de antes, num lugar só, usada também pelas conquistas.
const { findSteamDir } = require("./steam-path")

function acfEscape(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

// Escreve steamapps/appmanifest_<appid>.acf mínimo (port do Acella).
// A marca "ArcadiaDownload" distingue downloads NOSSOS de jogos owned — é ela
// que habilita o Remover seguro (nunca apaga acf de jogo comprado).
function writeAcf({ appid, title, installdir, steamDir }) {
  installdir = sanitizeInstallDir(installdir)
  const apps = path.join(steamDir, "steamapps")
  const agora = Math.floor(Date.now() / 1000)
  const conteudo = [
    `"AppState"`,
    `{`,
    `\t"appid"\t\t"${acfEscape(appid)}"`,
    `\t"Universe"\t\t"1"`,
    `\t"name"\t\t"${acfEscape(title)}"`,
    `\t"StateFlags"\t\t"4"`,
    `\t"installdir"\t\t"${acfEscape(installdir)}"`,
    `\t"LastUpdated"\t\t"${agora}"`,
    `\t"LastPlayed"\t\t"0"`,
    `\t"SizeOnDisk"\t\t"1"`,
    `\t"buildid"\t\t"1"`,
    `\t"ArcadiaDownload"\t\t"1"`,
    `}`,
    ``,
  ].join("\n")
  fs.writeFileSync(path.join(apps, `appmanifest_${appid}.acf`), conteudo)
}

// Acfs de downloads feitos pelo Arcadia (com a marca), em todas as bibliotecas.
function arcadiaDownloaded() {
  const out = []
  for (const lib of steamLibraries()) {
    try {
      for (const f of fs.readdirSync(lib.path)) {
        const m = /^appmanifest_(\d+)\.acf$/.exec(f)
        if (!m) continue
        const txt = fs.readFileSync(path.join(lib.path, f), "utf-8")
        if (txt.includes('"ArcadiaDownload"')) {
          const dir = /"installdir"\s+"([^"]+)"/.exec(txt)
          out.push({ appid: m[1], steamapps: lib.path, installdir: dir?.[1] || "" })
        }
      }
    } catch {}
  }
  return out
}

// Remove um jogo BAIXADO pela loja: apaga pasta, appmanifest marcado e
// registro na SLSsteam. Nunca toca em acf sem a marca (jogos owned).
function removeDownloaded(appid) {
  const id = String(appid)
  const achados = arcadiaDownloaded().filter((a) => a.appid === id)
  for (const a of achados) {
    try {
      fs.rmSync(path.join(a.steamapps, `appmanifest_${id}.acf`), { force: true })
    } catch {}
    if (a.installdir) {
      const dir = path.join(a.steamapps, "common", a.installdir)
      if (dir.startsWith(path.join(a.steamapps, "common") + path.sep) && fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {}
      }
    }
  }
  removeFromSteam(id)
  return { ok: true, removidos: achados.length }
}

// ── Seções do config.yaml da SLSsteam ──────────────────────────────────────
// O arquivo é lido pela Steam via yaml-cpp e não perdoa erro de forma, então
// mexemos nele por seção, nunca com busca solta no texto inteiro.

/**
 * Recorta o corpo de uma seção de topo (tudo até a próxima chave sem
 * indentação). Devolve "" quando a seção não existe.
 */
function corpoSecao(y, secao) {
  const depois = y.split(new RegExp(`^${secao}:`, "m"))[1]
  if (depois == null) return ""
  // Termina na próxima linha que começa na coluna 0 e não é comentário.
  const linhas = depois.split("\n").slice(1)
  const corpo = []
  for (const l of linhas) {
    if (l && !/^\s/.test(l) && !l.startsWith("#")) break
    corpo.push(l)
  }
  return corpo.join("\n")
}

/**
 * A chave está DENTRO da seção indicada?
 *
 * Existe porque a checagem anterior era `y.includes(appid)` — busca de
 * substring no arquivo todo. Dois defeitos: um appid deixado no `DlcData` por
 * uma remoção anterior fazia a inserção no `AdditionalApps` ser pulada em
 * silêncio (o jogo nunca mais voltava), e um appid curto casava dentro de um
 * mais longo ("4740" dentro de "2114740").
 */
function temNaSecao(y, secao, chave) {
  const corpo = corpoSecao(y, secao)
  if (!corpo) return false
  const esc = String(chave).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Item de lista ("  - 730") ou chave de mapa ("  730: ...").
  return (
    new RegExp(`^\\s*(?:-\\s*${esc}\\s*(?:#.*)?|${esc}\\s*:)\\s*$`, "m").test(corpo) ||
    new RegExp(`^\\s*${esc}\\s*:\\s*\\S`, "m").test(corpo)
  )
}

/**
 * Remove a chave `<chave>:` de uma seção de mapa junto com TODAS as linhas
 * mais indentadas que a seguem (os filhos dela).
 *
 * Apagar só a linha da chave deixaria os filhos órfãos — e órfão no DlcData
 * trava a Steam no boot, que é o motivo de a remoção antiga não mexer aqui.
 */
function removeChaveComFilhos(y, secao, chave) {
  const marca = new RegExp(`^${secao}:`, "m")
  if (!marca.test(y)) return y
  const linhas = y.split("\n")
  const inicio = linhas.findIndex((l) => marca.test(l))
  const esc = String(chave).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const chaveRe = new RegExp(`^(\\s+)${esc}\\s*:`)
  for (let i = inicio + 1; i < linhas.length; i++) {
    const l = linhas[i]
    if (l && !/^\s/.test(l) && !l.startsWith("#")) break // saiu da seção
    const m = chaveRe.exec(l)
    if (!m) continue
    const recuo = m[1].length
    let fim = i + 1
    while (fim < linhas.length) {
      const f = linhas[fim]
      // Linha vazia não encerra o bloco sozinha; indentação maior é filho.
      if (f.trim() === "") break
      const r = f.match(/^\s*/)[0].length
      if (r <= recuo) break
      fim++
    }
    linhas.splice(i, fim - i)
    return linhas.join("\n")
  }
  return y
}

/**
 * Insere `<dlc>: "DLC"` sob `<appid>:` dentro de DlcData.
 *
 * DlcData é mapa de mapas — `<appid>: { <dlcId>: "nome" }`. Escrever como
 * lista (`- dlc`) ou repetir chave CRASHA a Steam no boot (yaml-cpp).
 *
 * A versão anterior procurava a chave-pai com `/^  <appid>:/m` no arquivo
 * inteiro, sem olhar a seção — e casava com a entrada do MESMO appid em
 * AppTokens, escrita poucas linhas antes nesta mesma função. O ramo seguinte
 * então não rodava e o DLC não era gravado em ninguém. Como quase todo jogo
 * tem token, o DlcData quase nunca era preenchido.
 */
function addDlc(y, appid, dlc) {
  const linhas = y.split("\n")
  const iSecao = linhas.findIndex((l) => /^DlcData:/.test(l))
  if (iSecao < 0) return `${y}\nDlcData:\n  ${appid}:\n    ${dlc}: "DLC"\n`

  const paiRe = new RegExp(`^(\\s+)${appid}\\s*:`)
  for (let i = iSecao + 1; i < linhas.length; i++) {
    const l = linhas[i]
    if (l && !/^\s/.test(l) && !l.startsWith("#")) break // fim da seção
    const m = paiRe.exec(l)
    if (!m) continue
    linhas.splice(i + 1, 0, `${m[1]}  ${dlc}: "DLC"`)
    return linhas.join("\n")
  }
  // Sem a chave-pai ainda: cria logo abaixo do cabeçalho da seção.
  linhas.splice(iSecao + 1, 0, `  ${appid}:`, `    ${dlc}: "DLC"`)
  return linhas.join("\n")
}

// Registra appid/token/DLCs no ~/.config/SLSsteam/config.yaml (edição simples).
function registerSlssteam({ appid, token, dlcs }) {
  const cfgPath = path.join(os.homedir(), ".config", "SLSsteam", "config.yaml")
  if (!fs.existsSync(cfgPath)) return { ok: false, error: "config.yaml da SLSsteam não encontrado" }
  let y = fs.readFileSync(cfgPath, "utf-8")
  const appidStr = String(appid)
  if (!temNaSecao(y, "AdditionalApps", appidStr)) {
    // AdditionalApps: lista de appids extras exibidos como owned.
    if (/^AdditionalApps:/m.test(y)) {
      y = y.replace(/^AdditionalApps:\s*$/m, `AdditionalApps:\n  - ${appidStr}`)
      y = y.replace(
        /^(AdditionalApps:\s*\[)([^\]]*)\]/m,
        (_m, a, b) => `${a}${b ? b + ", " : ""}${appidStr}]`,
      )
    } else {
      y += `\nAdditionalApps:\n  - ${appidStr}\n`
    }
  }
  if (token && !temNaSecao(y, "AppTokens", appidStr)) {
    if (/^AppTokens:/m.test(y)) {
      y = y.replace(/^AppTokens:\s*$/m, `AppTokens:\n  ${appidStr}: ${token}`)
      y = y.replace(/^AppTokens:\s*\{\}\s*$/m, `AppTokens:\n  ${appidStr}: ${token}`)
    } else {
      y += `\nAppTokens:\n  ${appidStr}: ${token}\n`
    }
  }
  for (const dlc of dlcs || []) {
    if (!temNaSecao(y, "DlcData", dlc)) y = addDlc(y, appidStr, dlc)
  }
  fs.writeFileSync(cfgPath, y)
  return { ok: true }
}

/**
 * Como lançar a Steam COM a SLSsteam carregada.
 *
 * Ela entra por LD_AUDIT no momento em que o cliente sobe, e é isso que faz o
 * bloco AdditionalApps ser lido. Sem injeção, um jogo adicionado por aqui não
 * é considerado adquirido e não abre.
 *
 * Importa para o lançamento de jogo: `steam steam://rungameid/<appid>` com o
 * cliente fechado subia a Steam PURA — o `steam` do PATH é /usr/bin/steam, não
 * o wrapper. O jogo injetado simplesmente não abria.
 *
 * Sem wrapper e sem os .so, devolve o `steam` puro e o comportamento é o de
 * sempre.
 */
function comandoSteam(cfg = readConfig()) {
  const home = os.homedir()
  const wrapper = path.join(home, ".local", "share", "SLSsteam", "path", "steam")
  if (fs.existsSync(wrapper)) return { cmd: wrapper, env: {}, injeta: true }

  const inject = [
    path.join(home, ".local", "share", "SLSsteam", "library-inject.so"),
    path.join(home, ".local", "share", "SLSsteam", "SLSsteam.so"),
  ]
  if (cfg.slssteam_path) inject.push(cfg.slssteam_path)
  const validos = inject.filter((p) => fs.existsSync(p))
  if (validos.length >= 2)
    return { cmd: "steam", env: { LD_AUDIT: validos.join(":") }, injeta: true }

  return { cmd: "steam", env: {}, injeta: false }
}

/** AppIds que só existem na Steam por causa da SLSsteam. */
function appidsInjetados() {
  const ids = new Set()
  try {
    const y = fs.readFileSync(
      path.join(os.homedir(), ".config", "SLSsteam", "config.yaml"),
      "utf-8",
    )
    const bloco = y.split(/^AdditionalApps:/m)[1] || ""
    for (const m of bloco.matchAll(/^\s*-\s*(\d+)/gm)) ids.add(m[1])
  } catch {}
  // Dois diretórios: o do SLSsteam e o da própria Steam (addToSteam grava no
  // segundo).
  const base = steamBasePath()
  for (const stplug of [
    path.join(os.homedir(), ".config", "SLSsteam", "config", "stplug-in"),
    base ? path.join(base, "config", "stplug-in") : "",
  ]) {
    if (!stplug) continue
    try {
      for (const f of fs.readdirSync(stplug)) {
        const m = /^(\d+)(?:_.*)?\.lua$/.exec(f)
        if (m) ids.add(m[1])
      }
    } catch {}
  }
  return ids
}

/**
 * A Steam que está rodando tem a SLSsteam carregada?
 *   null  = não há Steam rodando
 *   true  = rodando com injeção
 *   false = rodando pura (jogo injetado não vai abrir)
 *
 * O wrapper também exporta LD_AUDIT no exec final, então os dois modos de
 * injeção aparecem aqui.
 */
function steamInjetada() {
  if (process.platform === "win32") return null
  let pids = []
  try {
    pids = String(
      require("child_process").execFileSync("pgrep", ["-x", "steam"], { encoding: "utf-8" }),
    )
      .split("\n")
      .filter(Boolean)
  } catch {
    return null // pgrep sai com 1 quando não acha: Steam fechada
  }
  for (const pid of pids) {
    try {
      const env = fs.readFileSync(`/proc/${pid}/environ`, "utf-8")
      if (/LD_AUDIT=[^\0]*SLSsteam/.test(env)) return true
    } catch {
      // Processo morreu entre o pgrep e a leitura: não dá para afirmar nada.
    }
  }
  return pids.length ? false : null
}

// Reinicia a Steam com a SLSsteam carregada (jogos aparecem como owned).
// Prefere o wrapper do slsteam-moon (~/.local/share/SLSsteam/path/steam),
// que injeta LD_AUDIT do jeito certo; fallback: steam puro + LD_AUDIT.
function launchSteamWithSls(cfg = readConfig()) {
  if (process.platform === "win32") return { ok: false, error: "SLSsteam is not available on Windows" }
  const steam = comandoSteam(cfg)
  if (!steam.injeta) {
    return { ok: false, error: "SLSsteam não instalada (rode o setup em Configurações)" }
  }
  execFile("pkill", ["-x", "steam"], () => {
    // Espera a Steam morrer DE VERDADE antes de relançar — relançar cedo
    // demais batia no lock da instância antiga e a nova morria (parecia
    // "shutdown" e precisava de um segundo clique).
    const env = { ...process.env }
    delete env.LD_LIBRARY_PATH
    delete env.LD_PRELOAD
    delete env.LD_AUDIT
    delete env.STEAM_RUNTIME_LIBRARY_PATH
    Object.assign(env, steam.env)
    const cmd = steam.cmd
    let tentativas = 0
    const t0 = Date.now()
    const esperar = setInterval(() => {
      execFile("pgrep", ["-x", "steam"], (e) => {
        const morreu = Boolean(e)
        const estourou = ++tentativas > 120
        if (morreu || estourou) {
          clearInterval(esperar)
          storeLog(
            `restart: steam ${morreu ? "morreu" : "timeout 120s"} em ${Date.now() - t0}ms — relançando via ${cmd}`,
          )
          // Graça de 2s p/ o lock do cliente liberar antes de relançar.
          setTimeout(() => {
            const child = spawn(cmd, [], { detached: true, stdio: "ignore", env })
            child.unref()
          }, 2000)
        }
      })
    }, 1000)
  })
  return { ok: true }
}

// Raiz da instalação da Steam (o que o LuaTools chama de steam_path). É aqui
// que ficam config/stplug-in e depotcache — NÃO em ~/.config/SLSsteam.
function steamBasePath() {
  const home = os.homedir()
  const cands = [
    path.join(home, ".steam", "steam"),
    path.join(home, ".local", "share", "Steam"),
    path.join(home, ".steam", "debian-installation"),
    path.join(home, ".var", "app", "com.valvesoftware.Steam", ".local", "share", "Steam"),
  ]
  return (
    cands.find(
      (p) => fs.existsSync(path.join(p, "steamapps")) || fs.existsSync(path.join(p, "config")),
    ) || ""
  )
}

// Apaga o que versões antigas do Arcadia gravaram em ~/.config/SLSsteam/
// (local errado): .lua do app e .manifest dos depots dele.
function limpaLegado(appid) {
  const home = os.homedir()
  const id = String(appid)
  const luaDir = path.join(home, ".config", "SLSsteam", "config", "stplug-in")
  const manDir = path.join(home, ".config", "SLSsteam", "manifests")
  const depots = new Set()
  try {
    const lua = path.join(luaDir, `${id}.lua`)
    if (fs.existsSync(lua)) {
      for (const m of fs.readFileSync(lua, "utf-8").matchAll(/addappid\s*\(\s*(\d+)/g))
        depots.add(m[1])
      fs.rmSync(lua, { force: true })
    }
    if (fs.existsSync(manDir)) {
      for (const f of fs.readdirSync(manDir)) {
        const m = /^(\d+)_.*\.manifest$/.exec(f)
        if (m && depots.has(m[1])) fs.rmSync(path.join(manDir, f), { force: true })
      }
    }
  } catch {}
}

// Adiciona o jogo à Steam SEM baixar (estilo LuaTools): copia o .lua para
// <steam>/config/stplug-in e os .manifest para <steam>/depotcache, e registra
// o appid em AdditionalApps. O download fica por conta da Steam.
function addToSteam(appid) {
  const outDir = path.join(TMP_DIR, `manifest_${appid}`)
  const base = steamBasePath()
  if (!base) return { ok: false, error: "instalação da Steam não encontrada" }
  const stplug = path.join(base, "config", "stplug-in")
  // Os manifestos vão para o depotcache da PRÓPRIA Steam — é de lá que ela lê
  // ao montar a lista de depots. Em ~/.config/SLSsteam/manifests/ ela não
  // enxerga: o download fica em "Download Queued" ou "content still encrypted".
  const depotCache = path.join(base, "depotcache")
  try {
    fs.mkdirSync(stplug, { recursive: true })
    fs.mkdirSync(depotCache, { recursive: true })
    // Versões antigas gravavam em ~/.config/SLSsteam/. Removemos o resto para
    // não ficar um .lua duplicado (com setManifestid ativo) concorrendo.
    limpaLegado(appid)
    let luas = 0
    if (fs.existsSync(outDir)) {
      for (const f of fs.readdirSync(outDir)) {
        if (f.endsWith(".lua")) {
          // setManifestid() prende a Steam a uma versão específica do depot;
          // se ela não bate com a do CDN, dá "content still encrypted". O
          // LuaTools comenta essas linhas para a Steam usar a versão atual.
          const txt = fs
            .readFileSync(path.join(outDir, f), "utf-8")
            .replace(/^(\s*)(setManifestid\()/gm, "$1-- $2")
          fs.writeFileSync(path.join(stplug, f), txt)
          luas++
        } else if (f.endsWith(".manifest")) {
          fs.copyFileSync(path.join(outDir, f), path.join(depotCache, f))
        }
      }
    }
    if (!luas)
      return {
        ok: false,
        error: "nenhum .lua no manifesto — baixe o manifesto antes (botão Baixar)",
      }
    return { ok: true, luas }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

// Jogos instalados na Steam, varrendo os .acf de TODAS as bibliotecas.
//
// Por que existe: até aqui só `pending_games.json` marcava `installed: true`, e
// só o download feito pelo próprio Arcadia escreve lá. Jogo instalado direto
// pela Steam (o caso normal) nunca aparecia como instalado — a página só
// oferecia "Baixar" mesmo com o jogo no disco, em qualquer SSD.
//
// `StateFlags & 4` = fully installed. Um app em update/validação tem outros
// bits e não deve contar como instalado.
const INSTALADOS_TTL_MS = 15000
let cacheInstalados = { quando: 0, valor: null }

function campoAcf(txt, nome) {
  const m = new RegExp(`"${nome}"\\s+"([^"]*)"`).exec(txt)
  return m ? m[1] : ""
}

function steamInstalledApps({ fresco = false } = {}) {
  if (
    !fresco &&
    cacheInstalados.valor &&
    Date.now() - cacheInstalados.quando < INSTALADOS_TTL_MS
  ) {
    return cacheInstalados.valor
  }
  const mapa = new Map()
  for (const dir of steamAppsDirs()) {
    let arquivos = []
    try {
      arquivos = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const f of arquivos) {
      const m = /^appmanifest_(\d+)\.acf$/.exec(f)
      if (!m) continue
      try {
        const txt = fs.readFileSync(path.join(dir, f), "utf-8")
        const installdir = campoAcf(txt, "installdir")
        mapa.set(m[1], {
          appid: m[1],
          name: campoAcf(txt, "name"),
          installdir,
          size_on_disk: Number(campoAcf(txt, "SizeOnDisk")) || 0,
          state_flags: Number(campoAcf(txt, "StateFlags")) || 0,
          steamapps: dir,
          path: installdir ? path.join(dir, "common", installdir) : "",
          arcadia: txt.includes('"ArcadiaDownload"'),
        })
      } catch {
        /* acf ilegível: ignora, a próxima passada tenta de novo */
      }
    }
  }
  cacheInstalados = { quando: Date.now(), valor: mapa }
  return mapa
}

/** Carimbo da varredura — entra na chave de cache da biblioteca. */
function carimboInstalados() {
  return [...steamInstalledApps().keys()].sort().join(",")
}

function invalidarInstalados() {
  cacheInstalados = { quando: 0, valor: null }
}

// Bibliotecas Steam (multi-drive): a principal + todo "path" do
// steamapps/libraryfolders.vdf, em qualquer disco e nas duas plataformas.
function steamLibraries() {
  const libs = []
  // Windows é case-insensitive: "c:\...\steam" e "C:\...\Steam" são a MESMA
  // biblioteca. Dedupe por chave normalizada, senão o vdf (minúsculas) e o
  // registro (maiúsculas) rendem a lista duplicada na UI.
  const chave = (p) => (process.platform === "win32" ? p.toLowerCase() : p)
  const vistos = new Set()
  for (const dir of steamAppsDirs()) {
    if (!fs.existsSync(dir)) continue
    const k = chave(dir)
    if (vistos.has(k)) continue
    vistos.add(k)
    libs.push({ path: dir, steamDir: path.dirname(dir) })
  }
  // Garante ao menos a principal.
  if (!libs.length) {
    const principal = findSteamDir()
    libs.push({ path: path.join(principal, "steamapps"), steamDir: principal })
  }
  // Espaço livre por biblioteca. `df` não existe no Windows — statfs resolve
  // nas duas plataformas e evita subprocess.
  return libs.map((l) => {
    let free = 0
    try {
      if (typeof fs.statfsSync === "function") {
        const st = fs.statfsSync(l.path)
        free = Math.floor((Number(st.bsize) * Number(st.bavail)) / 1024 ** 3)
      } else {
        const { execFileSync } = require("child_process")
        const out = execFileSync("df", ["-BG", "--output=avail", l.path], { encoding: "utf-8" })
        free = parseInt(out.trim().split("\n").pop(), 10) || 0
      }
    } catch {}
    return { ...l, free }
  })
}

// Remove um jogo adicionado via "Add": apaga o .lua do stplug-in e tira o
// appid de AdditionalApps/AppTokens/DlcData no config.yaml da SLSsteam.
function removeFromSteam(appid) {
  const home = os.homedir()
  const id = String(appid)
  const base = steamBasePath()
  const stplug = base ? path.join(base, "config", "stplug-in") : ""
  limpaLegado(id)
  try {
    if (stplug && fs.existsSync(stplug)) {
      // lua do app + manifests dos depots dele. Como o nome do manifest é
      // <depotId>_<manifestId>.manifest, usamos os depots conhecidos do zip
      // em tmp (se existir) e, como fallback, o prefixo do appid.
      const depotIds = new Set()
      const outDir = path.join(TMP_DIR, `manifest_${id}`)
      if (fs.existsSync(outDir)) {
        for (const f of fs.readdirSync(outDir)) {
          const m = /^(\d+)_.*\.manifest$/.exec(f)
          if (m) depotIds.add(m[1])
        }
      }
      for (const f of fs.readdirSync(stplug)) {
        if (f === `${id}.lua` || f.startsWith(`${id}_`)) {
          fs.rmSync(path.join(stplug, f), { force: true })
        }
      }
      // Manifestos no depotcache da Steam + no ManifestStore do moon (que o
      // slsteam-moon arquiva por conta própria e deixaria lixo para trás).
      const stores = [
        path.join(base, "depotcache"),
        path.join(home, ".config", "SLSsteam", "manifests"),
      ]
      for (const store of stores) {
        if (!fs.existsSync(store)) continue
        for (const f of fs.readdirSync(store)) {
          const m = /^(\d+)_.*\.manifest$/.exec(f)
          if (m && depotIds.has(m[1])) fs.rmSync(path.join(store, f), { force: true })
        }
      }
    }
  } catch {}
  const cfgPath = path.join(home, ".config", "SLSsteam", "config.yaml")
  if (!fs.existsSync(cfgPath)) return { ok: true }
  let y = fs.readFileSync(cfgPath, "utf-8")
  // Linha "  - <appid>" em AdditionalApps (formato bloco YAML).
  y = y.replace(new RegExp(`^\\s* -\\s*${id}\\s*(#.*)?$\\n?`, "m"), "")
  // Formato inline: AdditionalApps: [123, 456]
  y = y.replace(/^(AdditionalApps:\s*\[)([^\]]*)\]/m, (_m, prefix, inner) => {
    const ids = inner
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => s !== id)
    return ids.length ? `${prefix}${ids.join(", ")}]` : "AdditionalApps: []"
  })
  // Token em AppTokens — SÓ dentro da seção AppTokens (antes o regex apagava
  // também a chave-pai do appid no DlcData, órfãos que crasham a Steam).
  y = removeChaveComFilhos(y, "AppTokens", id)
  // DlcData também sai — pai e filhos juntos. Antes ficava para trás, e o
  // resto sujo fazia um "Adicionar" posterior ser pulado: a checagem de
  // presença era substring no arquivo inteiro, então o appid órfão no DlcData
  // se passava por "já está no AdditionalApps".
  y = removeChaveComFilhos(y, "DlcData", id)
  fs.writeFileSync(cfgPath, y)
  return { ok: true }
}

async function status() {
  const dotnetSys = await new Promise((res) =>
    execFile("dotnet", ["--list-runtimes"], (e, stdout) =>
      res(!e && dotnetRuntimeCompativel(stdout) ? "dotnet" : ""),
    ),
  )
  // AppIds já registrados (AdditionalApps do config.yaml + .lua no stplug-in)
  // — cobre apps adicionados por qualquer ferramenta, a qualquer época.
  const adicionados = appidsInjetados()
  // Downloads feitos pelo Arcadia (acf marcado) também contam como "adicionados".
  for (const a of arcadiaDownloaded()) adicionados.add(a.appid)
  return {
    dotnet: fs.existsSync(path.join(BIN_DIR, "dotnet", "dotnet")) || dotnetSys || undefined,
    depotdownloader: depsOk(),
    hubcapKey: Boolean(readConfig().hubcap_api_key),
    slssteam: fs.existsSync(path.join(os.homedir(), ".local", "share", "SLSsteam", "SLSsteam.so")),
    steamDir: findSteamDir(),
    adicionados: [...adicionados],
  }
}

// Checagem BARATA da chave do Hubcap: pede o manifesto de um appid conhecido
// e para no STATUS. Nao precisa baixar o zip — o corpo e cancelado assim que os
// cabecalhos chegam, entao testar a chave custa uma requisicao, nao um download.
// E o que separa "chave errada" (401/403) de "servico fora do ar" (o resto).
async function validarChaveHubcap(chave) {
  const k = String(chave || "").trim()
  if (!k) return { ok: false, motivo: "sem_chave" }
  try {
    const r = await gh(`${HUBCAP_BASE}/manifest/440`, {
      headers: { "User-Agent": "arcadia", Authorization: `Bearer ${k}` },
      signal: AbortSignal.timeout(15000),
    })
    try {
      if (r.body && typeof r.body.cancel === "function") await r.body.cancel()
    } catch {}
    if (r.status === 200) return { ok: true, status: r.status }
    if (r.status === 401 || r.status === 403) {
      return { ok: false, status: r.status, motivo: "chave_invalida" }
    }
    return { ok: false, status: r.status, motivo: "http_" + r.status }
  } catch (e) {
    return { ok: false, motivo: "rede", erro: String((e && e.message) || e) }
  }
}

module.exports = {
  search,
  indexarCatalogo,
  buscarCatalogoLocal,
  paginaCatalogoLocal,
  metadadosCatalogoLocal,
  comandoSteam,
  appidsInjetados,
  steamInjetada,
  preparar,
  itensDaLoja,
  popularItens,
  suggest,
  aquecer,
  popular,
  gameInstallDir,
  getManifest,
  validarChaveHubcap,
  prepareDownload,
  ensureDotnet,
  ensureDepotDownloader,
  writeAcf,
  sanitizeInstallDir,
  registerSlssteam,
  launchSteamWithSls,
  addToSteam,
  removeFromSteam,
  removeDownloaded,
  arcadiaDownloaded,
  steamLibraries,
  steamInstalledApps,
  carimboInstalados,
  invalidarInstalados,
  findSteamDir,
  status,
  fetchAppName,
  DEPS_DIR,
}
