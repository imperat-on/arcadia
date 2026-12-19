import React, { act, useLayoutEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import { AccountProvider, useAccount } from "../../src/components/account/AccountContext"
import { readCachedProfile, writeCachedProfile } from "../../src/components/account/profileCache"

// Este fixture usa apenas identidades sintéticas e uma API em memória.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const a = { user: { id: "fixture-a", username: "login-a" } }
const b = { user: { id: "fixture-b", username: "login-b" } }
const pa = { username: "login-a", display_name: "Nome A", avatar_url: "https://example.test/a.png", country: "BR" }
const pb = { username: "login-b", display_name: "Nome B", avatar_url: "https://example.test/b.png" }
const deferred = () => {
  let resolve!: (value: any) => void
  const promise = new Promise<any>((done) => { resolve = done })
  return { promise, resolve }
}
let latest!: ReturnType<typeof useAccount>
let history: Array<{ status: string; name?: string | null; avatar?: string | null }> = []
function Observe() {
  latest = useAccount()
  useLayoutEffect(() => { history.push({ status: latest.status, name: latest.perfil?.display_name, avatar: latest.perfil?.avatar_url }) })
  return <div data-status={latest.status}>{latest.perfil?.display_name || latest.perfil?.username}</div>
}
const check = (condition: unknown, message: string) => { if (!condition) throw Error(message) }
const tick = async (action = () => {}) => { await act(async () => { action(); await Promise.resolve() }) }
let root: Root | undefined
async function setup() {
  if (root) await act(async () => root?.unmount())
  document.body.innerHTML = '<div id="root"></div>'
  history = []
  const status = deferred()
  const profiles: ReturnType<typeof deferred>[] = []
  let listener: ((data: any) => void) | undefined
  const api: any = {
    accountStatus: () => status.promise,
    accountProfile: () => { const job = deferred(); profiles.push(job); return job.promise },
    onAuthChanged: (fn: typeof listener) => { listener = fn; return () => { listener = undefined } },
  }
  Object.assign(window, { launcherAPI: api })
  root = createRoot(document.getElementById("root")!)
  await act(async () => { root!.render(<AccountProvider><Observe /></AccountProvider>) })
  return { status, profiles, api, emit: (session: any, event = "SIGNED_IN") => listener?.({ event, session }) }
}

Object.assign(window, { __profileTestPromise: (async () => {
  const checks: string[] = []
  localStorage.clear()
  // Primeiro uso neste dispositivo. O bootstrap único devolve sessão e perfil
  // juntos, sem exibir o username provisório nem abrir uma segunda consulta.
  let cold = await setup()
  await tick(() => cold.emit(a, "INITIAL_SESSION"))
  check(latest.status === "carregando", "INITIAL_SESSION sem cache mostrou identidade parcial")
  await tick(() => cold.status.resolve({ session: a, profile: pa }))
  const coldFirst = history.find((entry) => entry.status === "logado")
  check(coldFirst?.name === pa.display_name && coldFirst?.avatar === pa.avatar_url, "bootstrap frio não entregou o perfil junto da sessão")
  check(cold.profiles.length === 0, "bootstrap frio abriu uma consulta redundante do perfil")
  check(readCachedProfile(a.user.id)?.display_name === pa.display_name, "bootstrap frio não aqueceu o cache local")
  checks.push("primeiro uso recebe sessão e perfil no mesmo bootstrap e salva o cache")
  writeCachedProfile(a.user.id, pa)
  writeCachedProfile(b.user.id, pb)
  let env = await setup()
  await tick(() => env.status.resolve({ session: a }))
  const first = history.find((entry) => entry.status === "logado")
  check(first?.name === pa.display_name && first?.avatar === pa.avatar_url, "primeiro render logado perdeu nome/avatar em cache")
  check(env.profiles.length === 1, "perfil remoto não foi buscado em segundo plano")
  checks.push("primeiro render usa nome e avatar salvos enquanto a rede aguarda")
  await tick(() => env.emit(a))
  check(latest.perfil?.display_name === pa.display_name && env.profiles.length === 1, "renovação de sessão apagou perfil ou duplicou consulta")
  checks.push("renovação de sessão preserva identidade e consulta em andamento")
  await tick(() => env.profiles[0].resolve({ ok: true, profile: { ...pa, display_name: "Atualizado" } }))
  check(readCachedProfile(a.user.id)?.display_name === "Atualizado", "resposta remota não persistiu")
  checks.push("atualização remota é persistida para a próxima abertura")

  let pendingReload!: Promise<void>
  await tick(() => { pendingReload = latest.reloadPerfil() })
  await tick(() => env.emit(b))
  check(latest.perfil?.display_name === pb.display_name, "troca de conta exibiu perfil anterior")
  await tick(() => env.profiles[1].resolve({ ok: true, profile: { ...pa, display_name: "Resposta velha" } }))
  await pendingReload
  check(latest.perfil?.display_name === pb.display_name, "resposta atrasada de outra conta sobrescreveu perfil")
  await tick(() => env.profiles[2].resolve({ ok: true, profile: pb }))
  checks.push("troca de conta usa seu próprio cache e rejeita respostas antigas")

  env = await setup()
  await tick(() => env.emit(b))
  await tick(() => env.status.resolve({ session: a }))
  check(latest.session?.user.id === b.user.id && latest.perfil?.display_name === pb.display_name, "snapshot atrasado sobrescreveu evento de autenticação")
  checks.push("resposta atrasada do boot preserva a sessão mais recente")
  await tick(() => env.emit(null))
  check(latest.perfil === null && latest.status === "deslogado", "logout manteve perfil visível")
  await tick(() => env.profiles[0].resolve({ ok: true, profile: pb }))
  check(latest.perfil === null, "consulta concluída após logout restaurou perfil")
  checks.push("logout limpa a identidade e invalida consultas pendentes")

  env = await setup()
  await tick(() => env.status.resolve({ session: a }))
  const avatar = deferred()
  env.api.accountSetAvatar = () => avatar.promise
  let pendingAvatar!: Promise<unknown>
  await tick(() => { pendingAvatar = latest.setAvatar("fixture.png") })
  await tick(() => env.emit(b))
  await tick(() => env.emit(a))
  await tick(() => avatar.resolve({ ok: true, avatar_url: "https://example.test/stale.png" }))
  await pendingAvatar
  check(latest.perfil?.avatar_url !== "https://example.test/stale.png", "edição de sessão anterior contaminou a conta ao voltar")
  env.api.accountSetAvatar = async () => ({ ok: true, avatar_url: "https://example.test/new.png" })
  await act(async () => { await latest.setAvatar("new.png") })
  check(readCachedProfile(a.user.id)?.avatar_url === "https://example.test/new.png", "avatar salvo não atualizou o cache")
  checks.push("avatar confirmado persiste e edições de sessões antigas são ignoradas")
  const edit = deferred()
  env.api.accountUpdateProfile = () => edit.promise
  let pendingEdit!: Promise<unknown>
  await tick(() => { pendingEdit = latest.updatePerfil({ display_name: "Pendente" }) })
  check(latest.perfil?.display_name === "Pendente", "edição perdeu resposta imediata")
  check(readCachedProfile(a.user.id)?.display_name !== "Pendente", "edição não confirmada foi persistida")
  await tick(() => edit.resolve({ ok: true }))
  await pendingEdit
  check(readCachedProfile(a.user.id)?.display_name === "Pendente", "edição confirmada não persistiu")
  const stale = env.profiles[env.profiles.length - 1]
  await tick(() => stale.resolve({ ok: true, profile: pa }))
  check(latest.perfil?.display_name === "Pendente", "consulta iniciada antes da edição sobrescreveu dados salvos")
  checks.push("edição otimista só persiste após confirmação e invalida consultas antigas")

  env = await setup()
  await tick(() => env.status.resolve({ session: a }))
  check(history.find((entry) => entry.status === "logado")?.name === "Pendente", "reabertura perdeu edição persistida")
  await tick(() => env.profiles[0].resolve({ ok: false, error: "offline" }))
  check(latest.perfil?.display_name === "Pendente", "falha de rede apagou cache")
  checks.push("reabertura offline mantém o perfil completo")
  await act(async () => root?.unmount())
  return { checks }
})() })
