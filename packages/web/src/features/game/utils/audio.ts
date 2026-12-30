export type AudioSource =
  | { type: "file"; url: string }
  | { type: "youtube"; videoId: string; start: number; end: number }

export function parseAudio(audio: string): AudioSource {
  if (audio.startsWith("yt:")) {
    const parts = audio.slice(3).split(":")

    return {
      type: "youtube",
      videoId: parts[0] ?? "",
      start: parseInt(parts[1] ?? "0", 10) || 0,
      end: parseInt(parts[2] ?? "0", 10) || 0,
    }
  }

  const videoId = extractYoutubeId(audio)
  if (videoId) {
    const params = new URL(audio, "https://www.youtube.com").searchParams
    const time = params.get("start") ?? params.get("t") ?? ""
    const match = /^(?:(\d+)h)?(?:(\d+)m)?(\d+)?s?$/u.exec(time)
    const start =
      Number(match?.[1] || 0) * 3600 +
      Number(match?.[2] || 0) * 60 +
      Number(match?.[3] || 0)
    return {
      type: "youtube",
      videoId,
      start,
      end: parseInt(params.get("end") ?? "", 10) || 0,
    }
  }

  return { type: "file", url: audio }
}

export function extractYoutubeId(url: string): string | null {
  if (/^[\w-]{11}$/u.test(url)) {
    return url
  }
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.replace(/^(www|m|music)\./u, "")
    const [, kind, id] = parsed.pathname.split("/")
    let value: string | null = null

    if (host === "youtu.be") {
      value = kind
    } else if (["youtube.com", "youtube-nocookie.com"].includes(host)) {
      if (kind === "watch") {
        value = parsed.searchParams.get("v")
      } else if (["embed", "shorts", "live"].includes(kind)) {
        value = id
      }
    }

    return value && /^[\w-]{11}$/u.test(value) ? value : null
  } catch {
    return null
  }
}

export function mmssToSeconds(value: string): number {
  const parts = value.split(":")

  if (parts.length === 2) {
    return (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0)
  }

  return parseInt(value, 10) || 0
}

export function secondsToMmss(secs: number): string {
  const m = Math.floor(secs / 60)
  const s = secs % 60

  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}
