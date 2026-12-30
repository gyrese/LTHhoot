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

it.each([
  ["yt:abcdefghijk:12:0", 32],
  ["yt:abcdefghijk:12:316", 32],
  ["yt:abcdefghijk:12:19", 19],
] as const)(
  "lecture unique et arrêt à la première limite pour %s",
  (audio, end) => {
    const view = render(
      <AudioEmbed audio={audio} duration={20} remaining={20} />,
    )
    const frame = screen.getByTitle("Fond sonore YouTube") as HTMLIFrameElement
    const params = new URL(frame.src).searchParams
    expect(params.get("loop")).toBe("0")
    expect(params.has("playlist")).toBe(false)
    expect(params.get("end")).toBe(String(end))
    view.rerender(<AudioEmbed audio={audio} duration={20} remaining={1} />)
    expect(screen.getByTitle("Fond sonore YouTube")).toBe(frame)
    view.rerender(<AudioEmbed audio={audio} duration={20} remaining={0} />)
    expect(screen.queryByTitle("Fond sonore YouTube")).toBeNull()
  },
)
