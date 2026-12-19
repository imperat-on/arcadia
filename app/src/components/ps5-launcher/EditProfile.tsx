"use client"

import { useEffect, useRef, useState } from "react"
import type { Profile } from "../../global"
import type { Game } from "./types"
import { useGamepadNav } from "./useGamepadNav"
import { useI18n } from "../../i18n/I18nContext"
import { useAccountOptional, OWNER_USERNAME } from "../account/AccountContext"
import { AvatarCrop } from "./AvatarCrop"

interface EditProfileProps {
  open: boolean
  profile: Profile
  games: Game[]
  onClose: () => void
  onChange: (p: Profile | ((atual: Profile) => Profile)) => void
}

type Section = "geral" | "avatar" | "banner" | "background"

const INPUT_CLS = "w-full px-4 py-2.5 rounded-xl text-white text-sm outline-none"
const INPUT_STYLE = {
  background: "rgba(255,255,255,0.05)",
  border: "1px solid rgba(255,255,255,0.12)",
} as const
// O valor gravado no perfil continua sendo a chave — o rótulo é traduzido na
// hora de desenhar, senão o país salvo mudaria de nome ao trocar de idioma.
const COUNTRIES = [
  "pais.brasil",
  "pais.portugal",
  "pais.estados_unidos",
  "pais.argentina",
  "pais.chile",
  "pais.mexico",
  "pais.espanha",
  "pais.reino_unido",
  "pais.alemanha",
  "pais.franca",
  "pais.japao",
  "pais.canada",
]

export function EditProfile({ open, profile, games, onClose, onChange }: EditProfileProps) {
  const { t } = useI18n()
  const conta = useAccountOptional() // null fora do provider (modo console)
  const ehDono = conta?.perfil?.username === OWNER_USERNAME
  const [section, setSection] = useState<Section>("geral")
  // Recorte de avatar — hook tem que ficar ANTES do `if (!open) return null`
  // (senão o nº de hooks muda entre renders e o React derruba tudo → tela preta)
  const [cropSrc, setCropSrc] = useState<string | null>(null)
  const [avatarBroken, setAvatarBroken] = useState(false)
  const [fields, setFields] = useState({
    name: "",
    realName: "",
    country: "",
    city: "",
    summary: "",
  })
  const timer = useRef<number | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  useGamepadNav(rootRef, open && !cropSrc, () => fecharRef.current())

  // Último campo digitado com debounce pendente — o fechar flusha (senão
  // digitar e fechar rápido PERDE o campo silenciosamente).
  const pendenteField = useRef<{ k: keyof typeof fields; v: string } | null>(null)

  // Fecha salvando o campo digitado com debounce pendente (o timeout de
  // 450ms pode não ter disparado antes do fechar).
  const fecharRef = useRef<() => void>(() => {})
  fecharRef.current = () => {
    if (timer.current) {
      window.clearTimeout(timer.current)
      timer.current = null
      const pend = pendenteField.current
      if (pend) {
        pendenteField.current = null
        const { k, v } = pend
        patch({ [k]: k === "name" ? v.trim() || t("profile.padrao_jogador") : v })
      }
    }
    onClose()
  }

  useEffect(() => {
    if (!open) return
    setAvatarBroken(false)
    setFields({
      name: profile.name ?? t("profile.padrao_jogador"),
      realName: profile.realName ?? "",
      country: profile.country ?? "",
      city: profile.city ?? "",
      summary: profile.summary ?? "",
    })
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setAvatarBroken(false)
  }, [profile.avatar])

  useEffect(() => {
    if (!open || cropSrc) return
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && fecharRef.current()
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, onClose, cropSrc])

  if (!open) return null

  const patch = async (p: Partial<Profile>) => {
    // Forma FUNCIONAL: mergeia sobre o estado MAIS RECENTE do parent — com
    // `{...profile, ...p}` (closure) um patch atrasado REVERTIA campos já
    // salvos por outro patch (ex.: digitar nome e mexer na vitrine em rajada).
    onChange((atual) => ({ ...atual, ...p }))
    await window.launcherAPI?.setConfig({ profile: p })
    // Logado: sincroniza os campos aprovados pro servidor (perfil único).
    if (conta?.status === "logado") {
      await conta.updatePerfil({
        display_name: p.name,
        summary: p.summary,
        country: p.country,
        city: p.city,
      })
    }
  }

  const setField = (k: keyof typeof fields, v: string) => {
    setFields((f) => ({ ...f, [k]: v }))
    // Guarda o pendente: fechar o modal com o debounce ainda correndo (450ms)
    // perdia o campo silenciosamente — o fechar faz o flush deste ref.
    pendenteField.current = { k, v }
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      pendenteField.current = null
      patch({ [k]: k === "name" ? v.trim() || t("profile.padrao_jogador") : v })
    }, 450)
  }

  // Upload de imagem de fundo/banner pra conta (comum aos fluxos)
  const subirBackground = async (path: string, kind: "background" | "banner") => {
    const r = conta?.setBackground ? await conta.setBackground(path, kind) : await window.launcherAPI?.accountSetBackground(path, kind)
    if (r?.ok && r.background_url) {
      // setBackground already updated perfil, no need to reload
      await window.launcherAPI?.setConfig({ profile: { [kind]: r.background_url } })
      onChange((atual) => ({ ...atual, [kind]: r.background_url }))
    } else if (r?.error) {
      console.error("[perfil] upload falhou:", r.error)
    }
  }

  // Remoção: limpa o config local E o servidor — se só limpar o local, o
  // merge do perfil online (`perfil.X_url || profile.X`) traz a imagem de volta.
  const patchRemover = async (kind: "background" | "banner") => {
    await patch({ [kind]: "" })
    if (conta?.status === "logado") {
      await conta.updatePerfil({ [kind === "banner" ? "banner_url" : "background_url"]: null })
    }
  }

  const subirAvatar = async (pathOuBytes: string | Uint8Array, mime?: string, ext?: string) => {
    if (!conta) return
    const up =
      typeof pathOuBytes === "string"
        ? await conta.setAvatar(pathOuBytes)
        : await conta.setAvatarBytes(pathOuBytes, mime || "image/png", ext || ".png")
    if (up.ok && up.avatar_url) {
      setAvatarBroken(false)
      // setAvatar already updated perfil with the new URL, no need to reload
      onChange((atual) => ({ ...atual, avatar: up.avatar_url }))
      await window.launcherAPI?.setConfig({ profile: { avatar: up.avatar_url } })
      return true
    }
    const msgs: Record<string, string> = {
      avatar_grande: t("editprofile.avatar_grande"),
      avatar_dimensoes: t("editprofile.avatar_dimensoes"),
    }
    window.alert(msgs[up.error || ""] || t("editprofile.avatar_erro") + (up.error ? ` (${up.error})` : ""))
    return false
  }

  const pick = async (kind: "avatar" | "banner" | "background") => {
    const r = await window.launcherAPI?.pickImage(kind)
    if (r?.ok && r.path) {
      // banner e background sobem pro servidor como image (o main trata)
      const key = kind === "avatar" ? "avatar" : kind
      if ((kind === "background" || kind === "banner") && conta?.status === "logado") {
        await subirBackground(r.path, kind)
        return
      }
      if (kind === "avatar" && conta?.status === "logado") {
        // GIF: vai direto (o main valida tamanho/dimensão e preserva animação)
        // ATENÇÃO: o path tem ?t= no final (cache-buster) — o $ não casa
        if (/\.gif(\?|$)/i.test(r.path)) {
          await subirAvatar(r.path)
          return
        }
        // Estático: se for grande, abre o RECORTE interativo; senão, direto
        const avatarPath = r.path
        const img = new Image()
        img.onload = async () => {
          if (img.naturalWidth > 256 || img.naturalHeight > 256) {
            setCropSrc(avatarPath)
          } else {
            await subirAvatar(avatarPath)
          }
        }
        img.onerror = () => {
          // não conseguiu ler dimensões — deixa o main decidir
          subirAvatar(avatarPath)
        }
        img.src = r.path
        return
      }
      // O main já salvou o caminho limpo no config; aqui só atualizamos a
      // visualização (com ?t= para refletir na hora).
      onChange((atual) => ({ ...atual, [key]: r.path }))
    }
  }

  const NAV: { id: Section; label: string }[] = [
    { id: "geral", label: t("editprofile.nav.geral") },
    { id: "avatar", label: t("editprofile.nav.avatar") },
    { id: "banner", label: t("editprofile.nav.banner") },
    { id: "background", label: t("editprofile.nav.background") },
  ]

  // Ícones por seção da sidebar (estilo consistente com o tema azul/roxo)
  const NAV_ICONES: Record<Section, React.ReactNode> = {
    geral: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </svg>
    ),
    avatar: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4">
        <circle cx="12" cy="8" r="4" />
        <path d="M4 20a8 8 0 0 1 16 0" />
      </svg>
    ),
    banner: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4">
        <rect x="3" y="3" width="18" height="8" rx="2" />
        <path d="M3 15h18M3 19h10" />
      </svg>
    ),
    background: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4">
        <rect x="3" y="3" width="18" height="18" rx="3" />
        <circle cx="9" cy="9" r="2" />
        <path d="m21 15-4.5-4.5L7 20" />
      </svg>
    ),
  }

  return (
    <div ref={rootRef} className="retro-edit-profile gp-scope fixed inset-0 z-[60] flex flex-col overflow-hidden bg-black">
      {profile.background && (
        <img
          src={profile.background}
          alt=""
          className="absolute inset-0 h-full w-full object-cover opacity-20 blur-sm"
        />
      )}
      <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(ellipse_at_top,rgba(75,40,120,0.38),transparent_55%),linear-gradient(135deg,rgba(0,0,0,0.92),rgba(0,0,0,0.72))]" />

      {/* Header com abas horizontais */}
      <header className="relative z-10 border-b border-white/[0.08] bg-black/40 backdrop-blur-xl">
        <div className="mx-auto max-w-7xl px-8 py-6">
          <div className="mb-6 flex items-center justify-between">
            {/* Voltar */}
            <button
              onClick={() => fecharRef.current()}
              className="glass-1 group flex items-center gap-2 rounded-full px-4 py-2 text-sm text-[color:var(--text-2)] transition-all hover:text-white"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" className="transition-transform group-hover:-translate-x-0.5">
                <path d="M15 18l-6-6 6-6" />
              </svg>
              {t("editprofile.voltar_perfil")}
            </button>

            {/* Card compacto do usuário */}
            <div className="flex items-center gap-3">
              <div
                className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl p-[2px] shadow-lg"
                style={{
                  background: "linear-gradient(135deg, var(--accent), color-mix(in oklab, var(--accent) 45%, var(--brand-violet)))",
                  boxShadow: "0 4px 16px color-mix(in oklab, var(--accent) 35%, transparent)",
                }}
              >
                <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-[9px] bg-[color:var(--surface-2)] text-base font-bold text-white">
                  {profile.avatar && !avatarBroken ? (
                    <img src={profile.avatar} alt="" className="h-full w-full object-cover" onError={() => setAvatarBroken(true)} />
                  ) : (
                    (fields.name?.[0] || "J").toUpperCase()
                  )}
                </div>
              </div>
              <div className="flex flex-col">
                <div className="text-sm font-semibold text-white">{fields.name || t("profile.jogador")}</div>
                {ehDono && (
                  <span
                    className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider"
                    style={{ color: "var(--accent)" }}
                  >
                    <svg viewBox="0 0 24 24" fill="currentColor" className="h-2.5 w-2.5">
                      <path d="M12 2l2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4L4.2 7.7l5.4-.8z" />
                    </svg>
                    {t("profile.dono")}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Abas horizontais */}
          <nav className="flex gap-2">
            {NAV.map((n) => {
              const active = section === n.id
              const Icone = NAV_ICONES[n.id]
              return (
                <button
                  key={n.id}
                  onClick={() => setSection(n.id)}
                  className="group relative flex items-center gap-2.5 rounded-xl px-5 py-2.5 text-sm font-medium transition-all duration-200"
                  style={{
                    color: active ? "#fff" : "var(--text-2)",
                    background: active
                      ? "linear-gradient(135deg, color-mix(in oklab, var(--accent) 28%, transparent), color-mix(in oklab, var(--accent) 14%, transparent))"
                      : "transparent",
                    border: active ? "1px solid color-mix(in oklab, var(--accent) 35%, transparent)" : "1px solid transparent",
                    boxShadow: active ? "0 4px 20px color-mix(in oklab, var(--accent) 20%, transparent)" : "none",
                  }}
                >
                  <span
                    className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                      active ? "bg-white/10 text-white" : "bg-white/[0.04] text-[color:var(--text-2)] group-hover:text-white"
                    }`}
                    style={active ? { color: "var(--accent)" } : undefined}
                  >
                    {Icone}
                  </span>
                  {n.label}
                  {active && (
                    <span
                      className="absolute bottom-0 left-1/2 h-0.5 w-12 -translate-x-1/2 translate-y-full rounded-full"
                      style={{ background: "linear-gradient(90deg, var(--accent), color-mix(in oklab, var(--accent) 45%, var(--brand-violet)))" }}
                    />
                  )}
                </button>
              )
            })}
          </nav>
        </div>
      </header>

      {/* Conteúdo */}
      <main className="relative flex-1 overflow-y-auto px-8 py-10">
        <div className="mx-auto max-w-7xl">
          {section === "geral" && (
            <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
              {/* Formulário */}
              <div className="space-y-6">
                <div className="glass-1 rounded-2xl p-6">
                  <div className="mb-6">
                    <h3 className="game-name mb-1 text-lg font-bold text-white">{t("editprofile.informacoes_basicas")}</h3>
                    <p className="text-xs text-[color:var(--text-2)]">{t("editprofile.geral_desc")}</p>
                  </div>
                  <div className="space-y-4">
                    <Field label={t("editprofile.nome_perfil")}>
                      <input
                        value={fields.name}
                        onChange={(e) => setField("name", e.target.value)}
                        className={INPUT_CLS}
                        style={INPUT_STYLE}
                      />
                    </Field>
                    <Field label={t("editprofile.nome_real")}>
                      <input
                        value={fields.realName}
                        onChange={(e) => setField("realName", e.target.value)}
                        placeholder={t("editprofile.opcional")}
                        className={INPUT_CLS}
                        style={INPUT_STYLE}
                      />
                    </Field>
                  </div>
                </div>

                <div className="glass-1 rounded-2xl p-6">
                  <div className="mb-6">
                    <h3 className="game-name mb-1 text-lg font-bold text-white">{t("editprofile.localizacao")}</h3>
                    <p className="text-xs text-[color:var(--text-2)]">{t("editprofile.localizacao_desc")}</p>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <Field label={t("editprofile.pais")}>
                      <select
                        value={fields.country}
                        onChange={(e) => setField("country", e.target.value)}
                        className={INPUT_CLS}
                        style={INPUT_STYLE}
                      >
                        <option value="">{t("editprofile.nao_exibir")}</option>
                        {COUNTRIES.map((c) => (
                          <option key={c} value={c} style={{ background: "var(--surface-1)" }}>
                            {t(c)}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label={t("editprofile.cidade")}>
                      <input
                        value={fields.city}
                        onChange={(e) => setField("city", e.target.value)}
                        placeholder={t("editprofile.opcional")}
                        className={INPUT_CLS}
                        style={INPUT_STYLE}
                      />
                    </Field>
                  </div>
                </div>

                <div className="glass-1 rounded-2xl p-6">
                  <div className="mb-6">
                    <h3 className="game-name mb-1 text-lg font-bold text-white">{t("editprofile.sobre")}</h3>
                    <p className="text-xs text-[color:var(--text-2)]">{t("editprofile.sobre_desc")}</p>
                  </div>
                  <Field label={t("editprofile.resumo")}>
                    <textarea
                      value={fields.summary}
                      onChange={(e) => setField("summary", e.target.value)}
                      placeholder={t("editprofile.resumo_placeholder")}
                      rows={6}
                      className={INPUT_CLS + " resize-none"}
                      style={INPUT_STYLE}
                    />
                  </Field>
                </div>
              </div>

              {/* Preview do perfil */}
              <div className="sticky top-6 h-fit">
                <div className="glass-1 overflow-hidden rounded-2xl">
                  <div className="relative h-32 overflow-hidden bg-gradient-to-br from-[color:var(--placeholder-warm)] via-[color:var(--placeholder-mid)] to-black">
                    {profile.background && (
                      <img
                        src={profile.background}
                        alt=""
                        className="h-full w-full object-cover opacity-80"
                      />
                    )}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/60 to-transparent" />
                  </div>
                  <div className="px-6 pb-6">
                    <div
                      className="relative z-10 -mt-12 mb-4 flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden rounded-2xl text-3xl font-bold text-white ring-4 ring-black/70 shadow-xl"
                      style={{
                        background: "linear-gradient(135deg, color-mix(in oklab, var(--accent) 55%, var(--brand-steam-dark)), var(--brand-steam-dark))",
                      }}
                    >
                      {profile.avatar ? (
                        <img src={profile.avatar} alt="" className="h-full w-full object-cover" />
                      ) : (
                        (fields.name?.[0] || "J").toUpperCase()
                      )}
                    </div>
                    <div className="space-y-1">
                      <div className="game-name truncate text-xl font-bold text-white">
                        {fields.name || t("profile.jogador")}
                      </div>
                      {fields.realName && (
                        <div className="text-sm text-[color:var(--text-2)]">{fields.realName}</div>
                      )}
                      <div className="flex items-center gap-1.5 text-xs text-[color:var(--text-2)]">
                        {(fields.city || fields.country) ? (
                          <>
                            <svg viewBox="0 0 24 24" fill="currentColor" className="h-3 w-3">
                              <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/>
                            </svg>
                            {[fields.city, fields.country && t(fields.country)].filter(Boolean).join(", ")}
                          </>
                        ) : (
                          t("profile.dono")
                        )}
                      </div>
                    </div>
                    {fields.summary && (
                      <div className="mt-5 space-y-2">
                        <div className="text-xs font-semibold uppercase tracking-wider text-[color:var(--text-2)]">
                          {t("editprofile.sobre")}
                        </div>
                        <p className="line-clamp-6 text-sm leading-relaxed text-white/70">
                          {fields.summary}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

        {section === "avatar" && (
          <div className="mx-auto max-w-3xl">
            <div className="glass-1 rounded-2xl p-8">
              <div className="mb-8">
                <h3 className="game-name mb-2 text-2xl font-bold text-white">{t("editprofile.nav.avatar")}</h3>
                <p className="text-sm text-[color:var(--text-2)]">{t("editprofile.avatar_desc")}</p>
              </div>

              <div className="flex flex-col items-center gap-8 sm:flex-row sm:items-start">
                {/* Avatar atual */}
                <div className="relative">
                  <div
                    className="flex h-40 w-40 items-center justify-center overflow-hidden rounded-2xl text-5xl font-bold text-white shadow-2xl"
                    style={{
                      background: "linear-gradient(135deg, color-mix(in oklab, var(--accent) 55%, var(--brand-steam-dark)), var(--brand-steam-dark))",
                      border: "2px solid rgba(255,255,255,0.15)",
                      boxShadow: "0 12px 40px color-mix(in oklab, var(--accent) 30%, transparent)",
                    }}
                  >
                    {profile.avatar && !avatarBroken ? (
                      <img
                        src={profile.avatar}
                        alt=""
                        className="h-full w-full object-cover"
                        onError={() => {
                          setAvatarBroken(true)
                          onChange((atual) => ({ ...atual, avatar: "" }))
                        }}
                      />
                    ) : (
                      (profile.name?.[0] || "J").toUpperCase()
                    )}
                  </div>
                  {profile.avatar && !avatarBroken && (
                    <div
                      className="absolute -bottom-2 -right-2 rounded-xl p-2 shadow-lg"
                      style={{
                        background: "linear-gradient(135deg, var(--accent), color-mix(in oklab, var(--accent) 45%, var(--brand-violet)))",
                      }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" className="h-5 w-5">
                        <path d="M9 12l2 2 4-4m6 2a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />
                      </svg>
                    </div>
                  )}
                </div>

                {/* Ações */}
                <div className="flex flex-1 flex-col gap-4">
                  <div className="glass-1 rounded-xl p-5">
                    <div className="mb-4 flex items-start gap-3">
                      <div
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg"
                        style={{ background: "color-mix(in oklab, var(--accent) 15%, transparent)", color: "var(--accent)" }}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5">
                          <circle cx="12" cy="12" r="10" />
                          <path d="M12 16v-4m0-4h.01" />
                        </svg>
                      </div>
                      <div className="space-y-1">
                        <div className="text-sm font-semibold text-white">{t("editprofile.avatar_requisitos")}</div>
                        <ul className="space-y-1 text-xs text-[color:var(--text-2)]">
                          <li>• {t("editprofile.avatar_tamanho")}</li>
                          <li>• {t("editprofile.avatar_formatos")}</li>
                          <li>• {t("editprofile.avatar_recomendacao")}</li>
                        </ul>
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={() => pick("avatar")}
                    className="group relative overflow-hidden rounded-xl px-6 py-3 font-semibold text-white shadow-lg transition-all hover:scale-[1.02] hover:shadow-xl"
                    style={{ background: "linear-gradient(135deg, var(--accent), color-mix(in oklab, var(--accent) 80%, var(--brand-steam-dark)))" }}
                  >
                    <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/10 to-transparent opacity-0 transition-opacity group-hover:opacity-100" />
                    <div className="relative flex items-center justify-center gap-2">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="17 8 12 3 7 8" />
                        <line x1="12" y1="3" x2="12" y2="15" />
                      </svg>
                      {t("editprofile.escolher_imagem")}
                    </div>
                  </button>

                  {profile.avatar && (
                    <button
                      onClick={() => patch({ avatar: "" })}
                      className="rounded-xl border border-white/[0.12] px-6 py-2.5 text-sm font-medium text-[color:var(--text-strong)] transition-all hover:border-red-500/30 hover:bg-red-500/5 hover:text-red-400"
                    >
                      {t("editprofile.remover")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {section === "banner" && (
          <div className="mx-auto max-w-4xl">
            <div className="glass-1 rounded-2xl p-8">
              <div className="mb-8">
                <h3 className="game-name mb-2 text-2xl font-bold text-white">{t("editprofile.nav.banner")}</h3>
                <p className="text-sm text-[color:var(--text-2)]">{t("editprofile.banner_desc")}</p>
              </div>

              {/* Preview do banner (faixa do topo do perfil) */}
              <div
                className="relative mb-6 flex items-center justify-center overflow-hidden rounded-2xl"
                style={{
                  aspectRatio: "21/9",
                  background: profile.banner
                    ? undefined
                    : "linear-gradient(135deg, var(--surface-2), #05050a)",
                  border: "1px solid rgba(255,255,255,0.1)",
                }}
              >
                {profile.banner ? (
                  <>
                    <img src={profile.banner} alt="" className="h-full w-full object-cover" />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent" />
                    {/* Miniatura do avatar sobreposto */}
                    <div className="absolute bottom-6 left-6 flex items-center gap-4">
                      <div className="flex h-20 w-20 items-center justify-center overflow-hidden rounded-xl bg-gradient-to-br from-[color:var(--brand-steam)] to-[color:var(--brand-steam-dark)] text-2xl font-bold text-white ring-4 ring-black/50">
                        {profile.avatar ? (
                          <img src={profile.avatar} alt="" className="h-full w-full object-cover" />
                        ) : (
                          (fields.name?.[0] || "J").toUpperCase()
                        )}
                      </div>
                      <div>
                        <div className="text-lg font-bold text-white drop-shadow-lg">{fields.name || t("profile.jogador")}</div>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex flex-col items-center gap-3 py-12">
                    <div className="flex h-16 w-16 items-center justify-center rounded-full bg-white/[0.04]">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-8 w-8 text-[color:var(--text-3)]">
                        <rect x="3" y="3" width="18" height="8" rx="2" />
                        <path d="M3 15h18M3 19h10" />
                      </svg>
                    </div>
                    <span className="text-sm text-[color:var(--text-3)]">{t("editprofile.sem_banner")}</span>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap gap-3">
                <button
                  onClick={() => pick("banner")}
                  className="group relative overflow-hidden rounded-xl px-6 py-3 font-semibold text-white shadow-lg transition-all hover:scale-[1.02] hover:shadow-xl"
                  style={{ background: "linear-gradient(135deg, var(--accent), color-mix(in oklab, var(--accent) 80%, var(--brand-steam-dark)))" }}
                >
                  <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/10 to-transparent opacity-0 transition-opacity group-hover:opacity-100" />
                  <div className="relative flex items-center gap-2">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="17 8 12 3 7 8" />
                      <line x1="12" y1="3" x2="12" y2="15" />
                    </svg>
                    {t("editprofile.escolher_imagem")}
                  </div>
                </button>
                {profile.banner && (
                  <button
                    onClick={() => patchRemover("banner")}
                    className="rounded-xl border border-white/[0.12] px-6 py-2.5 text-sm font-medium text-[color:var(--text-strong)] transition-all hover:border-red-500/30 hover:bg-red-500/5 hover:text-red-400"
                  >
                    {t("editprofile.remover")}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {section === "background" && (
          <div className="mx-auto max-w-4xl">
            <div className="glass-1 rounded-2xl p-8">
              <div className="mb-8">
                <h3 className="game-name mb-2 text-2xl font-bold text-white">{t("editprofile.nav.background")}</h3>
                <p className="text-sm text-[color:var(--text-2)]">{t("editprofile.background_desc")}</p>
              </div>

              {/* Preview do fundo do projeto (atmosfera da tela inteira) */}
              <div
                className="relative mb-6 flex items-center justify-center overflow-hidden rounded-2xl"
                style={{
                  aspectRatio: "16/6",
                  background: profile.background
                    ? undefined
                    : "linear-gradient(135deg, var(--surface-2), #05050a)",
                  border: "1px solid rgba(255,255,255,0.1)",
                }}
              >
                {profile.background ? (
                  <img
                    src={profile.background}
                    alt=""
                    className={`h-full w-full object-cover ${profile.background_blur === false ? "" : "blur-sm"}`}
                  />
                ) : (
                  <div className="flex flex-col items-center gap-3 py-12">
                    <div className="flex h-16 w-16 items-center justify-center rounded-full bg-white/[0.04]">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-8 w-8 text-[color:var(--text-3)]">
                        <rect x="3" y="3" width="18" height="18" rx="3" />
                        <circle cx="9" cy="9" r="2" />
                        <path d="m21 15-4.5-4.5L7 20" />
                      </svg>
                    </div>
                    <span className="text-sm text-[color:var(--text-3)]">{t("editprofile.sem_fundo")}</span>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap gap-3">
                <button
                  onClick={() => pick("background")}
                  className="group relative overflow-hidden rounded-xl px-6 py-3 font-semibold text-white shadow-lg transition-all hover:scale-[1.02] hover:shadow-xl"
                  style={{ background: "linear-gradient(135deg, var(--accent), color-mix(in oklab, var(--accent) 80%, var(--brand-steam-dark)))" }}
                >
                  <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/10 to-transparent opacity-0 transition-opacity group-hover:opacity-100" />
                  <div className="relative flex items-center gap-2">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="17 8 12 3 7 8" />
                      <line x1="12" y1="3" x2="12" y2="15" />
                    </svg>
                    {t("editprofile.escolher_imagem")}
                  </div>
                </button>
                {profile.background && (
                  <button
                    onClick={() => patchRemover("background")}
                    className="rounded-xl border border-white/[0.12] px-6 py-2.5 text-sm font-medium text-[color:var(--text-strong)] transition-all hover:border-red-500/30 hover:bg-red-500/5 hover:text-red-400"
                  >
                    {t("editprofile.remover")}
                  </button>
                )}
              </div>

              {/* Blur do fundo (atmosfera): desligar deixa o fundo nítido */}
              {profile.background && (
                <div className="mt-6 flex items-center justify-between rounded-xl border border-white/[0.1] bg-white/[0.03] px-5 py-4">
                  <div>
                    <div className="text-sm font-semibold text-white">{t("editprofile.background_blur")}</div>
                    <p className="mt-0.5 text-xs text-[color:var(--text-2)]">{t("editprofile.background_blur_desc")}</p>
                  </div>
                  <button
                    onClick={() => patch({ background_blur: profile.background_blur === false })}
                    role="switch"
                    aria-checked={profile.background_blur !== false}
                    className="relative h-7 w-12 shrink-0 rounded-full transition-colors"
                    style={{
                      background:
                        profile.background_blur !== false
                          ? "color-mix(in oklab, var(--accent) 60%, transparent)"
                          : "rgba(255,255,255,0.15)",
                    }}
                  >
                    <span
                      className="absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-transform"
                      style={{ left: profile.background_blur !== false ? "calc(100% - 24px)" : "4px" }}
                    />
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
        </div>
      </main>

      {/* Recorte interativo de avatar (imagem estática grande) */}
      {cropSrc && (
        <AvatarCrop
          src={cropSrc}
          t={t}
          onCancel={() => setCropSrc(null)}
          onConfirm={async (bytes, mime, ext) => {
            setCropSrc(null)
            await subirAvatar(bytes, mime, ext)
          }}
        />
      )}
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-xs font-semibold text-[color:var(--text-2)] mb-2 uppercase tracking-wider">
        {label}
      </label>
      {children}
    </div>
  )
}
