import { SaveSession } from "@rahoot/web/features/quizz/utils/save-session"
import {
  duplicateQuestionBatch,
  removeQuestionBatch,
} from "@rahoot/web/features/quizz/utils/question-batch"
import { copyTimingToSimilarQuestions } from "@rahoot/web/features/quizz/utils/question-settings"
import {
  findDraftBackup,
  type DraftCandidate,
} from "@rahoot/web/features/quizz/utils/draft-backup"
import {
  createEditorValidator,
  type EditorIssue,
} from "@rahoot/web/features/quizz/utils/validation"
import EditorDialog from "@rahoot/web/features/quizz/components/EditorDialog"
import type {
  AnswerReveal,
  DropPinZone,
  GridCell,
  PodiumThemeSetting,
  Question,
  QuestionLayout,
  QuestionMedia,
  QuestionType,
  QuizzWithId,
  SlideBackground,
  SlideElement,
} from "@rahoot/common/types/game"
import { quizzValidator } from "@rahoot/common/validators/quizz"
import {
  balancedColumns,
  DEFAULT_GRID_CELLS,
} from "@rahoot/web/features/quizz/utils/grid"
import { generateId } from "@rahoot/web/features/quizz/utils/id"
import type { LayoutBoxKey } from "@rahoot/web/features/game/utils/question-layout"
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useMemo,
  useState,
  type PropsWithChildren,
} from "react"
import { useSocket } from "@rahoot/web/features/game/contexts/socket-context"
import { EVENTS } from "@rahoot/common/constants"
import toast from "react-hot-toast"
import { useBlocker } from "@tanstack/react-router"
import type { QuizSaveAck } from "@rahoot/common/types/game/socket"
import { useTranslation } from "react-i18next"
import Button from "@rahoot/web/components/Button"
import { RotateCcw } from "lucide-react"

export type QuestionWithId = Question & { id: string }

export type InspectorPanel = "settings" | "appearance" | "layers" | "element"

export type QuestionUpdate = {
  question?: string
  type?: QuestionType
  media?: QuestionMedia | undefined
  background?: SlideBackground | undefined
  backgroundOpacity?: number
  elements?: SlideElement[] | undefined
  audio?: string | undefined
  showLeaderboard?: boolean
  answerReveal?: AnswerReveal | undefined
  suddenDeath?: boolean
  cooldown?: number
  time?: number
  answers?: string[]
  solutions?: number[]
  solution?: 0 | 1
  filmOnly?: boolean
  songTitle?: string
  correctAnswers?: string[]
  images?: string[]
  imageInterval?: number
  correctYear?: number
  minYear?: number
  maxYear?: number
  correctValue?: number
  min?: number
  max?: number
  tolerance?: number
  items?: string[]
  pinImage?: string
  zones?: DropPinZone[]
  cells?: GridCell[]
  cellsPerRow?: number
  correctIndexes?: number[]
  revelationEnabled?: boolean
  revealDuration?: number
  gridCols?: number
  gridRows?: number
  revelationStyle?: string
  pointsMultiplier?: number
  layout?: QuestionLayout | undefined
  fontFamily?: string | undefined
  id?: string
}

type QuizzEditorContextType = {
  validationIssues: EditorIssue[]
  showValidation: boolean
  setShowValidation: (_open: boolean) => void
  validationTarget: EditorIssue | null
  goToIssue: (_issue: EditorIssue) => void
  quizzId: string | null
  subject: string
  publicName: string
  description: string
  folder: string
  tags: string[]
  salonImage?: string
  listingImage?: string
  blindTest?: boolean
  podiumTheme?: PodiumThemeSetting
  fontFamily?: string
  setSubject: (_subject: string) => void
  setPublicName: (_publicName: string) => void
  setDescription: (_description: string) => void
  setFolder: (_folder: string) => void
  setTags: (_tags: string[]) => void
  setSalonImage: (_salonImage?: string) => void
  setListingImage: (_listingImage?: string) => void
  setBlindTest: (_value: boolean) => void
  setPodiumTheme: (_podiumTheme?: PodiumThemeSetting) => void
  setFontFamily: (_fontFamily?: string) => void
  questions: QuestionWithId[]
  currentIndex: number
  currentQuestion: QuestionWithId
  setCurrentIndex: (_index: number) => void
  addQuestion: () => void
  removeQuestion: (_index: number) => void
  removeQuestions: (_ids: string[]) => void
  reorderQuestions: (_from: number, _to: number) => void
  duplicateQuestion: (_index: number) => void
  duplicateQuestions: (_ids: string[]) => void
  updateQuestion: (_index: number, _updates: QuestionUpdate) => void
  applyToAllQuestions: (_patch: QuestionUpdate) => void
  applyTimingToSimilarQuestions: (_sourceIndex: number) => void
  changeQuestionType: (_index: number, _type: QuestionType) => void
  selectedId: string | undefined
  setSelectedId: (_id: string | undefined) => void
  // Boîte de mise en page sélectionnée (titre ou case de réponse), exclusive
  // avec la sélection d'un élément du canvas.
  selectedLayoutKey: LayoutBoxKey | undefined
  setSelectedLayoutKey: (_key: LayoutBoxKey | undefined) => void
  selectedQuestionIds: string[]
  setSelectedQuestionIds: (_ids: string[]) => void
  selectSlide: (_index: number, _ctrlKey: boolean, _shiftKey: boolean) => void
  importQuestions: (_imported: Question[]) => void
  saveQuizz: (_options?: {
    silent?: boolean
    navigate?: boolean
  }) => Promise<string | null>
  isDirty: boolean
  isSaving: boolean
  lastSaved: Date | null
  undo: () => void
  redo: () => void
  canUndo: boolean
  canRedo: boolean
  activeInspectorPanel: InspectorPanel
  setActiveInspectorPanel: (_panel: InspectorPanel) => void
  inspectorRequest: { panel: InspectorPanel } | null
  openInspector: (_panel: InspectorPanel) => void
}

const QuizzEditorContext = createContext<QuizzEditorContextType | null>(null)

const musicQuestion = (q: QuestionWithId): QuestionWithId => ({
  ...q,
  type: "open",
  question: q.question.trim() || "Quel est l’artiste et quel est le titre ?",
  correctAnswers: q.type === "open" ? q.correctAnswers : [""],
  songTitle: q.type === "open" ? (q.songTitle ?? "") : "",
})

const defaultQuestion = (): QuestionWithId => ({
  id: generateId(),
  type: "mcq",
  question: "",
  answers: ["", ""],
  solutions: [0],
  cooldown: 5,
  time: 20,
})

// Le serveur fait foi une fois la sauvegarde confirmée : les brouillons locaux
// n'ont plus de raison d'être, et un localStorage indisponible ne doit pas
// transformer un enregistrement réussi en erreur.
const clearBackups = (
  backupKey: string,
  previousId?: string,
  restoredKey?: string,
) => {
  try {
    localStorage.removeItem(backupKey)
    if (previousId) {
      localStorage.removeItem(`rahoot-backup-${previousId}`)
    }
    if (restoredKey) {
      localStorage.removeItem(restoredKey)
    }
  } catch {
    /* Saving on the server succeeded */
  }
}

const toQuestionWithId = (q: Question): QuestionWithId => ({
  ...q,
  id: generateId(),
})

const buildDefaultForType = (
  base: Pick<
    QuestionWithId,
    | "id"
    | "question"
    | "media"
    | "background"
    | "backgroundOpacity"
    | "elements"
    | "audio"
    | "showLeaderboard"
    | "answerReveal"
    | "cooldown"
    | "time"
  >,
  type: QuestionType,
): QuestionWithId => {
  switch (type) {
    case "mcq":
      return { ...base, type: "mcq", answers: ["", ""], solutions: [0] }

    case "true_false":
      return { ...base, type: "true_false", solution: 0 }

    case "open":
      return { ...base, type: "open", correctAnswers: [""] }

    case "image_sequence":
      return {
        ...base,
        type: "image_sequence",
        images: [],
        correctAnswers: [""],
        imageInterval: 5,
      }

    case "date": {
      const year = new Date().getFullYear()

      return {
        ...base,
        type: "date",
        correctYear: year,
        tolerance: 5,
        minYear: year - 30,
        maxYear: year + 30,
      }
    }

    case "slider":
      return {
        ...base,
        type: "slider",
        correctValue: 50,
        min: 0,
        max: 100,
        tolerance: 5,
      }

    case "title":
      return { ...base, type: "title" }

    case "puzzle":
      return { ...base, type: "puzzle", items: ["", ""] }

    case "drop_pin":
      return { ...base, type: "drop_pin", pinImage: "", zones: [] }

    // Grille de 6 cases (répartie en 3×2) : l'hôte remplit les cases puis
    // désigne la ou les bonnes.
    case "grid":
      return {
        ...base,
        type: "grid",
        cellsPerRow: balancedColumns(DEFAULT_GRID_CELLS),
        cells: Array.from({ length: DEFAULT_GRID_CELLS }, () => ({
          image: "",
        })),
        correctIndexes: [0],
      }

    default:
      return { ...base, type: "mcq", answers: ["", ""], solutions: [0] }
  }
}

type QuizzEditorProviderProps = PropsWithChildren<{
  initialData?: QuizzWithId
}>

export const QuizzEditorProvider = ({
  children,
  initialData,
}: QuizzEditorProviderProps) => {
  const { socket, isConnected } = useSocket()
  const { t, i18n } = useTranslation()

  const [subject, setSubject] = useState(
    initialData?.subject ?? "Untitled Quizz",
  )
  const [publicName, setPublicName] = useState(initialData?.publicName ?? "")
  const [description, setDescription] = useState(initialData?.description ?? "")
  const [folder, setFolder] = useState(initialData?.folder ?? "")
  const [tags, setTags] = useState<string[]>(initialData?.tags ?? [])
  const [salonImage, setSalonImage] = useState<string | undefined>(
    initialData?.salonImage,
  )
  const [listingImage, setListingImage] = useState<string | undefined>(
    initialData?.listingImage,
  )
  const [blindTest, setBlindTest] = useState(initialData?.blindTest ?? false)
  const [podiumTheme, setPodiumTheme] = useState<
    PodiumThemeSetting | undefined
  >(initialData?.podiumTheme)
  const [fontFamily, setFontFamily] = useState<string | undefined>(
    initialData?.fontFamily,
  )
  const [questions, setQuestions] = useState<QuestionWithId[]>(
    initialData
      ? initialData.questions.map(toQuestionWithId)
      : [defaultQuestion()],
  )
  const [currentIndex, setCurrentIndex] = useState(0)
  const [showValidation, setShowValidation] = useState(false)
  const [validationTarget, setValidationTarget] = useState<EditorIssue | null>(
    null,
  )
  const validateEditor = useMemo(createEditorValidator, [])
  const validationIssues = useMemo(
    () =>
      validateEditor({
        subject,
        publicName,
        description,
        folder,
        tags,
        salonImage,
        listingImage,
        blindTest,
        podiumTheme,
        fontFamily,
        questions,
      }),
    [
      validateEditor,
      subject,
      publicName,
      description,
      folder,
      tags,
      salonImage,
      listingImage,
      blindTest,
      podiumTheme,
      fontFamily,
      questions,
    ],
  )
  const [selectedQuestionIds, setSelectedQuestionIds] = useState<string[]>(
    () => [questions[0]?.id || ""],
  )
  const [selectedId, setSelectedIdState] = useState<string | undefined>()
  const [selectedLayoutKey, setSelectedLayoutKeyState] = useState<
    LayoutBoxKey | undefined
  >()

  // Sélection exclusive : un élément du canvas OU une boîte de mise en page.
  const setSelectedId = (id: string | undefined) => {
    setSelectedIdState(id)
    setSelectedLayoutKeyState(undefined)
  }

  const setSelectedLayoutKey = (key: LayoutBoxKey | undefined) => {
    setSelectedLayoutKeyState(key)

    if (key !== undefined) {
      setSelectedIdState(undefined)
      setActiveInspectorPanel("element")
    }
  }
  const [quizzId, setQuizzId] = useState<string | null>(initialData?.id ?? null)
  const [isDirty, setIsDirty] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [lastSaved, setLastSaved] = useState<Date | null>(null)
  const [pendingRestore, setPendingRestore] = useState<DraftCandidate | null>(
    null,
  )
  const restoredBackupKey = useRef<string | null>(null)
  const [activeInspectorPanel, setActiveInspectorPanel] =
    useState<InspectorPanel>("settings")
  const [inspectorRequest, setInspectorRequest] = useState<{
    panel: InspectorPanel
  } | null>(null)
  const openInspector = (panel: InspectorPanel) => {
    setActiveInspectorPanel(panel)
    setInspectorRequest({ panel })
  }
  // `updatedAt` connu du client pour ce quiz : sert à détecter, côté serveur,
  // qu'une autre session a sauvegardé entre-temps (concurrence optimiste).
  const [updatedAt, setUpdatedAt] = useState<number | undefined>(
    initialData?.updatedAt,
  )
  const [saveConflict, setSaveConflict] = useState(false)
  const saveSession = useRef(new SaveSession())
  const dirtyRef = useRef(false)
  const [creationId] = useState(() => {
    try {
      const id = sessionStorage.getItem("quiz-draft-id") || generateId()
      sessionStorage.setItem("quiz-draft-id", id)
      return id
    } catch {
      return generateId()
    }
  })
  const [backupClientId] = useState(() => {
    let clientId = "local"
    try {
      clientId = localStorage.getItem("client_id") || clientId
    } catch {
      /* Storage unavailable */
    }
    return clientId
  })
  const [backupKey] = useState(
    () => `rahoot-backup-${backupClientId}-${initialData?.id ?? creationId}`,
  )
  useBlocker({
    enableBeforeUnload: () => dirtyRef.current,
    shouldBlockFn: () => {
      if (!dirtyRef.current) {
        return false
      }
      // eslint-disable-next-line no-alert
      return !window.confirm(
        "Des modifications ne sont pas enregistrées sur le serveur. Quitter l'éditeur ?",
      )
    },
  })

  const currentQuestion =
    questions[currentIndex] ||
    questions[Math.max(0, questions.length - 1)] ||
    questions[0]

  const goToIssue = (issue: EditorIssue) => {
    if (issue.questionIndex !== undefined) {
      handleSetCurrentIndex(issue.questionIndex)
      const question = questions[issue.questionIndex]
      if (question) {
        setSelectedQuestionIds([question.id])
      }
      setSelectedLayoutKey(undefined)
    }
    const [, , field] = issue.path.split(".")
    const appearance = [
      "backgroundOpacity",
      "revealDuration",
      "gridCols",
      "gridRows",
      "revelationStyle",
    ]
    setActiveInspectorPanel(
      appearance.includes(field) ? "appearance" : "settings",
    )
    if (field === "elements" && issue.questionIndex !== undefined) {
      const element =
        questions[issue.questionIndex]?.elements?.[
          Number(issue.path.split(".")[3])
        ]
      if (element) {
        setSelectedId(element.id)
        setActiveInspectorPanel("element")
      }
    }
    setShowValidation(false)
    setValidationTarget({ ...issue })
  }

  const markDirty = () => {
    saveSession.current.change()
    dirtyRef.current = true
    setIsDirty(true)
  }

  const wrappedSetSubject = (val: string) => {
    setSubject(val)
    markDirty()
  }
  const wrappedSetPublicName = (val: string) => {
    setPublicName(val)
    markDirty()
  }
  const wrappedSetDescription = (val: string) => {
    setDescription(val)
    markDirty()
  }
  const wrappedSetFolder = (val: string) => {
    setFolder(val)
    markDirty()
  }
  const wrappedSetTags = (val: string[]) => {
    setTags(val)
    markDirty()
  }
  const wrappedSetSalonImage = (val?: string) => {
    setSalonImage(val)
    markDirty()
  }
  const wrappedSetListingImage = (val?: string) => {
    setListingImage(val)
    markDirty()
  }
  const wrappedSetPodiumTheme = (val?: PodiumThemeSetting) => {
    setPodiumTheme(val)
    markDirty()
  }
  const wrappedSetFontFamily = (val?: string) => {
    setFontFamily(val)
    markDirty()
  }

  const handleSetCurrentIndex = (index: number) => {
    setCurrentIndex(index)
    setSelectedId(undefined)
  }

  const selectSlide = useCallback(
    (index: number, ctrlKey: boolean, shiftKey: boolean) => {
      const clickedId = questions[index]?.id

      if (!clickedId) {
        return
      }

      setSelectedQuestionIds((prevSelected) => {
        if (ctrlKey) {
          if (prevSelected.includes(clickedId)) {
            const nextSelected = prevSelected.filter((id) => id !== clickedId)

            if (nextSelected.length === 0) {
              return [clickedId]
            }

            return nextSelected
          }

          return [...prevSelected, clickedId]
        } else if (shiftKey) {
          const start = Math.min(currentIndex, index)
          const end = Math.max(currentIndex, index)
          const rangeIds = questions.slice(start, end + 1).map((q) => q.id)

          return rangeIds
        }

        return [clickedId]
      })

      handleSetCurrentIndex(index)
    },
    [questions, currentIndex, handleSetCurrentIndex],
  )

  // ─── Undo / Redo ────────────────────────────────────────────────────────────

  type Snapshot = {
    questions: QuestionWithId[]
    subject: string
    publicName: string
    description: string
    folder: string
    tags: string[]
    salonImage?: string
    listingImage?: string
    blindTest?: boolean
    podiumTheme?: PodiumThemeSetting
    fontFamily?: string
    currentIndex: number
    selectedQuestionIds: string[]
  }

  const HISTORY_LIMIT = 50
  const HISTORY_DEBOUNCE_MS = 400

  const historyRef = useRef<{ stack: Snapshot[]; index: number }>({
    stack: [],
    index: -1,
  })
  const isApplyingHistoryRef = useRef(false)
  const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)

  const refreshHistoryFlags = () => {
    const { stack, index } = historyRef.current
    setCanUndo(index > 0)
    setCanRedo(index < stack.length - 1)
  }

  const historySelectionRef = useRef({ currentIndex, selectedQuestionIds })
  historySelectionRef.current = { currentIndex, selectedQuestionIds }

  const takeSnapshot = useCallback(
    (): Snapshot => ({
      questions,
      subject,
      publicName,
      description,
      folder,
      tags,
      salonImage,
      listingImage,
      blindTest,
      podiumTheme,
      fontFamily,
      ...historySelectionRef.current,
    }),
    [
      questions,
      subject,
      publicName,
      description,
      folder,
      tags,
      salonImage,
      listingImage,
      blindTest,
      podiumTheme,
      fontFamily,
    ],
  )

  const pushSnapshot = (snapshot: Snapshot) => {
    const { stack, index } = historyRef.current
    const truncated = stack.slice(0, index + 1)
    truncated.push(snapshot)

    while (truncated.length > HISTORY_LIMIT) {
      truncated.shift()
    }

    historyRef.current = {
      stack: truncated,
      index: truncated.length - 1,
    }

    refreshHistoryFlags()
  }

  const flushPendingHistoryPush = useCallback(() => {
    if (historyTimerRef.current) {
      clearTimeout(historyTimerRef.current)
      historyTimerRef.current = null
      pushSnapshot(takeSnapshot())
    }
  }, [takeSnapshot])

  useEffect(() => {
    if (isApplyingHistoryRef.current) {
      isApplyingHistoryRef.current = false

      return
    }

    if (historyRef.current.index === -1) {
      pushSnapshot(takeSnapshot())

      return
    }

    if (historyTimerRef.current) {
      clearTimeout(historyTimerRef.current)
    }

    historyTimerRef.current = setTimeout(() => {
      pushSnapshot(takeSnapshot())
      historyTimerRef.current = null
    }, HISTORY_DEBOUNCE_MS)
  }, [
    questions,
    subject,
    publicName,
    description,
    folder,
    tags,
    salonImage,
    listingImage,
    blindTest,
    podiumTheme,
    fontFamily,
    takeSnapshot,
  ])

  const applySnapshot = (s: Snapshot) => {
    isApplyingHistoryRef.current = true
    setQuestions(s.questions)
    setSubject(s.subject)
    setPublicName(s.publicName)
    setDescription(s.description)
    setFolder(s.folder)
    setTags(s.tags)
    setSalonImage(s.salonImage)
    setListingImage(s.listingImage)
    setBlindTest(s.blindTest ?? false)
    setPodiumTheme(s.podiumTheme)
    setFontFamily(s.fontFamily)
    setCurrentIndex(
      s.questions.length === 0
        ? 0
        : Math.min(s.currentIndex, s.questions.length - 1),
    )
    setSelectedQuestionIds(s.selectedQuestionIds || [])
    setSelectedId(undefined)
    markDirty()
  }

  const undo = useCallback(() => {
    flushPendingHistoryPush()

    const { stack, index } = historyRef.current

    if (index <= 0) {
      return
    }

    const newIndex = index - 1
    historyRef.current = { stack, index: newIndex }
    applySnapshot(stack[newIndex])
    refreshHistoryFlags()
  }, [flushPendingHistoryPush])

  const redo = useCallback(() => {
    flushPendingHistoryPush()

    const { stack, index } = historyRef.current

    if (index >= stack.length - 1) {
      return
    }

    const newIndex = index + 1
    historyRef.current = { stack, index: newIndex }
    applySnapshot(stack[newIndex])
    refreshHistoryFlags()
  }, [flushPendingHistoryPush])

  const addQuestion = () => {
    const newQ = blindTest
      ? musicQuestion(defaultQuestion())
      : defaultQuestion()
    setQuestions((prev) => [...prev, newQ])
    handleSetCurrentIndex(questions.length)
    setSelectedQuestionIds([newQ.id])
    markDirty()
  }

  const removeQuestions = (ids: string[]) => {
    const result = removeQuestionBatch(questions, ids)
    if (!result) {
      return
    }
    setQuestions(result.questions)
    handleSetCurrentIndex(result.activeIndex)
    setSelectedQuestionIds([result.questions[result.activeIndex].id])
    markDirty()
  }

  const removeQuestion = (index: number) => {
    const id = questions[index]?.id
    if (id) {
      removeQuestions([id])
    }
  }

  const reorderQuestions = (from: number, to: number) => {
    const draggedId = questions[from]?.id

    if (!draggedId) {
      return
    }

    const idsToMove = selectedQuestionIds.includes(draggedId)
      ? questions
          .filter((q) => selectedQuestionIds.includes(q.id))
          .map((q) => q.id)
      : [draggedId]

    setQuestions((prev) => {
      const movingQuestions = prev.filter((q) => idsToMove.includes(q.id))
      const remaining = prev.filter((q) => !idsToMove.includes(q.id))
      const draggedIndexInMoving = movingQuestions.findIndex(
        (q) => q.id === draggedId,
      )
      const targetOffset =
        draggedIndexInMoving !== -1 ? draggedIndexInMoving : 0
      const insertIndex = Math.max(
        0,
        Math.min(remaining.length, to - targetOffset),
      )

      const next = [...remaining]
      next.splice(insertIndex, 0, ...movingQuestions)

      const newDraggedIndex = next.findIndex((q) => q.id === draggedId)

      if (newDraggedIndex !== -1) {
        setTimeout(() => {
          handleSetCurrentIndex(newDraggedIndex)
        }, 0)
      }

      return next
    })

    markDirty()
  }

  const duplicateQuestions = (ids: string[]) => {
    const result = duplicateQuestionBatch(questions, ids, generateId)
    if (!result) {
      return
    }
    setQuestions(result.questions)
    setSelectedQuestionIds(result.copies.map((copy) => copy.id))
    handleSetCurrentIndex(result.activeIndex)
    markDirty()
  }

  const duplicateQuestion = (index: number) => {
    const id = questions[index]?.id
    if (id) {
      duplicateQuestions([id])
    }
  }

  const updateQuestion = (index: number, updates: QuestionUpdate) => {
    setQuestions((prev) =>
      prev.map((q, i) =>
        i === index ? ({ ...q, ...updates } as QuestionWithId) : q,
      ),
    )
    markDirty()
  }

  const importQuestions = (imported: Question[]) => {
    if (imported.length === 0) {
      return
    }

    const newWithIds = imported.map((q) => ({
      ...q,
      id: generateId(),
    })) as QuestionWithId[]

    setQuestions((prev) => {
      const firstNewIndex = prev.length

      setTimeout(() => {
        handleSetCurrentIndex(firstNewIndex)
        setSelectedQuestionIds([newWithIds[0].id])
      }, 0)

      return [...prev, ...newWithIds]
    })

    markDirty()
  }

  const applyToAllQuestions = (patch: QuestionUpdate) => {
    setQuestions((prev) =>
      prev.map((q) => ({ ...q, ...patch }) as QuestionWithId),
    )
    markDirty()
  }

  const applyTimingToSimilarQuestions = (sourceIndex: number) => {
    if (!questions[sourceIndex]) {
      return
    }
    setQuestions((prev) => copyTimingToSimilarQuestions(prev, sourceIndex))
    markDirty()
  }

  const changeQuestionType = (index: number, type: QuestionType) => {
    const question = questions[index]
    if (!question || question.type === type) {
      return
    }

    if (
      // eslint-disable-next-line no-alert -- garde-fou volontaire : le changement de type détruit les réponses saisies
      !window.confirm(
        "Changer de type remplacera les réponses de cette question. Continuer ?",
      )
    ) {
      return
    }
    flushPendingHistoryPush()
    setQuestions((prev) =>
      prev.map((q, i) => {
        if (i !== index) {
          return q
        }
        const converted =
          blindTest && type === "open"
            ? musicQuestion(q)
            : buildDefaultForType(q, type)
        return {
          ...converted,
          difficulty: q.difficulty,
          suddenDeath: q.suddenDeath,
          pointsMultiplier: q.pointsMultiplier,
          revelationEnabled: q.revelationEnabled,
          revealDuration: q.revealDuration,
          gridCols: q.gridCols,
          gridRows: q.gridRows,
          revelationStyle: q.revelationStyle,
          // Le titre garde sa place ; les cases de réponse dépendent du type.
          layout: q.layout?.title ? { title: q.layout.title } : undefined,
          fontFamily: q.fontFamily,
        }
      }),
    )
    setSelectedLayoutKeyState(undefined)
    markDirty()
  }

  const saveQuizz = useCallback(
    async (options?: {
      silent?: boolean
      navigate?: boolean
      force?: boolean
    }): Promise<string | null> => {
      if (saveSession.current.saving || (saveConflict && !options?.force)) {
        return null
      }
      if (!socket || !isConnected) {
        if (!options?.silent) {
          toast.error("Connexion perdue. Le brouillon reste local.", {
            id: "quizz-save",
          })
        }
        return null
      }
      const result = quizzValidator.safeParse({
        subject,
        publicName: publicName.trim() || undefined,
        description: description || undefined,
        folder: folder || undefined,
        tags: tags.length ? tags : undefined,
        salonImage,
        listingImage,
        blindTest,
        podiumTheme,
        fontFamily,
        questions,
        updatedAt: options?.force ? undefined : updatedAt,
      })
      if (!result.success) {
        if (!options?.silent) {
          setShowValidation(true)
          const [first] = result.error.issues
          if (
            first.path[0] === "questions" &&
            typeof first.path[1] === "number"
          ) {
            handleSetCurrentIndex(first.path[1])
          }
          toast.error(
            "Enregistrement impossible : consultez les points à corriger.",
            { id: "quizz-save" },
          )
        }
        return null
      }
      const sentRevision = saveSession.current.begin()
      if (sentRevision === null) {
        return null
      }
      setIsSaving(true)
      if (!options?.silent) {
        toast.loading(t("quizz:saving"), { id: "quizz-save" })
      }
      try {
        const response = await new Promise<QuizSaveAck>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Sauvegarde non confirmée. Réessayez.")),
            15000,
          )
          const ack = (value: QuizSaveAck) => {
            clearTimeout(timer)
            resolve(value)
          }
          if (quizzId) {
            socket.emit(
              EVENTS.QUIZZ.UPDATE,
              { id: quizzId, ...result.data },
              ack,
            )
          } else {
            socket.emit(EVENTS.QUIZZ.SAVE, { ...result.data, creationId }, ack)
          }
        })
        if ("error" in response) {
          throw new Error(response.error)
        }
        setQuizzId(response.id)
        setUpdatedAt(response.updatedAt)
        setLastSaved(new Date())
        const currentSaved = saveSession.current.complete(
          sentRevision,
          response.replayed,
        )
        dirtyRef.current = !currentSaved
        setIsDirty(!currentSaved)
        if (currentSaved) {
          clearBackups(
            backupKey,
            initialData?.id,
            restoredBackupKey.current ?? undefined,
          )
          restoredBackupKey.current = null
        }
        if (!options?.silent) {
          toast.success(
            currentSaved
              ? t("quizz:quizzSaved")
              : "Version enregistrée ; de nouvelles modifications restent à sauvegarder.",
            { id: "quizz-save" },
          )
        }
        return currentSaved ? response.id : null
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "errors:quizz.failedToSave"
        if (message === "errors:quizz.conflict") {
          setSaveConflict(true)
        }
        toast.error(t(message, message), { id: "quizz-save" })
        return null
      } finally {
        saveSession.current.fail()
        setIsSaving(false)
      }
    },
    [
      socket,
      isConnected,
      subject,
      publicName,
      description,
      folder,
      tags,
      salonImage,
      listingImage,
      blindTest,
      podiumTheme,
      fontFamily,
      questions,
      quizzId,
      updatedAt,
      t,
      saveConflict,
      creationId,
      backupKey,
    ],
  )

  const handleConflictOverwrite = () => {
    setSaveConflict(false)
    void saveQuizz({ force: true })
  }

  const handleConflictReload = () => {
    // Retain the local copy until the user explicitly discards it on reload.
    window.location.reload()
  }

  // Backups may contain incomplete questions: restore drafts without applying
  // the playable schema, but reject malformed storage before using it as state.
  useEffect(() => {
    try {
      setPendingRestore(
        findDraftBackup(
          localStorage,
          backupKey,
          `rahoot-backup-${backupClientId}-`,
          initialData?.id,
        ),
      )
    } catch {
      toast.error("Le brouillon local ne peut pas être lu.")
    }
  }, [backupKey, backupClientId, initialData?.id])

  const handleApplyRestore = () => {
    if (pendingRestore) {
      const { backup, key } = pendingRestore
      restoredBackupKey.current = key
      if (backup.subject !== undefined) {
        setSubject(backup.subject)
      }

      if (backup.publicName !== undefined) {
        setPublicName(backup.publicName)
      }

      if (backup.description !== undefined) {
        setDescription(backup.description)
      }

      if (backup.folder !== undefined) {
        setFolder(backup.folder)
      }

      if (backup.tags !== undefined) {
        setTags(backup.tags)
      }

      // Missing optional fields in JSON mean they were cleared in the draft.
      setSalonImage(backup.salonImage)
      setListingImage(backup.listingImage)
      setBlindTest(backup.blindTest ?? false)
      setPodiumTheme(backup.podiumTheme)
      setFontFamily(backup.fontFamily)

      setQuestions(backup.questions.map(toQuestionWithId))

      if (typeof backup.savedId === "string") {
        setQuizzId(backup.savedId)
      }
      if (typeof backup.baseUpdatedAt === "number") {
        setUpdatedAt(backup.baseUpdatedAt)
      } else if (initialData?.id) {
        setSaveConflict(true)
      }
      markDirty()
      toast.success("Modifications restaurées depuis le cache local.")
    }

    setPendingRestore(null)
  }

  const handleDiscardRestore = () => {
    try {
      if (pendingRestore) {
        localStorage.removeItem(pendingRestore.key)
      }
      if (initialData?.id) {
        localStorage.removeItem(`rahoot-backup-${initialData.id}`)
      }
    } catch {
      /* Unavailable storage */
    }
    setPendingRestore(null)
  }

  const backupRef = useRef<() => void>(() => undefined)
  backupRef.current = () => {
    if (!dirtyRef.current || pendingRestore) {
      return
    }
    try {
      localStorage.setItem(
        backupKey,
        JSON.stringify({
          savedId: quizzId,
          baseUpdatedAt: updatedAt,
          savedAt: Date.now(),
          subject,
          publicName,
          description,
          folder,
          tags,
          salonImage,
          listingImage,
          blindTest,
          podiumTheme,
          fontFamily,
          questions: questions.map(({ id: _id, ...q }) => q),
        }),
      )
      if (
        restoredBackupKey.current &&
        restoredBackupKey.current !== backupKey
      ) {
        localStorage.removeItem(restoredBackupKey.current)
        restoredBackupKey.current = null
      }
    } catch {
      toast.error(
        "Le stockage local est plein ou indisponible. Enregistrez sur le serveur ou exportez le quiz.",
        { id: "quiz-backup-error" },
      )
    }
  }
  useEffect(() => {
    const timer = setTimeout(() => backupRef.current(), 400)
    return () => clearTimeout(timer)
  }, [
    subject,
    publicName,
    description,
    folder,
    tags,
    salonImage,
    listingImage,
    blindTest,
    podiumTheme,
    fontFamily,
    questions,
  ])

  const autosaveRef = useRef<() => void>(() => undefined)
  autosaveRef.current = () => {
    if (dirtyRef.current && !pendingRestore && !saveConflict) {
      void saveQuizz({ silent: true })
    }
  }
  useEffect(() => {
    const localTimer = setInterval(() => backupRef.current(), 3000)
    const serverTimer = setInterval(() => autosaveRef.current(), 10000)
    const flush = () => backupRef.current()
    window.addEventListener("beforeunload", flush)
    document.addEventListener("visibilitychange", flush)
    return () => {
      flush()
      if (!dirtyRef.current && !initialData) {
        try {
          sessionStorage.removeItem("quiz-draft-id")
        } catch {
          /* Unavailable */
        }
      }
      clearInterval(localTimer)
      clearInterval(serverTimer)
      window.removeEventListener("beforeunload", flush)
      document.removeEventListener("visibilitychange", flush)
    }
  }, [])

  // Élément du canvas ou boîte de mise en page sélectionné(e) : les flèches
  // déplacent la sélection au lieu de changer de slide.
  const hasCanvasSelection =
    Boolean(selectedId) || selectedLayoutKey !== undefined

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const tag = target?.tagName.toLowerCase()
      const inTextField =
        tag === "input" ||
        tag === "textarea" ||
        target?.isContentEditable === true

      if (
        e.defaultPrevented ||
        inTextField ||
        document.querySelector("[aria-modal=true], dialog[open]")
      ) {
        return
      }

      const ctrl = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()

      // ─── Annuler / Rétablir (Ctrl+Z / Ctrl+Y) ───
      if (ctrl && key === "z" && !e.shiftKey) {
        e.preventDefault()
        undo()

        return
      }

      if ((ctrl && key === "y") || (ctrl && key === "z" && e.shiftKey)) {
        e.preventDefault()
        redo()

        return
      }

      // La liste gère ses propres flèches et le déplacement au clavier.
      if (target?.closest("[data-editor-question-list]")) {
        return
      }

      // ─── Déplacement / Réorganisation (Ctrl+Flèche ou Alt+Flèche) ───
      if (
        (e.key === "ArrowUp" || e.key === "ArrowLeft") &&
        (ctrl || e.altKey)
      ) {
        if (currentIndex > 0) {
          e.preventDefault()
          reorderQuestions(currentIndex, currentIndex - 1)
        }

        return
      }

      if (
        (e.key === "ArrowDown" || e.key === "ArrowRight") &&
        (ctrl || e.altKey)
      ) {
        if (currentIndex < questions.length - 1) {
          e.preventDefault()
          reorderQuestions(currentIndex, currentIndex + 1)
        }

        return
      }

      // ─── Navigation entre slides (Flèches simples) ───
      // Ignoré si un élément du canvas est sélectionné : les flèches doivent
      // alors déplacer l'élément (géré localement dans SlideEditor), pas
      // changer de slide.
      if (hasCanvasSelection) {
        return
      }

      if (
        (e.key === "ArrowUp" || e.key === "ArrowLeft") &&
        !ctrl &&
        !e.altKey &&
        !e.shiftKey
      ) {
        if (currentIndex > 0) {
          e.preventDefault()
          handleSetCurrentIndex(currentIndex - 1)
        }

        return
      }

      if (
        (e.key === "ArrowDown" || e.key === "ArrowRight") &&
        !ctrl &&
        !e.altKey &&
        !e.shiftKey
      ) {
        if (currentIndex < questions.length - 1) {
          e.preventDefault()
          handleSetCurrentIndex(currentIndex + 1)
        }
      }
    }

    window.addEventListener("keydown", handler)

    return () => window.removeEventListener("keydown", handler)
  }, [
    undo,
    redo,
    currentIndex,
    questions.length,
    reorderQuestions,
    handleSetCurrentIndex,
    hasCanvasSelection,
  ])

  return (
    <QuizzEditorContext.Provider
      value={{
        validationIssues,
        showValidation,
        setShowValidation,
        validationTarget,
        goToIssue,
        quizzId,
        subject,
        publicName,
        description,
        folder,
        tags,
        salonImage,
        listingImage,
        blindTest,
        podiumTheme,
        fontFamily,
        setSubject: wrappedSetSubject,
        setPublicName: wrappedSetPublicName,
        setDescription: wrappedSetDescription,
        setFolder: wrappedSetFolder,
        setTags: wrappedSetTags,
        setSalonImage: wrappedSetSalonImage,
        setListingImage: wrappedSetListingImage,
        setBlindTest: (value) => {
          if (value !== blindTest) {
            setQuestions((prev) =>
              prev.map((q) => {
                if (
                  value &&
                  (q.type === "open" ||
                    (q.type === "mcq" && q.answers.every((a) => !a.trim())))
                ) {
                  return musicQuestion(q)
                }
                if (!value && q.type === "open" && q.filmOnly) {
                  return {
                    ...q,
                    correctAnswers: [q.songTitle ?? ""],
                    songTitle: undefined,
                    filmOnly: undefined,
                  }
                }
                if (!value && q.type === "open" && !q.songTitle?.trim()) {
                  return { ...q, songTitle: undefined }
                }

                return q
              }),
            )
          }
          setBlindTest(value)
          markDirty()
        },
        setPodiumTheme: wrappedSetPodiumTheme,
        setFontFamily: wrappedSetFontFamily,
        questions,
        currentIndex,
        currentQuestion,
        setCurrentIndex: handleSetCurrentIndex,
        addQuestion,
        removeQuestion,
        removeQuestions,
        reorderQuestions,
        duplicateQuestion,
        duplicateQuestions,
        updateQuestion,
        importQuestions,
        applyToAllQuestions,
        applyTimingToSimilarQuestions,
        changeQuestionType,
        selectedId,
        setSelectedId,
        selectedLayoutKey,
        setSelectedLayoutKey,
        selectedQuestionIds,
        setSelectedQuestionIds,
        selectSlide,
        saveQuizz,
        isDirty,
        isSaving,
        lastSaved,
        undo,
        redo,
        canUndo,
        canRedo,
        activeInspectorPanel,
        setActiveInspectorPanel,
        inspectorRequest,
        openInspector,
      }}
    >
      {children}

      {/* Emergency Cache Recovery Prompt Modal */}
      {pendingRestore && (
        <EditorDialog label={t("quizz:draftRecovery.title")}>
          <div className="bg-panel border-border animate-in fade-in zoom-in-95 flex max-h-[90vh] w-full max-w-md flex-col overflow-hidden rounded-xl border shadow-2xl duration-200">
            {/* Header */}
            <div className="border-border text-primary flex items-center gap-2 border-b px-6 py-4">
              <RotateCcw className="size-5 shrink-0" />
              <h3 className="text-ink text-base font-bold">
                {t("quizz:draftRecovery.title")}
              </h3>
            </div>
            {/* Body */}
            <div className="p-6 text-sm">
              <p className="text-ink-muted">
                {t("quizz:draftRecovery.description")}
              </p>
              <div className="border-border bg-surface mt-4 rounded-lg border p-3">
                <p className="text-ink font-semibold">
                  {pendingRestore.backup.subject ||
                    t("quizz:titleQuizzPlaceholder")}
                </p>
                <p className="text-ink-muted mt-1 text-xs">
                  {t("quizz:draftRecovery.questionCount", {
                    count: pendingRestore.backup.questions.length,
                  })}
                  {pendingRestore.backup.savedAt
                    ? ` · ${new Date(pendingRestore.backup.savedAt).toLocaleString(i18n.language)}`
                    : ""}
                </p>
              </div>
            </div>
            {/* Footer */}
            <div className="border-border bg-border/10 flex items-center justify-end gap-3 border-t px-6 py-4">
              <Button
                variant="secondary"
                size="sm"
                onClick={handleDiscardRestore}
              >
                {t("quizz:draftRecovery.discard")}
              </Button>
              <Button variant="primary" size="sm" onClick={handleApplyRestore}>
                {t("quizz:draftRecovery.restore")}
              </Button>
            </div>
          </div>
        </EditorDialog>
      )}

      {/* Conflit de sauvegarde : le quiz a été modifié ailleurs entre-temps */}
      {saveConflict && (
        <EditorDialog label="Conflit de sauvegarde">
          <div className="bg-panel border-border animate-in fade-in zoom-in-95 flex max-h-[90vh] w-full max-w-md flex-col overflow-hidden rounded-xl border shadow-2xl duration-200">
            {/* Header */}
            <div className="border-border text-danger flex items-center gap-2 border-b px-6 py-4">
              <RotateCcw className="size-5 shrink-0" />
              <h3 className="text-ink text-base font-bold">
                Conflit de sauvegarde
              </h3>
            </div>
            {/* Body */}
            <div className="p-6 text-sm">
              <p className="text-ink-muted">{t("errors:quizz.conflict")}</p>
            </div>
            {/* Footer */}
            <div className="border-border bg-border/10 flex items-center justify-end gap-3 border-t px-6 py-4">
              <Button
                variant="secondary"
                size="sm"
                onClick={handleConflictReload}
              >
                Recharger (perdre mes modifs)
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={handleConflictOverwrite}
              >
                Écraser quand même
              </Button>
            </div>
          </div>
        </EditorDialog>
      )}
    </QuizzEditorContext.Provider>
  )
}

export const useQuizzEditor = () => {
  const ctx = useContext(QuizzEditorContext)

  if (!ctx) {
    throw new Error("useQuizzEditor must be used inside QuizzEditorProvider")
  }

  return ctx
}
