import { useEffect, useState } from "react"
import { useI18n } from "../../i18n/I18nContext"

/**
 * Horas do jogo, combinando as duas fontes:
 *
 *   - a conta Steam (lida do `localconfig.vdf`) — é o TOTAL, e já inclui o tempo das
 *     sessões que o Arcadia lançou, porque o jogo abre pela própria Steam;
 *   - o que o Arcadia mediu por conta própria (`playtime_added_seconds`) — vale para
 *     jogo que a Steam não contabiliza (crackeado/emulador).
 *
 * A escolha é o MAIOR dos dois, nunca a soma: somar contaria duas vezes o mesmo
 * tempo. O maior também impede que um resíduo da Steam (segundos/minutos de um
 * teste) apague horas medidas pelo Arcadia — era assim que o perfil mostrava "3min"
 * num jogo com dezenas de horas.
 *
 * Ao vivo: o main grava um checkpoint por minuto e avisa `playtime:changed`. A
 * tela pega esse total como base e soma o que correu desde o aviso, então o
 * número sobe durante a partida sem contar duas vezes.
 */
export function HorasNaSteam({
  appid,
  minutosArcadia = 0,
  rodandoDesde,
}: {
  appid: string
  minutosArcadia?: number
  /** Epoch ms do início da sessão atual (undefined = não está jogando). */
  rodandoDesde?: number
}) {
  const { t } = useI18n()
  // Duas fontes separadas de propósito: misturar as duas num estado só fazia o
  // tempo medido pelo Arcadia virar "Na Steam", com o rótulo errado.
  const [minutosSteam, setMinutosSteam] = useState(0)
  const [minutosArcadiaGravados, setMinutosArcadiaGravados] = useState(0)
  const [marco, setMarco] = useState(0)
  const [agora, setAgora] = useState(() => Date.now())

  // O main avisa a cada checkpoint e no encerramento. A base vira o maior total
  // já visto (o valor só cresce) e o marco reinicia, para o tempo entre dois
  // avisos ser o único somado ao vivo.
  useEffect(() => {
    const off = window.launcherAPI?.onPlaytimeChanged?.((data) => {
      if (String(data?.gameId || "") !== String(appid)) return
      const minutos = Number(data?.minutes) || 0
      setMinutosArcadiaGravados((atual) => Math.max(atual, minutos))
      setMarco(Date.now())
      setAgora(Date.now())
    })
    return off
  }, [appid])

  useEffect(() => {
    let vivo = true
    setMinutosSteam(0)
    window.launcherAPI
      ?.steamHorasDoJogo(appid)
      .then((r) => {
        if (vivo && r?.ok) setMinutosSteam(Number(r.minutos) || 0)
      })
      .catch(() => {})
    return () => {
      vivo = false
    }
  }, [appid])

  // O marcador de um checkpoint anterior nunca vale para a próxima sessão.
  useEffect(() => {
    if (!rodandoDesde) return
    const id = setInterval(() => setAgora(Date.now()), 15_000)
    setAgora(Date.now())
    return () => clearInterval(id)
  }, [rodandoDesde])

  // Minutos corridos desde o último ponto gravado (ou desde o início da sessão).
  const base = Math.max(Number(minutosArcadia) || 0, minutosArcadiaGravados)
  const desde = Math.max(marco, rodandoDesde || 0)
  const aoVivo = rodandoDesde && desde ? Math.floor((agora - desde) / 60_000) : 0
  const doArcadia = base + Math.max(0, aoVivo)

  const total = Math.max(minutosSteam, doArcadia)
  const daSteam = minutosSteam > 0 && minutosSteam >= doArcadia
  if (!appid || total <= 0) return null

  const h = String(Math.floor(total / 60))
  const m = String(total % 60)
  return (
    <span className="text-[12px] text-white/45" data-horas-jogo>
      {daSteam
        ? t("steam_captura.horas_na_steam", { h, m })
        : t("steam_captura.tempo_jogo", { h, m })}
    </span>
  )
}
