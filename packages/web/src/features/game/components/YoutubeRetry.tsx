import { useEffect, useState } from "react"
import { useSoundStore } from "../stores/sound"

const origin = "https://www.youtube.com"

export default function YoutubeRetry() {
  const muted = useSoundStore((state) => state.muted)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)
  const frames = () =>
    Array.from(
      document.querySelectorAll<HTMLIFrameElement>(
        'iframe[src^="https://www.youtube.com/embed/"]',
      ),
    )
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (
        event.origin !== origin ||
        !frames().some((frame) => frame.contentWindow === event.source)
      ) {
        return
      }
      try {
        const data =
          typeof event.data === "string" ? JSON.parse(event.data) : event.data
        const state = data?.info?.playerState
        if (data?.info?.muted === true) {
          setPlaying(false)
        } else if (state === 1) {
          setPlaying(true)
          setFailed(false)
        }
        if (state === 2 || state === 0 || state === -1) {
          setPlaying(false)
        }
        if (data?.event === "onError" || data?.info?.errorCode) {
          setFailed(true)
          setPlaying(false)
        }
      } catch {
        // Le lecteur peut envoyer des messages non JSON.
      }
    }
    const listen = () => {
      for (const frame of frames()) {
        frame.contentWindow?.postMessage(
          JSON.stringify({ event: "listening", id: 1, channel: "widget" }),
          origin,
        )
      }
    }
    window.addEventListener("message", receive)
    listen()
    const timer = setInterval(listen, 1000)
    return () => {
      clearInterval(timer)
      window.removeEventListener("message", receive)
    }
  }, [])
  if (playing && !muted) {
    return null
  }
  const label = muted ? "Son coupé · Activer la musique" : "▶ Lancer l’extrait"

  return (
    <button
      type="button"
      className="pointer-events-auto absolute bottom-4 left-4 z-[100] rounded-full bg-slate-950 px-5 py-3 font-bold text-white"
      onClick={() => {
        if (muted) {
          useSoundStore.getState().toggleMuted()
        }
        for (const frame of frames()) {
          for (const func of ["unMute", "playVideo"]) {
            frame.contentWindow?.postMessage(
              JSON.stringify({ event: "command", func, args: [] }),
              origin,
            )
          }
        }
      }}
    >
      {failed ? "Extrait indisponible · Réessayer" : label}
    </button>
  )
}
