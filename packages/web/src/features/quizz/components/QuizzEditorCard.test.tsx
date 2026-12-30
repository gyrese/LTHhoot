// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import QuizzEditorCard from "./QuizzEditorCard"

vi.mock("../contexts/quizz-editor-context", () => ({
  useQuizzEditor: () => ({ validationIssues: [] }),
}))
vi.mock("./LazySlidePreview", () => ({ default: () => null }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

afterEach(cleanup)

it("réserve le liseré à la diapositive active hors sélection multiple", () => {
  const props = {
    question: {
      id: "7",
      type: "open" as const,
      question: "Film ?",
      correctAnswers: ["Alien"],
      time: 20,
      cooldown: 5,
    },
    index: 6,
    isSelected: true,
    canDelete: true,
    onClick: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    onMore: vi.fn(),
  }
  const view = render(<QuizzEditorCard {...props} isActive />)
  const duplicate = view.getByLabelText("quizz:question.duplicateQuestion")
  const card = view.getByLabelText("quizz:sidebar.openQuestion").parentElement!
  expect(card.classList.contains("ring-2")).toBe(true)
  duplicate.focus()
  view.rerender(<QuizzEditorCard {...props} isActive={false} />)
  expect(document.activeElement).toBe(duplicate)
  expect(card.className).not.toContain("ring-2")
  view.rerender(<QuizzEditorCard {...props} isActive={false} showSelection />)
  expect(card.classList.contains("ring-2")).toBe(true)
})
