// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import AudioEmbed from "./AudioEmbed"
import YoutubeRetry from "./YoutubeRetry"
import { useSoundStore } from "../stores/sound"
import { useYoutubeDuration } from "../hooks/useYoutubeDuration"

vi.mock("./GameWrapper", () => ({ useGameConfig: () => ({ isHost: true }) }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSoundStore.setState({ muted: false })
  localStorage.removeItem("host_sound_muted")
})

it("réactive le lecteur existant sans modifier le début de l'extrait", () => {
  useSoundStore.setState({ muted: true })
  render(
    <>
      <AudioEmbed audio="yt:abcdefghijk:12:32" />
      <YoutubeRetry />
    </>,
  )
  const frame = screen.getByTitle("Fond sonore YouTube") as HTMLIFrameElement
  const url = frame.src
  const send = vi.spyOn(frame.contentWindow!, "postMessage")
  fireEvent.click(screen.getByRole("button", { name: /Activer la musique/u }))
  expect(frame.src).toBe(url)
  expect(frame.src).toContain("start=12")
  expect(
    send.mock.calls.map(([message]) => JSON.parse(message as string).func),
  ).toEqual(expect.arrayContaining(["unMute", "playVideo"]))
})

it("ignore les 304 secondes du fond tout en acceptant une vidéo de la slide", () => {
  const report = vi.fn()
  const Slide = () => {
    useYoutubeDuration(true, report)
    return (
      <>
        <AudioEmbed audio="yt:abcdefghijk:0:0" />
        <iframe title="Slide" src="https://www.youtube.com/embed/abcdefghijk" />
      </>
    )
  }
  render(<Slide />)
  const duration = (title: string, seconds: number) => {
    const frame = screen.getByTitle(title) as HTMLIFrameElement
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "https://www.youtube.com",
        data: { info: { duration: seconds } },
      }),
    )
  }
  duration("Fond sonore YouTube", 304)
  expect(report).not.toHaveBeenCalled()
  duration("Slide", 45)
  expect(report).toHaveBeenCalledWith(45)
})
