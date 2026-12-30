// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import GameAvatar from "./GameAvatar"
import { loadSpritesheet } from "../utils/avatars"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function interceptImages() {
  const requests: HTMLImageElement[] = []
  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(
    function recordRequest(this: HTMLImageElement, url: string) {
      this.setAttribute("src", url)
      requests.push(this)
    },
  )

  return requests
}

it("shares requests and falls back to the original after a timeout", async () => {
  vi.useFakeTimers()
  const requests = interceptImages()
  const url = "/pets/Kirby/spritesheet.png"
  const sheet = loadSpritesheet(url)
  expect(loadSpritesheet(url)).toBe(sheet)
  expect(requests[0]?.getAttribute("src")).toBe("/pets-lite/Kirby.webp")
  await vi.advanceTimersByTimeAsync(16500)
  expect(requests[1]?.getAttribute("src")).toBe(url)
  requests[1]?.dispatchEvent(new Event("load"))
  await expect(sheet).resolves.toBe(requests[1])
})

it("keeps a placeholder and restores the avatar when connectivity returns", async () => {
  vi.useFakeTimers()
  const requests = interceptImages()
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
    clearRect: vi.fn(),
    setTransform: vi.fn(),
  } as unknown as CanvasRenderingContext2D)
  const view = render(<GameAvatar seed="acidling" />)
  await act(async () => {
    const failRequest = (delay: number) => {
      requests.at(-1)?.dispatchEvent(new Event("error"))

      return vi.advanceTimersByTimeAsync(delay)
    }
    await failRequest(1500)
    await failRequest(3000)
    await failRequest(4500)
    await failRequest(0)
  })
  expect(view.container.querySelector("[data-avatar-preview]")).toBeTruthy()
  await act(async () => {
    window.dispatchEvent(new Event("online"))
    expect(requests).toHaveLength(5)
    requests[4]?.dispatchEvent(new Event("load"))
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(drawImage).toHaveBeenCalledOnce()
  expect(view.container.querySelector("[data-avatar-preview]")).toBeNull()
})
