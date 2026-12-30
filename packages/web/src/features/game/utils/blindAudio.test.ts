import { expect, it } from "vitest"
import { parseAudio } from "./audio"

it.each([
  "https://youtu.be/abcdefghijk?t=1m5s",
  "https://www.youtube.com/watch?list=x&v=abcdefghijk&start=65",
  "yt:abcdefghijk:65:0",
])("conserve le début de %s", (url) => {
  expect(parseAudio(url)).toEqual({
    type: "youtube",
    videoId: "abcdefghijk",
    start: 65,
    end: 0,
  })
})
it("conserve les fichiers audio", () => {
  expect(parseAudio("/audio/test.mp3")).toEqual({
    type: "file",
    url: "/audio/test.mp3",
  })
})
