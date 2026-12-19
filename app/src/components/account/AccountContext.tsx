"use client"

// Estado global da conta online (backend proprio) no renderer.
// Consome a accountAPI exposta pelo preload; escuta onAuthChanged; mantém o
// perfil online (username + avatar do servidor) atualizado após o login.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { readCachedProfile, writeCachedProfile, type PerfilOnline } from "./profileCache"

export type AccountStatus = "carregando" | "deslogado" | "logado"

/** Identificador opcional da conta proprietária, configurado no build. */
export const OWNER_USERNAME = ""

export type { PerfilOnline } from "./profileCache"

/** Campos que o perfil local espelha do online (whitelist). */
export const CAMPOS_ESPELHO: Array<keyof PerfilOnline> = [
  "display_name",
  "summary",
  "country",
  "city",
  "showcase",
  "background_url",
  "banner_url",
]

interface AccountCtx {
  status: AccountStatus
  session: AccountSession | null
  /** Perfil online (username/avatar/campos do servidor) — após login. */
  perfil: PerfilOnline | null
  /** Cadastro: email + username + senha (sem verificação). */
  signUp: (
    email: string,
    username: string,
    password: string,
  ) => Promise<{ ok: boolean; error?: string; usernameReal?: string }>
  /** Login com username + senha. */
  signIn: (username: string, password: string) => Promise<{ ok: boolean; error?: string; usernameReal?: string }>
  signOut: () => Promise<void>
  /** Sobe o avatar pro servidor e devolve a URL pública. */
  setAvatar: (filePath: string) => Promise<{ ok: boolean; avatar_url?: string; error?: string }>
  /** Sobe o avatar recortado (bytes prontos, ex: PNG 256² do recorte). */
  setAvatarBytes: (
    bytes: Uint8Array,
    mime: string,
    ext: string,
  ) => Promise<{ ok: boolean; avatar_url?: string; error?: string }>
  /** Sobe o background (imagem/video) pro servidor e devolve a URL publica. */
  setBackground: (filePath: string, kind?: "background" | "banner") => Promise<{ ok: boolean; background_url?: string; error?: string }>
  /** Grava campos do perfil online (display_name, summary, country, city, showcase). */
  updatePerfil: (campos: Partial<PerfilOnline>) => Promise<{ ok: boolean; error?: string }>
  reloadPerfil: () => Promise<void>
}

const Ctx = createContext<AccountCtx | null>(null)

function withTimeout<T>(promise: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!promise) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(undefined), ms)
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value) },
      () => { window.clearTimeout(timer); resolve(undefined) },
    )
  })
}

export function AccountProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AccountStatus>("carregando")
  const [session, setSession] = useState<AccountSession | null>(null)
  const [perfil, setPerfil] = useState<PerfilOnline | null>(null)

  const sessionRef = useRef<AccountSession | null>(null)
  const sessionVersionRef = useRef(0)
  const perfilRef = useRef<PerfilOnline | null>(null)
  const perfilConfirmadoRef = useRef<PerfilOnline | null>(null)
  const perfilRequestRef = useRef(0)
  const perfilInFlightRef = useRef<{ userId: string; promise: Promise<void> } | null>(null)

  const aplicarPerfil = useCallback((profile: PerfilOnline | null) => {
    perfilRef.current = profile
    setPerfil(profile)
  }, [])

  const carregarPerfil = useCallback(async (sessao: AccountSession | null, forcar = false) => {
    const userId = sessao?.user?.id
    if (!userId || sessionRef.current?.user.id !== userId) return
    const ongoing = perfilInFlightRef.current
    if (!forcar && ongoing?.userId === userId) {
      await ongoing.promise
      return
    }

    const requestId = ++perfilRequestRef.current
    const promise = (async () => {
      try {
        const r = await withTimeout(window.launcherAPI?.accountProfile(), 10_000)
        // Respostas de uma conta anterior ou anteriores a uma edição são ignoradas.
        if (requestId !== perfilRequestRef.current || sessionRef.current?.user.id !== userId) return
        if (r?.ok && r.profile) {
          perfilConfirmadoRef.current = r.profile
          writeCachedProfile(userId, r.profile)
          aplicarPerfil(r.profile)
        }
        // Falha de rede mantém a identidade já hidratada do disco.
      } catch {
        // Uma falha da ponte IPC também preserva o perfil salvo.
      }
    })()
    const entrada = { userId, promise }
    perfilInFlightRef.current = entrada
    try {
      await promise
    } finally {
      if (perfilInFlightRef.current === entrada) perfilInFlightRef.current = null
    }
  }, [aplicarPerfil])

  const aplicarSessao = useCallback((sessao: AccountSession | null, perfilInicial?: PerfilOnline | null) => {
    const userId = sessao?.user.id
    const mudouConta = userId !== sessionRef.current?.user.id
    if (mudouConta || !sessao) {
      sessionVersionRef.current++
      perfilRequestRef.current++
      perfilInFlightRef.current = null
      const cached = userId ? readCachedProfile(userId) : null
      perfilConfirmadoRef.current = perfilInicial ?? cached
      aplicarPerfil(perfilInicial ?? cached ?? (sessao ? { username: sessao.user.username ?? null, avatar_url: null } : null))
    } else if (perfilInicial) {
      perfilConfirmadoRef.current = perfilInicial
      aplicarPerfil(perfilInicial)
    }
    if (sessao && perfilInicial && userId) writeCachedProfile(userId, perfilInicial)
    sessionRef.current = sessao
    setSession(sessao)
    setStatus(sessao ? "logado" : "deslogado")
    if (sessao && !perfilInicial) void carregarPerfil(sessao)
  }, [aplicarPerfil, carregarPerfil])

  useEffect(() => {
    let vivo = true
    let recebeuEventoPosterior = false
    let sessaoInicial: AccountSession | null = null
    const off = window.launcherAPI?.onAuthChanged((data) => {
      if (!vivo) return
      const sessao = data.session ?? null
      if (data.event === "INITIAL_SESSION" && sessao) {
        sessaoInicial = sessao
        const cache = readCachedProfile(sessao.user.id)
        if (cache) aplicarSessao(sessao, cache)
        return
      }
      recebeuEventoPosterior = true
      aplicarSessao(sessao)
    })
    withTimeout(window.launcherAPI?.accountStatus(), 12_000).then((r) => {
      // Login/logout ocorrido durante o boot tem prioridade sobre o snapshot.
      if (vivo && !recebeuEventoPosterior) aplicarSessao(r?.session ?? sessaoInicial, r?.profile)
    })
    return () => {
      vivo = false
      perfilRequestRef.current++
      perfilInFlightRef.current = null
      off?.()
    }
  }, [aplicarSessao])

  const confirmarAlteracao = useCallback((campos: Partial<PerfilOnline>) => {
    perfilRequestRef.current++
    perfilInFlightRef.current = null
    aplicarPerfil({ ...(perfilRef.current ?? { username: sessionRef.current?.user.username ?? null, avatar_url: null }), ...campos })
    const confirmado = perfilConfirmadoRef.current
    const userId = sessionRef.current?.user.id
    if (confirmado && userId) {
      // Só dados confirmados são persistidos. Edições otimistas ainda pendentes
      // continuam apenas na memória até o servidor confirmar seu salvamento.
      const atualizado = { ...confirmado, ...campos }
      perfilConfirmadoRef.current = atualizado
      writeCachedProfile(userId, atualizado)
    } else {
      void carregarPerfil(sessionRef.current, true)
    }
  }, [aplicarPerfil, carregarPerfil])

  const signUp = useCallback(async (email: string, username: string, password: string) => {
    try {
      return (
        (await window.launcherAPI?.accountSignUp({ email, username, password })) || {
          ok: false,
          error: "API indisponível",
        }
      )
    } catch (e) {
      return { ok: false, error: (e instanceof Error ? e.message : String(e)) || "exceção" }
    }
  }, [])

  const signIn = useCallback(async (username: string, password: string) => {
    try {
      return (
        (await window.launcherAPI?.accountSignIn({ username, password })) || {
          ok: false,
          error: "API indisponível",
        }
      )
    } catch (e) {
      return { ok: false, error: (e instanceof Error ? e.message : String(e)) || "exceção" }
    }
  }, [])

  const signOut = useCallback(async () => {
    const version = sessionVersionRef.current
    try {
      await window.launcherAPI?.accountSignOut()
    } finally {
      if (version === sessionVersionRef.current) aplicarSessao(null)
    }
  }, [aplicarSessao])

  const setAvatar = useCallback(async (filePath: string) => {
    const version = sessionVersionRef.current
    try {
      const r = await window.launcherAPI?.accountSetAvatar(filePath)
      if (r?.ok && r.avatar_url && version === sessionVersionRef.current) confirmarAlteracao({ avatar_url: r.avatar_url })
      return r || { ok: false, error: "API indisponível" }
    } catch (e) {
      return { ok: false, error: (e instanceof Error ? e.message : String(e)) || "exceção" }
    }
  }, [confirmarAlteracao])

  const setAvatarBytes = useCallback(async (bytes: Uint8Array, mime: string, ext: string) => {
    const version = sessionVersionRef.current
    try {
      const r = await window.launcherAPI?.accountSetAvatarBytes(bytes, mime, ext)
      if (r?.ok && r.avatar_url && version === sessionVersionRef.current) confirmarAlteracao({ avatar_url: r.avatar_url })
      return r || { ok: false, error: "API indisponível" }
    } catch (e) {
      return { ok: false, error: (e instanceof Error ? e.message : String(e)) || "exceção" }
    }
  }, [confirmarAlteracao])

  const setBackground = useCallback(async (filePath: string, kind: "background" | "banner" = "background") => {
    const version = sessionVersionRef.current
    try {
      const r = await window.launcherAPI?.accountSetBackground(filePath, kind)
      if (r?.ok && r.background_url && version === sessionVersionRef.current) {
        confirmarAlteracao({ [kind === "banner" ? "banner_url" : "background_url"]: r.background_url })
      }
      return r || { ok: false, error: "API indisponível" }
    } catch (e) {
      return { ok: false, error: (e instanceof Error ? e.message : String(e)) || "exceção" }
    }
  }, [confirmarAlteracao])

  const updatePerfil = useCallback(async (campos: Partial<PerfilOnline>) => {
    const version = sessionVersionRef.current
    // A UI responde ao salvar, e o disco recebe apenas a confirmação do servidor.
    const alvo: Partial<PerfilOnline> = {}
    for (const campo of CAMPOS_ESPELHO) {
      if (campos[campo] !== undefined) Object.assign(alvo, { [campo]: campos[campo] })
    }
    aplicarPerfil({ ...(perfilRef.current ?? { username: sessionRef.current?.user.username ?? null, avatar_url: null }), ...alvo })
    try {
      const r = await window.launcherAPI?.accountUpdateProfile(alvo)
      if (version === sessionVersionRef.current) {
        if (r?.ok) confirmarAlteracao(alvo)
        else void carregarPerfil(sessionRef.current, true)
      }
      return r || { ok: false, error: "API indisponível" }
    } catch (e) {
      if (version === sessionVersionRef.current) void carregarPerfil(sessionRef.current, true)
      return { ok: false, error: (e instanceof Error ? e.message : String(e)) || "exceção" }
    }
  }, [aplicarPerfil, carregarPerfil, confirmarAlteracao])

  const reloadPerfil = useCallback(async () => {
    await carregarPerfil(session, true)
  }, [carregarPerfil, session])

  return (
    <Ctx.Provider value={{ status, session, perfil, signUp, signIn, signOut, setAvatar, setAvatarBytes, setBackground, updatePerfil, reloadPerfil }}>
      {children}
    </Ctx.Provider>
  )
}

export function useAccount() {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error("useAccount precisa estar dentro de <AccountProvider>")
  return ctx
}

/** Igual ao useAccount, mas devolve null fora do provider (para componentes
 *  compartilhados com o modo console, que não tem o provider). */
export function useAccountOptional() {
  return useContext(Ctx)
}
