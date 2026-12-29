import {
  MEDIA_TYPES,
  PODIUM_THEME_NEUTRAL,
  PODIUM_THEMES,
} from "@rahoot/common/constants"
import {
  MAX_MCQ_ANSWERS,
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
} from "@rahoot/common/utils/question-layout"
import { z } from "zod"

export const questionMediaValidator = z.object({
  type: z
    .enum([MEDIA_TYPES.IMAGE, MEDIA_TYPES.VIDEO, MEDIA_TYPES.AUDIO])
    .optional(),
  url: z.string().min(1),
})

const slideElementBaseValidator = z.object({
  id: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  rotation: z.number(),
  opacity: z.number(),
  isLocked: z.boolean().optional(),
  name: z.string().optional(),
})

const textElementValidator = slideElementBaseValidator.extend({
  type: z.literal("text"),
  text: z.string(),
  fontSize: z.number(),
  fontFamily: z.string(),
  fontStyle: z.string(),
  textDecoration: z.string(),
  fill: z.string(),
  align: z.enum(["left", "center", "right"]),
  textBackground: z.string().optional(),
  stroke: z.string().optional(),
  strokeWidth: z.number().optional(),
})

const shapeElementValidator = slideElementBaseValidator.extend({
  type: z.literal("shape"),
  shapeType: z.enum(["rect", "circle", "triangle", "star"]),
  fill: z.string(),
  cornerRadius: z.number().optional(),
  stroke: z.string().optional(),
  strokeWidth: z.number().optional(),
})

const imageElementValidator = slideElementBaseValidator.extend({
  type: z.literal("image"),
  url: z.string(),
})

const youtubeElementValidator = slideElementBaseValidator.extend({
  type: z.literal("youtube"),
  videoId: z.string(),
  autoplay: z.boolean(),
  mute: z.boolean(),
  loop: z.boolean(),
  controls: z.boolean(),
  startTime: z.number(),
  endTime: z.number(),
})

export const slideElementValidator = z.discriminatedUnion("type", [
  textElementValidator,
  shapeElementValidator,
  imageElementValidator,
  youtubeElementValidator,
])

const slideBackgroundValidator = z.object({
  type: z.enum(["color", "image"]),
  value: z.string(),
})

export const answerRevealValidator = z.object({
  enabled: z.boolean(),
  image: z.string().optional(),
  videoId: z.string().optional(),
  text: z.string().optional(),
})

// Boîte de mise en page libre (repère 1920×1080). Bornes larges : une boîte
// peut déborder de la diapositive, mais pas au point de devenir aberrante.
const layoutColorValidator = z.string().trim().min(1).max(64)

export const questionLayoutBoxValidator = z.object({
  x: z
    .number()
    .min(-SLIDE_WIDTH)
    .max(SLIDE_WIDTH * 2),
  y: z
    .number()
    .min(-SLIDE_WIDTH)
    .max(SLIDE_WIDTH * 2),
  width: z
    .number()
    .positive()
    .max(SLIDE_WIDTH * 2),
  height: z
    .number()
    .positive()
    .max(SLIDE_HEIGHT * 2),
  fill: layoutColorValidator.optional(),
  textColor: layoutColorValidator.optional(),
  fontSize: z.number().min(8).max(300).optional(),
})

export const questionLayoutValidator = z.object({
  title: questionLayoutBoxValidator.optional(),
  answers: z.array(questionLayoutBoxValidator).max(MAX_MCQ_ANSWERS).optional(),
})

const fontFamilyValidator = z.string().trim().min(1).max(100)

const difficultyValidator = z.enum(["easy", "medium", "hard", "expert"])

const baseQuestionValidator = z.object({
  question: z.string().trim().min(1, "errors:quizz.questionEmpty"),
  difficulty: difficultyValidator.optional(),
  media: questionMediaValidator.optional(),
  background: slideBackgroundValidator.optional(),
  backgroundOpacity: z.number().min(0).max(1).optional(),
  elements: z.array(slideElementValidator).optional(),
  audio: z.string().optional(),
  showLeaderboard: z.boolean().optional(),
  answerReveal: answerRevealValidator.optional(),
  suddenDeath: z.boolean().optional(),
  cooldown: z.number().int().min(3).max(15),
  // 600s (10 min) et non 120s : une manche peut être calée sur la durée d'une
  // vidéo YouTube (cf. resolveRoundDuration). Le champ de saisie manuelle de
  // l'éditeur reste borné à 120s ; ce plafond ne sert qu'aux durées dérivées
  // d'un média.
  time: z.number().int().min(5).max(600),
  revelationEnabled: z.boolean().optional(),
  revealDuration: z.number().int().min(3).max(120).optional(),
  gridCols: z.number().int().min(2).max(30).optional(),
  gridRows: z.number().int().min(2).max(30).optional(),
  revelationStyle: z.string().optional(),
  pointsMultiplier: z.number().min(0.1).max(10).optional(),
  layout: questionLayoutValidator.optional(),
  fontFamily: fontFamilyValidator.optional(),
})

const mcqValidator = baseQuestionValidator.extend({
  type: z.literal("mcq"),
  answers: z
    .array(z.string().trim().min(1, "errors:quizz.answerEmpty"))
    .min(2, "errors:quizz.tooFewAnswers")
    .max(4, "errors:quizz.tooManyAnswers"),
  solutions: z
    .union([z.number().int().min(0), z.array(z.number().int().min(0)).min(1)])
    .transform((v) => (Array.isArray(v) ? v : [v])),
})

const trueFalseValidator = baseQuestionValidator.extend({
  type: z.literal("true_false"),
  solution: z.union([z.literal(0), z.literal(1)]),
})

const openValidator = baseQuestionValidator
  .extend({
    type: z.literal("open"),
    filmOnly: z.boolean().optional(),
    songTitle: z
      .string()
      .trim()
      .min(1, "errors:quizz.answerEmpty")
      .max(500)
      .optional(),
    correctAnswers: z.array(
      z.string().trim().min(1, "errors:quizz.answerEmpty"),
    ),
  })
  .refine(
    (q) => (q.filmOnly ? Boolean(q.songTitle) : q.correctAnswers.length > 0),
    { path: ["correctAnswers"], message: "errors:quizz.tooFewCorrectAnswers" },
  )

const imageSequenceValidator = baseQuestionValidator.extend({
  type: z.literal("image_sequence"),
  images: z.array(z.string().min(1)).min(1, "errors:quizz.tooFewImages"),
  correctAnswers: z
    .array(z.string().trim().min(1, "errors:quizz.answerEmpty"))
    .min(1, "errors:quizz.tooFewCorrectAnswers"),
  imageInterval: z.number().int().min(2).max(60).optional(),
})

const dateValidator = baseQuestionValidator.extend({
  type: z.literal("date"),
  correctYear: z.number().int().min(-9999).max(2200),
  tolerance: z.number().int().min(1),
  minYear: z.number().int().optional(),
  maxYear: z.number().int().optional(),
})

const sliderValidator = baseQuestionValidator.extend({
  type: z.literal("slider"),
  correctValue: z.number(),
  min: z.number(),
  max: z.number(),
  tolerance: z.number().min(0),
})

const puzzleValidator = baseQuestionValidator.extend({
  type: z.literal("puzzle"),
  items: z
    .array(z.string().trim().min(1, "errors:quizz.answerEmpty"))
    .min(2, "errors:quizz.tooFewAnswers"),
})

const dropPinPointValidator = z.object({
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
})

const dropPinZoneValidator = z.object({
  id: z.string(),
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  width: z.number().min(0).max(100),
  height: z.number().min(0).max(100),
  label: z.string(),
  isCorrect: z.boolean(),
  // Absent sur les quiz créés avant les formes : la zone reste un point avec
  // rayon de tolérance (cf. common/utils/drop-pin).
  shape: z.enum(["rect", "ellipse", "polygon"]).optional(),
  points: z.array(dropPinPointValidator).optional(),
})

const dropPinValidator = baseQuestionValidator.extend({
  type: z.literal("drop_pin"),
  pinImage: z.string().min(1),
  zones: z.array(dropPinZoneValidator).min(1),
})

const gridCellValidator = z.object({
  image: z.string(),
  label: z.string().optional(),
})

const gridValidator = baseQuestionValidator.extend({
  type: z.literal("grid"),
  cellsPerRow: z.number().int().min(2).max(6),
  cells: z.array(gridCellValidator).min(2).max(36),
  correctIndexes: z.array(z.number().int().min(0)).min(1),
})

const titleValidator = z.object({
  type: z.literal("title"),
  question: z.string().optional().default(""),
  difficulty: difficultyValidator.optional(),
  media: questionMediaValidator.optional(),
  background: slideBackgroundValidator.optional(),
  backgroundOpacity: z.number().min(0).max(1).optional(),
  elements: z.array(slideElementValidator).optional(),
  audio: z.string().optional(),
  showLeaderboard: z.boolean().optional(),
  cooldown: z.number().int().min(3).max(120),
  // 600s (10 min) et non 120s : une manche peut être calée sur la durée d'une
  // vidéo YouTube (cf. resolveRoundDuration). Le champ de saisie manuelle de
  // l'éditeur reste borné à 120s ; ce plafond ne sert qu'aux durées dérivées
  // d'un média.
  time: z.number().int().min(5).max(600),
  revelationEnabled: z.boolean().optional(),
  revealDuration: z.number().int().min(3).max(120).optional(),
  gridCols: z.number().int().min(2).max(30).optional(),
  gridRows: z.number().int().min(2).max(30).optional(),
  revelationStyle: z.string().optional(),
  pointsMultiplier: z.number().min(0.1).max(10).optional(),
  // Slide titre : pas de titre ni de réponses affichés, mais la police et la
  // mise en page sont conservées (changement de type aller-retour).
  layout: questionLayoutValidator.optional(),
  fontFamily: fontFamilyValidator.optional(),
})

const legacyMcqValidator = baseQuestionValidator
  .extend({
    answers: z
      .array(z.string().trim().min(1, "errors:quizz.answerEmpty"))
      .min(2, "errors:quizz.tooFewAnswers")
      .max(4, "errors:quizz.tooManyAnswers"),
    solutions: z
      .union([z.number().int().min(0), z.array(z.number().int().min(0)).min(1)])
      .transform((v) => (Array.isArray(v) ? v : [v])),
  })
  .transform((v) => ({ ...v, type: "mcq" as const }))

export const questionValidator = z.preprocess(
  (val) => {
    if (typeof val === "object" && val !== null && !("type" in val)) {
      return { ...val, type: "mcq" }
    }

    return val
  },
  z
    .discriminatedUnion("type", [
      mcqValidator,
      trueFalseValidator,
      openValidator,
      imageSequenceValidator,
      dateValidator,
      sliderValidator,
      puzzleValidator,
      dropPinValidator,
      gridValidator,
      titleValidator,
    ])
    .superRefine((q, ctx) => {
      const issue = (message: string, path: (string | number)[]) =>
        ctx.addIssue({ code: "custom", message, path })

      if (
        q.type === "mcq" &&
        (q.solutions.some((i) => i >= q.answers.length) ||
          new Set(q.solutions).size !== q.solutions.length)
      ) {
        issue(
          "Les bonnes réponses doivent correspondre aux propositions, sans doublons.",
          ["solutions"],
        )
      }

      if (q.type === "grid") {
        if (q.cells.some((cell) => !cell.image.trim())) {
          issue("Chaque case doit contenir une image.", ["cells"])
        }

        if (
          q.correctIndexes.some((i) => i >= q.cells.length) ||
          new Set(q.correctIndexes).size !== q.correctIndexes.length
        ) {
          issue("Les cases correctes doivent exister, sans doublons.", [
            "correctIndexes",
          ])
        }
      }

      if (q.type === "slider") {
        if (q.min >= q.max) {
          issue("Le minimum doit être inférieur au maximum.", ["max"])
        }

        if (q.correctValue < q.min || q.correctValue > q.max) {
          issue("La réponse doit être dans l'intervalle.", ["correctValue"])
        }
      }

      if (q.type === "date") {
        if (
          q.minYear !== undefined &&
          q.maxYear !== undefined &&
          q.minYear >= q.maxYear
        ) {
          issue("Les bornes des années sont invalides.", ["maxYear"])
        }

        if (
          (q.minYear !== undefined && q.correctYear < q.minYear) ||
          (q.maxYear !== undefined && q.correctYear > q.maxYear)
        ) {
          issue("L'année correcte doit être dans l'intervalle.", [
            "correctYear",
          ])
        }
      }

      if (q.type === "drop_pin" && !q.zones.some((zone) => zone.isCorrect)) {
        issue("Désignez au moins une zone correcte.", ["zones"])
      }
    }),
)

export const quizzValidator = z.object({
  subject: z.string().trim().min(1, "errors:quizz.subjectEmpty"),
  publicName: z.string().optional(),
  description: z.string().optional(),
  folder: z.string().optional(),
  tags: z.array(z.string()).optional(),
  archivedAt: z.number().optional(),
  archivedFrom: z.string().optional(),
  salonImage: z.string().optional(),
  listingImage: z.string().optional(),
  blindTest: z.boolean().optional(),
  // .catch(undefined) : un thème retiré du catalogue déjà stocké sur disque
  // retombe sur le défaut (neutre) au lieu d'invalider le quiz.
  podiumTheme: z
    .enum(["random", PODIUM_THEME_NEUTRAL, ...PODIUM_THEMES])
    .optional()
    .catch(undefined),
  fontFamily: fontFamilyValidator.optional(),
  questions: z.array(questionValidator).min(1, "errors:quizz.noQuestions"),
  updatedAt: z.number().optional(),
})

export type QuizzValidated = z.infer<typeof quizzValidator>

export {
  mcqValidator,
  trueFalseValidator,
  openValidator,
  imageSequenceValidator,
  dateValidator,
  sliderValidator,
  puzzleValidator,
  dropPinValidator,
  gridValidator,
  legacyMcqValidator,
}
