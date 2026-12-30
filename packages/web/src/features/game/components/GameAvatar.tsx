import {
  getPetdexAvatar,
  loadSpritesheet,
} from "@rahoot/web/features/game/utils/avatars"
import clsx from "clsx"
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react"

type Props = {
  seed: string
  className?: string
  animated?: boolean
  idleBounce?: boolean
  animationStates?: readonly PetdexStateId[]
  style?: CSSProperties
}

const PETDEX_GRID = { cols: 8, rows: 9 }
const [previews] = Object.values(
  import.meta.glob<Record<string, string>>(
    "../utils/avatar-previews.gen.json",
    {
      eager: true,
      import: "default",
    },
  ),
)
const PETDEX_STATES = {
  idle: { row: 0, frames: 6 },
  "running-right": { row: 1, frames: 8 },
  "running-left": { row: 2, frames: 8 },
  waving: { row: 3, frames: 4 },
  jumping: { row: 4, frames: 5 },
  failed: { row: 5, frames: 8 },
  waiting: { row: 6, frames: 6 },
  running: { row: 7, frames: 6 },
  review: { row: 8, frames: 6 },
} as const

type PetdexStateId = keyof typeof PETDEX_STATES

const PETDEX_IDLE_STATE: PetdexStateId = "idle"
const PETDEX_FPS = 6

const GameAvatar = ({
  seed,
  className,
  animated,
  idleBounce = true,
  animationStates,
  style,
}: Props) => {
  const [loaded, setLoaded] = useState("")
  const pet = getPetdexAvatar(seed)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const dpr = useMemo(
    () => (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1),
    [],
  )
  const frameSequence = useMemo(() => {
    const states = animationStates?.length
      ? animationStates
      : [PETDEX_IDLE_STATE]

    return states.map((stateId) => PETDEX_STATES[stateId]).filter(Boolean)
  }, [animationStates])
  const sourceUrl = pet.spritesheetUrl
  const preview = previews?.[sourceUrl]

  useEffect(() => {
    const canvas = canvasRef.current

    if (!canvas) {
      return undefined
    }

    let retryTimer = 0
    let raf = 0
    let stopped = false

    const draw = (img: HTMLImageElement) => {
      if (stopped) {
        return
      }

      const frameW = Math.floor(img.width / PETDEX_GRID.cols)
      const frameH = Math.floor(img.height / PETDEX_GRID.rows)

      // Render at native frame resolution, then scale via CSS.
      canvas.width = Math.max(1, Math.floor(frameW * dpr))
      canvas.height = Math.max(1, Math.floor(frameH * dpr))

      const ctx = canvas.getContext("2d")

      if (!ctx) {
        return
      }

      ctx.imageSmoothingEnabled = false
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      const drawFrame = (row: number, frameX: number) => {
        ctx.clearRect(0, 0, frameW, frameH)
        ctx.drawImage(
          img,
          frameX * frameW,
          row * frameH,
          frameW,
          frameH,
          0,
          0,
          frameW,
          frameH,
        )
      }

      drawFrame(PETDEX_STATES.idle.row, 0)
      setLoaded(sourceUrl)
      if (!animated) {
        return
      }

      const frameMs = 1000 / PETDEX_FPS
      const start = performance.now()
      const totalFrames = frameSequence.reduce(
        (sum, state) => sum + state.frames,
        0,
      )

      let lastFrame = -1
      const tick = (now: number) => {
        if (stopped) {
          return
        }

        const loopFrame =
          Math.floor(Math.max(0, now - start) / frameMs) % totalFrames
        if (loopFrame === lastFrame) {
          raf = requestAnimationFrame(tick)

          return
        }
        lastFrame = loopFrame

        let currentFrame = loopFrame
        let activeRow: number = PETDEX_STATES.idle.row
        let activeFrame = 0

        for (const state of frameSequence) {
          if (currentFrame < state.frames) {
            activeRow = state.row
            activeFrame = currentFrame

            break
          }

          currentFrame -= state.frames
        }

        drawFrame(activeRow, activeFrame)
        raf = requestAnimationFrame(tick)
      }

      raf = requestAnimationFrame(tick)
    }

    const load = () => {
      if (stopped) {
        return
      }
      clearTimeout(retryTimer)
      window.removeEventListener("online", load)
      loadSpritesheet(sourceUrl)
        .then(draw)
        .catch(() => {
          if (stopped) {
            return
          }
          setLoaded("")
          window.addEventListener("online", load)
          retryTimer = window.setTimeout(load, 30000)
        })
    }
    load()

    return () => {
      window.removeEventListener("online", load)
      clearTimeout(retryTimer)
      stopped = true

      if (raf) {
        cancelAnimationFrame(raf)
      }
    }
  }, [animated, dpr, frameSequence, sourceUrl])

  return (
    <span
      role="img"
      aria-label={pet.label}
      className={clsx(
        "inline-grid shrink-0 grid-cols-1 grid-rows-1 place-items-center overflow-hidden",
        animated && idleBounce && "anim-avatar-idle",
        className,
      )}
      style={style}
    >
      {loaded !== sourceUrl && (
        <span
          aria-hidden="true"
          data-avatar-preview=""
          className="col-start-1 row-start-1 grid size-full place-items-center bg-contain bg-center bg-no-repeat"
          style={preview ? { backgroundImage: `url("${preview}")` } : undefined}
        >
          {!preview && "🐾"}
        </span>
      )}
      <canvas
        ref={canvasRef}
        className={clsx(
          "col-start-1 row-start-1 h-full min-h-0 w-full min-w-0",
          loaded !== sourceUrl && "invisible",
        )}
        style={{ imageRendering: "pixelated" }}
      />
    </span>
  )
}

export default GameAvatar
