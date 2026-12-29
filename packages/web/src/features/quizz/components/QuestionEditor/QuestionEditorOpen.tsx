import type { OpenQuestion } from "@rahoot/common/types/game"
import { useQuizzEditor } from "@rahoot/web/features/quizz/contexts/quizz-editor-context"
import { useTranslation } from "react-i18next"
import { AnswerEditorPanel, EditableAnswerList } from "./AnswerEditorParts"

const QuestionEditorOpen = () => {
  const { blindTest, currentQuestion, currentIndex, updateQuestion } =
    useQuizzEditor()
  const { t } = useTranslation()
  const question = currentQuestion as OpenQuestion & { id: string }

  return (
    <AnswerEditorPanel
      validationField={`questions.${currentIndex}.correctAnswers`}
    >
      {blindTest && (
        <label className="text-ink block text-sm font-bold">
          {t("quizz:settings.songTitle")}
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
      <EditableAnswerList
        field="correctAnswers"
        values={question.correctAnswers}
        minimum={1}
        title={t(blindTest ? "quizz:settings.artist" : "quizz:correctAnswers")}
        placeholder={t("quizz:addCorrectAnswer")}
        hint={t(
          blindTest ? "quizz:settings.musicScore" : "quizz:openAnswerHint",
        )}
        onChange={(correctAnswers) =>
          updateQuestion(currentIndex, { correctAnswers })
        }
      />
    </AnswerEditorPanel>
  )
}

export default QuestionEditorOpen
