import { EVENTS } from "@rahoot/common/constants"
import {
  DEFAULT_FAST_MODE_INTENSITY,
  type FastModeIntensity,
} from "@rahoot/common/types/fast-mode"
/* eslint-disable max-lines */
import type { GameResult, Player, Quizz } from "@rahoot/common/types/game"
import { SHOP, type PowerUpType } from "@rahoot/common/types/powerup"
import { quizzDisplayName } from "@rahoot/common/utils/quizz-name"
import {
  ROUND_EVENT_TYPE,
  type RoundEventType,
} from "@rahoot/common/types/round-event"
import type {
  AnswerAckStatus,
  BuyPowerUpAck,
  PowerUpUseAck,
  Server,
  Socket,
} from "@rahoot/common/types/game/socket"
import {
  STATUS,
  type Status,
  type StatusDataMap,
} from "@rahoot/common/types/game/status"
import eveningTracker from "@rahoot/socket/services/evening-tracker"
import Config from "@rahoot/socket/services/config"
import manager from "@rahoot/socket/services/manager"
import { CooldownTimer } from "@rahoot/socket/services/game/cooldown-timer"
import { GameLogger } from "@rahoot/socket/services/game/logger"
import { PlayerManager } from "@rahoot/socket/services/game/player-manager"
import { RecoveryLinks } from "@rahoot/socket/services/game/recovery-links"
import {
  isPowerUpType,
  PowerUpManager,
} from "@rahoot/socket/services/game/powerup-manager"
import { RoundManager } from "@rahoot/socket/services/game/round-manager"
import Registry from "@rahoot/socket/services/registry"
import {
  type GameSnapshot,
  SNAPSHOT_VERSION,
  playerToSnapshot,
  snapshotToPlayer,
} from "@rahoot/socket/services/persistence"
import {
  calculateAwards,
  createUniqueInviteCode,
  resolvePodiumTheme,
  toPublicPlayer,
} from "@rahoot/socket/utils/game"
import { v4 as uuid } from "uuid"

const registry = Registry.getInstance()

// Libellés du journal serveur (onglet « Journal » de la télécommande), aligné
// sur le reste des messages de log — eux aussi rédigés en français.
const ROUND_EVENT_LABELS: Record<RoundEventType, string> = {
  [ROUND_EVENT_TYPE.DOUBLE_POINTS]: "Points doublés",
  [ROUND_EVENT_TYPE.SUDDEN_DEATH]: "Mort subite",
}

// Délai avant de retirer du salon un joueur déconnecté. Un téléphone verrouillé
// coupe son socket presque aussitôt, et l'attente du lancement dure souvent
// plusieurs minutes : à 30 s, le joueur perdait sa place et revenait à
// l'accueil. Une partie avec progression ne retire jamais ses joueurs.
const LOBBY_REMOVAL_DELAY_MS = 10 * 60_000

class Game {
  private readonly recoveryLinks = new RecoveryLinks()

  createPlayerRecovery(playerId: string) {
    const player = this.playerManager.findById(playerId)

    if (!player || manager.hasSession(player.clientId)) {
      return undefined
    }

    // Laisser le temps de scanner dans le lobby, même si un retrait différé est
    // déjà armé. Une partie avec progression conserve ses joueurs.
    const timer = this.disconnectTimers.get(playerId)

    if (timer) {
      clearTimeout(timer)
      this.disconnectTimers.set(
        playerId,
        setTimeout(() => {
          this.disconnectTimers.delete(playerId)

          if (!this.hasProgress) {
            this.removePlayer(playerId)
          }
        }, LOBBY_REMOVAL_DELAY_MS),
      )
    }

    return {
      ...this.recoveryLinks.create(player.clientId),
      username: player.username,
    }
  }

  recoverPlayer(token: string) {
    const clientId = this.recoveryLinks.consume(token)

    // Une expulsion ou suppression de joueur invalide aussi la récupération.
    if (
      !clientId ||
      manager.hasSession(clientId) ||
      !this.playerManager.findByClientId(clientId)
    ) {
      return undefined
    }

    return { clientId }
  }
  readonly gameId: string
  readonly inviteCode: string

  private readonly io: Server
  private readonly _manager: {
    id: string
    clientId: string
    connected: boolean
  }
  private readonly playerManager: PlayerManager
  private round: RoundManager
  private readonly cooldown: CooldownTimer
  private readonly logger: GameLogger
  private readonly powerUpManager: PowerUpManager
  private eveningSession: {
    quizIds: string[]
    currentIndex: number
    powerUpsEnabled: boolean
  } | null = null
  private trackedEveningId?: string
  private singleQuizPowerUpsEnabled = false
  private disabledPowerUps: string[] = []
  // Mode sans rapidité : chaque bonne réponse vaut le barème plein, quel que
  // soit le temps de réponse (les égalités restent tranchées par la mort
  // subite du classement final).
  private noSpeedMode = false
  // Mode rapide : enchaînement automatique des questions, sans clic de l'hôte
  // entre elles (quiz de rapidité). Réglé au lancement de la partie.
  private fastMode = false
  private fastModeIntensity: FastModeIntensity = DEFAULT_FAST_MODE_INTENSITY
  // Partie de test créée par un compte invité : seul le mode démo (solo) peut
  // la démarrer — START_GAME est refusé (cf. handlers/game).
  readonly demoOnly: boolean = false
  // Accumulateur des résultats de chaque quiz d'une soirée (persisté dans
  // l'instantané de reprise), sert au calcul des awards "Wrapped" au dernier
  // quiz. Non pertinent hors mode soirée.
  private eveningGameResults: GameResult[] = []
  // Cumul de chaque joueur (par clientId) au début du quiz en cours de la
  // soirée : sert à calculer les points gagnés sur CE quiz (delta affiché par
  // l'interstitiel, résultats archivés par quiz).
  private eveningQuizStartPoints = new Map<string, number>()
  // Partie supprimée du registre : plus aucun timer ne doit tourner.
  private disposed = false

  private readonly disconnectTimers: Map<
    string,
    ReturnType<typeof setTimeout>
  > = new Map()

  private managerDisconnectTimer: ReturnType<typeof setTimeout> | null = null

  // Horodatage de la dernière transition d'avancement acceptée. Sert de verrou
  // anti-double-pilotage : l'écran principal et la télécommande sont tous deux
  // dans la room manager et peuvent émettre la même commande (« suivant »,
  // « voir le classement »). Sans ce garde, deux clics concurrents font sauter
  // une question. 600 ms suffisent : les étapes légitimes sont toujours séparées
  // par plusieurs secondes d'interaction.
  private lastAdvanceAt = 0

  private lastBroadcastStatus: {
    name: Status
    data: StatusDataMap[Status]
  } | null = null
  private managerStatus: {
    name: Status
    data: StatusDataMap[Status]
  } | null = null
  private playerStatus: Map<
    string,
    { name: Status; data: StatusDataMap[Status] }
  > = new Map()

  // Statut sauvegardé avant une pause soirée, restauré tel quel à la reprise.
  private prePauseStatus: { name: Status; data: StatusDataMap[Status] } | null =
    null

  constructor(
    io: Server,
    socket: Socket | null,
    quizz: Quizz,
    options?: {
      powerUpsEnabled?: boolean
      disabledPowerUps?: string[]
      noSpeedMode?: boolean
      fastMode?: boolean
      fastModeIntensity?: FastModeIntensity
      trackedEveningId?: string
      demoOnly?: boolean
      restore?: { gameId: string; inviteCode: string; managerClientId: string }
    },
  ) {
    if (!io) {
      throw new Error("Socket server not initialized")
    }

    const powerUpsEnabled = options?.powerUpsEnabled ?? false
    const restore = options?.restore

    this.io = io
    this.gameId = restore?.gameId ?? uuid()
    this.inviteCode =
      restore?.inviteCode ??
      createUniqueInviteCode((code) =>
        Boolean(registry.getGameByInviteCode(code)),
      )
    this.logger = new GameLogger()
    this._manager = {
      // En restauration : pas de socket, le manager se rebranchera par clientId.
      id: socket?.id ?? "",
      clientId: restore?.managerClientId ?? socket!.handshake.auth.clientId,
      connected: !restore,
    }
    this.singleQuizPowerUpsEnabled = powerUpsEnabled
    this.disabledPowerUps = options?.disabledPowerUps ?? []
    this.noSpeedMode = options?.noSpeedMode ?? false
    this.fastMode = options?.fastMode ?? false
    this.fastModeIntensity =
      options?.fastModeIntensity ?? DEFAULT_FAST_MODE_INTENSITY
    this.demoOnly = options?.demoOnly ?? false
    this.trackedEveningId = options?.trackedEveningId

    this.cooldown = new CooldownTimer(io, this.gameId)
    this.playerManager = new PlayerManager(io, this.gameId)
    this.powerUpManager = new PowerUpManager()

    this.round = this.createRoundManager(quizz, false)

    this.lastBroadcastStatus = {
      name: STATUS.SHOW_ROOM,
      data: {
        text: "game:waitingForPlayers",
        inviteCode: this.inviteCode,
        salonImage: quizz.salonImage || quizz.listingImage,
      },
    }

    // Chemin restauration : aucun socket à rejoindre/notifier ici. La partie
    // attend que l'hôte et les joueurs se reconnectent par clientId.
    if (restore) {
      console.log(`Game restored: ${this.inviteCode} subject: ${quizz.subject}`)

      return
    }

    socket!.join(this.gameId)
    socket!.join(`manager-${this.gameId}`)
    socket!.emit(EVENTS.MANAGER.GAME_CREATED, {
      gameId: this.gameId,
      inviteCode: this.inviteCode,
      salonImage: quizz.salonImage || quizz.listingImage,
    })

    this.logAndEmit("info", `Partie créée — quiz : ${quizz.subject}`)
    console.log(
      `New game created: ${this.inviteCode} subject: ${quizz.subject}`,
    )
  }

  // ── Persistance ──────────────────────────────────────────────────────────────

  serialize(): GameSnapshot {
    const checkpoint = this.round.getCheckpoint()

    return {
      version: SNAPSHOT_VERSION,
      gameId: this.gameId,
      inviteCode: this.inviteCode,
      managerClientId: this._manager.clientId,
      quizz: checkpoint.quizz,
      resumeIndex: checkpoint.resumeIndex,
      questionsHistory: checkpoint.questionsHistory,
      players: this.playerManager
        .getAll()
        .map((p) =>
          playerToSnapshot(p, this.powerUpManager.getPlayerPowerUps(p.id)),
        ),
      eveningSession: this.eveningSession
        ? {
            quizIds: this.eveningSession.quizIds,
            currentIndex: this.eveningSession.currentIndex,
            powerUpsEnabled: this.eveningSession.powerUpsEnabled,
          }
        : null,
      singleQuizPowerUpsEnabled: this.singleQuizPowerUpsEnabled,
      disabledPowerUps: this.disabledPowerUps,
      noSpeedMode: this.noSpeedMode,
      fastMode: this.fastMode,
      fastModeIntensity: this.fastModeIntensity,
      trackedEveningId: this.trackedEveningId,
      demoOnly: this.demoOnly,
      eveningGameResults: this.eveningGameResults,
      eveningQuizStartPoints: Object.fromEntries(this.eveningQuizStartPoints),
      savedAt: Date.now(),
    }
  }

  // Reconstruit une partie depuis un instantané (au démarrage du serveur). Aucun
  // socket : la partie repart en lobby et attend les reconnexions par clientId.
  // Retourne null si l'instantané correspond à une partie déjà terminée.
  static restore(io: Server, snapshot: GameSnapshot): Game | null {
    const totalQuestions = snapshot.quizz.questions.length

    if (totalQuestions === 0 || snapshot.resumeIndex >= totalQuestions) {
      // Partie terminée (ou quiz vide) → rien à reprendre.
      return null
    }

    const game = new Game(io, null, snapshot.quizz, {
      powerUpsEnabled: snapshot.singleQuizPowerUpsEnabled,
      disabledPowerUps: snapshot.disabledPowerUps,
      noSpeedMode: snapshot.noSpeedMode,
      fastMode: snapshot.fastMode,
      fastModeIntensity: snapshot.fastModeIntensity,
      trackedEveningId: snapshot.trackedEveningId,
      demoOnly: snapshot.demoOnly,
      restore: {
        gameId: snapshot.gameId,
        inviteCode: snapshot.inviteCode,
        managerClientId: snapshot.managerClientId,
      },
    })

    // Mode soirée : restaurer la session et recâbler le RoundManager soirée.
    if (snapshot.eveningSession) {
      game.eveningSession = { ...snapshot.eveningSession }
      game.round = game.createRoundManager(snapshot.quizz, true)
    }

    // Joueurs : points/streak/pièces conservés, marqués déconnectés (id
    // placeholder = clientId, remappé à la reconnexion comme l'inventaire).
    const players = snapshot.players.map(snapshotToPlayer)
    game.playerManager.replace(players)

    for (const saved of snapshot.players) {
      game.powerUpManager.setPlayerPowerUps(
        saved.clientId,
        Array.isArray(saved.powerUps) ? saved.powerUps : [],
      )
    }

    // Champs absents des anciens instantanés : valeurs neutres.
    game.eveningGameResults = Array.isArray(snapshot.eveningGameResults)
      ? snapshot.eveningGameResults
      : []
    game.eveningQuizStartPoints = new Map(
      Object.entries(snapshot.eveningQuizStartPoints ?? {}),
    )

    // Progression : on repart à la prochaine question non scorée.
    game.round.restoreCheckpoint({
      resumeIndex: snapshot.resumeIndex,
      questionsHistory: snapshot.questionsHistory,
      leaderboard: [...players].sort((a, b) => b.points - a.points),
    })

    return game
  }

  // ── Factory RoundManager ────────────────────────────────────────────────────

  private createRoundManager(quizz: Quizz, isEvening: boolean): RoundManager {
    return new RoundManager({
      quizz,
      players: this.playerManager,
      cooldown: this.cooldown,
      io: this.io,
      gameId: this.gameId,
      getManagerId: () => this._manager.id,
      broadcast: this.broadcastStatus.bind(this),
      send: this.sendStatus.bind(this),
      onNewQuestion: () => {
        this.playerStatus.clear()
        this.managerStatus = null
      },
      onGameFinished: (result) => {
        Config.saveResult({ ...result, logs: this.logger.getAll() })

        if (this.trackedEveningId) {
          eveningTracker.record(
            this._manager.clientId,
            this.trackedEveningId,
            // L'identité de partie reste stable après un redémarrage, même si
            // le résultat est recalculé avec un nouvel horodatage.
            { ...result, id: this.gameId },
            this.players,
          )
          const evening = eveningTracker.get(this._manager.clientId)

          if (evening) {
            this.io
              .to(`evening-owner-${this._manager.clientId}`)
              .emit(EVENTS.EVENING.STATE, evening)
          }
        }

        if (!isEvening) {
          registry.removeGame(this.gameId)
        }
      },
      onEveningQuizFinished: isEvening
        ? (result, leaderboard) =>
            this.handleEveningQuizFinished(result, leaderboard)
        : undefined,
      // Le duel de départage ne doit trancher que le classement FINAL : partie
      // simple = toujours, soirée = uniquement le dernier quiz (le cumul peut
      // encore bouger avant).
      isFinalQuiz: isEvening
        ? () =>
            !this.eveningSession ||
            this.eveningSession.currentIndex + 1 >=
              this.eveningSession.quizIds.length
        : () => true,
      noSpeedMode: this.noSpeedMode,
      fastMode: this.fastMode,
      fastModeIntensity: this.fastModeIntensity,
      // Power-ups (+ boutique) uniquement quand activés pour la partie
      powerUpManager: this.powerUpsActive ? this.powerUpManager : undefined,
      onCoinsEarned: this.powerUpsActive
        ? (playerId, coins) => {
            this.io.to(playerId).emit(EVENTS.POWER_UP.COINS, { coins })
          }
        : undefined,
    })
  }

  // ── Mode Soirée ─────────────────────────────────────────────────────────────

  // Options nommées plutôt que positionnelles : la liste ne contenait déjà que
  // des booléens interchangeables à l'appel, où une inversion serait passée
  // inaperçue au typage.
  initEveningMode(
    quizIds: string[],
    options?: {
      powerUpsEnabled?: boolean
      disabledPowerUps?: string[]
      noSpeedMode?: boolean
      fastMode?: boolean
      fastModeIntensity?: FastModeIntensity
    },
  ) {
    const powerUpsEnabled = options?.powerUpsEnabled ?? true

    this.eveningSession = { quizIds, currentIndex: 0, powerUpsEnabled }
    this.eveningQuizStartPoints = new Map()
    this.disabledPowerUps = options?.disabledPowerUps ?? []
    this.noSpeedMode = options?.noSpeedMode ?? false
    this.fastMode = options?.fastMode ?? false
    this.fastModeIntensity =
      options?.fastModeIntensity ?? DEFAULT_FAST_MODE_INTENSITY
    const firstQuizz = Config.findQuizzByAnyId(quizIds[0])

    if (!firstQuizz) {
      return
    }

    this.round = this.createRoundManager(firstQuizz, true)
  }

  private get powerUpsActive(): boolean {
    return (
      this.singleQuizPowerUpsEnabled ||
      Boolean(this.eveningSession?.powerUpsEnabled)
    )
  }

  // Points gagnés sur le quiz en cours de la soirée : cumul actuel moins le
  // cumul au début du quiz. Inclut les effets de power-ups (vol, bombe…), que
  // le détail des réponses ne reflète pas.
  private quizPointsOf(player: Player): number {
    return (
      player.points - (this.eveningQuizStartPoints.get(player.clientId) ?? 0)
    )
  }

  private handleEveningQuizFinished(result: GameResult, leaderboard: Player[]) {
    if (!this.eveningSession) {
      return
    }

    // Le résultat archivé d'un quiz de soirée porte les points DE CE QUIZ (et
    // le classement qui en découle), pas le cumul : sinon les statistiques par
    // quiz sont faussées dès le deuxième quiz.
    const quizResult: GameResult = {
      ...result,
      players: leaderboard
        .map((player) => ({
          username: player.username,
          avatar: player.avatar,
          points: this.quizPointsOf(player),
          rank: 0,
        }))
        .sort((a, b) => b.points - a.points)
        .map((player, index) => ({ ...player, rank: index + 1 })),
    }

    Config.saveResult({ ...quizResult, logs: this.logger.getAll() })
    this.eveningGameResults.push(quizResult)

    // Bonus de pièces de fin de quiz (victoire + quiz sans faute)
    this.grantQuizEndCoins(result, leaderboard)

    const { quizIds, currentIndex } = this.eveningSession
    const isLastQuiz = currentIndex + 1 >= quizIds.length
    // Le quiz qui vient de se terminer : `result.subject` est le titre interne
    // (archivage), les écrans joueurs affichent son nom public.
    const finishedQuizz = Config.findQuizzByAnyId(quizIds[currentIndex])
    const finishedName = finishedQuizz
      ? quizzDisplayName(finishedQuizz)
      : result.subject

    if (isLastQuiz) {
      this.finishEvening(leaderboard, finishedName, finishedQuizz)

      return
    }

    this.eveningSession.currentIndex += 1

    this.io.to(this.gameId).emit(EVENTS.EVENING.QUIZ_COMPLETE, {
      quizIndex: currentIndex,
      totalQuizzes: quizIds.length,
      subject: finishedName,
      leaderboard: leaderboard.map((p, i) => ({
        id: p.id,
        username: p.username,
        avatar: p.avatar,
        points: p.points,
        quizPoints: this.quizPointsOf(p),
        rank: i + 1,
      })),
    })

    // Référence du quiz suivant : le cumul de chacun à cet instant.
    this.eveningQuizStartPoints = new Map(
      leaderboard.map((p) => [p.clientId, p.points]),
    )
  }

  // Podium final de la soirée (dernier quiz joué, ou plus aucun quiz jouable) :
  // émis AVANT la suppression de la partie, qui fait quitter les rooms.
  private finishEvening(
    leaderboard: Player[],
    subject: string,
    lastQuizz?: Quizz,
  ) {
    // Thème du podium final de soirée : réglage du dernier quiz joué.
    const data = {
      subject,
      top: leaderboard.slice(0, 3).map(toPublicPlayer),
      totalPlayers: leaderboard.length,
      awards: calculateAwards(this.eveningGameResults, leaderboard),
      podiumTheme: resolvePodiumTheme(lastQuizz?.podiumTheme),
      // Fond du podium "neutre" : couverture du quiz, sinon image du salon.
      coverImage: lastQuizz?.listingImage || lastQuizz?.salonImage,
    }

    this.io.to(`manager-${this.gameId}`).emit(EVENTS.GAME.STATUS, {
      name: STATUS.FINISHED,
      data,
    })

    leaderboard.forEach((player, index) => {
      this.io.to(player.id).emit(EVENTS.GAME.STATUS, {
        name: STATUS.FINISHED,
        data: { ...data, rank: index + 1 },
      })
    })

    // Classement public : jamais de clientId (jeton de reconnexion).
    this.io.to(this.gameId).emit(EVENTS.EVENING.COMPLETE, {
      leaderboard: leaderboard.map((p, i) => ({
        id: p.id,
        username: p.username,
        avatar: p.avatar,
        points: p.points,
        rank: i + 1,
      })),
    })

    this.eveningSession = null
    registry.removeGame(this.gameId)
  }

  startNextEveningQuiz() {
    if (!this.eveningSession) {
      return
    }

    // Garde contre un EVENING.NEXT tardif/dupliqué (countdown auto de
    // l'interstitiel + bouton manuel, potentiellement montés à la fois sur
    // l'écran principal et la télécommande) : si le quiz suivant a déjà été
    // démarré manuellement par l'hôte, ou si un duel de départage est en
    // cours (started=false pendant le duel), on ne doit pas écraser le
    // RoundManager.
    if (this.round.isStarted() || this.round.isTieBreakActive()) {
      return
    }

    const { quizIds } = this.eveningSession
    const playedIndex = this.eveningSession.currentIndex - 1
    let quizz = Config.findQuizzByAnyId(
      quizIds[this.eveningSession.currentIndex],
    )

    // Quiz suivant supprimé/invalide depuis le lancement : on prévient l'hôte
    // et on passe au suivant, au lieu de bloquer la soirée en silence.
    while (!quizz && this.eveningSession.currentIndex < quizIds.length) {
      const missingId = quizIds[this.eveningSession.currentIndex]

      this.logAndEmit("error", `Quiz introuvable, ignoré : ${missingId}`)
      this.io
        .to(`manager-${this.gameId}`)
        .emit(EVENTS.GAME.ERROR_MESSAGE, "errors:evening.quizNotFound")
      this.eveningSession.currentIndex += 1
      quizz = Config.findQuizzByAnyId(
        quizIds[this.eveningSession.currentIndex] ?? "",
      )
    }

    // Plus aucun quiz jouable : la soirée se termine proprement sur le
    // classement cumulé actuel.
    if (!quizz) {
      const lastQuizz = Config.findQuizzByAnyId(quizIds[playedIndex] ?? "")
      const leaderboard = [...this.playerManager.getAll()].sort(
        (a, b) => b.points - a.points,
      )

      this.finishEvening(
        leaderboard,
        lastQuizz ? quizzDisplayName(lastQuizz) : "",
        lastQuizz,
      )

      return
    }

    // Réinitialiser les streaks des joueurs pour le nouveau quiz
    for (const player of this.playerManager.getAll()) {
      player.streak = 0
    }

    this.powerUpManager.resetBetweenQuizzes()
    this.round = this.createRoundManager(quizz, true)

    // Retour à la salle d'attente — permet aux nouveaux joueurs de rejoindre
    // avant le quiz suivant. L'hôte déclenche le départ via MANAGER.START_GAME.
    this.broadcastStatus(STATUS.SHOW_ROOM, {
      text: "game:waitingForPlayers",
      inviteCode: this.inviteCode,
      salonImage: quizz.salonImage ?? quizz.listingImage,
    })
  }

  // Pause soirée : restreinte à l'écran salon (entre deux quiz) pour éviter
  // toute complexité de suspension d'un CooldownTimer en cours — pas de
  // persistance disque du statut de pause (limitation assumée, une pause de
  // quelques minutes ne survit pas à un crash serveur de toute façon).
  pauseGame() {
    if (!this.eveningSession) {
      return
    }

    if (
      !this.lastBroadcastStatus ||
      this.lastBroadcastStatus.name !== STATUS.SHOW_ROOM
    ) {
      return
    }

    this.prePauseStatus = this.lastBroadcastStatus
    this.logAndEmit("info", "Partie mise en pause")
    this.broadcastStatus(STATUS.PAUSED, { text: "game:paused" })
  }

  resumeGame() {
    if (!this.prePauseStatus) {
      return
    }

    const status = this.prePauseStatus
    this.prePauseStatus = null
    this.logAndEmit("info", "Partie reprise")
    this.broadcastStatus(status.name, status.data)

    // SHOW_ROOM n'est rendu que côté manager : sans statut dédié, les
    // téléphones resteraient figés sur l'écran Pause jusqu'au SHOW_START du
    // quiz suivant. On les bascule explicitement en attente.
    for (const player of this.playerManager.getAll()) {
      this.sendStatus(player.id, STATUS.WAIT, {
        text: "game:waitingForPlayers",
      })
    }
  }

  // ── Power-ups / boutique ─────────────────────────────────────────────────────

  // Bonus de pièces de fin de quiz (mode soirée) : le vainqueur et les joueurs
  // ayant réussi le quiz sans faute reçoivent un bonus de pièces.
  private grantQuizEndCoins(result: GameResult, leaderboard: Player[]) {
    if (!this.powerUpsActive) {
      return
    }

    // Gagnant de CE quiz = delta net de points sur `result.questions` (propre
    // à ce quiz). `leaderboard[0]` est le classement CUMULÉ de la soirée : le
    // prendre tel quel créditerait le leader de la soirée même s'il vient de
    // perdre ce quiz-ci.
    const deltaByPlayer = new Map<string, number>()

    for (const q of result.questions) {
      for (const pa of q.playerAnswers) {
        deltaByPlayer.set(
          pa.playerName,
          (deltaByPlayer.get(pa.playerName) ?? 0) + pa.points,
        )
      }
    }

    let winnerUsername: string | null = null
    let winnerDelta = 0

    for (const [username, delta] of deltaByPlayer) {
      if (delta > winnerDelta) {
        winnerDelta = delta
        winnerUsername = username
      }
    }

    const winner = winnerUsername
      ? leaderboard.find((p) => p.username === winnerUsername)
      : undefined

    if (winner) {
      winner.goldCoins = (winner.goldCoins ?? 0) + SHOP.QUIZ_WIN_BONUS
      this.emitCoins(winner)
    }

    // Quiz sans faute : le joueur a marqué des points à chaque question
    const totalQuestions = result.questions.length

    for (const player of leaderboard) {
      const correctAnswers = result.questions.filter((q) =>
        q.playerAnswers.some(
          (a) => a.playerName === player.username && a.points > 0,
        ),
      ).length

      if (totalQuestions > 0 && correctAnswers === totalQuestions) {
        player.goldCoins = (player.goldCoins ?? 0) + SHOP.PERFECT_BONUS
        this.emitCoins(player)
      }
    }
  }

  sendPlayerInventory(playerId: string) {
    if (!this.powerUpsActive) {
      return
    }

    const inventory = this.powerUpManager.getPlayerPowerUps(playerId)
    this.io.to(playerId).emit(EVENTS.POWER_UP.INVENTORY, inventory)

    // Solde de pièces (pour la boutique)
    const player = this.playerManager.findById(playerId)

    if (player) {
      this.emitCoins(player)
    }

    // Plus de rediffusion de la liste des joueurs ici : GET_INVENTORY est
    // demandé à chaque changement de statut, et renvoyer un NEW_PLAYER par
    // joueur faisait N² événements par phase. La liste des cibles est
    // synchronisée une fois à l'inscription (cf. join) et à la reconnexion.
  }

  // Phases où un power-up peut être joué : partie en cours, hors duel de
  // départage (le duel ne doit pas pouvoir être faussé par un vol/une bombe),
  // hors salle d'attente et podium.
  private get canUsePowerUps(): boolean {
    return this.round.isStarted() && !this.round.isTieBreakActive()
  }

  handlePowerUpUsed(
    playerId: string,
    powerUpId: string,
    targetIds?: string[],
  ): PowerUpUseAck {
    if (!this.powerUpsActive) {
      return { ok: false, error: "errors:shop.disabled" }
    }

    if (!this.canUsePowerUps) {
      return { ok: false, error: "errors:powerup.wrongPhase" }
    }

    const players = this.playerManager.getAll()
    const result = this.powerUpManager.usePowerUp(
      players,
      playerId,
      powerUpId,
      targetIds,
    )

    if (!result.success || !result.type) {
      return { ok: false, error: result.error ?? "errors:powerup.notFound" }
    }

    if (result.blockedBy) {
      // L'attaquant et le défenseur sont tous deux prévenus du blocage
      this.io.to([playerId, result.blockedBy]).emit(EVENTS.POWER_UP.BLOCKED, {
        powerUpType: result.type,
        defenderId: result.blockedBy,
      })

      return { ok: true }
    }

    const activatorPlayer = players.find((p) => p.id === playerId)
    this.io.to(this.gameId).emit(EVENTS.POWER_UP.EFFECT, {
      type: result.type,
      activatedBy: playerId,
      activatedByUsername: activatorPlayer?.username,
      affectedPlayers: result.affectedPlayers ?? [],
      ...(result.mirroredTo ? { mirrored: true } : {}),
    })

    // Mettre à jour les points modifiés côté joueurs
    if (result.affectedPlayers && result.affectedPlayers.length > 0) {
      this.playerManager.replace(players)

      for (const affected of result.affectedPlayers) {
        const updated = players.find((p) => p.id === affected.id)

        if (updated) {
          // Informer le manager des nouvelles valeurs de score pour rafraîchissement temps réel
          this.io
            .to(`manager-${this.gameId}`)
            .emit(EVENTS.MANAGER.NEW_PLAYER, toPublicPlayer(updated))
        }
      }
    }

    return { ok: true }
  }

  get eveningTrackingId() {
    return this.trackedEveningId
  }

  get manager() {
    return this._manager
  }

  get players(): Player[] {
    return this.playerManager.getAll()
  }

  get started(): boolean {
    return this.round.isStarted()
  }

  // Vrai dès que des points sont en jeu, y compris quand `started` est faux :
  // partie restaurée après un redéploiement (elle repart non démarrée) ou
  // soirée entre deux quiz. Un joueur d'une telle partie n'est jamais retiré
  // sur simple déconnexion : il perdrait ses points.
  get hasProgress(): boolean {
    return (
      this.started ||
      this.round.getCheckpoint().resumeIndex > 0 ||
      Boolean(this.eveningSession && this.eveningSession.currentIndex > 0)
    )
  }

  // Vrai s'il reste au moins un joueur connecté. Sert de garde au nettoyage des
  // parties « vides » : tant qu'un joueur est connecté (même si l'écran manager
  // a sauté et que la partie est pilotée par la seule télécommande), on ne doit
  // pas détruire la session sous lui.
  get hasConnectedPlayers(): boolean {
    return this.playerManager.getAll().some((p) => p.connected)
  }

  getLogs() {
    return this.logger.getAll()
  }

  // ── Logger ───────────────────────────────────────────────────────────────────

  private logAndEmit(level: "info" | "warn" | "error", message: string) {
    const entry = this.logger.log(level, message)
    this.io.to(`manager-${this.gameId}`).emit(EVENTS.MANAGER.LOG_ENTRY, entry)
  }

  // ── Status broadcasting ──────────────────────────────────────────────────

  private broadcastStatus<T extends Status>(status: T, data: StatusDataMap[T]) {
    const statusData = { name: status, data }
    this.lastBroadcastStatus = statusData
    this.io.to(this.gameId).emit(EVENTS.GAME.STATUS, statusData)
  }

  private sendStatus<T extends Status>(
    target: string,
    status: T,
    data: StatusDataMap[T],
  ) {
    const statusData = { name: status, data }

    if (this._manager.id === target) {
      this.managerStatus = statusData
      this.io.to(`manager-${this.gameId}`).emit(EVENTS.GAME.STATUS, statusData)
    } else {
      this.playerStatus.set(target, statusData)
      this.io.to(target).emit(EVENTS.GAME.STATUS, statusData)
    }
  }

  // ── Player actions ───────────────────────────────────────────────────────────

  join(socket: Socket, username: string, avatar?: string) {
    const joined = this.playerManager.join(socket, username, avatar)

    if (joined.status === "error") {
      return
    }

    if (joined.status === "rejoined") {
      this.remapPlayer(joined.oldId, socket.id)
    }

    this.logAndEmit(
      "info",
      joined.status === "rejoined"
        ? `${joined.player.username} s'est ré-inscrit (points conservés)`
        : `${joined.player.username} a rejoint la partie`,
    )

    // Liste des autres joueurs, envoyée UNE fois au nouvel arrivant (cibles
    // des power-ups) : il n'a pas reçu les NEW_PLAYER des inscrits précédents.
    for (const p of this.playerManager.getAll()) {
      if (p.id !== socket.id) {
        socket.emit(EVENTS.GAME.NEW_PLAYER, {
          id: p.id,
          username: p.username,
          avatar: p.avatar,
        })
      }
    }

    // Arrivée en cours de partie : sans statut, le téléphone restait figé sur
    // l'écran d'inscription jusqu'à la question suivante.
    if (this.started) {
      socket.emit(EVENTS.GAME.TOTAL_PLAYERS, this.playerManager.count())
      this.sendStatus(socket.id, STATUS.WAIT, {
        text: this.round.isQuestionInProgress()
          ? "game:waitingForAnswers"
          : "game:waitingForPlayers",
      })
    }

    // Préchargement anticipé des médias du quiz dans le cache du client
    const mediaUrls = this.round.getMediaUrls()

    if (mediaUrls.length > 0) {
      socket.emit(EVENTS.GAME.MEDIA_PRELOAD, mediaUrls)
    }

    // Boutique activée : on crédite le solde de pièces de départ (le joueur
    // achète ses power-ups au lieu d'en recevoir aléatoirement). Une
    // ré-inscription garde son solde.
    if (this.powerUpsActive) {
      const { player } = joined

      if (joined.status === "joined") {
        player.goldCoins = SHOP.STARTING_COINS
      }

      this.emitCoins(player)
      this.io
        .to(`manager-${this.gameId}`)
        .emit(EVENTS.MANAGER.NEW_PLAYER, toPublicPlayer(player))
    }
  }

  // Bascule tout l'état indexé par id socket d'un joueur vers son nouveau
  // socket (reconnexion ou ré-inscription du même clientId).
  private remapPlayer(oldId: string, newId: string) {
    const timer = this.disconnectTimers.get(oldId)

    if (timer) {
      clearTimeout(timer)
      this.disconnectTimers.delete(oldId)
    }

    // Réponse en cours (sinon non créditée au scoring) et inventaire / effets
    // de power-ups (sinon perdus au moindre blip réseau).
    this.round.remapPlayerAnswer(oldId, newId)
    this.powerUpManager.remap(oldId, newId)

    const status = this.playerStatus.get(oldId)

    if (status) {
      this.playerStatus.delete(oldId)
      this.playerStatus.set(newId, status)
    }
  }

  private emitCoins(player: Player) {
    this.io.to(player.id).emit(EVENTS.POWER_UP.COINS, {
      coins: player.goldCoins ?? 0,
      disabledPowerUps: this.disabledPowerUps,
    })
  }

  // Achat d'un power-up à la boutique (contre des pièces d'or).
  handleBuyPowerUp(playerId: string, type: PowerUpType): BuyPowerUpAck {
    if (!this.powerUpsActive) {
      return { success: false, error: "errors:shop.disabled" }
    }

    // Type hors catalogue (client modifié) : refus explicite au lieu d'une
    // exception au calcul du prix, qui laissait l'ack sans réponse.
    if (!isPowerUpType(type)) {
      return { success: false, error: "errors:shop.unknownItem" }
    }

    if (this.disabledPowerUps.includes(type)) {
      return { success: false, error: "errors:shop.itemDisabled" }
    }

    const player = this.playerManager.findById(playerId)

    if (!player) {
      return { success: false, error: "errors:game.notFound" }
    }

    const result = this.powerUpManager.buyPowerUp(player, type)

    if (!result.success || !result.powerUp) {
      return { success: false, error: result.error }
    }

    // On pousse le power-up acheté (déclenche l'animation d'obtention) + le
    // nouveau solde ; le manager voit le solde à jour sur l'objet joueur.
    this.io.to(playerId).emit(EVENTS.POWER_UP.EARNED, result.powerUp)
    this.emitCoins(player)
    this.io
      .to(`manager-${this.gameId}`)
      .emit(EVENTS.MANAGER.NEW_PLAYER, toPublicPlayer(player))

    return { success: true }
  }

  kickPlayer(socket: Socket, playerId: string) {
    const player = this.playerManager.findById(playerId)

    if (this.playerManager.kick(socket, playerId)) {
      this.playerStatus.delete(playerId)
      this.logAndEmit("warn", `${player?.username ?? playerId} a été expulsé`)
      // L'expulsé était peut-être le dernier à ne pas avoir répondu.
      this.round.checkEarlyEnd()
    }
  }

  // Durée réelle d'une vidéo remontée par l'écran principal : la manche en
  // cours est étendue si le média dépasse le temps imparti.
  extendRoundForMedia(duration: number): boolean {
    return this.round.extendForMedia(duration)
  }

  // ── Reconnect ────────────────────────────────────────────────────────────────

  reconnect(socket: Socket) {
    const { clientId } = socket.handshake.auth

    if (this._manager.clientId === clientId) {
      this.reconnectManager(socket)

      return
    }

    this.reconnectPlayer(socket)
  }

  // Reconnexion depuis un appareil tiers authentifié (télécommande)
  reconnectRemote(socket: Socket) {
    // La télécommande prend le relais : si un reset « écran principal absent »
    // était armé (salon, partie non démarrée), on l'annule — la partie est
    // pilotée, elle ne doit pas se fermer toute seule.
    this.cancelManagerReset()

    socket.join(this.gameId)
    socket.join(`manager-${this.gameId}`)

    const status = this.managerStatus ??
      this.lastBroadcastStatus ?? {
        name: STATUS.SHOW_ROOM,
        data: {
          text: "game:waitingForPlayers",
          inviteCode: this.inviteCode,
        },
      }

    const endsAt = this.cooldown.getEndsAt()
    const startedAt = this.cooldown.getStartedAt()

    socket.emit(EVENTS.MANAGER.SUCCESS_RECONNECT, {
      gameId: this.gameId,
      inviteCode: this.inviteCode,
      currentQuestion: this.round.getReconnectInfo(),
      status,
      timer: this.cooldown.getTimeRemaining(),
      endsAt: endsAt > 0 ? endsAt : undefined,
      startedAt: startedAt > 0 ? startedAt : undefined,
      totalAnswered: this.round.getAnswersCount(),
      answeredPlayerIds: this.round.getAnsweredPlayerIds(),
      players: this.playerManager.getAll().map(toPublicPlayer),
      armedRoundEvent: this.round.getArmedRoundEvent(),
      isEveningMode: Boolean(this.eveningSession),
    })

    // Envoyer l'historique des logs à la télécommande qui vient de se connecter
    for (const entry of this.logger.getAll()) {
      socket.emit(EVENTS.MANAGER.LOG_ENTRY, entry)
    }

    registry.reactivateGame(this.gameId)
    this.logAndEmit("info", "Télécommande connectée")
    console.log(`Remote control connected to game ${this.inviteCode}`)
  }

  private reconnectManager(socket: Socket) {
    const newSocketId = socket.id
    const oldSocketId = this._manager.id

    if (this._manager.connected && oldSocketId !== newSocketId) {
      console.log(
        `[TAKEOVER] Manager takeover: ${oldSocketId} -> ${newSocketId}`,
      )
      const oldSocket = this.io.sockets.sockets.get(oldSocketId)

      if (oldSocket) {
        // Même logique que pour le joueur : reconnexion du même clientId, on
        // évite le RESET qui éjecterait l'écran manager légitime.
        oldSocket.disconnect()
      }
    }

    this.cancelManagerReset()

    socket.join(this.gameId)
    socket.join(`manager-${this.gameId}`)
    this._manager.id = newSocketId
    this._manager.connected = true

    const status = this.managerStatus ??
      this.lastBroadcastStatus ?? {
        name: STATUS.SHOW_ROOM,
        data: {
          text: "game:waitingForPlayers",
          inviteCode: this.inviteCode,
        },
      }

    const endsAt = this.cooldown.getEndsAt()
    const startedAt = this.cooldown.getStartedAt()

    socket.emit(EVENTS.MANAGER.SUCCESS_RECONNECT, {
      gameId: this.gameId,
      inviteCode: this.inviteCode,
      currentQuestion: this.round.getReconnectInfo(),
      status,
      timer: this.cooldown.getTimeRemaining(),
      endsAt: endsAt > 0 ? endsAt : undefined,
      startedAt: startedAt > 0 ? startedAt : undefined,
      totalAnswered: this.round.getAnswersCount(),
      answeredPlayerIds: this.round.getAnsweredPlayerIds(),
      players: this.playerManager.getAll().map(toPublicPlayer),
      armedRoundEvent: this.round.getArmedRoundEvent(),
      isEveningMode: Boolean(this.eveningSession),
    })
    socket.emit(EVENTS.GAME.TOTAL_PLAYERS, this.playerManager.count())

    // Envoyer l'historique des logs au manager qui vient de se reconnecter
    for (const entry of this.logger.getAll()) {
      socket.emit(EVENTS.MANAGER.LOG_ENTRY, entry)
    }

    registry.reactivateGame(this.gameId)
    this.logAndEmit("info", "Manager reconnecté")
    console.log(`Manager reconnected to game ${this.inviteCode}`)
  }

  private reconnectPlayer(socket: Socket) {
    const { clientId } = socket.handshake.auth
    const player = this.playerManager.findByClientId(clientId)
    const newSocketId = socket.id

    console.log(
      `[RECONNECT_START] clientId=${clientId.substring(0, 8)} newSocket=${newSocketId}`,
    )

    if (!player) {
      console.warn(
        `[RECONNECT_REJECT] Player not found for clientId=${clientId}`,
      )
      socket.emit(EVENTS.GAME.RESET, "errors:game.notFound")

      return
    }

    const oldSocketId = player.id
    const isTimerActive = this.disconnectTimers.has(oldSocketId)

    console.log(
      `[RECONNECT_TRACE] player=${player.username} oldSocket=${oldSocketId} connected=${player.connected} timerActive=${isTimerActive}`,
    )

    if (player.connected && oldSocketId !== newSocketId) {
      console.log(
        `[TAKEOVER] Triggered for ${player.username} (${oldSocketId} -> ${newSocketId})`,
      )
      const oldSocket = this.io.sockets.sockets.get(oldSocketId)

      if (oldSocket) {
        console.log(`[TAKEOVER] Disconnecting old socket ${oldSocketId}`)
        // Pas de GAME.RESET ici : c'est le MÊME clientId qui se reconnecte (même
        // navigateur après un blip réseau). Émettre RESET renvoyait le joueur à
        // l'accueil = « déco sauvage ». On coupe juste le socket orphelin.
        // Déconnexion EXPLICITE (sans fermer le transport) : le client reçoit
        // « io server disconnect » et ne se reconnecte pas tout seul. Avec
        // disconnect(true), il voyait une coupure réseau, se reconnectait et
        // reprenait la session : deux onglets du même joueur se la volaient
        // en boucle (14 reprises en 10 s mesurées, cf. test e2e 18).
        oldSocket.disconnect()
      } else {
        console.log(
          `[TAKEOVER] Old socket ${oldSocketId} already gone from memory`,
        )
      }
    }

    if (isTimerActive) {
      clearTimeout(this.disconnectTimers.get(oldSocketId))
      this.disconnectTimers.delete(oldSocketId)
      console.log(`[RECONNECT_TIMER] Cancelled grace period for ${oldSocketId}`)
    }

    socket.join(this.gameId)
    this.playerManager.updateSocketId(oldSocketId, newSocketId)
    // Réassocier une éventuelle réponse en attente au nouveau socket id, sinon
    // le joueur reconnecté n'est pas crédité au scoring (cf. questions ouvertes
    // et leur fenêtre de repêchage).
    this.round.remapPlayerAnswer(oldSocketId, newSocketId)
    // Idem pour l'inventaire de power-ups + effets actifs (indexés socket id),
    // sinon les power-ups achetés sont perdus au moindre blip réseau.
    this.powerUpManager.remap(oldSocketId, newSocketId)
    player.connected = true
    // De retour avant d'avoir répondu : annule le délai de grâce éventuel.
    this.round.checkEarlyEnd()

    const MANAGER_ONLY_STATUSES: Status[] = [
      STATUS.SHOW_ROOM,
      STATUS.SHOW_LEADERBOARD,
    ]
    const playerSpecific = this.playerStatus.get(oldSocketId)
    const liveStatus = (() => {
      const last = this.lastBroadcastStatus

      if (!last || MANAGER_ONLY_STATUSES.includes(last.name)) {
        return {
          name: STATUS.WAIT,
          data: {
            text: this.started
              ? "game:waitingForAnswers"
              : "game:waitingForPlayers",
          },
        } as const
      }

      return last
    })()
    const status = playerSpecific ?? liveStatus

    if (this.playerStatus.has(oldSocketId)) {
      const oldStatus = this.playerStatus.get(oldSocketId)!
      this.playerStatus.delete(oldSocketId)
      this.playerStatus.set(newSocketId, oldStatus)
    }

    const playerAnswer = this.round.getPlayerAnswer(newSocketId)
    const endsAt = this.cooldown.getEndsAt()
    const startedAt = this.cooldown.getStartedAt()

    console.log(
      `[RECONNECT_SUCCESS] Emitting SUCCESS_RECONNECT to ${newSocketId} (hasAnswered=${Boolean(playerAnswer)})`,
    )
    socket.emit(EVENTS.PLAYER.SUCCESS_RECONNECT, {
      gameId: this.gameId,
      currentQuestion: this.round.getReconnectInfo(),
      status,
      timer: this.cooldown.getTimeRemaining(),
      endsAt: endsAt > 0 ? endsAt : undefined,
      startedAt: startedAt > 0 ? startedAt : undefined,
      hasAnswered: Boolean(playerAnswer),
      submittedAnswer: playerAnswer
        ? (playerAnswer.answerIds ??
          playerAnswer.answerId ??
          playerAnswer.textAnswer ??
          playerAnswer.numberAnswer ??
          playerAnswer.orderAnswer)
        : undefined,
      player: {
        username: player.username,
        avatar: player.avatar,
        points: player.points,
      },
      players: this.playerManager.getAll().map((p) => ({
        id: p.id,
        username: p.username,
        avatar: p.avatar,
      })),
    })

    socket.emit(EVENTS.GAME.TOTAL_PLAYERS, this.playerManager.count())
    // Actualiser l'identifiant utilisé par les actions de la télécommande.
    this.io
      .to(`manager-${this.gameId}`)
      .emit(EVENTS.MANAGER.REMOVE_PLAYER, oldSocketId)
    this.io
      .to(`manager-${this.gameId}`)
      .emit(EVENTS.MANAGER.NEW_PLAYER, toPublicPlayer(player))
    this.logAndEmit("info", `${player.username} reconnecté`)

    // Préchargement anticipé des médias pour le joueur reconnecté
    const mediaUrls = this.round.getMediaUrls()

    if (mediaUrls.length > 0) {
      socket.emit(EVENTS.GAME.MEDIA_PRELOAD, mediaUrls)
    }

    if (this.powerUpsActive) {
      this.sendPlayerInventory(newSocketId)
    }

    console.log(
      `[RECONNECT_FINISH] ${player.username} session restored on ${newSocketId}`,
    )
  }

  // ── Disconnect helpers ───────────────────────────────────────────────────────

  setManagerDisconnected() {
    this._manager.connected = false
    this.logAndEmit("warn", "Manager déconnecté — en attente de reconnexion")
    console.log(`[DISCONNECT] Manager déconnecté game=${this.inviteCode}`)
  }

  scheduleManagerReset() {
    if (this.managerDisconnectTimer) {
      return
    }

    this.logAndEmit(
      "warn",
      "Manager absent — reset dans 30s si pas de reconnexion",
    )
    console.log(
      `[DISCONNECT] Manager game=${this.inviteCode} → grace period 30s avant reset joueurs`,
    )

    this.managerDisconnectTimer = setTimeout(() => {
      this.managerDisconnectTimer = null

      // Ne JAMAIS détruire la session s'il reste des joueurs connectés : l'hôte
      // peut piloter la partie depuis la télécommande pendant que l'écran
      // principal est tombé. Détruire ici éjecterait tout le monde alors que la
      // soirée est bien vivante. Le nettoyage des parties réellement abandonnées
      // reste assuré par le cleanup « empty games » (5 min, même garde).
      if (this.hasConnectedPlayers) {
        this.logAndEmit(
          "warn",
          "Écran principal absent mais joueurs connectés — session conservée",
        )
        console.log(
          `[TIMEOUT] Manager game=${this.inviteCode} → joueurs présents, reset annulé`,
        )

        return
      }

      this.logAndEmit(
        "error",
        "Manager non reconnecté après 30s — session fermée",
      )
      console.log(
        `[TIMEOUT] Manager game=${this.inviteCode} → reset après 30s sans reconnexion`,
      )
      this.abortCooldown()
      this.io
        .to(this.gameId)
        .emit(EVENTS.GAME.RESET, "game.managerDisconnected")
      registry.removeGame(this.gameId)
    }, 30_000)
  }

  cancelManagerReset() {
    if (this.managerDisconnectTimer) {
      clearTimeout(this.managerDisconnectTimer)
      this.managerDisconnectTimer = null
      console.log(
        `[RECONNECT] Manager game=${this.inviteCode} → timer reset annulé`,
      )
    }
  }

  removePlayer(socketId: string): Player | undefined {
    const player = this.playerManager.remove(socketId)

    if (player) {
      // Purge de l'inventaire / effets / wins pour éviter les entrées orphelines.
      this.powerUpManager.removePlayer(socketId)
      this.io
        .to(`manager-${this.gameId}`)
        .emit(EVENTS.MANAGER.REMOVE_PLAYER, player.id)
      this.io.to(this.gameId).emit(EVENTS.GAME.REMOVE_PLAYER, player.id)
      this.playerManager.broadcastCount()
      this.round.checkEarlyEnd()
      this.logAndEmit(
        "warn",
        `${player.username} retiré (absent du salon depuis 10 min)`,
      )
      console.log(
        `[REMOVE] ${player.username} supprimé définitivement game=${this.inviteCode} joueurs restants=${this.playerManager.count()}`,
      )
    }

    return player
  }

  setPlayerDisconnected(socketId: string) {
    const player = this.playerManager.findById(socketId)

    this.logAndEmit("warn", `${player?.username ?? "?"} déconnecté`)
    console.log(
      `[DISCONNECT] socket=${socketId} joueur=${player?.username ?? "?"} game=${this.inviteCode} (partie en cours)`,
    )
    this.playerManager.setDisconnected(socketId)
    this.playerManager.broadcastCount()
    // Si tous les autres ont répondu, arme le délai de grâce du déconnecté.
    this.round.checkEarlyEnd()
  }

  schedulePlayerRemoval(socketId: string) {
    const player = this.playerManager.findById(socketId)

    if (!player) {
      console.log(
        `[DISCONNECT] socket=${socketId} - joueur introuvable game=${this.inviteCode}`,
      )

      return
    }

    this.logAndEmit(
      "warn",
      `${player.username} déconnecté — place gardée 10 min`,
    )
    console.log(
      `[DISCONNECT] ${player.username} (${player.clientId.substring(0, 8)}) socket=${socketId} game=${this.inviteCode} → place gardée 10 min`,
    )

    this.playerManager.setDisconnected(socketId)
    this.playerManager.broadcastCount()
    this.round.checkEarlyEnd()

    const timer = setTimeout(
      () => {
        this.disconnectTimers.delete(socketId)

        if (this.hasProgress) {
          return
        }

        const removed = this.removePlayer(socketId)

        if (removed) {
          console.log(
            `[TIMEOUT] ${removed.username} supprimé après 10 min sans reconnexion game=${this.inviteCode}`,
          )
        }
      },
      Math.max(
        LOBBY_REMOVAL_DELAY_MS,
        this.recoveryLinks.expiresAt(player.clientId) - Date.now(),
      ),
    )

    this.disconnectTimers.set(socketId, timer)
  }

  // ── Game flow ────────────────────────────────────────────────────────────────

  abortCooldown() {
    this.cooldown.abort()
  }

  async start(socket: Socket) {
    this.logAndEmit("info", "Démarrage de la partie")
    await this.round.start(socket)
  }

  async startDemo(socket: Socket) {
    this.logAndEmit("info", "Démarrage en mode démo")
    this.trackedEveningId = undefined
    this.round.setDemoMode(true)
    await this.round.start(socket)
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
    return this.round.selectAnswer(socket, payload)
  }

  submitTieBreakAnswer(socket: Socket, answerId: number) {
    return this.round.submitTieBreakAnswer(socket, answerId)
  }

  // Verrou anti-double-pilotage partagé par toutes les transitions d'avancement.
  // Retourne false (et ignore l'action) si une transition a déjà été acceptée il
  // y a moins de 600 ms, quelle que soit la source (écran principal ou
  // télécommande).
  private acceptAdvance(): boolean {
    const now = Date.now()

    if (now - this.lastAdvanceAt < 600) {
      return false
    }

    this.lastAdvanceAt = now

    return true
  }

  nextRound(socket: Socket) {
    if (!this.acceptAdvance()) {
      return
    }

    this.round.nextQuestion(socket)
  }

  abortRound(socket: Socket) {
    this.logAndEmit("warn", "Question interrompue par le manager")
    this.round.abortQuestion(socket)
  }

  armRoundEvent(eventType: RoundEventType | null) {
    this.round.armRoundEvent(eventType)
    this.logAndEmit(
      "info",
      eventType
        ? `Événement armé pour la prochaine question : ${ROUND_EVENT_LABELS[eventType]}`
        : "Événement de manche annulé",
    )
    this.io
      .to(`manager-${this.gameId}`)
      .emit(EVENTS.MANAGER.ROUND_EVENT_ARMED, { eventType })
  }

  setAnswerVideoExpanded(expanded: boolean, questionNumber: number): boolean {
    if (
      this.managerStatus?.name !== STATUS.SHOW_RESPONSES ||
      questionNumber !== this.round.getReconnectInfo().current
    ) {
      return false
    }

    const data = this.managerStatus.data as StatusDataMap["SHOW_RESPONSES"]

    if (!data.answerReveal?.enabled || !data.answerReveal.videoId) {
      return false
    }

    // L'état appartient à cette réponse : synchronisé avec les télécommandes
    // et restauré à la reconnexion, remplacé au prochain écran du jeu.
    this.sendStatus(this._manager.id, STATUS.SHOW_RESPONSES, {
      ...data,
      answerVideoExpanded: expanded,
    })

    return true
  }

  showLeaderboard() {
    if (!this.acceptAdvance()) {
      return
    }

    // Garde contre un déclenchement manager/télécommande pendant qu'une
    // question est en cours de préparation/diffusion (avancerait l'index sans
    // que la question courante ait été jouée). Posé ici plutôt que dans
    // RoundManager.showLeaderboard() : cette méthode-là est aussi appelée en
    // interne (fin de quiz sur un slide titre) pendant que
    // questionInProgress est encore vrai, et ce chemin-là doit rester libre.
    if (this.round.isQuestionInProgress()) {
      return
    }

    this.round.showLeaderboard()
  }

  validateOpenAnswer(text: string) {
    this.round.validateOpenAnswer(text)
  }

  invalidateOpenAnswer(text: string) {
    this.round.invalidateOpenAnswer(text)
  }

  finalizeOpenAnswers() {
    this.round.finalizeOpenAnswers()
  }

  endGame() {
    this.logAndEmit("warn", "Session fermée manuellement par le manager")
    console.log(`[END_GAME] Force closing session game=${this.inviteCode}`)
    this.io
      .to(this.gameId)
      .emit(EVENTS.GAME.RESET, "game:sessionClosedByManager")
    // RemoveGame appelle dispose() : cooldown, timers et rooms sont libérés.
    registry.removeGame(this.gameId)
  }

  // Vrai si la partie a encore une raison d'exister quand son hôte en crée une
  // autre : des joueurs inscrits, ou une soirée déjà entamée (entre deux quiz,
  // `started` est faux mais la soirée continue).
  get isWorthKeeping(): boolean {
    return (
      this.playerManager.count() > 0 ||
      Boolean(this.eveningSession && this.eveningSession.currentIndex > 0)
    )
  }

  // Libère TOUT ce qui fait vivre la partie en mémoire. Appelé par
  // Registry.removeGame (unique point de suppression) : sans cela, le cooldown
  // et les timers de déconnexion d'une partie supprimée continuaient de
  // tourner (et de retenir la partie via leurs closures). Idempotent.
  dispose() {
    if (this.disposed) {
      return
    }

    this.disposed = true
    this.round.stop()
    this.cooldown.abort()
    this.cancelManagerReset()

    for (const timer of this.disconnectTimers.values()) {
      clearTimeout(timer)
    }

    this.disconnectTimers.clear()
    // Plus aucun appareil ne doit recevoir les émissions de cette partie.
    this.io.in(this.gameId).socketsLeave(this.gameId)
    this.io.in(`manager-${this.gameId}`).socketsLeave(`manager-${this.gameId}`)
  }
}

export default Game
