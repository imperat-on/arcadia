"use client"

import { normalizeSearchText } from "../searchText"

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import type { Game } from "../ps5-launcher/types"
import { InstallDialog } from "./InstallDialog"
import { GameSettingsDialog } from "./GameSettingsDialog"
import { GameContextMenu, type CtxActions } from "./GameContextMenu"
import { GameDetailsDialog } from "./GameDetailsDialog"
import { GamePage } from "./GamePage"
import { StoreGamePage } from "./StoreGamePage"
import { UninstallDialog } from "./UninstallDialog"
import { EditMetadata } from "../ps5-launcher/EditMetadata"

import { AddGameDialog } from "./AddGameDialog"
import { useI18n } from "../../i18n/I18nContext"
import type { GameActions } from "../useGameActions"

// Biblioteca do modo desktop: busca, filtros e grade de capas 2:3.
export function LibraryView({
  games,
  tilesColor,
  alwaysTitles,
  actions,
  onRetroOpen,
  onInstall,
}: {
  games: Game[]
  tilesColor?: boolean
  alwaysTitles?: boolean
  actions: GameActions
  onRetroOpen?: (game: Game) => void
  onInstall?: (game: Game) => void
}) {
  const { t } = useI18n()
  const [busca, setBusca] = useState("")
  const searchInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      const input = searchInput.current
      if (!input || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
        document.querySelector('[role="dialog"], dialog[open]')) return
      const editable = event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
      if (editable) return
      const shortcut = event.ctrlKey || event.metaKey ? event.key.toLowerCase() === "k" : event.key === "/"
      if (!shortcut) return
      event.preventDefault()
      input.focus({ preventScroll: true })
    }
    window.addEventListener("keydown", focusSearch)
    return () => window.removeEventListener("keydown", focusSearch)
  }, [])
  const [catFiltro, setCatFiltro] = useState("todas")
  const [aba, setAba] = useState<"todos" | "retro">("todos")
  const [soInstalados, setSoInstalados] = useState(false)
  const [instalando, setInstalando] = useState<Game | null>(null)
  const [configurando, setConfigurando] = useState<Game | null>(null)
  const [detalhes, setDetalhes] = useState<Game | null>(null)
  const [editandoCustom, setEditandoCustom] = useState<Game | null>(null)
  const [metaEdit, setMetaEdit] = useState<Game | null>(null)
  const [desinstalando, setDesinstalando] = useState<Game | null>(null)
  const [pagina, setPagina] = useState<Game | null>(null)
  const [paginaLoja, setPaginaLoja] = useState<Game | null>(null)
  const libraryScroll = useRef<HTMLDivElement>(null)
  const savedScrollTop = useRef(0)
  const [adicionando, setAdicionando] = useState(false)
  const [menu, setMenu] = useState<{ g: Game; x: number; y: number } | null>(null)
  const [recemDesinstalados, setRecemDesinstalados] = useState<Set<string>>(new Set())

  // Página aberta segura um snapshot do jogo; quando a lista é recarregada
  // (ex.: exePath salvo marca installed=true), atualiza o snapshot pelo id para
  // o botão Jogar aparecer sem reabrir a página.
  useEffect(() => {
    setPaginaLoja((p) => (p ? games.find((g) => g.id === p.id) || p : p))
    setPagina((p) => (p ? games.find((g) => g.id === p.id) || p : p))
  }, [games])

  // Quando a biblioteca sincronizada chega (refresh), o estado otimista já
  // cumpriu seu papel — limpa para não marcar jogo reinstalado como removido.
  useEffect(() => {
    setRecemDesinstalados((prev) => {
      if (!prev.size) return prev
      const vivos = new Set(games.map((g) => g.id))
      const next = new Set(
        [...prev].filter(
          (id) => vivos.has(id) && games.find((g) => g.id === id)?.installed === false,
        ),
      )
      return next.size === prev.size ? prev : next
    })
  }, [games])

  const categorias = useMemo(() => {
    const s = new Set<string>()
    for (const g of games) for (const c of g.categories || []) s.add(c)
    return Array.from(s).sort((a, b) => a.localeCompare(b))
  }, [games])

  const lista = useMemo(() => {
    let l = games.filter((g) => !g.hidden)
    if (aba === "retro") l = l.filter((g) => g.launcher === "retro" || g.retro === true || String(g.id).startsWith("retro:"))
    else l = l.filter((g) => !(g.launcher === "retro" || g.retro === true || String(g.id).startsWith("retro:")))
    if (catFiltro !== "todas") l = l.filter((g) => (g.categories || []).includes(catFiltro))
    if (soInstalados) l = l.filter((g) => g.installed !== false && !recemDesinstalados.has(g.id))
    const q = normalizeSearchText(busca)
    if (q) l = l.filter((g) => normalizeSearchText(g.title).includes(q))
    // Favoritos primeiro, depois ordem alfabética.
    return [...l].sort(
      (a, b) =>
        Number(b.favorite || false) - Number(a.favorite || false) || a.title.localeCompare(b.title),
    )
  }, [games, aba, catFiltro, soInstalados, busca, recemDesinstalados])

  // Instalar um jogo não instalado, conforme a loja. Steam não tem fila
  // interna: redireciona pro cliente (steam://install abre o diálogo da Steam).
  // Epic/outros passam pelo InstallDialog (escolhe pasta, usa a fila).
  const instalar = (g: Game) => {
    if (g.launcher === "steam") {
      const appid = String(g.id).replace(/^steam:/, "")
      void actions.launchCommand(["steam", `steam://install/${appid}`])
      return
    }
    if (onInstall) onInstall(g)
    else setInstalando(g)
  }

  const acoesMenu = (g: Game): CtxActions => ({
    jogar: () => {
      if (g.installed !== false) void actions.launch(g)
      else instalar(g)
    },
    detalhes: () => setDetalhes(g),
    configuracoes: () => setConfigurando(g),
    registros: async () => Boolean((await window.launcherAPI?.gamelogOpen(g.id))?.ok),
    editar: () => setEditandoCustom(g),
    metadados: () => setMetaEdit(g),
    ocultar: () => void actions.toggleHidden(g),
    favorito: () => void actions.toggleFavorite(g),
    categorias: (cats) => void actions.saveOverride(g.id, { categories: cats }),
    desinstalar: () => {
      if (g.launcher === "steam") {
        // A Steam mostra o diálogo de confirmação dela.
        window.launcherAPI?.gameUninstall(g)
        setTimeout(() => void actions.refresh(), 5000)
        return
      }
      setDesinstalando(g)
    },
  })

  const confirmarDesinstalar = (opts: { removePrefix: boolean; removeSettings: boolean }) => {
    const g = desinstalando
    setDesinstalando(null)
    if (!g) return
    // Otimista: já tira o jogo da lista de instalados na hora.
    setRecemDesinstalados((prev) => new Set(prev).add(g.id))
    // O main espera o uninstall terminar antes de responder.
    window.launcherAPI?.gameUninstall(g, opts).then((r) => {
      if (!r?.ok) {
        setRecemDesinstalados((prev) => {
          const n = new Set(prev)
          n.delete(g.id)
          return n
        })
        window.alert(r?.error || t("library.falha_desinstalar"))
      }
      void actions.refresh()
    })
  }

  const closePage = (gameId: string) => {
    const restore = () => {
      flushSync(() => {
        setPagina(null)
        setPaginaLoja(null)
      })
      const scroll = libraryScroll.current
      if (!scroll) return null
      scroll.scrollTop = savedScrollTop.current
      const card = scroll.querySelector<HTMLElement>(`[data-library-game="${CSS.escape(gameId)}"]`)
      if (card) card.focus({ preventScroll: true })
      else scroll.focus({ preventScroll: true })
      return card?.querySelector<HTMLElement>("[data-library-cover]") ?? null
    }
    const source = document.querySelector<HTMLElement>("[data-library-cover-destination]")
    if (!source || !document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      restore()
      return
    }
    source.style.viewTransitionName = "library-game-cover"
    let destination: HTMLElement | null = null
    const transition = document.startViewTransition(() => {
      destination = restore()
      if (destination) destination.style.viewTransitionName = "library-game-cover"
    })
    const clean = () => {
      source.style.removeProperty("view-transition-name")
      destination?.style.removeProperty("view-transition-name")
    }
    void transition.finished.then(clean, clean)
  }

  if (paginaLoja) {
    return (
      <>
        <StoreGamePage
          embedded
          jogo={{
            appid: String(paginaLoja.id).replace(/^steam:/, ""),
            title: paginaLoja.title,
            cover: paginaLoja.cover,
            capa: paginaLoja.cover,
            heroi: paginaLoja.hero,
            manifest: true,
          }}
          game={paginaLoja}
          onClose={() => closePage(paginaLoja.id)}
          onBaixar={() => instalar(paginaLoja)}
          onRemover={() => {
            window.launcherAPI
              ?.storeRemoveFromLibrary(String(paginaLoja.id).replace(/^steam:/, ""))
              .then((r) => {
                // O jogo já saiu da biblioteca; o aviso só aparece quando a
                // limpeza na Steam falhou (ele pode continuar listado lá).
                const aviso = (r as { aviso?: string } | undefined)?.aviso
                if (aviso) window.alert(aviso)
                void actions.refresh()
              })
            setPaginaLoja(null)
          }}
          onConfig={() => setConfigurando(paginaLoja)}
          onJogar={paginaLoja.installed !== false ? () => void actions.launch(paginaLoja) : undefined}
          naBiblioteca
          ocupado={false}
        />
        {instalando && <InstallDialog game={instalando} onClose={() => setInstalando(null)} />}
        {configurando && (
          <GameSettingsDialog
            game={configurando}
            onClose={() => { setConfigurando(null); void actions.refresh() }}
          />
        )}
      </>
    )
  }

  if (pagina) {
    return (
      <>
        <GamePage
          embedded
          game={pagina}
          onClose={() => closePage(pagina.id)}
          onJogar={() => void actions.launch(pagina)}
          onInstalar={() => instalar(pagina)}
          onImportar={() => window.launcherAPI?.gameImport(pagina)}
          onConfig={() => setConfigurando(pagina)}
        />
        {instalando && <InstallDialog game={instalando} onClose={() => setInstalando(null)} />}
        {configurando && (
          <GameSettingsDialog
            game={configurando}
            onClose={() => { setConfigurando(null); void actions.refresh() }}
          />
        )}
      </>
    )
  }

  return (
    <div className="flex h-full flex-col">
      {/* Topbar: busca + filtros */}
      <div className="flex items-center gap-3 px-8 pb-4 pt-6">
        <div className="relative flex-1">
          <svg
            className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            ref={searchInput}
            aria-label={t("library.buscar")}
            aria-keyshortcuts="/ Control+K Meta+K"
            value={busca}
            onChange={(e) => setBusca(e.target.value)}
            placeholder={t("library.buscar")}
            spellCheck={false}
            className="arcadia-library-search ui-input w-full rounded-xl py-2.5 pl-10 pr-4 text-sm placeholder:text-white/30"
          />
        </div>
        {categorias.length > 0 && (
          <select
            value={catFiltro}
            onChange={(e) => setCatFiltro(e.target.value)}
            className="appearance-none rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-xs font-medium text-white/70 outline-none transition-colors focus:border-[color:var(--accent)]"
          >
            <option value="todas" className="bg-[color:var(--surface-2)]">
              {t("library.categorias")}
            </option>
            {categorias.map((c) => (
              <option key={c} value={c} className="bg-[color:var(--surface-2)]">
                {c}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="flex items-center gap-1 px-8 pb-4" role="tablist" aria-label={t("library.sections_aria")}>
        {(["todos", "retro"] as const).map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={aba === key}
            onClick={() => setAba(key)}
            className={`desktop-library-tab flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${aba === key ? "bg-white/[0.12] text-white" : "text-white/50 hover:bg-white/[0.06] hover:text-white/80"}`}
          >
            <span className="desktop-library-tab-icon" aria-hidden="true">
              {key === "retro" ? <RetroLibraryIcon /> : <AllGamesIcon />}
            </span>
            {key === "retro" ? t("library.retro") : t("library.todos_jogos")}
          </button>
        ))}
      </div>

      {/* Cabeçalho da grade */}
      <div className="flex items-center gap-4 px-8 pb-2">
        <h2 className="ui-title">
          {t("library.todos_jogos")}{" "}
          <span className="ml-1 rounded-md bg-white/10 px-2 py-0.5 text-xs text-white/70">
            {lista.length}
          </span>
        </h2>
      </div>

      {/* Grade */}
      <div ref={libraryScroll} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-2">
        <AnimatedLibraryGrid>
          {lista.map((g) => {
            // Recém-desinstalado: já mostra como não instalado (sem botão jogar).
            const g2 = recemDesinstalados.has(g.id) ? { ...g, installed: false } : g
            return (
              <Card
                key={g.id}
                game={g2}
                tilesColor={tilesColor}
                alwaysTitles={alwaysTitles}
                onInstall={() => instalar(g)}
                onConfig={() => setConfigurando(g)}
                onMenu={(x, y) => setMenu({ g, x, y })}
                onOpen={(card) => {
                  if (g2.launcher === "retro" || g2.retro === true || String(g2.id).startsWith("retro:")) {
                    onRetroOpen?.(g2)
                    return
                  }
                  savedScrollTop.current = libraryScroll.current?.scrollTop ?? 0
                  const open = () => String(g2.id).startsWith("steam:") ? setPaginaLoja(g2) : setPagina(g2)
                  const cover = card.querySelector<HTMLElement>("[data-library-cover]")
                  if (!cover || !document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
                    open()
                    return
                  }
                  cover.style.viewTransitionName = "library-game-cover"
                  let destination: HTMLElement | null = null
                  const transition = document.startViewTransition(() => {
                    flushSync(open)
                    destination = document.querySelector<HTMLElement>("[data-library-cover-destination]")
                    if (destination) destination.style.viewTransitionName = "library-game-cover"
                  })
                  const clean = () => {
                    cover.style.removeProperty("view-transition-name")
                    destination?.style.removeProperty("view-transition-name")
                  }
                  void transition.finished.then(clean, clean)
                }}
                onPlay={() => void actions.launch(g2)}
              />
            )
          })}
        </AnimatedLibraryGrid>
          {lista.length === 0 && <div className="ui-empty">{aba === "retro" ? t("library.retro_vazio") : t("library.vazio")}</div>}
      </div>

      {/* Diálogo de instalação (escolher pasta, ver espaço em disco) */}
      {instalando && <InstallDialog game={instalando} onClose={() => setInstalando(null)} />}

      {/* Adicionar jogo manualmente */}
      {adicionando && (
        <AddGameDialog onClose={() => setAdicionando(false)} onAdded={() => { void actions.refresh() }} />
      )}

      {/* Editar jogo custom (título, executável, imagens, instalador) */}
      {editandoCustom && (
        <AddGameDialog
          editGame={editandoCustom}
          onClose={() => setEditandoCustom(null)}
          onAdded={() => { void actions.refresh() }}
        />
      )}

      {/* Diálogo de configurações do jogo (estilo Heroic) */}
      {configurando && (
        <GameSettingsDialog
          game={configurando}
          onClose={() => {
            setConfigurando(null)
            void actions.refresh()
          }}
        />
      )}
      {/* Detalhes do jogo */}
      {detalhes && <GameDetailsDialog game={detalhes} onClose={() => setDetalhes(null)} />}

      {/* Desinstalação (não-Steam): opções de prefixo/configs */}
      {desinstalando && (
        <UninstallDialog
          game={desinstalando}
          onConfirm={confirmarDesinstalar}
          onClose={() => setDesinstalando(null)}
        />
      )}

      {/* Metadados (edição + busca online de descrição/artes) */}
      <EditMetadata
        game={metaEdit}
        onClose={() => setMetaEdit(null)}
        onSave={(patch) => metaEdit && void actions.saveMetadata(metaEdit, patch)}
      />

      {/* Menu de contexto (botão direito) */}
      {menu && (
        <GameContextMenu
          game={menu.g}
          x={menu.x}
          y={menu.y}
          allCategories={categorias}
          actions={acoesMenu(menu.g)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  )
}

function Capa({ game, apagada }: { game: Game; apagada: boolean }) {
  const appid = game.launcher === "steam" ? String(game.id).replace(/^steam:/, "") : ""
  const portraitUrl = appid
    ? `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`
    : ""
  const headerUrl = appid
    ? `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`
    : ""
  const [fase, setFase] = useState<"cover" | "portrait" | "header" | "none">(
    /\/(?:library_)?header\.jpg/i.test(game.cover || "") ? "portrait" : "cover",
  )
  useEffect(
    () => setFase(/\/(?:library_)?header\.jpg/i.test(game.cover || "") ? "portrait" : "cover"),
    [game.id, game.cover],
  )
  const src =
    fase === "cover"
      ? game.cover || portraitUrl
      : fase === "portrait"
        ? portraitUrl
        : fase === "header"
          ? headerUrl
          : ""
  const isLandscape = /\/(?:library_)?header\.jpg/i.test(src)
  if (!src)
    return (
      <div className="flex h-full items-center justify-center px-3 text-center text-xs text-white/30">
        {game.title}
      </div>
    )
  return (
    <img
      src={src}
      alt={game.title}
      loading="lazy"
      decoding="async"
      className={`h-full w-full ${isLandscape ? "object-contain" : "object-cover"} transition-transform duration-500 group-hover:scale-[1.04] ${apagada ? "grayscale-[0.4]" : ""}`}
      draggable={false}
      onError={() =>
        setFase((f) => (f === "cover" ? "portrait" : f === "portrait" ? "header" : "none"))
      }
    />
  )
}

function AllGamesIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="4" width="6" height="6" rx="1" />
      <rect x="14" y="4" width="6" height="6" rx="1" />
      <rect x="4" y="14" width="6" height="6" rx="1" />
      <rect x="14" y="14" width="6" height="6" rx="1" />
    </svg>
  )
}

function RetroLibraryIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 7h10a3 3 0 0 1 3 3v5.5a2.5 2.5 0 0 1-4.6 1.35L14 15H10l-1.4 1.85A2.5 2.5 0 0 1 4 15.5V10a3 3 0 0 1 3-3Z" />
      <path d="M8 10v3M6.5 11.5h3M16.5 11.5h.01M18 13.5h.01" />
    </svg>
  )
}

function AnimatedLibraryGrid({ children }: { children: React.ReactNode }) {
  const grid = useRef<HTMLDivElement>(null)
  const positions = useRef(new Map<string, { x: number; y: number }>())

  useLayoutEffect(() => {
    const element = grid.current
    if (!element) return
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    const viewport = element.parentElement?.getBoundingClientRect()
    const cards = Array.from(element.querySelectorAll<HTMLElement>(":scope > [data-library-game]"))
    const next = new Map(cards.map((card) => [card.dataset.libraryGame!, { x: card.offsetLeft, y: card.offsetTop }]))
    if (!reducedMotion && viewport) {
      const gridTop = element.getBoundingClientRect().top
      for (const card of cards) {
        const id = card.dataset.libraryGame!
        const before = positions.current.get(id)
        const after = next.get(id)!
        if (!before || (before.x === after.x && before.y === after.y)) continue
        if (gridTop + after.y > viewport.bottom || gridTop + after.y + card.offsetHeight < viewport.top) continue
        card.animate([
          { transform: `translate(${before.x - after.x}px, ${before.y - after.y}px)` },
          { transform: "none" },
        ], { duration: 240, easing: "ease-out" })
      }
    }
    positions.current = next
  }, [children])

  return <div ref={grid} className="relative grid-stagger grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-4">{children}</div>
}

function Card({
  game: g,
  tilesColor,
  alwaysTitles,
  onInstall,
  onConfig,
  onMenu,
  onOpen,
  onPlay,
}: {
  game: Game
  tilesColor?: boolean
  alwaysTitles?: boolean
  onInstall?: () => void
  onConfig?: () => void
  onMenu?: (x: number, y: number) => void
  onOpen?: (card: HTMLElement) => void
  onPlay?: () => void
}) {
  const { t } = useI18n()
  const instalado = g.installed !== false
  const acao = () => {
    // Não instalado (qualquer loja): o pai decide como instalar (Steam abre
    // steam://install, Epic abre o diálogo de download).
    if (!instalado) {
      onInstall?.()
      return
    }
    // O pai decide a forma de iniciar (menu Steam vs fora-da-Steam quando há
    // executável configurado).
    onPlay?.()
  }

  return (
    <div
      data-no-drag
      onClick={(event) => onOpen?.(event.currentTarget)}
      onMouseEnter={() => window.launcherAPI?.gameSysinfo(g)} // esquenta o cache da página
      onPointerMove={(event) => {
        if (event.pointerType !== "mouse" || !window.matchMedia("(hover: hover) and (prefers-reduced-motion: no-preference)").matches) return
        const card = event.currentTarget
        const { left, top, width, height } = card.getBoundingClientRect()
        if (!width || !height) return
        card.style.setProperty("--cover-light-x", `${(event.clientX - left) / width * 100}%`)
        card.style.setProperty("--cover-light-y", `${(event.clientY - top) / height * 100}%`)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu?.(e.clientX, e.clientY)
      }}
      data-library-game={g.id}
      tabIndex={-1}
      className="arcadia-library-card group relative flex cursor-pointer flex-col overflow-hidden rounded-xl border border-white/[0.07] bg-[color:var(--surface-2)] transition-colors hover:border-white/25"
    >
      <div data-library-cover className="relative aspect-[2/3] w-full overflow-hidden bg-black">
        <Capa game={g} apagada={!instalado && !tilesColor} />
        <span className="arcadia-cover-reflection" aria-hidden="true" />
        {g.favorite && (
          <div className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-black/60">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="#e8703a">
              <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
            </svg>
          </div>
        )}

        {/* Overlay de ação: ícone download (não instalado) ou play+config (instalado) */}
        <div className="arcadia-card-actions absolute inset-0 flex items-center justify-center gap-3 bg-black/60 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          {instalado ? (
            <>
              {/* Configurações do jogo */}
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  onConfig?.()
                }}
                title={t("library.config_jogo")}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-white/[0.12] text-white backdrop-blur-sm transition-all hover:scale-110 hover:bg-white/[0.2]"
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="4" y1="6" x2="20" y2="6" />
                  <circle cx="9" cy="6" r="2" fill="currentColor" stroke="none" />
                  <line x1="4" y1="12" x2="20" y2="12" />
                  <circle cx="15" cy="12" r="2" fill="currentColor" stroke="none" />
                  <line x1="4" y1="18" x2="20" y2="18" />
                  <circle cx="7" cy="18" r="2" fill="currentColor" stroke="none" />
                </svg>
              </button>
              {/* Jogar */}
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  acao()
                }}
                title={t("library.jogar")}
                className="flex h-12 w-12 items-center justify-center rounded-full text-black transition-transform hover:scale-110"
                style={{
                  background: "var(--accent)",
                  boxShadow: "0 0 20px color-mix(in srgb, var(--accent) 50%, transparent)",
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                  <path d="M8 5.14v13.72a1 1 0 0 0 1.52.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86a1 1 0 0 0-1.52.86z" />
                </svg>
              </button>
            </>
          ) : (
            <>
              {/* Download (não instalado) */}
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  acao()
                }}
                title={t("library.instalar")}
                className="flex h-12 w-12 items-center justify-center rounded-full text-black transition-transform hover:scale-110"
                style={{
                  background: "var(--accent)",
                  boxShadow: "0 0 20px color-mix(in srgb, var(--accent) 50%, transparent)",
                }}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
            </>
          )}
        </div>
      </div>
      <div
        className={`truncate px-3 py-2.5 text-[14px] font-medium leading-snug text-white/85 ${alwaysTitles === false ? "opacity-0 transition-opacity group-hover:opacity-100" : ""}`}
        title={g.title}
      >
        {g.title}
      </div>
    </div>
  )
}
