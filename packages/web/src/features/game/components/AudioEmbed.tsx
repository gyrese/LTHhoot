import { forwardRef, useEffect, useRef, useState } from "react"
import { parseAudio } from "@rahoot/web/features/game/utils/audio"
import { useGameConfig } from "@rahoot/web/features/game/components/GameWrapper"
import { useSoundStore } from "@rahoot/web/features/game/stores/sound"

type Props = {
  audio: string
  remaining?: number
  duration?: number
  singlePlay?: boolean
  // Quiz solo : aucun écran hôte, le fond sonore est joué sur l'appareil du
  // joueur lui-même.
  solo?: boolean
}

const AudioEmbed = forwardRef<HTMLAudioElement, Props>(
  ({ audio, solo, remaining, duration, singlePlay }, ref) => {
    const { isHost } = useGameConfig()
    const muted = useSoundStore((state) => state.muted)
    const src = parseAudio(audio)
    const active = remaining === undefined || remaining > 0
    const frame = useRef<HTMLIFrameElement>(null)
    // Changer le paramètre mute dans l'URL rechargeait le lecteur en plein extrait.
    const [initialMuted] = useState(muted)
    useEffect(() => {
      const player = frame.current

      if (!player) {
        return undefined
      }

      const sync = () => {
        for (const func of muted ? ["mute"] : ["unMute", "playVideo"]) {
          player.contentWindow?.postMessage(
            JSON.stringify({ event: "command", func, args: [] }),
            "https://www.youtube.com",
          )
        }
      }

      sync()
      player.addEventListener("load", sync)

      return () => player.removeEventListener("load", sync)
    }, [active, audio, muted])

    if (!active || (!isHost && !solo)) {
      return null
    }

    if (src.type === "file") {
      return (
        <audio
          ref={ref}
          src={src.url}
          autoPlay
          loop={!singlePlay}
          hidden
          muted={muted}
        />
      )
    }

    // YouTube audio : iframe minuscule hors-écran
    const params = new URLSearchParams({
      autoplay: "1",
      loop: "0",
      controls: "0",
      // Son coupé par l'hôte : pris en compte au chargement du lecteur.
      mute: initialMuted ? "1" : "0",
      rel: "0",
      playsinline: "1",
      // Commandes du lecteur uniquement, sans prolongation de la manche.
      enablejsapi: "1",
      origin: typeof window !== "undefined" ? window.location.origin : "",
    })

    if (src.start > 0) {
      params.set("start", String(src.start))
    }

    // YouTube attend une position absolue, même si le morceau commence à mi-parcours.
    const roundEnd = duration ? src.start + duration : Infinity
    const end = Math.min(src.end > src.start ? src.end : Infinity, roundEnd)

    if (Number.isFinite(end)) {
      params.set("end", String(end))
    }

    return (
      <iframe
        ref={frame}
        data-background-audio=""
        title="Fond sonore YouTube"
        src={`https://www.youtube.com/embed/${src.videoId}?${params.toString()}`}
        allow="autoplay; encrypted-media"
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          opacity: 0,
          pointerEvents: "none",
        }}
        aria-hidden="true"
      />
    )
  },
)

AudioEmbed.displayName = "AudioEmbed"

export default AudioEmbed
