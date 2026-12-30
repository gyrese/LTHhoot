import { forwardRef, useEffect, useRef, useState } from "react"
import { parseAudio } from "@rahoot/web/features/game/utils/audio"
import { useGameConfig } from "@rahoot/web/features/game/components/GameWrapper"
import { useSoundStore } from "@rahoot/web/features/game/stores/sound"

type Props = {
  audio: string
  // Quiz solo : aucun écran hôte, le fond sonore est joué sur l'appareil du
  // joueur lui-même.
  solo?: boolean
}

const AudioEmbed = forwardRef<HTMLAudioElement, Props>(
  ({ audio, solo }, ref) => {
    const { isHost } = useGameConfig()
    const muted = useSoundStore((state) => state.muted)
    const src = parseAudio(audio)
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
    }, [audio, muted])

    if (!isHost && !solo) {
      return null
    }

    if (src.type === "file") {
      return (
        <audio ref={ref} src={src.url} autoPlay loop hidden muted={muted} />
      )
    }

    // YouTube audio : iframe minuscule hors-écran
    const params = new URLSearchParams({
      autoplay: "1",
      loop: "1",
      controls: "0",
      // Son coupé par l'hôte : pris en compte au chargement du lecteur.
      mute: initialMuted ? "1" : "0",
      playlist: src.videoId,
      rel: "0",
      playsinline: "1",
      // Commandes du lecteur uniquement, sans prolongation de la manche.
      enablejsapi: "1",
      origin: typeof window !== "undefined" ? window.location.origin : "",
    })

    if (src.start > 0) {
      params.set("start", String(src.start))
    }

    if (src.end > 0) {
      params.set("end", String(src.end))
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
