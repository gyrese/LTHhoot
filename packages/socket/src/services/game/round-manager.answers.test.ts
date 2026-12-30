import type { Player, Question, Quizz } from "@rahoot/common/types/game"
import type { Server, Socket } from "@rahoot/common/types/game/socket"
import { FREEZE_DURATION_MS } from "@rahoot/common/types/powerup"
import { CooldownTimer } from "@rahoot/socket/services/game/cooldown-timer"
import { PlayerManager } from "@rahoot/socket/services/game/player-manager"
import { PowerUpManager } from "@rahoot/socket/services/game/powerup-manager"
import {
  AWAITED_DISCONNECTED_GRACE_MS,
  RoundManager,
} from "@rahoot/socket/services/game/round-manager"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Serveur factice : le RoundManager ne fait qu'émettre dessus.
const io = { to: () => ({ emit: () => undefined }) } as unknown as Server

const buildPlayer = (id: string): Player => ({
  id,
  clientId: `client-${id}`,
  connected: true,
  username: id,
  points: 0,
  streak: 0,
  goldCoins: 10000,
})

const playerSocket = (id: string) =>
  ({ id, to: () => ({ emit: () => undefined }) }) as unknown as Socket

const managerSocket = {
  id: "manager",
  rooms: new Set(["manager-g1"]),
} as unknown as Socket

// Question vrai/faux de 20 s ; la fenêtre de réponse s'ouvre à
// 3 + 3 (préambule) + 4 (« Prêt ? ») + 5 (lecture) = 15 s après start().
const WINDOW_OPENS_MS = 15_000

const setup = (
  powerUpManager?: PowerUpManager,
  blindTest = false,
  music = false,
  { filmOnly = false, audio }: { filmOnly?: boolean; audio?: string } = {},
) => {
  const cooldown = new CooldownTimer(io, "g1")
  const players = new PlayerManager(io, "g1")
  players.replace([buildPlayer("a"), buildPlayer("b")])

  const round = new RoundManager({
    quizz: {
      blindTest,
      subject: "Réponses",
      questions: music
        ? [
            {
              type: "open",
              question: "Musique ?",
              correctAnswers: ["Beyoncé"],
              filmOnly,
              audio,
              songTitle: "Halo",
              time: 20,
              cooldown: 5,
              pointsMultiplier: 2,
            },
          ]
        : [
            {
              type: "true_false",
              question: "Vrai ?",
              solution: 1,
              time: 20,
              cooldown: 5,
            } as Question,
          ],
    } as Quizz,
    players,
    cooldown,
    io,
    gameId: "g1",
    getManagerId: () => "manager",
    broadcast: () => undefined,
    send: () => undefined,
    onNewQuestion: () => undefined,
    onGameFinished: () => undefined,
    powerUpManager,
  })

  return { round, players, cooldown }
}

describe("RoundManager — réponses", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(["yt:abcdefghijk:0:0", "yt:abcdefghijk:0:304"])(
    "un fond sonore de 304 s ne prolonge pas un quiz sans marqueur blind test (%s)",
    async (audio) => {
      const { round } = setup(undefined, false, true, { audio })
      void round.start(managerSocket)
      await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)
      expect(round.extendForMedia(304)).toBe(false)
      expect(
        round.selectAnswer(playerSocket("a"), { textAnswer: "Alice" }),
      ).toBe("ok")
      await vi.advanceTimersByTimeAsync(20000)
      expect(
        round.selectAnswer(playerSocket("b"), { textAnswer: "Alice" }),
      ).toBe("closed")
    },
  )

  it.each([true, false])(
    "chrono fixe avec extrait et durée YouTube, film = %s",
    async (film) => {
      const { round } = setup(undefined, true, true, {
        filmOnly: film,
        audio: "yt:abcdefghijk:10:85",
      })
      void round.start(managerSocket)
      await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)
      expect(round.extendForMedia(240)).toBe(false)
      await vi.advanceTimersByTimeAsync(19000)
      expect(
        round.selectAnswer(playerSocket("a"), { titleAnswer: "Halo" }),
      ).toBe("ok")
      await vi.advanceTimersByTimeAsync(1000)
      expect(
        round.selectAnswer(playerSocket("b"), { titleAnswer: "Halo" }),
      ).toBe("closed")
    },
  )

  it.each([
    ["Beyonce", "HALO", 2],
    ["Beyoncé", "", 1],
    ["", "Halo", 1],
    ["Halo", "Beyoncé", 0],
  ] as const)(
    "blind test %s / %s : %i point(s) quelle que soit la vitesse",
    async (textAnswer, titleAnswer, expected) => {
      const { round, players } = setup(undefined, true, true)
      void round.start(managerSocket)
      await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)
      expect(
        round.selectAnswer(playerSocket("a"), { textAnswer, titleAnswer }),
      ).toBe("ok")
      await vi.advanceTimersByTimeAsync(18000)
      expect(
        round.selectAnswer(playerSocket("b"), { textAnswer, titleAnswer }),
      ).toBe("ok")
      await vi.advanceTimersByTimeAsync(2000)
      expect(players.getAll().map((p) => p.points)).toEqual([
        expected,
        expected,
      ])
    },
  )

  it.each([true, false])(
    "blind test après toutes les réponses, arrêt manuel = %s",
    async (manual) => {
      const { round, cooldown } = setup(undefined, true)
      void round.start(managerSocket)
      await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)
      const abort = vi.spyOn(cooldown, "abort")
      round.selectAnswer(playerSocket("a"), { answerId: 1 })
      round.selectAnswer(playerSocket("b"), { answerId: 0 })
      await vi.advanceTimersByTimeAsync(10000)
      expect(round.getAnswersCount()).toBe(2)
      expect(abort).not.toHaveBeenCalled()

      if (manual) {
        round.abortQuestion(managerSocket)
        expect(abort).toHaveBeenCalled()
      }

      await vi.advanceTimersByTimeAsync(manual ? 100 : 11000)
      expect(round.selectAnswer(playerSocket("a"), { answerId: 1 })).toBe(
        "closed",
      )
    },
  )

  it("refuse la réponse d'un joueur gelé pendant la fenêtre de gel", async () => {
    const powerUps = new PowerUpManager()
    const { round, players } = setup(powerUps)
    const [a] = players.getAll()
    const freezeId = powerUps.buyPowerUp(a!, "FREEZE").powerUp!.id

    // « a » gèle tous ses adversaires (donc « b ») pour la prochaine question.
    powerUps.usePowerUp(players.getAll(), "a", freezeId)

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    expect(round.selectAnswer(playerSocket("b"), { answerId: 1 })).toBe(
      "frozen",
    )
    // L'activateur, lui, répond normalement.
    expect(round.selectAnswer(playerSocket("a"), { answerId: 1 })).toBe("ok")

    await vi.advanceTimersByTimeAsync(FREEZE_DURATION_MS)

    expect(round.selectAnswer(playerSocket("b"), { answerId: 1 })).toBe("ok")
  })

  it("un joueur arrivé pendant la question ne répond pas et ne bloque pas la fin anticipée", async () => {
    const { round, players, cooldown } = setup()

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    // Arrivée tardive : la question ne lui a jamais été envoyée.
    players.replace([...players.getAll(), buildPlayer("late")])

    expect(round.selectAnswer(playerSocket("late"), { answerId: 1 })).toBe(
      "closed",
    )

    const abort = vi.spyOn(cooldown, "abort")

    round.selectAnswer(playerSocket("a"), { answerId: 1 })
    expect(abort).not.toHaveBeenCalled()
    round.selectAnswer(playerSocket("b"), { answerId: 0 })
    // Les 2 joueurs présents à l'ouverture ont répondu : fin anticipée.
    expect(abort).toHaveBeenCalled()
  })

  it("attend un joueur qui se met en veille pendant la question", async () => {
    const { round, players, cooldown } = setup()

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    // La table B réfléchit, son téléphone se verrouille.
    players.setDisconnected("b")

    const abort = vi.spyOn(cooldown, "abort")

    round.selectAnswer(playerSocket("a"), { answerId: 1 })
    // Le chrono ne doit pas être coupé : B était là à l'ouverture.
    expect(abort).not.toHaveBeenCalled()

    // B rallume son téléphone (nouveau socket) et répond.
    players.updateSocketId("b", "b2")
    players.getAll()[1]!.connected = true
    round.selectAnswer(playerSocket("b2"), { answerId: 0 })
    expect(abort).toHaveBeenCalled()
  })

  it("n'attend pas indéfiniment un joueur parti en cours de question", async () => {
    const { round, players, cooldown } = setup()

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    players.setDisconnected("b")
    round.checkEarlyEnd()

    const abort = vi.spyOn(cooldown, "abort")

    round.selectAnswer(playerSocket("a"), { answerId: 1 })
    expect(abort).not.toHaveBeenCalled()

    // B ne revient jamais : le chrono est coupé après le délai de grâce.
    await vi.advanceTimersByTimeAsync(AWAITED_DISCONNECTED_GRACE_MS)
    expect(abort).toHaveBeenCalled()
  })

  it("annule le délai de grâce si le joueur revient sans avoir répondu", async () => {
    const { round, players, cooldown } = setup()

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    players.setDisconnected("b")
    round.selectAnswer(playerSocket("a"), { answerId: 1 })

    const abort = vi.spyOn(cooldown, "abort")

    // B rallume son téléphone avant la fin du délai, sans répondre encore.
    await vi.advanceTimersByTimeAsync(AWAITED_DISCONNECTED_GRACE_MS / 2)
    players.updateSocketId("b", "b2")
    players.getAll()[1]!.connected = true
    round.checkEarlyEnd()

    await vi.advanceTimersByTimeAsync(AWAITED_DISCONNECTED_GRACE_MS)
    expect(abort).not.toHaveBeenCalled()

    round.selectAnswer(playerSocket("b2"), { answerId: 0 })
    expect(abort).toHaveBeenCalled()
  })

  it("coupe le chrono quand le dernier joueur sans réponse est retiré", async () => {
    const { round, players, cooldown } = setup()

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    round.selectAnswer(playerSocket("a"), { answerId: 1 })

    const abort = vi.spyOn(cooldown, "abort")

    players.remove("b")
    round.checkEarlyEnd()
    expect(abort).toHaveBeenCalled()
  })

  it("n'attend pas un joueur déjà absent à l'ouverture de la question", async () => {
    const { round, players, cooldown } = setup()
    players.setDisconnected("b")

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    const abort = vi.spyOn(cooldown, "abort")

    round.selectAnswer(playerSocket("a"), { answerId: 1 })
    expect(abort).toHaveBeenCalled()
  })

  it("indique à la télécommande QUI a répondu, même après une reconnexion", async () => {
    const { round, players } = setup()
    const emitted: { room: string; event: string; payload: unknown }[] = []
    const to = vi.spyOn(io, "to").mockImplementation(
      (room) =>
        ({
          emit: (event: string, payload: unknown) => {
            emitted.push({ room: String(room), event, payload })
          },
        }) as never,
    )
    const answeredFor = () =>
      emitted
        .filter(
          (e) =>
            e.room === "manager-g1" && e.event === "manager:answeredPlayers",
        )
        .at(-1)?.payload

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)

    // Seul « b » répond : c'est lui, et pas le 1er de la liste, qui est vert.
    round.selectAnswer(playerSocket("b"), { answerId: 1 })
    expect(answeredFor()).toEqual(["b"])

    // « b » change de socket (téléphone rallumé) : la télécommande doit
    // suivre le nouvel id, sinon il réapparaît comme « pas répondu ».
    players.updateSocketId("b", "b2")
    round.remapPlayerAnswer("b", "b2")
    expect(answeredFor()).toEqual(["b2"])
    expect(round.getAnsweredPlayerIds()).toEqual(["b2"])

    to.mockRestore()
  })

  it("stop() ferme la fenêtre de réponse", async () => {
    const { round } = setup()

    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)
    round.stop()

    expect(round.isStarted()).toBe(false)
    expect(round.selectAnswer(playerSocket("a"), { answerId: 1 })).toBe(
      "closed",
    )
  })
})

it("film seul : ignore même un artiste correct et limite le titre à un point", async () => {
  vi.useFakeTimers()

  try {
    const { round, players } = setup(undefined, true, true, { filmOnly: true })
    void round.start(managerSocket)
    await vi.advanceTimersByTimeAsync(WINDOW_OPENS_MS + 500)
    round.selectAnswer(playerSocket("a"), {
      textAnswer: "Beyoncé",
      titleAnswer: "Halo",
    })
    round.selectAnswer(playerSocket("b"), {
      textAnswer: "Beyoncé",
      titleAnswer: "Autre",
    })
    await vi.advanceTimersByTimeAsync(20000)
    expect(players.getAll().map((p) => p.points)).toEqual([1, 0])
  } finally {
    vi.useRealTimers()
  }
})
