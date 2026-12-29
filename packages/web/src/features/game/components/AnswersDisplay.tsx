import { useTranslation } from "react-i18next"
import clsx from "clsx"
import {
  ANSWERS_COLORS,
  ANSWERS_ICONS,
  ANSWERS_SHAPE_KEYS,
  isDarkTextAnswer,
} from "@rahoot/web/features/game/utils/constants"
import AnswerButton from "@rahoot/web/features/game/components/AnswerButton"
import { answerEntrance } from "@rahoot/web/features/game/utils/motion"
import { fontFamilyCss } from "@rahoot/web/features/game/utils/question-layout"
import type { QuestionLayoutBox } from "@rahoot/common/types/game"
import { motion, useReducedMotion } from "motion/react"
import { useState, type FormEvent, type ReactNode } from "react"

// Case de la grille des réponses. `hostEntrance` : apparition « glissé +
// rebond » l'une après l'autre (écran hôte), selon la position d'affichage.
const AnswerSlot = ({
  hostEntrance,
  position,
  children,
}: {
  hostEntrance?: boolean
  position: number
  children: ReactNode
}) => {
  const reduceMotion = useReducedMotion() ?? false

  if (!hostEntrance) {
    return children
  }

  return (
    <motion.div className="flex" {...answerEntrance(position, reduceMotion)}>
      {children}
    </motion.div>
  )
}

export const McqAnswers = ({
  answers,
  onAnswer,
  iconOnly,
  shuffledIndices,
  fontFamily,
  hostEntrance,
  answerBoxes,
}: {
  answers: string[]
  onAnswer: (_key: number) => void
  iconOnly?: boolean
  shuffledIndices?: number[]
  fontFamily?: string
  hostEntrance?: boolean
  // Boîtes de la mise en page (index d'origine) : leurs couleurs sont reprises
  // pour que chaque case ait la même couleur sur l'hôte et le téléphone.
  answerBoxes?: QuestionLayoutBox[]
}) => {
  const { t } = useTranslation()
  const displayIndices = shuffledIndices ?? answers.map((_, i) => i)

  return (
    <div className="mx-auto mb-4 grid w-full max-w-7xl grid-cols-2 gap-2 px-2">
      {displayIndices.map((origIndex, position) => {
        const answer = answers[origIndex]

        if (answer === undefined) {
          return null
        }

        const box = answerBoxes?.[origIndex]

        return (
          <AnswerSlot
            key={origIndex}
            hostEntrance={hostEntrance}
            position={position}
          >
            <AnswerButton
              index={origIndex}
              noEntrance={hostEntrance}
              style={{ fontFamily: fontFamilyCss(fontFamily) }}
              fillColor={box?.fill}
              textColor={box?.textColor}
              className={clsx(
                !box?.fill && ANSWERS_COLORS[origIndex],
                hostEntrance && "w-full",
                /* Surface tactile minimum 64px en mode icône seule */
                iconOnly && "min-h-16",
              )}
              icon={ANSWERS_ICONS[origIndex]}
              iconOnly={iconOnly}
              darkText={
                !box?.fill && !box?.textColor && isDarkTextAnswer(origIndex)
              }
              // En mode icône seule, le bouton n'a pas de texte visible : son nom
              // accessible reprend la forme, le numéro et l'intitulé.
              aria-label={
                iconOnly
                  ? t("game:a11y.answerOption", {
                      shape: t(ANSWERS_SHAPE_KEYS[origIndex] ?? ""),
                      number: origIndex + 1,
                      text: answer,
                    })
                  : undefined
              }
              onClick={() => onAnswer(origIndex)}
            >
              {answer}
            </AnswerButton>
          </AnswerSlot>
        )
      })}
    </div>
  )
}

export const TrueFalseAnswers = ({
  onAnswer,
  shuffledIndices,
  fontFamily,
  hostEntrance,
  answerBoxes,
}: {
  onAnswer?: (_key: number) => void
  shuffledIndices?: number[]
  fontFamily?: string
  hostEntrance?: boolean
  answerBoxes?: QuestionLayoutBox[]
}) => {
  const { t } = useTranslation()
  const displayIndices = shuffledIndices ?? [0, 1]

  return (
    <div className="mx-auto mb-4 grid w-full max-w-7xl grid-cols-2 gap-1 px-2">
      {displayIndices.map((origIndex, position) => (
        // 0 = Faux (rouge), 1 = Vrai (bleu).
        <AnswerSlot
          key={origIndex}
          hostEntrance={hostEntrance}
          position={position}
        >
          <AnswerButton
            index={origIndex}
            noEntrance={hostEntrance}
            style={{ fontFamily: fontFamilyCss(fontFamily) }}
            fillColor={answerBoxes?.[origIndex]?.fill}
            textColor={answerBoxes?.[origIndex]?.textColor}
            className={clsx(
              !answerBoxes?.[origIndex]?.fill &&
                (origIndex === 0 ? "bg-red-500" : "bg-blue-500"),
              hostEntrance && "w-full",
            )}
            icon={ANSWERS_ICONS[origIndex]}
            onClick={() => onAnswer?.(origIndex)}
          >
            {origIndex === 0 ? t("game:false") : t("game:true")}
          </AnswerButton>
        </AnswerSlot>
      ))}
    </div>
  )
}

export const MusicAnswer = ({
  filmOnly = false,
  onSubmit,
}: {
  filmOnly?: boolean
  onSubmit: (_artist: string, _title: string) => void
}) => {
  const { t } = useTranslation()
  const [artist, setArtist] = useState("")
  const [title, setTitle] = useState("")
  const ready = Boolean((!filmOnly && artist.trim()) || title.trim())
  return (
    <form
      className="mx-auto grid w-full max-w-lg gap-3 px-3 pb-4"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) {
          onSubmit(filmOnly ? "" : artist.trim(), title.trim())
        }
      }}
    >
      {(
        [
          ["artist", artist, setArtist],
          [filmOnly ? "filmTitle" : "songTitle", title, setTitle],
        ] as const
      )
        .filter(([name]) => !filmOnly || name !== "artist")
        .map(([name, value, set]) => (
          <label
            key={name}
            className="text-left text-sm font-semibold text-white"
          >
            {t(`quizz:settings.${name}`)}
            <input
              className="mt-1 block w-full rounded-xl bg-white px-4 py-3 text-base text-gray-900"
              maxLength={500}
              autoComplete="off"
              value={value}
              onChange={(e) => set(e.target.value)}
            />
          </label>
        ))}
      <span className="text-sm text-white">
        {t("quizz:settings.musicScore")}
      </span>
      <button
        type="submit"
        disabled={!ready}
        className="rounded-xl bg-yellow-500 py-3 font-bold text-black disabled:opacity-40"
      >
        {t("common:submit")}
      </button>
    </form>
  )
}

export const OpenAnswer = ({
  onTextAnswer,
}: {
  onTextAnswer: (_text: string) => void
}) => {
  const [value, setValue] = useState("")
  const { t } = useTranslation()

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()

    if (value.trim()) {
      onTextAnswer(value.trim())
    }
  }

  return (
    <div className="mx-auto mb-4 w-full max-w-lg px-2">
      <form onSubmit={handleSubmit} className="flex gap-2">
        <input
          autoFocus
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t("game:openAnswerPlaceholder")}
          className="flex-1 rounded-xl bg-white px-4 py-3 text-lg font-semibold text-gray-800 placeholder-gray-400 outline-none"
        />
        <button
          type="submit"
          disabled={!value.trim()}
          className="rounded-xl bg-yellow-500 px-5 py-3 font-bold text-white hover:bg-yellow-600 disabled:opacity-40"
        >
          {t("common:submit")}
        </button>
      </form>
    </div>
  )
}

export const OpenAnswerPlaceholder = () => {
  const { t } = useTranslation()

  return (
    <div className="anim-slide-up mx-auto mb-4 w-full max-w-lg px-2">
      <div className="flex gap-2 opacity-60">
        <div className="flex-1 rounded-xl border-2 border-white/20 bg-white/10 px-4 py-3 text-lg font-semibold text-white/40 backdrop-blur-sm">
          {t("game:openAnswerPlaceholder")}
        </div>
        <div className="rounded-xl border-2 border-white/20 bg-white/10 px-5 py-3 font-bold text-white/40 backdrop-blur-sm">
          {t("common:submit")}
        </div>
      </div>
    </div>
  )
}

export const DateAnswer = ({
  minYear,
  maxYear,
  onNumberAnswer,
}: {
  minYear?: number
  maxYear?: number
  onNumberAnswer: (_n: number) => void
}) => {
  const currentYear = new Date().getFullYear()
  const min = minYear ?? 0
  const max = maxYear ?? currentYear
  const [value, setValue] = useState(Math.round((min + max) / 2))
  const [submitted, setSubmitted] = useState(false)
  const { t } = useTranslation()

  const handleSubmit = () => {
    if (!submitted) {
      setSubmitted(true)
      onNumberAnswer(value)
    }
  }

  return (
    <div className="mx-auto mb-4 w-full max-w-lg px-2">
      <div className="flex flex-col items-center gap-4">
        <input
          type="range"
          min={min}
          max={max}
          value={value}
          disabled={submitted}
          onChange={(e) => setValue(parseInt(e.target.value, 10))}
          className="w-full accent-yellow-400"
        />
        <div className="flex w-full items-center justify-between px-1 text-sm text-white/60">
          <span>{min}</span>
          <span className="text-3xl font-bold text-white">{value}</span>
          <span>{max}</span>
        </div>
        <button
          type="button"
          disabled={submitted}
          onClick={handleSubmit}
          className="rounded-xl bg-yellow-500 px-8 py-3 font-bold text-white hover:bg-yellow-600 disabled:opacity-40"
        >
          {submitted ? t("game:answerSent") : t("common:submit")}
        </button>
      </div>
    </div>
  )
}

export const SliderAnswer = ({
  min,
  max,
  onNumberAnswer,
}: {
  min: number
  max: number
  onNumberAnswer: (_n: number) => void
}) => {
  const [value, setValue] = useState(Math.round((min + max) / 2))
  const [submitted, setSubmitted] = useState(false)
  const { t } = useTranslation()

  const handleSubmit = () => {
    if (!submitted) {
      setSubmitted(true)
      onNumberAnswer(value)
    }
  }

  return (
    <div className="mx-auto mb-4 w-full max-w-lg px-2">
      <div className="flex flex-col items-center gap-4">
        <input
          type="range"
          min={min}
          max={max}
          value={value}
          disabled={submitted}
          onChange={(e) => setValue(parseFloat(e.target.value))}
          className="w-full accent-yellow-400"
        />
        <div className="flex w-full items-center justify-between px-1 text-sm text-white/60">
          <span>{min}</span>
          <span className="text-3xl font-bold text-white">{value}</span>
          <span>{max}</span>
        </div>
        <button
          type="button"
          disabled={submitted}
          onClick={handleSubmit}
          className="rounded-xl bg-yellow-500 px-8 py-3 font-bold text-white hover:bg-yellow-600 disabled:opacity-40"
        >
          {submitted ? t("game:answerSent") : t("common:submit")}
        </button>
      </div>
    </div>
  )
}
