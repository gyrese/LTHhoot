import type { OpenQuestion } from "@rahoot/common/types/game"
import { useQuizzEditor } from "@rahoot/web/features/quizz/contexts/quizz-editor-context"
import { useTranslation } from "react-i18next"
import { AnswerEditorPanel, EditableAnswerList } from "./AnswerEditorParts"

const QuestionEditorOpen = () => {
  const { blindTest, currentQuestion, currentIndex, updateQuestion } =
    useQuizzEditor()
  const { t } = useTranslation()
  const question = currentQuestion as OpenQuestion & { id: string }

  const filmOnly = Boolean(blindTest && question.filmOnly)
  const toggleFilm = (enabled: boolean) => {
    const artists = question.correctAnswers.filter((a) => a.trim())
    const prompt =
      /^(Quel est l[’']artiste et quel est le titre|Quel est le titre du film) \?$/u.test(
        question.question,
      )
    const defaultPrompt = enabled
      ? "Quel est le titre du film ?"
      : "Quel est l’artiste et quel est le titre ?"
    updateQuestion(currentIndex, {
      filmOnly: enabled,
      correctAnswers: enabled || artists.length ? artists : [""],
      question: prompt ? defaultPrompt : question.question,
    })
  }

  return (
    <AnswerEditorPanel
      validationField={`questions.${currentIndex}.correctAnswers`}
    >
      {blindTest && (
        <label className="text-ink mb-3 flex items-center gap-2 text-sm font-bold">
          <input
            type="checkbox"
            checked={filmOnly}
            onChange={(e) => toggleFilm(e.target.checked)}
          />
          {t("quizz:settings.filmOnly")}
        </label>
      )}
      {blindTest && (
        <label className="text-ink block text-sm font-bold">
          {t(
            filmOnly ? "quizz:settings.filmTitle" : "quizz:settings.songTitle",
          )}
          <input
            className="border-border bg-surface mt-2 mb-3 block w-full rounded-lg border px-3 py-2 font-normal"
            maxLength={500}
            value={question.songTitle ?? ""}
            onChange={(e) =>
              updateQuestion(currentIndex, { songTitle: e.target.value })
            }
          />
        </label>
      )}
      {!filmOnly && (
        <EditableAnswerList
          field="correctAnswers"
          values={question.correctAnswers}
          minimum={1}
          title={t(
            blindTest ? "quizz:settings.artist" : "quizz:correctAnswers",
          )}
          placeholder={t("quizz:addCorrectAnswer")}
          hint={t(
            blindTest ? "quizz:settings.musicScore" : "quizz:openAnswerHint",
          )}
          onChange={(correctAnswers) =>
            updateQuestion(currentIndex, { correctAnswers })
          }
        />
      )}
    </AnswerEditorPanel>
  )
}

export default QuestionEditorOpen
