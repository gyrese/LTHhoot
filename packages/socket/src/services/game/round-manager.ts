/* eslint-disable max-lines */
import { EVENTS } from "@rahoot/common/constants"
import type {
  Answer,
  GameResult,
  Player,
  Question,
  QuestionResult,
  Quizz,
} from "@rahoot/common/types/game"
import type {
  AnswerAckStatus,
  Server,
  Socket,
  TieBreakAckStatus,
} from "@rahoot/common/types/game/socket"
import {
  type Status,
  STATUS,
  type StatusDataMap,
} from "@rahoot/common/types/game/status"
import { FREEZE_DURATION_MS, SHOP } from "@rahoot/common/types/powerup"
import {
  ROUND_EVENT_TYPE,
  type RoundEventType,
} from "@rahoot/common/types/round-event"
import {
  getFastModeTiming,
  resolveFastAnswerTime,
  type FastModeIntensity,
  type FastModeTiming,
} from "@rahoot/common/types/fast-mode"
import {
  isSameAnswer,
  normalizeAnswer,
} from "@rahoot/common/utils/normalize-answer"
import {
  getQuestionRoundDuration,
  resolveRoundDuration,
} from "@rahoot/common/utils/round-duration"
import { quizzDisplayName } from "@rahoot/common/utils/quizz-name"
import { resolveQuestionFont } from "@rahoot/common/utils/question-layout"
import { CooldownTimer } from "@rahoot/socket/services/game/cooldown-timer"
import { PlayerManager } from "@rahoot/socket/services/game/player-manager"
import { PowerUpManager } from "@rahoot/socket/services/game/powerup-manager"
import { TieBreakManager } from "@rahoot/socket/services/game/tie-break-manager"
import { buildOpenAnswersList } from "@rahoot/socket/utils/open-answers"
import { collectAllMediaUrls } from "@rahoot/socket/utils/collect-media-refs"
import {
  answerScoreRatio,
  gridPicks,
  checkAnswer,
  detectTopTie,
  resolvePodiumTheme,
  answerPoints,
  toPublicPlayer,
} from "@rahoot/socket/utils/game"
import sleep from "@rahoot/socket/utils/sleep"
import { nanoid } from "nanoid"

// Quand tous les joueurs connectés ont répondu et qu'il ne reste que des
// joueurs déconnectés en cours de question, délai laissé à ces derniers pour
// revenir (téléphone déverrouillé) avant de couper le chrono.
export const AWAITED_DISCONNECTED_GRACE_MS = 8_000

type BroadcastFn = <T extends Status>(
  _status: T,
  _data: StatusDataMap[T],
) => void
type SendFn = <T extends Status>(
  _target: string,
  _status: T,
  _data: StatusDataMap[T],
) => void

export interface RoundManagerOptions {
  quizz: Quizz
  players: PlayerManager
  cooldown: CooldownTimer
  io: Server
  gameId: string
  getManagerId: () => string
  broadcast: BroadcastFn
  send: SendFn
  onNewQuestion: () => void
  onGameFinished: (_result: GameResult) => void
  onEveningQuizFinished?: (_result: GameResult, _leaderboard: Player[]) => void
  // Vrai si ce quiz décide le classement FINAL (partie simple, ou dernier quiz
  // d'une soirée). Le duel de départage ne doit tourner que dans ce cas — pas
  // au milieu d'une soirée où le classement cumulé peut encore bouger.
  isFinalQuiz?: () => boolean
  powerUpManager?: PowerUpManager
  onCoinsEarned?: (_playerId: string, _coins: number) => void
  // Mode sans rapidité : toute bonne réponse vaut le barème plein, quel que
  // soit le temps mis pour répondre.
  noSpeedMode?: boolean
  // Mode rapide (quiz de rapidité) : la partie s'enchaîne toute seule, sans
  // attendre le moindre clic de l'hôte entre deux questions.
  fastMode?: boolean
  // Intensité du mode rapide (durées + accélération). Ignorée hors fastMode.
  fastModeIntensity?: FastModeIntensity
}

// Toutes les temporisations du mode rapide vivent désormais dans
// `@rahoot/common/types/fast-mode` (partagées avec le client, réglées par
// l'intensité choisie au lancement).

/** Types qui se comportent comme `open` pour la collecte/validation/scoring. */
function isOpenLike(type: string): boolean {
  return type === "open" || type === "image_sequence"
}

export class RoundManager {
  private readonly opts: RoundManagerOptions
  private started = false
  private questionInProgress = false
  private currentQuestion = 0
  private playersAnswers: Answer[] = []
  private startTime = 0
  private acceptingAnswers = false
  // Durée réelle de la manche en cours (temps configuré, éventuellement étendu
  // pour couvrir un média plus long). Sert de référence au barème de points et
  // aux extensions dynamiques.
  private roundDuration = 0
  private leaderboard: Player[] = []
  private tempOldLeaderboard: Player[] | null = null
  private questionsHistory: QuestionResult[] = []
  private pendingOpenQuestion: Question | null = null
  private pendingOpenCorrectAnswers: string[] = []
  private demoMode = false

  // Joueurs (par clientId, stable) présents à l'ouverture de la fenêtre de
  // réponse. Un joueur arrivé en cours de question n'a pas reçu la question :
  // il ne peut pas y répondre et ne compte pas dans le seuil de fin anticipée.
  private eligibleClientIds = new Set<string>()
  // Joueurs CONNECTÉS à l'ouverture : la fin anticipée les attend même s'ils
  // décrochent ensuite. Un téléphone qui se verrouille pendant la réflexion
  // (question longue, table qui discute) ne doit pas faire couper le chrono
  // aux autres. Seul un joueur déjà absent à l'ouverture n'est pas attendu.
  private awaitedClientIds = new Set<string>()
  // Délai de grâce armé quand il ne reste plus à attendre que des joueurs
  // déconnectés : on laisse le temps à un téléphone en veille de revenir,
  // mais pas jusqu'au bout du chrono (un joueur parti ne reviendra pas).
  private awaitedGraceTimer: ReturnType<typeof setTimeout> | null = null
  // Fin de la fenêtre de gel (power-up FREEZE) par clientId : appliquée côté
  // serveur, un client modifié ne peut pas répondre avant la fin du gel.
  private frozenUntil = new Map<string, number>()

  // Événement armé par l'animateur depuis la télécommande, en attente de la
  // prochaine manche. `currentRoundEvent` est celui consommé par la manche en
  // cours — séparés pour que l'animateur puisse déjà armer la manche d'après
  // pendant qu'une question tourne.
  private armedRoundEvent: RoundEventType | null = null
  private currentRoundEvent: RoundEventType | null = null

  private readonly tieBreak: TieBreakManager
  // Vrai pendant TOUT le flux de duel (annonce → réponses → résultat → sleep →
  // finalize), pas seulement pendant la fenêtre de réponse : sert de garde à
  // startNextEveningQuiz contre un EVENING.NEXT retardataire qui remplacerait
  // le RoundManager en plein duel (`started` est déjà false à ce stade).
  private tieBreakInProgress = false

  constructor(opts: RoundManagerOptions) {
    this.opts = opts
    this.tieBreak = new TieBreakManager({
      players: opts.players,
      cooldown: opts.cooldown,
      send: opts.send,
      broadcast: opts.broadcast,
      getManagerId: opts.getManagerId,
    })
  }

  isStarted(): boolean {
    return this.started
  }

  isQuestionInProgress(): boolean {
    return this.questionInProgress
  }

  isTieBreakActive(): boolean {
    return this.tieBreakInProgress
  }

  // Arrêt définitif (partie supprimée) : toutes les boucles asynchrones en
  // cours (newQuestion, résultats, mode rapide) testent `started` après chaque
  // attente et s'interrompent d'elles-mêmes.
  stop(): void {
    this.started = false
    this.acceptingAnswers = false
    this.clearAwaitedGrace()
    this.playersAnswers = []
    this.eligibleClientIds.clear()
    this.awaitedClientIds.clear()
    this.frozenUntil.clear()
  }

  setDemoMode(enabled: boolean) {
    this.demoMode = enabled
  }

  armRoundEvent(eventType: RoundEventType | null) {
    this.armedRoundEvent = eventType
  }

  getArmedRoundEvent(): RoundEventType | null {
    return this.armedRoundEvent
  }

  // Étend la manche en cours pour couvrir une vidéo dont la durée réelle n'est
  // connue que du lecteur (aucune borne de fin saisie dans l'éditeur).
  // Sans effet si la fenêtre de réponse est fermée, si la durée est aberrante,
  // ou si la manche est déjà assez longue — la manche ne raccourcit jamais.
  extendForMedia(duration: number): boolean {
    if (!this.acceptingAnswers || !Number.isFinite(duration) || duration <= 0) {
      return false
    }

    const nextDuration = resolveRoundDuration(this.roundDuration, duration)

    if (nextDuration <= this.roundDuration) {
      return false
    }

    if (!this.opts.cooldown.extendTo(nextDuration)) {
      return false
    }

    this.roundDuration = nextDuration
    const endsAt = this.startTime + nextDuration * 1000

    // Tous les appareils (écran, joueurs, télécommande) recalent leur décompte
    // sur cette nouvelle échéance absolue.
    this.opts.io.to(this.opts.gameId).emit(EVENTS.GAME.ROUND_EXTENDED, {
      time: nextDuration,
      endsAt,
    })

    console.log(
      `[MEDIA] Manche étendue à ${nextDuration}s pour couvrir une vidéo de ${Math.ceil(duration)}s`,
    )

    return true
  }

  // Temporisations de l'intensité choisie. Toujours consultées via ce getter :
  // le mode normal ne doit jamais lire ces valeurs (cf. gardes `fastMode`).
  private get fastTiming(): FastModeTiming {
    return getFastModeTiming(this.opts.fastModeIntensity)
  }

  private getNonTitleCount() {
    const total = this.opts.quizz.questions.filter(
      (q) => q.type !== "title",
    ).length
    const current = this.opts.quizz.questions
      .slice(0, this.currentQuestion + 1)
      .filter((q) => q.type !== "title").length

    return { current, total }
  }

  getReconnectInfo() {
    const { current, total } = this.getNonTitleCount()

    return { current, total }
  }

  // ── Persistance ───────────────────────────────────────────────────────────

  // Instantané sérialisable de la progression. `resumeIndex` = nombre de
  // questions déjà traitées (= prochaine question NON scorée). Le scoring n'a
  // lieu qu'à `showResults` (qui pousse dans `questionsHistory`), donc reprendre
  // à cet index ne peut jamais recompter une question.
  getCheckpoint() {
    return {
      quizz: this.opts.quizz,
      resumeIndex: this.questionsHistory.length,
      questionsHistory: this.questionsHistory,
    }
  }

  // Réinjecte une progression restaurée. La partie repart en état « non démarrée »
  // (started=false) : l'hôte relance via le flux Start habituel, qui repose la
  // question `resumeIndex` avec les scores cumulés intacts.
  restoreCheckpoint(state: {
    resumeIndex: number
    questionsHistory: QuestionResult[]
    leaderboard: Player[]
  }): void {
    const maxIndex = Math.max(0, this.opts.quizz.questions.length - 1)
    this.currentQuestion = Math.min(state.resumeIndex, maxIndex)
    this.questionsHistory = state.questionsHistory
    this.leaderboard = state.leaderboard
    this.started = false
    this.playersAnswers = []
    this.acceptingAnswers = false
    this.questionInProgress = false
  }

  async start(socket: Socket): Promise<void> {
    if (!socket.rooms.has(`manager-${this.opts.gameId}`)) {
      return
    }

    if (this.started) {
      return
    }

    if (this.opts.players.count() === 0 && !this.demoMode) {
      socket.emit(EVENTS.GAME.ERROR_MESSAGE, "errors:game.noPlayersConnected")

      return
    }

    if (this.opts.quizz.questions.length === 0) {
      socket.emit(EVENTS.GAME.ERROR_MESSAGE, "errors:game.noQuestions")

      return
    }

    this.started = true

    // Préambule de lancement, raccourci lui aussi en mode rapide : 6 s d'écran
    // d'accueil + décompte avant la toute première question cassaient l'entrée
    // en matière d'un quiz de rapidité.
    const introSeconds = this.opts.fastMode ? this.fastTiming.intro : 3
    const countdownSeconds = this.opts.fastMode ? this.fastTiming.countdown : 3

    const startNow = Date.now()
    this.opts.broadcast(STATUS.SHOW_START, {
      time: introSeconds,
      subject: quizzDisplayName(this.opts.quizz),
      startedAt: startNow,
      endsAt: startNow + introSeconds * 1000,
    })

    await sleep(introSeconds)

    this.opts.io.to(this.opts.gameId).emit(EVENTS.GAME.START_COOLDOWN)
    await this.opts.cooldown.start(countdownSeconds)

    void this.newQuestion()
  }

  // Mise en page libre + police résolue (question > quiz) : envoyées telles
  // quelles à l'hôte comme aux joueurs, elles ne contiennent aucune solution.
  private questionDisplay(question: Question) {
    return {
      layout: question.layout,
      fontFamily: resolveQuestionFont(question, this.opts.quizz),
    }
  }

  async newQuestion(): Promise<void> {
    if (this.questionInProgress) {
      return
    }

    this.questionInProgress = true

    try {
      if (!this.started) {
        return
      }

      const question = this.opts.quizz.questions[this.currentQuestion]

      this.opts.onNewQuestion()
      this.currentRoundEvent = null

      // Title slides skip the prepared/answer/results phases
      if (question.type === "title") {
        this.opts.broadcast(STATUS.SHOW_QUESTION, {
          question: question.question,
          type: question.type,
          media: question.media,
          background: question.background,
          backgroundOpacity: question.backgroundOpacity,
          elements: question.elements,
          ...this.questionDisplay(question),
          audio: question.audio,
          cooldown: question.cooldown,
          pinImage: undefined,
          revelationEnabled: question.revelationEnabled,
          revealDuration: question.revealDuration,
          gridCols: question.gridCols,
          gridRows: question.gridRows,
          revelationStyle: question.revelationStyle,
        })

        await this.opts.cooldown.start(
          this.opts.fastMode
            ? Math.min(question.cooldown, this.fastTiming.questionRead)
            : question.cooldown,
        )

        if (!this.started) {
          return
        }

        // Store in history with no player answers
        this.questionsHistory.push({
          ...question,
          playerAnswers: [],
        })

        // Skip to leaderboard/next automatically
        const isLastRound =
          this.currentQuestion + 1 === this.opts.quizz.questions.length

        if (isLastRound) {
          this.showLeaderboard()
        } else {
          this.currentQuestion += 1
          setTimeout(() => {
            void this.newQuestion()
          }, 0)
        }

        return
      }

      // Consommé APRÈS le court-circuit des slides titre : un événement armé
      // ne doit pas être gaspillé sur un slide sans réponse ni scoring.
      if (this.armedRoundEvent) {
        this.currentRoundEvent = this.armedRoundEvent
        this.armedRoundEvent = null
        // Sans cet accusé, la télécommande continuerait d'afficher « armé pour
        // la prochaine question » alors que l'événement vient d'être joué.
        this.opts.io
          .to(`manager-${this.opts.gameId}`)
          .emit(EVENTS.MANAGER.ROUND_EVENT_ARMED, { eventType: null })
      }

      const { current: questionNumber, total: questionTotal } =
        this.getNonTitleCount()

      this.opts.io.to(this.opts.gameId).emit(EVENTS.GAME.UPDATE_QUESTION, {
        current: questionNumber,
        total: questionTotal,
      })

      const totalAnswers = (() => {
        switch (question.type) {
          case "mcq":
            return question.answers.length

          case "true_false":
            return 2

          default:
            return 0
        }
      })()

      // Écran « Prêt ? ». Aux intensités nerveuses il est SUPPRIMÉ (durée 0) et
      // non simplement raccourci : sous la seconde il ne renseigne plus rien et
      // ne fait que clignoter entre deux questions. La question enchaîne alors
      // directement — c'est l'essentiel du ressenti « Hurry Up! ».
      const preparedSeconds = this.opts.fastMode ? this.fastTiming.prepared : 4

      if (preparedSeconds > 0) {
        this.opts.broadcast(STATUS.SHOW_PREPARED, {
          totalAnswers,
          questionNumber,
          type: question.type,
          roundEvent: this.currentRoundEvent ?? undefined,
        })

        await this.opts.cooldown.start(preparedSeconds)
      }

      if (!this.started) {
        return
      }

      const questionNow = Date.now()
      const questionEndsAt = questionNow + question.cooldown * 1000

      this.opts.broadcast(STATUS.SHOW_QUESTION, {
        question: question.question,
        type: question.type,
        media: question.media,
        background: question.background,
        backgroundOpacity: question.backgroundOpacity,
        elements: question.elements,
        ...this.questionDisplay(question),
        audio: question.audio,
        cooldown: question.cooldown,
        startedAt: questionNow,
        endsAt: questionEndsAt,
        pinImage: question.type === "drop_pin" ? question.pinImage : undefined,
        revelationEnabled: question.revelationEnabled,
        revealDuration: question.revealDuration,
        gridCols: question.gridCols,
        gridRows: question.gridRows,
        revelationStyle: question.revelationStyle,
        images:
          question.type === "image_sequence" ? question.images : undefined,
        imageInterval:
          question.type === "image_sequence"
            ? (question.imageInterval ?? 5)
            : undefined,
      })

      // Send solution to manager only
      this.opts.send(this.opts.getManagerId(), STATUS.SHOW_QUESTION, {
        question: question.question,
        type: question.type,
        media: question.media,
        background: question.background,
        backgroundOpacity: question.backgroundOpacity,
        elements: question.elements,
        ...this.questionDisplay(question),
        audio: question.audio,
        cooldown: question.cooldown,
        startedAt: questionNow,
        endsAt: questionEndsAt,
        pinImage: question.type === "drop_pin" ? question.pinImage : undefined,
        revelationEnabled: question.revelationEnabled,
        revealDuration: question.revealDuration,
        gridCols: question.gridCols,
        gridRows: question.gridRows,
        revelationStyle: question.revelationStyle,
        images:
          question.type === "image_sequence" ? question.images : undefined,
        imageInterval:
          question.type === "image_sequence"
            ? (question.imageInterval ?? 5)
            : undefined,
        ...this.getQuestionSolutionData(question),
      })

      // Mode rapide : on plafonne le temps de lecture au lieu de l'ignorer —
      // une question déjà configurée à 1 s ne doit pas se retrouver rallongée.
      await this.opts.cooldown.start(
        this.opts.fastMode
          ? Math.min(question.cooldown, this.fastTiming.questionRead)
          : question.cooldown,
      )

      if (!this.started) {
        return
      }

      this.startTime = Date.now()
      this.acceptingAnswers = true

      // La manche doit couvrir le média : un extrait vidéo/audio plus long que
      // le temps configuré repousse la fin de manche pour qu'il soit lu en
      // entier. Les bornes connues (startTime/endTime) sont appliquées ici ;
      // une vidéo sans borne de fin verra sa durée remontée par le lecteur du
      // navigateur (EVENTS.GAME.VIDEO_DURATION → extendForMedia).
      // Accélération progressive (« Hurry Up! ») : on rogne le temps CONFIGURÉ,
      // puis seulement ensuite l'extension média — dans l'autre ordre, un
      // blind test se ferait couper son extrait par l'accélération.
      const answerTime = this.opts.fastMode
        ? resolveFastAnswerTime(
            question.time,
            this.getNonTitleCount().current - 1,
            this.fastTiming,
          )
        : question.time

      this.roundDuration = getQuestionRoundDuration({
        ...question,
        time: answerTime,
      })
      const answerEndsAt = this.startTime + this.roundDuration * 1000

      const selectAnswerBase = {
        question: question.question,
        type: question.type,
        media: question.media,
        background: question.background,
        backgroundOpacity: question.backgroundOpacity,
        elements: question.elements,
        ...this.questionDisplay(question),
        audio: question.audio,
        time: this.roundDuration,
        startedAt: this.startTime,
        endsAt: answerEndsAt,
        totalPlayer: this.opts.players.countConnected(),
        revelationEnabled: question.revelationEnabled,
        revealDuration: question.revealDuration,
        gridCols: question.gridCols,
        gridRows: question.gridRows,
        revelationStyle: question.revelationStyle,
        roundEvent: this.currentRoundEvent ?? undefined,
      }

      const selectAnswerExtra = (() => {
        switch (question.type) {
          case "mcq":
            return { answers: question.answers }

          case "true_false":
            return {}

          case "open":
            return {
              blindTest: this.opts.quizz.blindTest,
              filmOnly: question.filmOnly,
            }

          case "image_sequence":
            return {
              images: question.images,
              imageInterval: question.imageInterval ?? 5,
            }

          case "date":
            return {
              minYear: question.minYear ?? question.correctYear - 30,
              maxYear: question.maxYear ?? question.correctYear + 30,
            }

          case "slider":
            return {
              min: question.min ?? 0,
              max: question.max ?? 100,
            }

          case "puzzle":
            return { items: question.items }

          case "drop_pin":
            return { pinImage: question.pinImage }

          case "grid":
            return {
              cells: question.cells,
              cellsPerRow: question.cellsPerRow,
              pickCount: question.correctIndexes.length,
            }

          default:
            return {}
        }
      })()

      // Send custom SELECT_ANSWER status to each player to convey frozen / scrambled states.
      // Consommés ici (pas à la réponse) : l'effet s'applique à CETTE question
      // qu'elle soit répondue ou non — sinon un joueur qui ne répond jamais
      // reste gelé/mélangé indéfiniment aux questions suivantes.
      this.eligibleClientIds = new Set(
        this.opts.players.getAll().map((p) => p.clientId),
      )
      this.awaitedClientIds = new Set(
        this.opts.players
          .getAll()
          .filter((p) => p.connected)
          .map((p) => p.clientId),
      )
      this.frozenUntil.clear()

      for (const player of this.opts.players.getAll()) {
        const isFrozen =
          this.opts.powerUpManager?.consumeFrozen(player.id) ?? false
        const isScrambled =
          this.opts.powerUpManager?.consumeScrambled(player.id) ?? false

        if (isFrozen) {
          this.frozenUntil.set(
            player.clientId,
            this.startTime + FREEZE_DURATION_MS,
          )
        }

        this.opts.send(player.id, STATUS.SELECT_ANSWER, {
          ...selectAnswerBase,
          ...selectAnswerExtra,
          isFrozen,
          isScrambled,
        } as any)
      }

      // Send solution to manager only
      this.opts.send(this.opts.getManagerId(), STATUS.SELECT_ANSWER, {
        ...selectAnswerBase,
        ...selectAnswerExtra,
        ...this.getQuestionSolutionData(question),
      })

      await this.opts.cooldown.start(this.roundDuration)
      this.acceptingAnswers = false
      this.clearAwaitedGrace()

      if (!this.started) {
        return
      }

      if (
        isOpenLike(question.type) &&
        !(this.opts.quizz.blindTest && question.type === "open")
      ) {
        this.showOpenAnswers(question)
      } else {
        void this.showResults(question)
      }
    } finally {
      this.acceptingAnswers = false
      this.clearAwaitedGrace()
      this.questionInProgress = false
    }
  }

  private showOpenAnswers(question: Question): void {
    this.pendingOpenQuestion = question

    if (
      isOpenLike(question.type) &&
      this.pendingOpenCorrectAnswers.length === 0 &&
      "correctAnswers" in question
    ) {
      this.pendingOpenCorrectAnswers = [...question.correctAnswers]
    }

    const answers = buildOpenAnswersList(
      this.playersAnswers,
      this.opts.players.getAll(),
      this.pendingOpenCorrectAnswers,
    )

    const baseData = {
      question: question.question,
      answers,
      totalPlayers: this.opts.players.count(),
    }

    this.opts.broadcast(STATUS.SHOW_OPEN_ANSWERS, baseData)

    const originalCorrectAnswers =
      isOpenLike(question.type) && "correctAnswers" in question
        ? question.correctAnswers
        : []

    this.opts.send(this.opts.getManagerId(), STATUS.SHOW_OPEN_ANSWERS, {
      ...baseData,
      correctAnswers: this.pendingOpenCorrectAnswers,
      originalCorrectAnswers,
    })
  }

  validateOpenAnswer(text: string): void {
    if (!this.pendingOpenQuestion) {
      return
    }

    const normalized = normalizeAnswer(text)
    const alreadyCorrect = this.pendingOpenCorrectAnswers.some(
      (ca) => normalizeAnswer(ca) === normalized,
    )

    if (alreadyCorrect) {
      return
    }

    this.pendingOpenCorrectAnswers.push(text.trim())
    this.showOpenAnswers(this.pendingOpenQuestion)
  }

  invalidateOpenAnswer(text: string): void {
    if (!this.pendingOpenQuestion) {
      return
    }

    const normalized = normalizeAnswer(text)

    // Les réponses d'origine du quiz sont verrouillées — on ne peut pas les désélectionner
    if (
      isOpenLike(this.pendingOpenQuestion.type) &&
      "correctAnswers" in this.pendingOpenQuestion
    ) {
      const isOrigin = this.pendingOpenQuestion.correctAnswers.some(
        (ca) => normalizeAnswer(ca) === normalized,
      )

      if (isOrigin) {
        return
      }
    }

    const before = this.pendingOpenCorrectAnswers.length
    this.pendingOpenCorrectAnswers = this.pendingOpenCorrectAnswers.filter(
      (ca) => normalizeAnswer(ca) !== normalized,
    )

    // Re-broadcaster uniquement si un élément a été retiré
    if (this.pendingOpenCorrectAnswers.length < before) {
      this.showOpenAnswers(this.pendingOpenQuestion)
    }
  }

  finalizeOpenAnswers(): void {
    if (
      !this.pendingOpenQuestion ||
      !isOpenLike(this.pendingOpenQuestion.type)
    ) {
      return
    }

    const question = {
      ...this.pendingOpenQuestion,
      correctAnswers: this.pendingOpenCorrectAnswers,
    }

    this.pendingOpenQuestion = null
    this.pendingOpenCorrectAnswers = []
    void this.showResults(question)
  }

  private async showResults(question: Question): Promise<void> {
    const currentPlayers = this.opts.players.getAll()

    const oldLeaderboard = (() => {
      if (this.leaderboard.length === 0) {
        return currentPlayers.map((p) => ({ ...p }))
      }

      return this.leaderboard.map((p) => ({ ...p }))
    })()

    // Grille : chaque case choisie compte (un joueur peut en choisir
    // plusieurs) — « combien de joueurs ont choisi cette case ».
    const totalType = this.playersAnswers.reduce(
      (acc: Record<number, number>, answer) => {
        const keys =
          question.type === "grid" ? gridPicks(answer) : [answer.answerId ?? -1]

        keys.forEach((key) => {
          acc[key] = (acc[key] || 0) + 1
        })

        return acc
      },
      {},
    )

    const lastAnsweredPlayerId =
      this.playersAnswers.length > 0
        ? this.playersAnswers[this.playersAnswers.length - 1].playerId
        : null

    const sortedPlayers = currentPlayers
      .map((player) => {
        const playerAnswer = this.playersAnswers.find(
          (a) => a.playerId === player.id,
        )

        // Part du barème : 1 si juste, 0 si faux ; une fraction pour une
        // grille partiellement trouvée (qui compte alors comme juste).
        const music = this.opts.quizz.blindTest && question.type === "open"
        const titleCorrect =
          music &&
          question.songTitle &&
          playerAnswer?.titleAnswer?.trim() &&
          isSameAnswer(question.songTitle, playerAnswer.titleAnswer)
        const scoreRatio =
          playerAnswer && !(music && question.filmOnly)
            ? answerScoreRatio(question, playerAnswer)
            : 0
        const isCorrect = scoreRatio > 0 || Boolean(titleCorrect)

        let points =
          playerAnswer && isCorrect
            ? Math.round(playerAnswer.points * scoreRatio)
            : 0

        // Multiplicateur de points configuré sur la question (ex. x2)
        if (
          isCorrect &&
          question.pointsMultiplier &&
          question.pointsMultiplier > 0
        ) {
          points = Math.round(points * question.pointsMultiplier)
        }

        if (
          question.type === "drop_pin" &&
          playerAnswer &&
          isCorrect &&
          playerAnswer.textAnswer
        ) {
          const parts = playerAnswer.textAnswer.split(":")
          const px = parseFloat(parts[0])
          const py = parseFloat(parts[1])
          const correctZones = question.zones?.filter((z) => z.isCorrect) || []

          if (correctZones.length > 0 && !isNaN(px) && !isNaN(py)) {
            // Trouver la distance à la zone correcte la plus proche
            const distances = correctZones.map((z) =>
              Math.sqrt((px - z.x) ** 2 + (py - z.y) ** 2),
            )
            const minDistance = Math.min(...distances)

            // On utilise le même seuil que dans checkAnswer (20%)
            const threshold = 20

            // Accuracy scales linearly from 1.0 (exact) to 0.1 (at threshold)
            // If distance is very small (inside the 5x5 visual zone), we keep it near 1.0
            const accuracy = Math.max(0.1, 1 - minDistance / threshold)

            points = Math.round(playerAnswer.points * accuracy)
            points = Math.max(1, points)
          } else {
            points = 1
          }

          playerAnswer.points = points
        }

        const isLastResponder = player.id === lastAnsweredPlayerId

        points =
          this.opts.powerUpManager?.applyPointModifiers(
            player.id,
            points,
            isCorrect,
            isLastResponder,
          ) ?? points

        // Après les power-ups : un événement de manche se cumule avec le
        // multiplicateur individuel d'un joueur (×2 event × ×2 power-up = ×4).
        if (
          isCorrect &&
          this.currentRoundEvent === ROUND_EVENT_TYPE.DOUBLE_POINTS
        ) {
          points *= 2
        }

        if (this.opts.quizz.blindTest) {
          points = Number(scoreRatio > 0) + Number(Boolean(titleCorrect))
        }

        player.points += points
        player.streak = isCorrect ? player.streak + 1 : 0

        // Boutique : montant fixe par bonne réponse + bonus de série
        // (player.streak vient d'être incrémenté juste au-dessus).
        if (this.opts.powerUpManager && isCorrect) {
          const streakBonus =
            player.streak % SHOP.STREAK_LENGTH === 0 ? SHOP.STREAK_BONUS : 0
          player.goldCoins =
            (player.goldCoins ?? 0) + SHOP.COINS_PER_CORRECT + streakBonus
        }

        return { ...player, lastCorrect: isCorrect, lastPoints: points }
      })
      .sort((a, b) => b.points - a.points)

    this.opts.players.replace(sortedPlayers)

    sortedPlayers.forEach((player, index) => {
      const rank = index + 1
      const aheadPlayer = sortedPlayers[index - 1]

      this.opts.send(player.id, STATUS.SHOW_RESULT, {
        correct: player.lastCorrect,
        message: player.lastCorrect ? "game:correct" : "game:wrong",
        points: player.lastPoints,
        myPoints: player.points,
        rank,
        aheadOfMe: aheadPlayer ? aheadPlayer.username : null,
        streak: player.streak,
      })
    })

    // Split correct/incorrect générique — utile aux types sans dénombrement
    // par valeur exacte (slider/date/puzzle/open/image_sequence). Capturé
    // depuis `sortedPlayers` (post-scoring) et AVANT que `this.playersAnswers`
    // soit vidé plus bas.
    const correctCount = sortedPlayers.filter((p) => p.lastCorrect).length
    const totalAnswered = this.playersAnswers.length

    const responsesBase = {
      question: question.question,
      type: question.type,
      responses: totalType,
      correctCount,
      totalAnswered,
      media: question.media,
      background: question.background,
      backgroundOpacity: question.backgroundOpacity,
      elements: question.elements,
      // Mêmes couleurs et police que pendant la question (barres et cases).
      ...this.questionDisplay(question),
      audio: question.audio,
      answerReveal: question.answerReveal,
    }

    const responsesExtra = (() => {
      switch (question.type) {
        case "mcq":
          return { solutions: question.solutions, answers: question.answers }

        case "true_false":
          return { solutions: [question.solution] }

        case "open":
          if (
            this.opts.quizz.blindTest &&
            question.filmOnly &&
            question.songTitle
          ) {
            return { correctAnswers: [question.songTitle] }
          }

          return {
            correctAnswers:
              this.opts.quizz.blindTest && question.songTitle
                ? [question.correctAnswers.join(" / "), question.songTitle]
                : question.correctAnswers,
          }

        case "image_sequence":
          return { correctAnswers: question.correctAnswers }

        case "date":
          return { correctYear: question.correctYear }

        case "slider":
          return {
            correctValue: question.correctValue,
            min: question.min,
            max: question.max,
          }

        case "puzzle":
          return { items: question.items }

        case "drop_pin":
          return { pinImage: question.pinImage, zones: question.zones }

        case "grid":
          return {
            cells: question.cells,
            cellsPerRow: question.cellsPerRow,
            // Sans les cases justes, l'écran de résultats grise toute la grille.
            solutions: question.correctIndexes,
          }

        default:
          return {}
      }
    })()

    this.questionsHistory.push({
      ...question,
      playerAnswers: currentPlayers.map((player) => {
        const ans = this.playersAnswers.find((a) => a.playerId === player.id)
        // `ans.points` est le score temporel brut fixé à la soumission
        // (avant vérification de justesse) : ne PAS l'utiliser tel quel, sinon
        // une mauvaise réponse rapide s'enregistre comme si elle rapportait des
        // points. `sortedPlayers` (ci-dessus) porte le score réellement
        // attribué (post-checkAnswer + modificateurs power-up).
        const scored = sortedPlayers.find((p) => p.id === player.id)
        let recordedText = ans?.textAnswer ?? null

        if (ans && this.opts.quizz.blindTest && question.type === "open") {
          recordedText = question.filmOnly
            ? (ans.titleAnswer ?? null)
            : [ans.textAnswer || "—", ans.titleAnswer || "—"].join(" / ")
        }

        return {
          playerName: player.username,
          answerId: ans?.answerId ?? null,
          answerIds: ans?.answerIds ?? null,
          textAnswer: recordedText,
          numberAnswer: ans?.numberAnswer ?? null,
          orderAnswer: ans?.orderAnswer ?? null,
          points: scored?.lastPoints ?? 0,
          timeMs: ans?.timeMs ?? null,
        }
      }),
    })

    this.leaderboard = sortedPlayers
    this.tempOldLeaderboard = oldLeaderboard
    this.playersAnswers = []

    // Boutique : on ne distribue plus de power-ups par combo — on notifie chaque
    // joueur de son nouveau solde de pièces (crédité ci-dessus au scoring).
    if (this.opts.powerUpManager && this.opts.onCoinsEarned) {
      for (const player of sortedPlayers) {
        this.opts.onCoinsEarned(player.id, player.goldCoins ?? 0)
      }
    }

    // Les questions ouvertes sautent normalement l'écran SHOW_RESPONSES
    // (redondant avec la validation des réponses). On le réintroduit UNIQUEMENT
    // s'il y a une carte « réponse » à présenter (image / texte / YouTube),
    // sinon cette carte ne s'afficherait nulle part pour les questions ouvertes.
    const reveal = question.answerReveal
    const hasRevealCard = Boolean(
      reveal?.enabled && (reveal.image || reveal.videoId || reveal.text),
    )

    if (
      isOpenLike(question.type) &&
      !(this.opts.quizz.blindTest && question.type === "open") &&
      !hasRevealCard
    ) {
      // Ici, rien ne bloque l'avancement en attendant une action de l'hôte
      // (contrairement à SHOW_RESPONSES, cf. commentaire ci-dessus) : sans
      // cette pause, le SHOW_RESULT envoyé à chaque joueur juste au-dessus
      // est immédiatement écrasé par le SHOW_PREPARED de la question
      // suivante, et le joueur ne voit jamais les points qu'il vient de
      // gagner (cas du repêchage d'une réponse ouverte notamment).
      await sleep(this.opts.fastMode ? this.fastTiming.results : 3)
      this.showLeaderboard()

      return
    }

    this.opts.send(this.opts.getManagerId(), STATUS.SHOW_RESPONSES, {
      ...responsesBase,
      ...responsesExtra,
    })

    // Mode rapide : on affiche bien SHOW_RESPONSES (hôte) et SHOW_RESULT
    // (joueurs) ci-dessus, mais on enchaîne tout seul au lieu d'attendre le
    // clic « Classement ». `started` est revérifié après la pause : une fin de
    // partie ou un abort survenu entre-temps ne doit pas relancer de manche.
    if (this.opts.fastMode) {
      await sleep(this.fastTiming.results)

      if (!this.started) {
        return
      }

      this.showLeaderboard()
    }
  }

  selectAnswer(
    socket: Socket,
    payload: {
      answerId?: number
      answerIds?: number[]
      textAnswer?: string
      titleAnswer?: string
      numberAnswer?: number
      orderAnswer?: number[]
    },
  ): AnswerAckStatus {
    // Fenêtre de réponse fermée (avant le départ ou après expiration du temps) :
    // on ignore toute réponse tardive plutôt que de la comptabiliser au round.
    if (!this.acceptingAnswers) {
      return "closed"
    }

    const player = this.opts.players.findById(socket.id)
    const question = this.opts.quizz.questions[this.currentQuestion]

    if (!player) {
      return "no_player"
    }

    // Arrivé après l'ouverture de la fenêtre : la question ne lui a jamais été
    // envoyée, une réponse ne peut venir que d'un client modifié.
    if (!this.eligibleClientIds.has(player.clientId)) {
      return "closed"
    }

    // Idempotence : un renvoi de la même réponse (retry réseau côté client) ne
    // doit pas être recompté, mais doit confirmer le succès au client pour qu'il
    // arrête de réessayer.
    if (this.playersAnswers.find((a) => a.playerId === socket.id)) {
      return "duplicate"
    }

    // Gel/mélange déjà consommés à la diffusion de la question (newQuestion),
    // pas ici — l'effet ne doit s'appliquer qu'à cette question, que le joueur
    // réponde ou non. Le gel est en revanche VÉRIFIÉ ici : pendant sa fenêtre,
    // la réponse est refusée (le client, lui, grise simplement ses boutons).
    const frozenUntil = this.frozenUntil.get(player.clientId)

    if (frozenUntil !== undefined && Date.now() < frozenUntil) {
      return "frozen"
    }

    const answer: Answer = {
      playerId: player.id,
      answerId: payload.answerId,
      answerIds: payload.answerIds,
      textAnswer: payload.textAnswer,
      titleAnswer: payload.titleAnswer,
      numberAnswer: payload.numberAnswer,
      orderAnswer: payload.orderAnswer,
      // Durée réelle et non question.time : quand la manche est étendue pour
      // couvrir une vidéo, le barème de vitesse doit s'étaler sur la durée
      // réellement jouée, sinon toute réponse au-delà du temps configuré
      // rapporterait zéro point.
      points: answerPoints(
        this.startTime,
        this.roundDuration || question.time,
        Boolean(this.opts.noSpeedMode || this.opts.quizz.blindTest),
      ),
      timeMs: Date.now() - this.startTime,
    }

    this.playersAnswers.push(answer)

    // Mode rapide : on NE bascule PAS le joueur sur l'écran d'attente. Il reste
    // sur sa réponse, verrouillée et surlignée (cf. l'état `answered` d'
    // Answers.tsx), au lieu de fixer un loader pendant que les autres
    // terminent — répondre vite ne doit pas se solder par un mur d'attente.
    if (!this.opts.fastMode) {
      this.opts.send(socket.id, STATUS.WAIT, {
        text: "game:waitingForAnswers",
      })
    }

    socket
      .to(this.opts.gameId)
      .emit(EVENTS.GAME.PLAYER_ANSWER, this.playersAnswers.length)
    this.emitAnsweredPlayers()
    this.opts.players.broadcastCount()

    // Mort subite : la première bonne réponse arrête immédiatement la manche,
    // sans attendre les autres joueurs ni l'expiration du temps. L'abort
    // résout la Promise du cooldown dans newQuestion(), qui enchaîne ensuite
    // normalement vers showResults()/showOpenAnswers().
    const isSuddenDeath =
      question.suddenDeath ||
      this.currentRoundEvent === ROUND_EVENT_TYPE.SUDDEN_DEATH

    if (
      !this.opts.quizz.blindTest &&
      isSuddenDeath &&
      checkAnswer(question, answer)
    ) {
      this.opts.cooldown.abort()

      return "ok"
    }

    this.checkEarlyEnd()

    return "ok"
  }

  /**
   * Fin anticipée quand chaque joueur attendu a répondu. Attendus : les
   * joueurs connectés à l'ouverture (même déconnectés depuis : téléphone en
   * veille pendant la réflexion), plus ceux revenus en cours de question.
   * Un joueur déjà absent à l'ouverture et toujours absent ne bloque pas.
   * Un arrivant tardif (hors `eligibleClientIds`) ne peut pas répondre et
   * n'est jamais attendu.
   *
   * S'il ne reste à attendre QUE des joueurs déconnectés, on leur laisse
   * `AWAITED_DISCONNECTED_GRACE_MS` pour revenir, puis on coupe : sans ce
   * délai, un joueur parti en cours de question faisait tourner le chrono
   * jusqu'au bout alors que toute la salle avait répondu.
   *
   * À rappeler à chaque changement de la population (réponse, expulsion,
   * retrait, déconnexion, reconnexion), pas seulement à la réception d'une
   * réponse.
   */
  checkEarlyEnd(): void {
    if (this.opts.quizz.blindTest || !this.acceptingAnswers) {
      return
    }

    const answeredIds = new Set(this.playersAnswers.map((a) => a.playerId))
    const pending = this.opts.players
      .getAll()
      .filter(
        (p) =>
          !answeredIds.has(p.id) &&
          this.eligibleClientIds.has(p.clientId) &&
          (p.connected || this.awaitedClientIds.has(p.clientId)),
      )

    if (pending.length === 0) {
      this.clearAwaitedGrace()
      this.opts.cooldown.abort()

      return
    }

    if (pending.some((p) => p.connected)) {
      this.clearAwaitedGrace()

      return
    }

    this.awaitedGraceTimer ||= setTimeout(() => {
      this.awaitedGraceTimer = null

      // Un retour en cours de délai rappelle checkEarlyEnd() (reconnexion),
      // qui annule ce timer : arrivé ici, seuls des absents restent attendus.
      if (this.acceptingAnswers) {
        this.opts.cooldown.abort()
      }
    }, AWAITED_DISCONNECTED_GRACE_MS)
  }

  private clearAwaitedGrace(): void {
    if (this.awaitedGraceTimer) {
      clearTimeout(this.awaitedGraceTimer)
      this.awaitedGraceTimer = null
    }
  }

  /**
   * Réassocie une réponse déjà soumise au nouveau socket id d'un joueur qui se
   * reconnecte. Les réponses sont indexées par `playerId` = id du socket au
   * moment de la réponse ; or `PlayerManager.updateSocketId` fait muter
   * `player.id` lors d'une reconnexion. Sans ce remap, la réponse reste
   * orpheline et le joueur n'est pas crédité au scoring (`showResults` ne
   * retrouve plus sa réponse → 0 point). Le cas est surtout visible sur les
   * questions ouvertes : la fenêtre de repêchage laisse largement le temps à un
   * client mobile de se reconnecter avant la finalisation.
   */
  remapPlayerAnswer(oldId: string, newId: string): void {
    if (oldId === newId) {
      return
    }

    const answer = this.playersAnswers.find((a) => a.playerId === oldId)

    if (answer) {
      answer.playerId = newId
      // La télécommande suit les joueurs par id : sans cet envoi, un joueur
      // reconnecté après avoir répondu y apparaît comme « pas répondu ».
      this.emitAnsweredPlayers()
    }
  }

  getAnsweredPlayerIds(): string[] {
    return this.playersAnswers.map((a) => a.playerId)
  }

  private emitAnsweredPlayers(): void {
    this.opts.io
      .to(`manager-${this.opts.gameId}`)
      .emit(EVENTS.MANAGER.ANSWERED_PLAYERS, this.getAnsweredPlayerIds())
  }

  getPlayerAnswer(playerId: string): Answer | undefined {
    return this.playersAnswers.find((a) => a.playerId === playerId)
  }

  getAnswersCount(): number {
    return this.playersAnswers.length
  }

  getMediaUrls(): string[] {
    return collectAllMediaUrls(this.opts.quizz)
  }

  nextQuestion(socket: Socket): void {
    if (!this.started) {
      return
    }

    if (!socket.rooms.has(`manager-${this.opts.gameId}`)) {
      return
    }

    // Filet anti-double-avancement : si une question est déjà en cours de
    // préparation/diffusion, on ignore tout nouveau « suivant » concurrent
    // (écran principal + télécommande) qui ferait sauter une question.
    if (this.questionInProgress) {
      return
    }

    if (!this.opts.quizz.questions[this.currentQuestion + 1]) {
      return
    }

    this.currentQuestion += 1
    void this.newQuestion()
  }

  abortQuestion(socket: Socket): void {
    if (!this.started) {
      return
    }

    if (!socket.rooms.has(`manager-${this.opts.gameId}`)) {
      return
    }

    this.opts.cooldown.abort()
  }

  showLeaderboard(): void {
    const question = this.opts.quizz.questions[this.currentQuestion]
    const isLastRound =
      this.currentQuestion + 1 === this.opts.quizz.questions.length

    if (isLastRound) {
      this.started = false

      const gameResult: GameResult = {
        id: `${Date.now()}-${nanoid(8)}`,
        subject: this.opts.quizz.subject,
        date: new Date().toISOString(),
        players: this.leaderboard.map((player, index) => ({
          username: player.username,
          avatar: player.avatar,
          points: player.points,
          rank: index + 1,
        })),
        questions: this.questionsHistory,
      }

      // Égalité sur le podium : un duel de départage décide du classement
      // final avant toute émission FINISHED (cf. runTieBreakDuel). Uniquement
      // quand ce quiz décide le classement FINAL — pas entre deux quiz d'une
      // soirée, où le cumul peut encore bouger.
      const tiedGroup =
        (this.opts.isFinalQuiz?.() ?? true)
          ? detectTopTie(this.leaderboard)
          : null

      if (tiedGroup && tiedGroup.length >= 2) {
        void this.runTieBreakDuel(tiedGroup, gameResult)

        return
      }

      this.finalizeGameResult(gameResult, this.leaderboard)

      return
    }

    // Mode rapide : le classement intermédiaire est sauté quoi qu'en dise la
    // question — c'est l'écran le plus long à lire, et le seul but ici est
    // d'enchaîner. Le classement final (isLastRound, traité plus haut) et le
    // podium restent eux inchangés.
    if (!question?.showLeaderboard || this.opts.fastMode) {
      this.tempOldLeaderboard = null
      this.currentQuestion += 1
      void this.newQuestion()

      return
    }

    const oldLeaderboard = this.tempOldLeaderboard ?? this.leaderboard

    const roundLeaderboard = [...this.leaderboard]
      .map((player) => {
        const oldPlayer = oldLeaderboard.find((p) => p.id === player.id)
        const roundPoints = player.points - (oldPlayer?.points ?? 0)

        return { ...player, roundPoints }
      })
      .sort((a, b) => b.roundPoints - a.roundPoints)

    // La room manager inclut la télécommande : jamais de clientId diffusé.
    this.opts.send(this.opts.getManagerId(), STATUS.SHOW_LEADERBOARD, {
      oldLeaderboard: oldLeaderboard.slice(0, 5).map(toPublicPlayer),
      leaderboard: this.leaderboard.slice(0, 5).map(toPublicPlayer),
      roundLeaderboard: roundLeaderboard.slice(0, 5).map(toPublicPlayer),
      totalPlayers: this.leaderboard.length,
      background: question?.background,
      backgroundOpacity: question?.backgroundOpacity,
      elements: question?.elements,
    })

    this.tempOldLeaderboard = null
  }

  // Émission finale (FINISHED côté hôte/joueurs, ou délégation au mode
  // soirée). Point d'entrée UNIQUE vers la fin de partie — utilisé par le
  // chemin normal (showLeaderboard) ET par la résolution du duel de
  // départage, pour ne jamais dupliquer cette logique.
  private finalizeGameResult(
    gameResult: GameResult,
    leaderboard: Player[],
  ): void {
    // Podium diffusé à tous les écrans : sans clientId (jeton de reconnexion).
    const top = leaderboard.slice(0, 3).map(toPublicPlayer)

    // Mode soirée : déléguer sans émettre STATUS.FINISHED — Game.
    // handleEveningQuizFinished() décide lui-même s'il s'agit du dernier quiz.
    if (this.opts.onEveningQuizFinished) {
      this.opts.onEveningQuizFinished(gameResult, leaderboard)

      return
    }

    const base = {
      subject: quizzDisplayName(this.opts.quizz),
      top,
      totalPlayers: leaderboard.length,
      // Thème résolu une seule fois : hôte et joueurs voient le même.
      podiumTheme: resolvePodiumTheme(this.opts.quizz.podiumTheme),
      // Fond du podium "neutre" : couverture du quiz, sinon image du salon.
      coverImage: this.opts.quizz.listingImage || this.opts.quizz.salonImage,
    }

    this.opts.send(this.opts.getManagerId(), STATUS.FINISHED, base)

    leaderboard.forEach((player, index) => {
      this.opts.send(player.id, STATUS.FINISHED, {
        ...base,
        rank: index + 1,
      })
    })

    // Après les émissions : la fin de partie supprime la partie du registre
    // (dispose → les sockets quittent les rooms), le podium doit donc déjà
    // être parti vers l'écran principal et la télécommande.
    this.opts.onGameFinished(gameResult)
  }

  // ── Duel de départage ────────────────────────────────────────────────────

  // Sous-flux AUTONOME (délégué à TieBreakManager), séparé de
  // newQuestion()/selectAnswer() : n'affecte en rien le pipeline de manche
  // normal. `this.started` reste `false` pendant tout le duel (déjà
  // positionné par showLeaderboard juste avant), ce qui bloque
  // nextQuestion()/abortQuestion() comme souhaité.
  private async runTieBreakDuel(
    tiedClientIds: string[],
    gameResult: GameResult,
  ): Promise<void> {
    this.tieBreakInProgress = true

    try {
      const winnerClientId = await this.tieBreak.run(tiedClientIds)

      // Rang corrigé : le vainqueur remonte en tête du groupe ex-æquo dans le
      // classement — sans vainqueur (timeout ou duel impossible), rang partagé
      // assumé, on ne réordonne rien. Tout est indexé par clientId (stable),
      // jamais par id socket (muté à chaque reconnexion).
      if (winnerClientId) {
        const winnerIndex = this.leaderboard.findIndex(
          (p) => p.clientId === winnerClientId,
        )

        if (winnerIndex > -1) {
          // Position de tête du groupe calculée AVANT le retrait du vainqueur
          // (le groupe le contient) : toujours ≤ winnerIndex, jamais -1.
          const firstTiedIndex = this.leaderboard.findIndex((p) =>
            tiedClientIds.includes(p.clientId),
          )
          const [winner] = this.leaderboard.splice(winnerIndex, 1)

          this.leaderboard.splice(firstTiedIndex, 0, winner!)
        }
      }

      // Laisser 3s pour que l'annonce du duel soit visible avant le podium.
      await sleep(3)

      const correctedGameResult: GameResult = {
        ...gameResult,
        players: this.leaderboard.map((player, index) => ({
          username: player.username,
          avatar: player.avatar,
          points: player.points,
          rank: index + 1,
        })),
      }

      this.finalizeGameResult(correctedGameResult, this.leaderboard)
    } finally {
      this.tieBreakInProgress = false
    }
  }

  // Réponse d'un des duellistes — délégué à TieBreakManager ; le statut
  // retourné alimente l'ack client.
  submitTieBreakAnswer(socket: Socket, answerId: number): TieBreakAckStatus {
    return this.tieBreak.submitAnswer(socket, answerId)
  }

  private getQuestionSolutionData(question: Question) {
    switch (question.type) {
      case "mcq":
        return { solutions: question.solutions }

      case "true_false":
        return { solutions: [question.solution] }

      case "open":
        if (
          this.opts.quizz.blindTest &&
          question.filmOnly &&
          question.songTitle
        ) {
          return { correctAnswers: [question.songTitle] }
        }

        return {
          correctAnswers:
            this.opts.quizz.blindTest && question.songTitle
              ? [question.correctAnswers.join(" / "), question.songTitle]
              : question.correctAnswers,
        }

      case "image_sequence":
        return { correctAnswers: question.correctAnswers }

      case "date":
        return { correctYear: question.correctYear }

      case "slider":
        return { correctValue: question.correctValue }

      case "puzzle":
        return { items: question.items }

      case "drop_pin":
        return { zones: question.zones }

      // Les cases justes empruntent le canal `solutions` du QCM : la
      // télécommande et l'écran de résultats les exploitent sans adaptation.
      case "grid":
        return { solutions: question.correctIndexes }

      default:
        return {}
    }
  }
}
