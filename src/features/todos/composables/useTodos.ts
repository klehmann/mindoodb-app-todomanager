import {
  computed,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  shallowRef,
  watch,
  type ComputedRef,
  type Ref,
} from "vue";
import {
  canPreviewAttachment,
  type MindooDBAppAttachmentInfo,
  type MindooDBAppCapability,
  type MindooDBAppDatabase,
  type MindooDBAppDatabaseInfo,
} from "mindoodb-app-sdk";

import { createTodoUndo, type TodoChange, type TodoUndoStep } from "@/features/undo/todoUndo";
import { toStoredTodoFields } from "@/features/todos/composables/todoStoredValues";
import { formatFileSize, language, t, tn } from "@/lib/i18n";
import { useAttachmentAvailability } from "@/features/todos/composables/useAttachmentAvailability";

import {
  buildTodoSelectionKey,
  EMPTY_TODO_DRAFT,
  readTodoItem,
  snapshotTodo,
  type TodoDraft,
  type TodoFilterMode,
  type TodoItem,
  type TodoOrigin,
  type TodoQuadrant,
  type TodoSnapshot,
  type TodoSortMode,
} from "./todoTypes";
import { listTodos, type TodoListing } from "./listTodos";
import { withoutTakenBack, type RevertedOutcomes } from "@/lib/revertedDocuments";

/** How soon the board lists again while a summary buffer is being built. */
const SUMMARY_RELIST_MS = 2000;

function readErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function byDate(value: string | null) {
  return value ? Date.parse(value) || 0 : 0;
}

async function readAttachmentBlob(
  database: MindooDBAppDatabase,
  docId: string,
  attachmentName: string,
) {
  const stream = await database.attachments.openReadStream(
    docId,
    attachmentName,
  );
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const chunk = await stream.read();
      if (!chunk) {
        break;
      }
      chunks.push(chunk);
    }
  } finally {
    await stream.close();
  }

  return new Blob(chunks.map((chunk) => Uint8Array.from(chunk)));
}

function formatAttachmentSize(size: number) {
  return formatFileSize(size);
}

/** What an undo/redo step touched, for the notification: the subject or a count, marked when an agent made it. */
function describeUndoStep(step: TodoUndoStep) {
  const what = step.changes.length === 1
    ? t("undoWhatSubject", { subject: step.changes[0].subject })
    : tn("undoWhatCount", step.changes.length);
  return step.byAgent ? t("undoByAgent", { what }) : what;
}

/** Document fields searched (and indexed) by the built-in full-text search. */
const TODO_SEARCH_FIELDS = ["subject", "assignedTo", "description"];

function isFulltextNotEnabledError(error: unknown) {
  return (
    (error as { code?: string } | null)?.code === "fulltext-not-enabled" ||
    // Haven's bridge puts its code into the name of the error.
    (error instanceof Error && error.name === "fulltext-not-enabled") ||
    (error instanceof Error && error.message.includes("fulltext-not-enabled"))
  );
}

/** Case-insensitive substring fallback when a database has no full-text index. */
function todoMatchesQueryLocally(todo: TodoItem, query: string) {
  const normalized = query.toLocaleLowerCase();
  return [todo.subject, todo.assignedTo, todo.description].some((value) =>
    value.toLocaleLowerCase().includes(normalized),
  );
}

const DRAG_START_DISTANCE = 10;

/**
 * Content another app or the share sheet handed over, waiting in the "New todo"
 * dialog: the sender's name for the dialog, files to attach once the todo
 * exists, and the document it came from.
 */
export interface IncomingTodoPending {
  fromLabel: string | null;
  files: File[];
  origin: TodoOrigin | null;
}

/** What became of an incoming todo once the person pressed Create. */
export interface IncomingTodoCreated {
  databaseId: string;
  id: string;
  subject: string;
  /** Files that could not be attached. */
  failedFiles: number;
}

export interface UseTodosOptions {
  selectedDatabaseIds: Ref<string[]>;
  databases: Ref<MindooDBAppDatabaseInfo[]>;
  preferredDatabaseId: ComputedRef<string | null>;
  getDatabase: (databaseId: string) => Promise<MindooDBAppDatabase | null>;
  isTimeTravelActive?: ComputedRef<boolean>;
  loading: Ref<boolean>;
  busyAction: Ref<string | null>;
  error: Ref<string | null>;
  setSuccess: (message: string | null) => void;
}

export function useTodos(options: UseTodosOptions) {
  const todos = ref<TodoItem[]>([]);
  /**
   * Selection keys matched by the active full-text search, or `null` while
   * no search is active. Kept current by the `searchQuery` watcher below,
   * which fans out `documents.query({ text })` per selected database.
   */
  const searchResultKeys = ref<Set<string> | null>(null);
  let searchRunToken = 0;
  let searchDebounceHandle: ReturnType<typeof setTimeout> | null = null;
  /** Databases whose full-text index this session already ensured. */
  const fulltextEnsured = new Set<string>();
  const todoPointerDragState = reactive({
    todoId: "",
    active: false,
    started: false,
    pointerId: null as number | null,
    pointerType: "",
    startX: 0,
    startY: 0,
    x: 0,
    y: 0,
    hoverQuadrant: null as TodoQuadrant | null,
    hoverRecycle: false,
  });
  const selectedTodoIds = ref<string[]>([]);
  const draggedTodoIds = ref<string[]>([]);
  const dialogVisible = ref(false);
  const dialogMode = ref<"create" | "edit">("create");
  const dialogTodoId = ref<string | null>(null);
  const draftDatabaseId = ref<string | null>(null);
  const dialogAttachments = ref<MindooDBAppAttachmentInfo[]>([]);
  const attachmentUploadInputKey = ref(0);
  const draft = ref<TodoDraft>({ ...EMPTY_TODO_DRAFT });
  /** Incoming content the open "New todo" dialog was prefilled with, or null. */
  const incomingTodo = shallowRef<IncomingTodoPending | null>(null);
  /** Settles the delivery that waits for the person to create the todo or cancel. */
  let settleIncoming: ((created: IncomingTodoCreated | null) => void) | null = null;
  const searchQuery = ref("");
  const filterMode = ref<TodoFilterMode>("open");
  const sortMode = ref<TodoSortMode>("updated-desc");
  const activeMobileQuadrant = ref<TodoQuadrant>(1);
  const isTimeTravelActive = computed(
    () => options.isTimeTravelActive?.value ?? false,
  );
  function assertWritable() {
    if (isTimeTravelActive.value) {
      throw new Error(t("timeTravelReadOnly"));
    }
  }
  const databaseInfoById = computed<Record<string, MindooDBAppDatabaseInfo>>(
    () =>
      Object.fromEntries(
        options.databases.value.map((entry) => [entry.id, entry]),
      ),
  );
  const createTargetDatabases = computed(() =>
    isTimeTravelActive.value ? [] : options.databases.value,
  );
  const canCreateAny = computed(
    () =>
      !isTimeTravelActive.value &&
      createTargetDatabases.value.some((entry) =>
        entry.capabilities.includes("create"),
      ),
  );
  const currentDialogTodo = computed(() =>
    dialogTodoId.value
      ? (todos.value.find((todo) => todo.selectionKey === dialogTodoId.value) ??
        null)
      : null,
  );

  /**
   * Which of the open todo's files are on this device. Databases that sync
   * attachments "on demand" keep only own and pinned files locally; the dialog
   * marks the rest and offers to keep them offline.
   */
  const dialogDatabase = shallowRef<MindooDBAppDatabase | null>(null);
  watch(
    () => currentDialogTodo.value?.databaseId ?? null,
    async (databaseId) => {
      const next = databaseId ? await options.getDatabase(databaseId) : null;
      if (databaseId === (currentDialogTodo.value?.databaseId ?? null)) dialogDatabase.value = next;
    },
    { immediate: true },
  );
  const attachmentAvailability = useAttachmentAvailability({
    database: dialogDatabase,
    docId: computed(() => currentDialogTodo.value?.id ?? null),
    attachmentIds: computed(() => dialogAttachments.value.map((attachment) => attachment.attachmentId)),
    locale: computed(() => language.value),
    onError(message) {
      options.error.value = message;
    },
  });

  function isDialogAttachmentNotOnDevice(attachmentName: string) {
    const attachment = dialogAttachments.value.find(
      (entry) => entry.fileName === attachmentName || entry.attachmentId === attachmentName,
    );
    return attachmentAvailability.isNotOnDevice(attachment?.attachmentId ?? attachmentName);
  }

  /** Failure text for reading a file; names the server for files not on the device. */
  function attachmentReadError(attachmentName: string, error: unknown, fallback: string) {
    return isDialogAttachmentNotOnDevice(attachmentName)
      ? t("offlineReadFailed", { name: attachmentName })
      : readErrorMessage(error, fallback);
  }
  const dialogDatabaseId = computed(
    () => currentDialogTodo.value?.databaseId ?? draftDatabaseId.value ?? null,
  );
  const dialogDatabaseInfo = computed(() =>
    dialogDatabaseId.value
      ? (databaseInfoById.value[dialogDatabaseId.value] ?? null)
      : null,
  );
  const dialogDocumentId = computed(() => currentDialogTodo.value?.id ?? null);

  const selectedTodoSet = computed(() => new Set(selectedTodoIds.value));
  const selectedCount = computed(() => selectedTodoIds.value.length);
  const selectedTodos = computed(() =>
    todos.value.filter((todo) => selectedTodoSet.value.has(todo.selectionKey)),
  );
  const selectedQuadrants = computed(() =>
    Array.from(new Set(selectedTodos.value.map((todo) => todo.quadrant))),
  );
  const canUpdateSelected = computed(
    () =>
      selectedTodos.value.length > 0 &&
      !isTimeTravelActive.value &&
      selectedTodos.value.every(
        (todo) =>
          databaseInfoById.value[todo.databaseId]?.capabilities.includes(
            "update",
          ) ?? false,
      ),
  );
  const canDeleteSelected = computed(
    () =>
      selectedTodos.value.length > 0 &&
      !isTimeTravelActive.value &&
      selectedTodos.value.every(
        (todo) =>
          databaseInfoById.value[todo.databaseId]?.capabilities.includes(
            "delete",
          ) ?? false,
      ),
  );
  const canUseDialogAttachments = computed(() =>
    dialogDatabaseId.value && !isTimeTravelActive.value
      ? (databaseInfoById.value[dialogDatabaseId.value]?.capabilities.includes(
          "attachments",
        ) ?? false)
      : false,
  );
  const canManageDialogAttachments = computed(() =>
    dialogDatabaseId.value && !isTimeTravelActive.value
      ? (databaseInfoById.value[dialogDatabaseId.value]?.capabilities.includes(
          "attachments",
        ) ??
          false) &&
        (databaseInfoById.value[dialogDatabaseId.value]?.capabilities.includes(
          "update",
        ) ??
          false)
      : false,
  );

  const filteredTodos = computed(() => {
    const query = searchQuery.value.trim();
    let filtered = todos.value.filter((todo) => {
      if (filterMode.value === "open" && todo.completed) {
        return false;
      }
      if (filterMode.value === "completed" && !todo.completed) {
        return false;
      }
      return true;
    });

    if (query && searchResultKeys.value) {
      const matchingTodoIds = searchResultKeys.value;
      filtered = filtered.filter((todo) =>
        matchingTodoIds.has(todo.selectionKey),
      );
    }

    filtered.sort((left, right) => {
      switch (sortMode.value) {
        case "subject-asc":
          return left.subject.localeCompare(right.subject);
        case "due-asc":
          return (
            byDate(left.dueAt) - byDate(right.dueAt) ||
            left.subject.localeCompare(right.subject)
          );
        case "created-desc":
          return (
            byDate(right.createdAt) - byDate(left.createdAt) ||
            left.subject.localeCompare(right.subject)
          );
        case "updated-desc":
        default:
          return (
            byDate(right.updatedAt) - byDate(left.updatedAt) ||
            left.subject.localeCompare(right.subject)
          );
      }
    });

    return filtered;
  });

  const todosByQuadrant = computed(() => ({
    1: filteredTodos.value.filter((todo) => todo.quadrant === 1),
    2: filteredTodos.value.filter((todo) => todo.quadrant === 2),
    3: filteredTodos.value.filter((todo) => todo.quadrant === 3),
    4: filteredTodos.value.filter((todo) => todo.quadrant === 4),
  }));

  const mobileTodos = computed(
    () => todosByQuadrant.value[activeMobileQuadrant.value],
  );
  const dragPreviewTodo = computed(() =>
    findTodoBySelectionKey(todoPointerDragState.todoId),
  );
  const dragPreviewStyle = computed(() => ({
    transform: `translate(${todoPointerDragState.x + 12}px, ${todoPointerDragState.y + 12}px)`,
  }));

  let suppressTodoClickUntil = 0;

  function updateTodoDropTarget(clientX: number, clientY: number) {
    if (typeof document === "undefined") {
      todoPointerDragState.hoverQuadrant = null;
      todoPointerDragState.hoverRecycle = false;
      return;
    }

    const target = document.elementFromPoint(
      clientX,
      clientY,
    ) as HTMLElement | null;
    const recycleTarget = target?.closest("[data-todo-drop-target='recycle']");
    const quadrantTarget = target?.closest("[data-todo-quadrant]");
    todoPointerDragState.hoverRecycle = Boolean(recycleTarget);
    todoPointerDragState.hoverQuadrant = quadrantTarget
      ? (Number(
          quadrantTarget.getAttribute("data-todo-quadrant"),
        ) as TodoQuadrant)
      : null;
  }

  // Todo cards are user-select: none, but WebKit (Safari, Haven desktop) still
  // starts a text selection on mousedown and extends it into the quadrant titles
  // and counters while the todo is dragged. Mouse drags are not preventDefault()ed,
  // so the whole document is unselectable from pointerdown until pointerup.
  function clearTextSelection() {
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed) {
      selection.removeAllRanges();
    }
  }

  function setTextSelectionSuppressed(suppressed: boolean) {
    document.documentElement.classList.toggle("todo-dragging", suppressed);
  }

  function handleDocumentSelectStart(event: Event) {
    if (todoPointerDragState.todoId) {
      event.preventDefault();
    }
  }

  function resetTodoPointerDrag() {
    if (todoPointerDragState.active) {
      endDrag();
    }
    setTextSelectionSuppressed(false);
    todoPointerDragState.todoId = "";
    todoPointerDragState.active = false;
    todoPointerDragState.started = false;
    todoPointerDragState.pointerId = null;
    todoPointerDragState.pointerType = "";
    todoPointerDragState.startX = 0;
    todoPointerDragState.startY = 0;
    todoPointerDragState.x = 0;
    todoPointerDragState.y = 0;
    todoPointerDragState.hoverQuadrant = null;
    todoPointerDragState.hoverRecycle = false;
  }

  function startTodoPointerDrag(clientX: number, clientY: number) {
    if (!todoPointerDragState.todoId || todoPointerDragState.started) {
      return;
    }
    todoPointerDragState.active = true;
    todoPointerDragState.started = true;
    clearTextSelection();
    todoPointerDragState.x = clientX;
    todoPointerDragState.y = clientY;
    beginDrag(todoPointerDragState.todoId);
    updateTodoDropTarget(clientX, clientY);
  }

  function shouldSuppressTodoCardClick() {
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    return now < suppressTodoClickUntil;
  }

  function handleTodoPointerDown(todoId: string, event: PointerEvent) {
    if (event.button === 2) {
      return;
    }

    todoPointerDragState.todoId = todoId;
    todoPointerDragState.pointerId = event.pointerId;
    todoPointerDragState.pointerType = event.pointerType;
    todoPointerDragState.startX = event.clientX;
    todoPointerDragState.startY = event.clientY;
    todoPointerDragState.x = event.clientX;
    todoPointerDragState.y = event.clientY;
    todoPointerDragState.hoverQuadrant = null;
    todoPointerDragState.hoverRecycle = false;
    setTextSelectionSuppressed(true);
  }

  function handleTodoPointerMove(event: PointerEvent) {
    if (
      todoPointerDragState.pointerId !== event.pointerId ||
      !todoPointerDragState.todoId
    ) {
      return;
    }

    todoPointerDragState.x = event.clientX;
    todoPointerDragState.y = event.clientY;

    if (!todoPointerDragState.started) {
      const distance = Math.hypot(
        event.clientX - todoPointerDragState.startX,
        event.clientY - todoPointerDragState.startY,
      );
      if (distance >= DRAG_START_DISTANCE) {
        if (event.pointerType === "touch" && event.cancelable) {
          event.preventDefault();
        }
        startTodoPointerDrag(event.clientX, event.clientY);
      }
      return;
    }

    if (todoPointerDragState.active) {
      if (event.pointerType === "touch" && event.cancelable) {
        event.preventDefault();
      }
      clearTextSelection();
      updateTodoDropTarget(event.clientX, event.clientY);
    }
  }

  async function handleTodoPointerUp(event: PointerEvent) {
    if (todoPointerDragState.pointerId !== event.pointerId) {
      return;
    }

    const hoveredQuadrant = todoPointerDragState.hoverQuadrant;
    const hoveredRecycle = todoPointerDragState.hoverRecycle;
    const draggedIds = [...draggedTodoIds.value];
    const shouldDelete =
      todoPointerDragState.active && hoveredRecycle && draggedIds.length > 0;
    const shouldMove =
      todoPointerDragState.active &&
      Boolean(hoveredQuadrant) &&
      draggedIds.some(
        (todoId) =>
          findTodoBySelectionKey(todoId)?.quadrant !== hoveredQuadrant,
      );

    if (todoPointerDragState.active || todoPointerDragState.started) {
      suppressTodoClickUntil =
        typeof performance !== "undefined"
          ? performance.now() + 250
          : Date.now() + 250;
    }

    resetTodoPointerDrag();

    if (shouldDelete) {
      await deleteTodos(draggedIds);
      return;
    }

    if (shouldMove && hoveredQuadrant) {
      await moveTodos(draggedIds, hoveredQuadrant);
    }
  }

  function handleTodoPointerCancel() {
    resetTodoPointerDrag();
  }

  function setSelectedTodoIds(ids: string[]) {
    selectedTodoIds.value = Array.from(new Set(ids)).filter((id) =>
      todos.value.some((todo) => todo.selectionKey === id),
    );
  }

  function clearSelection() {
    selectedTodoIds.value = [];
  }

  function isSelected(todoKey: string) {
    return selectedTodoSet.value.has(todoKey);
  }

  function selectTodo(todoKey: string, additive = false) {
    if (additive) {
      if (isSelected(todoKey)) {
        selectedTodoIds.value = selectedTodoIds.value.filter(
          (id) => id !== todoKey,
        );
      } else {
        selectedTodoIds.value = [...selectedTodoIds.value, todoKey];
      }
      return;
    }

    selectedTodoIds.value = [todoKey];
  }

  function findTodoBySelectionKey(todoKey: string | null) {
    return todoKey
      ? (todos.value.find((todo) => todo.selectionKey === todoKey) ?? null)
      : null;
  }

  function defaultDraftDatabaseId() {
    if (
      draftDatabaseId.value &&
      databaseInfoById.value[draftDatabaseId.value]
    ) {
      return draftDatabaseId.value;
    }

    if (
      options.preferredDatabaseId.value &&
      databaseInfoById.value[options.preferredDatabaseId.value]
    ) {
      return options.preferredDatabaseId.value;
    }

    return options.databases.value[0]?.id ?? null;
  }

  function startCreateTodo(
    quadrant: TodoQuadrant = activeMobileQuadrant.value,
    databaseId = defaultDraftDatabaseId(),
  ) {
    // Gate creation exactly like the "New todo" toolbar button (`canCreateAny`):
    // block it in time-travel (read-only) mode or when no database grants create
    // access, so alternate entry points — quadrant double-click, mobile FAB —
    // can't bypass the disabled button and open the dialog anyway.
    if (!canCreateAny.value) {
      return;
    }
    dialogMode.value = "create";
    dialogTodoId.value = null;
    draftDatabaseId.value = databaseId;
    dialogAttachments.value = [];
    draft.value = {
      ...EMPTY_TODO_DRAFT,
      quadrant,
    };
    dialogVisible.value = true;
  }

  function draftOf(todo: TodoItem): TodoDraft {
    return {
      subject: todo.subject,
      assignedTo: todo.assignedTo,
      description: todo.description,
      quadrant: todo.quadrant,
      dueAt: todo.dueAt,
      startAt: todo.startAt,
      completed: todo.completed,
    };
  }
  /** What the dialog was filled with, to tell what the person changed since. */
  let openedDraft: TodoDraft | null = null;

  /**
   * The person took back changes to these todos in Haven: the dialog of a removed
   * todo closes, that of a restored one shows it as it was and keeps what they typed.
   */
  async function followReverted(databaseId: string, outcomes: RevertedOutcomes) {
    todoUndo.forget(databaseId, new Set(outcomes.keys()));
    const openKey = dialogVisible.value && dialogMode.value === "edit" ? dialogTodoId.value : null;
    const opened = openKey ? findTodoBySelectionKey(openKey) : null;
    const outcome = opened?.databaseId === databaseId ? outcomes.get(opened.id) : undefined;
    if (outcome === "removed") closeDialog();
    await listAllTodos();
    if (outcome !== "restored" || !openKey) return;
    const typed = draft.value;
    const before = openedDraft ?? typed;
    await openTodo(openKey);
    draft.value = withoutTakenBack(typed, before, draft.value);
  }

  async function openTodo(todoKey: string) {
    const existingTodo = todos.value.find(
      (entry) => entry.selectionKey === todoKey,
    );
    if (!existingTodo) {
      return;
    }

    let todo = existingTodo;
    try {
      const database = await options.getDatabase(existingTodo.databaseId);
      const document = database
        ? await database.documents.get(existingTodo.id)
        : null;
      if (document) {
        todo = readTodoItem(document, existingTodo.databaseId);
      }
    } catch {
      // Fall back to the currently listed row when the full document cannot be fetched.
    }

    dialogMode.value = "edit";
    dialogTodoId.value = todo.selectionKey;
    draftDatabaseId.value = todo.databaseId;
    draft.value = draftOf(todo);
    openedDraft = draftOf(todo);
    dialogAttachments.value = [...todo.attachments];
    dialogVisible.value = true;
  }

  function closeDialog() {
    dialogVisible.value = false;
    draftDatabaseId.value = null;
    dialogAttachments.value = [];
  }

  function finishIncoming(created: IncomingTodoCreated | null) {
    const settle = settleIncoming;
    settleIncoming = null;
    incomingTodo.value = null;
    settle?.(created);
  }

  /**
   * Opens the "New todo" dialog prefilled with incoming content. Resolves with
   * the created todo when the person presses Create, or null when they close
   * the dialog. Null right away when creating is not possible.
   */
  function startIncomingTodo(
    prefill: { subject: string; description: string } & IncomingTodoPending,
  ): Promise<IncomingTodoCreated | null> {
    finishIncoming(null);
    if (!canCreateAny.value) {
      return Promise.resolve(null);
    }
    startCreateTodo();
    draft.value = {
      ...draft.value,
      subject: prefill.subject,
      description: prefill.description,
    };
    incomingTodo.value = {
      fromLabel: prefill.fromLabel,
      files: [...prefill.files],
      origin: prefill.origin,
    };
    return new Promise((resolve) => {
      settleIncoming = resolve;
    });
  }

  // Closing the dialog without creating the todo declines the incoming content.
  watch(
    dialogVisible,
    (visible) => {
      if (!visible && settleIncoming) {
        finishIncoming(null);
      }
    },
    { flush: "sync" },
  );

  function setDraft<K extends keyof TodoDraft>(key: K, value: TodoDraft[K]) {
    draft.value = {
      ...draft.value,
      [key]: value,
    };
  }

  async function readDatabaseTodos(databaseId: string, listOptions: { requireComplete?: boolean } = {}): Promise<TodoListing> {
    const databaseInfo = databaseInfoById.value[databaseId];
    if (!databaseInfo?.capabilities.includes("read")) {
      return { todos: [], complete: true };
    }

    const database = await options.getDatabase(databaseId);
    if (!database) {
      return { todos: [], complete: true };
    }

    return await listTodos(database, databaseId, listOptions);
  }

  /** Every todo of one database, complete even while its summary is being built (agent tools). */
  async function listDatabaseTodos(databaseId: string): Promise<TodoItem[]> {
    return (await readDatabaseTodos(databaseId, { requireComplete: true })).todos;
  }

  /** While a summary buffer is still being built, the board lists again shortly. */
  let relistHandle: ReturnType<typeof setTimeout> | null = null;
  function scheduleRelist(incomplete: boolean) {
    if (relistHandle !== null) {
      clearTimeout(relistHandle);
      relistHandle = null;
    }
    if (!incomplete) {
      return;
    }
    relistHandle = setTimeout(() => {
      relistHandle = null;
      void listAllTodos().catch(() => {});
    }, SUMMARY_RELIST_MS);
  }

  async function listAllTodos() {
    const readableDatabaseIds = options.selectedDatabaseIds.value.filter(
      (databaseId) =>
        databaseInfoById.value[databaseId]?.capabilities.includes("read") ??
        false,
    );

    if (!readableDatabaseIds.length) {
      todos.value = [];
      searchResultKeys.value = null;
      clearSelection();
      return;
    }

    const groups = await Promise.all(
      readableDatabaseIds.map(
        async (databaseId) => await readDatabaseTodos(databaseId),
      ),
    );
    todos.value = groups.flatMap((group) => group.todos);
    scheduleRelist(groups.some((group) => !group.complete));
    if (searchQuery.value.trim()) {
      await runTodoSearch();
    }
    setSelectedTodoIds(selectedTodoIds.value);
    if (dialogTodoId.value) {
      applyDialogAttachmentsFromTodoList(dialogTodoId.value);
    }
  }

  /**
   * Turn on the database's built-in full-text index for the todo search
   * fields (once per database and session; the write itself is idempotent).
   * Databases without the `update` capability are skipped — searches there
   * fall back to a local substring match.
   */
  async function ensureFulltextEnabled(
    databaseId: string,
    database: MindooDBAppDatabase,
  ) {
    if (fulltextEnsured.has(databaseId) || isTimeTravelActive.value) {
      return;
    }
    fulltextEnsured.add(databaseId);
    if (
      !databaseInfoById.value[databaseId]?.capabilities.includes("update")
    ) {
      return;
    }
    try {
      const setup = await database.getFulltextSetup();
      if (setup?.enabled !== true) {
        await database.setFulltextSetup({
          enabled: true,
          include: TODO_SEARCH_FIELDS,
        });
      }
    } catch (error) {
      console.warn("Enabling the full-text index failed", {
        databaseId,
        error,
      });
    }
  }

  /**
   * Fan the active search out to every selected database through the
   * host's full-text index (`documents.query` with a `text` clause) and
   * collect the matching selection keys. Databases without an enabled
   * index fall back to a local substring match over the loaded todos.
   */
  async function runTodoSearch() {
    const query = searchQuery.value.trim();
    const token = ++searchRunToken;
    if (!query) {
      searchResultKeys.value = null;
      return;
    }

    const readableDatabaseIds = options.selectedDatabaseIds.value.filter(
      (databaseId) =>
        databaseInfoById.value[databaseId]?.capabilities.includes("read") ??
        false,
    );

    const keys = new Set<string>();
    await Promise.all(
      readableDatabaseIds.map(async (databaseId) => {
        const database = await options.getDatabase(databaseId);
        if (!database) {
          return;
        }
        await ensureFulltextEnabled(databaseId, database);
        try {
          const result = await database.documents.query({
            text: { query, fields: TODO_SEARCH_FIELDS },
            limit: 1000,
          });
          for (const row of result.rows) {
            keys.add(buildTodoSelectionKey(databaseId, row.docId));
          }
        } catch (error) {
          if (!isFulltextNotEnabledError(error)) {
            console.warn("Full-text search failed", { databaseId, error });
          }
          for (const todo of todos.value) {
            if (
              todo.databaseId === databaseId &&
              todoMatchesQueryLocally(todo, query)
            ) {
              keys.add(todo.selectionKey);
            }
          }
        }
      }),
    );

    if (token === searchRunToken) {
      searchResultKeys.value = keys;
    }
  }

  watch(searchQuery, (query) => {
    if (searchDebounceHandle !== null) {
      clearTimeout(searchDebounceHandle);
      searchDebounceHandle = null;
    }
    if (!query.trim()) {
      searchRunToken += 1;
      searchResultKeys.value = null;
      return;
    }
    searchDebounceHandle = setTimeout(() => {
      searchDebounceHandle = null;
      void runTodoSearch();
    }, 200);
  });

  async function refreshTodos() {
    options.error.value = null;
    options.loading.value = true;
    try {
      await listAllTodos();
    } catch (error) {
      options.error.value = readErrorMessage(error, t("refreshFailed"));
      throw error;
    } finally {
      options.loading.value = false;
    }
  }

  function canUseTodoAttachments(todoKey: string) {
    const todo = findTodoBySelectionKey(todoKey);
    if (!todo) {
      return false;
    }
    return (
      databaseInfoById.value[todo.databaseId]?.capabilities.includes(
        "attachments",
      ) ?? false
    );
  }

  function canManageTodoAttachments(todoKey: string) {
    const todo = findTodoBySelectionKey(todoKey);
    if (!todo) {
      return false;
    }
    const capabilities =
      databaseInfoById.value[todo.databaseId]?.capabilities ?? [];
    return (
      capabilities.includes("attachments") && capabilities.includes("update")
    );
  }

  function applyDialogAttachmentsFromTodoList(todoKey: string) {
    if (dialogTodoId.value !== todoKey) {
      return;
    }
    const todo = findTodoBySelectionKey(todoKey);
    dialogAttachments.value = todo ? [...todo.attachments] : [];
  }

  function getTodoAttachmentCount(todoKey: string) {
    return findTodoBySelectionKey(todoKey)?.attachments.length ?? 0;
  }

  function getTodoAttachmentTooltip(todoKey: string) {
    const todo = findTodoBySelectionKey(todoKey);
    const items = todo?.attachments;
    if (!items?.length) {
      return t("noAttachments");
    }

    return items
      .map(
        (attachment) =>
          `${attachment.fileName} (${formatAttachmentSize(attachment.size)})`,
      )
      .join("\n");
  }

  async function uploadTodoAttachments(
    todoKey: string | null,
    fileList: FileList | readonly File[] | null,
  ) {
    assertWritable();
    const todo = findTodoBySelectionKey(todoKey);
    const files = fileList ? Array.from(fileList) : [];
    if (!todo || !files.length) {
      return;
    }
    if (!canManageTodoAttachments(todo.selectionKey)) {
      throw new Error(t("attachmentsNotAllowed"));
    }

    const database = await options.getDatabase(todo.databaseId);
    if (!database) {
      throw new Error(t("databaseOpenFailed"));
    }

    options.busyAction.value = "Uploading attachment";
    options.error.value = null;

    try {
      for (const file of files) {
        const stream = await database.attachments.openWriteStream(
          todo.id,
          file.name,
          file.type || "application/octet-stream",
        );

        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const chunkSize = 64 * 1024;
          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            await stream.write(bytes.slice(offset, offset + chunkSize));
          }
          await stream.close();
        } catch (streamError) {
          await stream.abort();
          throw streamError;
        }
      }

      attachmentUploadInputKey.value += 1;
      await listAllTodos();
      options.setSuccess(tn("uploaded", files.length));
    } catch (uploadError) {
      options.error.value = readErrorMessage(
        uploadError,
        t("uploadFailed"),
      );
      throw uploadError;
    } finally {
      options.busyAction.value = null;
    }
  }

  async function uploadDialogAttachments(
    fileList: FileList | readonly File[] | null,
  ) {
    await uploadTodoAttachments(dialogTodoId.value, fileList);
  }

  async function scanDialogAttachment() {
    assertWritable();
    const todo = currentDialogTodo.value;
    if (!todo || !canManageDialogAttachments.value) {
      return;
    }

    const database = await options.getDatabase(todo.databaseId);
    if (!database) {
      throw new Error(t("databaseOpenFailed"));
    }

    options.busyAction.value = "Scanning attachment";
    options.error.value = null;

    try {
      const result = await database.attachments.scan(todo.id, {
        defaultFileName: `scan-${todo.id}.pdf`,
        preset: "a4-portrait",
        mimeType: "application/pdf",
      });
      if (result.ok) {
        attachmentUploadInputKey.value += 1;
        await listAllTodos();
        options.setSuccess(t("scanned"));
      }
    } catch (scanError) {
      options.error.value = readErrorMessage(
        scanError,
        t("scanFailed"),
      );
      throw scanError;
    } finally {
      options.busyAction.value = null;
    }
  }

  async function previewDialogAttachment(attachmentName: string) {
    const todo = currentDialogTodo.value;
    if (!todo || !canUseDialogAttachments.value) {
      return;
    }

    const database = await options.getDatabase(todo.databaseId);
    if (!database) {
      throw new Error(t("databaseOpenFailed"));
    }

    options.busyAction.value = "Opening attachment preview";
    options.error.value = null;

    try {
      await database.attachments.openPreview(todo.id, attachmentName);
    } catch (previewError) {
      options.error.value = attachmentReadError(attachmentName, previewError, t("previewFailed"));
      throw previewError;
    } finally {
      options.busyAction.value = null;
    }
  }

  async function downloadDialogAttachment(attachmentName: string) {
    const todo = currentDialogTodo.value;
    if (!todo || !canUseDialogAttachments.value) {
      return;
    }

    const database = await options.getDatabase(todo.databaseId);
    if (!database) {
      throw new Error(t("databaseOpenFailed"));
    }

    options.busyAction.value = "Extracting attachment";
    options.error.value = null;

    try {
      const blob = await readAttachmentBlob(database, todo.id, attachmentName);
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = attachmentName;
      link.click();
      URL.revokeObjectURL(url);
    } catch (downloadError) {
      options.error.value = attachmentReadError(attachmentName, downloadError, t("extractFailed"));
      throw downloadError;
    } finally {
      options.busyAction.value = null;
    }
  }

  async function removeDialogAttachment(attachmentName: string) {
    assertWritable();
    const todo = currentDialogTodo.value;
    if (!todo || !canManageDialogAttachments.value) {
      return;
    }

    const database = await options.getDatabase(todo.databaseId);
    if (!database) {
      throw new Error(t("databaseOpenFailed"));
    }

    options.busyAction.value = "Removing attachment";
    options.error.value = null;

    try {
      await database.attachments.remove(todo.id, attachmentName);
      attachmentUploadInputKey.value += 1;
      await listAllTodos();
      options.setSuccess(t("removed", { name: attachmentName }));
    } catch (removeError) {
      options.error.value = readErrorMessage(
        removeError,
        t("removeFailed"),
      );
      throw removeError;
    } finally {
      options.busyAction.value = null;
    }
  }

  function canPreviewDialogAttachment(fileName: string, mimeType: string) {
    return canPreviewAttachment(fileName, mimeType);
  }

  function requireCapability(databaseId: string, capability: MindooDBAppCapability, message: string) {
    if (!(databaseInfoById.value[databaseId]?.capabilities.includes(capability) ?? false)) {
      throw new Error(message);
    }
  }

  async function requireDatabase(databaseId: string) {
    const database = await options.getDatabase(databaseId);
    if (!database) {
      throw new Error(t("databaseOpenFailed"));
    }
    return database;
  }

  function resolveTodos(todoKeys: string[]) {
    return todoKeys
      .map((todoKey) => todos.value.find((todo) => todo.selectionKey === todoKey) ?? null)
      .filter((todo): todo is TodoItem => Boolean(todo));
  }

  /**
   * Creates todos as one undo step and reloads the board. The writing core
   * behind the dialog and the agent tools; callers handle busy state and
   * messages.
   */
  async function createTodos(
    inputs: Array<{ databaseId: string; fields: Partial<TodoSnapshot> }>,
    label: string,
    byAgent = false,
  ) {
    assertWritable();
    const changes: TodoChange[] = [];
    for (const input of inputs) {
      requireCapability(input.databaseId, "create", t("createNotAllowed"));
    }
    for (const input of inputs) {
      const database = await requireDatabase(input.databaseId);
      const fields: TodoSnapshot = {
        ...EMPTY_TODO_DRAFT,
        assignedToId: null,
        originApp: null,
        originId: null,
        originLabel: null,
        ...input.fields,
      };
      const stored = Object.fromEntries(
        Object.entries(fields).filter(
          ([key, value]) => !((key.startsWith("origin") || key === "assignedToId") && value === null),
        ),
      );
      const now = new Date().toISOString();
      const created = await database.documents.create({
        set: toStoredTodoFields({ ...stored, createdAt: now, updatedAt: now }),
      });
      changes.push({
        databaseId: input.databaseId,
        todoId: created.id,
        subject: String(fields.subject),
        before: null,
        after: fields,
      });
    }
    const step = todoUndo.record(label, changes, byAgent);
    await listAllTodos();
    return {
      created: changes.map((change) => ({ databaseId: change.databaseId, id: change.todoId })),
      step,
    };
  }

  /** Changes fields of todos as one undo step and reloads the board. */
  async function editTodos(
    edits: Array<{ todo: TodoItem; set: Partial<TodoSnapshot> }>,
    label: string,
    byAgent = false,
  ) {
    assertWritable();
    for (const edit of edits) {
      requireCapability(edit.todo.databaseId, "update", t("updateNotAllowed"));
    }
    const changes: TodoChange[] = [];
    for (const edit of edits) {
      const database = await requireDatabase(edit.todo.databaseId);
      const set: Record<string, unknown> = { ...edit.set, updatedAt: new Date().toISOString() };
      if (!edit.todo.createdAt) {
        set.createdAt = set.updatedAt;
      }
      await database.documents.update(edit.todo.id, { set: toStoredTodoFields(set) });
      const before = snapshotTodo(edit.todo);
      const after = { ...before, ...edit.set };
      changes.push({
        databaseId: edit.todo.databaseId,
        todoId: edit.todo.id,
        subject: String(after.subject),
        before,
        after,
      });
    }
    const step = todoUndo.record(label, changes, byAgent);
    await listAllTodos();
    return { step };
  }

  /** Deletes todos as one undo step (undo brings them back) and reloads the board. */
  async function removeTodos(list: TodoItem[], label: string, byAgent = false) {
    assertWritable();
    for (const todo of list) {
      requireCapability(todo.databaseId, "delete", t("deleteNotAllowed"));
    }
    const changes: TodoChange[] = list.map((todo) => ({
      databaseId: todo.databaseId,
      todoId: todo.id,
      subject: todo.subject,
      before: snapshotTodo(todo),
      after: null,
    }));
    // One write per database instead of one per todo.
    for (const databaseId of new Set(list.map((todo) => todo.databaseId))) {
      const database = await requireDatabase(databaseId);
      await database.documents.deleteMany(list.filter((todo) => todo.databaseId === databaseId).map((todo) => todo.id));
    }
    const step = todoUndo.record(label, changes, byAgent);
    await listAllTodos();
    return { step };
  }

  const todoUndo = createTodoUndo({
    getDatabase: options.getDatabase,
    afterApply: async () => {
      await listAllTodos();
    },
  });

  /** Undo/redo from the UI (toolbar, Ctrl+Z), with a message for the user. */
  async function undoLastChange() {
    if (isTimeTravelActive.value || !todoUndo.canUndo.value) {
      return;
    }
    options.busyAction.value = "Undoing";
    options.error.value = null;
    try {
      const [step] = await todoUndo.undo();
      if (step) {
        options.setSuccess(t("undone", { what: describeUndoStep(step) }));
      }
    } catch (error) {
      options.error.value = readErrorMessage(error, t("undoFailed"));
    } finally {
      options.busyAction.value = null;
    }
  }

  async function redoLastChange() {
    if (isTimeTravelActive.value || !todoUndo.canRedo.value) {
      return;
    }
    options.busyAction.value = "Redoing";
    options.error.value = null;
    try {
      const [step] = await todoUndo.redo();
      if (step) {
        options.setSuccess(t("redone", { what: describeUndoStep(step) }));
      }
    } catch (error) {
      options.error.value = readErrorMessage(error, t("redoFailed"));
    } finally {
      options.busyAction.value = null;
    }
  }

  async function saveDialogTodo() {
    assertWritable();
    const nextSubject = draft.value.subject.trim();
    if (!nextSubject) {
      options.error.value = t("subjectRequired");
      return;
    }

    options.error.value = null;
    options.busyAction.value =
      dialogMode.value === "create" ? "Creating todo" : "Saving todo";

    try {
      if (dialogMode.value === "create") {
        const targetDatabaseId =
          draftDatabaseId.value ?? defaultDraftDatabaseId();
        if (!targetDatabaseId) {
          throw new Error(t("noTargetDatabase"));
        }

        const incoming = incomingTodo.value;
        const origin = incoming?.origin;
        const { created } = await createTodos(
          [{
            databaseId: targetDatabaseId,
            fields: {
              ...draft.value,
              subject: nextSubject,
              ...(origin
                ? { originApp: origin.app, originId: origin.id, originLabel: origin.label ?? null }
                : {}),
            },
          }],
          `Create "${nextSubject}"`,
        );
        const createdKeys = created.map((entry) => buildTodoSelectionKey(entry.databaseId, entry.id));
        setSelectedTodoIds(createdKeys);
        // Files that came with incoming content are attached the way "Upload" does it.
        let failedFiles = 0;
        if (incoming?.files.length && createdKeys[0]) {
          try {
            if (!canManageTodoAttachments(createdKeys[0])) {
              throw new Error(t("attachmentsNotAllowed"));
            }
            await uploadTodoAttachments(createdKeys[0], incoming.files);
          } catch {
            failedFiles = incoming.files.length;
          }
          options.busyAction.value = "Creating todo";
        }
        options.setSuccess(t("created", { subject: nextSubject }));
        if (incoming && created[0]) {
          finishIncoming({ ...created[0], subject: nextSubject, failedFiles });
        }
      } else {
        const current =
          todos.value.find(
            (todo) => todo.selectionKey === dialogTodoId.value,
          ) ?? null;
        if (!current) {
          throw new Error(t("todoNotFound"));
        }

        // A typed assignee no longer names the directory person picked before.
        const assigneeChanged = draft.value.assignedTo.trim() !== current.assignedTo.trim();
        await editTodos(
          [
            {
              todo: current,
              set: {
                ...draft.value,
                subject: nextSubject,
                ...(assigneeChanged && current.assignedToId ? { assignedToId: null } : {}),
              },
            },
          ],
          `Edit "${nextSubject}"`,
        );
        setSelectedTodoIds([current.selectionKey]);
        options.setSuccess(t("saved", { subject: nextSubject }));
      }

      dialogVisible.value = false;
    } catch (error) {
      options.error.value = readErrorMessage(error, t("saveFailed"));
      throw error;
    } finally {
      options.busyAction.value = null;
    }
  }

  async function deleteTodos(todoIds: string[]) {
    assertWritable();
    if (!todoIds.length) {
      return;
    }

    options.busyAction.value =
      todoIds.length > 1 ? "Deleting todos" : "Deleting todo";
    options.error.value = null;
    try {
      const todosToDelete = resolveTodos(todoIds);
      if (!todosToDelete.length) {
        return;
      }

      await removeTodos(
        todosToDelete,
        todosToDelete.length > 1 ? `Delete ${todosToDelete.length} todos` : `Delete "${todosToDelete[0].subject}"`,
      );
      clearSelection();
      options.setSuccess(tn("deleted", todoIds.length));
    } catch (error) {
      options.error.value = readErrorMessage(
        error,
        t("deleteFailed"),
      );
      throw error;
    } finally {
      options.busyAction.value = null;
    }
  }

  async function deleteSelectedTodos() {
    await deleteTodos(selectedTodoIds.value);
  }

  async function moveTodos(todoIds: string[], quadrant: TodoQuadrant) {
    assertWritable();
    if (!todoIds.length) {
      return;
    }

    options.busyAction.value =
      todoIds.length > 1 ? "Moving todos" : "Moving todo";
    options.error.value = null;
    try {
      const todosToMove = resolveTodos(todoIds);
      if (!todosToMove.length) {
        return;
      }

      await editTodos(
        todosToMove.map((todo) => ({ todo, set: { quadrant } })),
        todosToMove.length > 1
          ? `Move ${todosToMove.length} todos to quadrant ${quadrant}`
          : `Move "${todosToMove[0].subject}" to quadrant ${quadrant}`,
      );
      setSelectedTodoIds(todoIds);
      activeMobileQuadrant.value = quadrant;
      options.setSuccess(tn("moved", todoIds.length));
    } catch (error) {
      options.error.value = readErrorMessage(
        error,
        t("moveFailed"),
      );
      throw error;
    } finally {
      options.busyAction.value = null;
    }
  }

  async function moveSelectedTodos(quadrant: TodoQuadrant) {
    await moveTodos(selectedTodoIds.value, quadrant);
  }

  async function setTodosCompleted(todoIds: string[], completed: boolean) {
    assertWritable();
    if (!todoIds.length) {
      return;
    }

    options.busyAction.value = completed ? "Completing todo" : "Reopening todo";
    options.error.value = null;
    try {
      const todosToUpdate = resolveTodos(todoIds);
      if (!todosToUpdate.length) {
        return;
      }

      const what =
        todosToUpdate.length > 1 ? `${todosToUpdate.length} todos` : `"${todosToUpdate[0].subject}"`;
      await editTodos(
        todosToUpdate.map((todo) => ({ todo, set: { completed } })),
        completed ? `Complete ${what}` : `Reopen ${what}`,
      );
      setSelectedTodoIds(todoIds);
      options.setSuccess(tn(completed ? "markedCompleted" : "markedNotCompleted", todoIds.length));
    } catch (error) {
      options.error.value = readErrorMessage(
        error,
        t("updateFailed"),
      );
      throw error;
    } finally {
      options.busyAction.value = null;
    }
  }

  function beginDrag(todoId: string) {
    const ids = isSelected(todoId) ? [...selectedTodoIds.value] : [todoId];
    setSelectedTodoIds(ids);
    draggedTodoIds.value = ids;
    return ids;
  }

  function endDrag() {
    draggedTodoIds.value = [];
  }

  onMounted(() => {
    document.addEventListener("pointermove", handleTodoPointerMove);
    document.addEventListener("pointerup", handleTodoPointerUp);
    document.addEventListener("pointercancel", handleTodoPointerCancel);
    document.addEventListener("selectstart", handleDocumentSelectStart);
  });

  onBeforeUnmount(() => {
    document.removeEventListener("pointermove", handleTodoPointerMove);
    document.removeEventListener("pointerup", handleTodoPointerUp);
    document.removeEventListener("pointercancel", handleTodoPointerCancel);
    document.removeEventListener("selectstart", handleDocumentSelectStart);
    setTextSelectionSuppressed(false);
    if (searchDebounceHandle !== null) {
      clearTimeout(searchDebounceHandle);
      searchDebounceHandle = null;
    }
    searchRunToken += 1;
    if (relistHandle !== null) {
      clearTimeout(relistHandle);
      relistHandle = null;
    }
  });

  return {
    todos,
    selectedTodoIds,
    selectedTodoSet,
    selectedCount,
    selectedTodos,
    selectedQuadrants,
    draggedTodoIds,
    dialogVisible,
    dialogMode,
    dialogTodoId,
    draftDatabaseId,
    dialogAttachments,
    attachmentAvailability,
    dialogDatabaseId,
    dialogDatabaseInfo,
    dialogDocumentId,
    attachmentUploadInputKey,
    draft,
    searchQuery,
    filterMode,
    sortMode,
    activeMobileQuadrant,
    todoPointerDragState,
    dragPreviewTodo,
    dragPreviewStyle,
    createTargetDatabases,
    canCreateAny,
    canUpdateSelected,
    canDeleteSelected,
    canUseDialogAttachments,
    canManageDialogAttachments,
    filteredTodos,
    todosByQuadrant,
    mobileTodos,
    setSelectedTodoIds,
    clearSelection,
    isSelected,
    selectTodo,
    startCreateTodo,
    startIncomingTodo,
    incomingTodo,
    openTodo,
    closeDialog,
    setDraft,
    formatAttachmentSize,
    refreshTodos,
    followReverted,
    saveDialogTodo,
    deleteTodos,
    deleteSelectedTodos,
    moveTodos,
    moveSelectedTodos,
    setTodosCompleted,
    listDatabaseTodos,
    createTodos,
    editTodos,
    removeTodos,
    todoUndo,
    undoLastChange,
    redoLastChange,
    canUseTodoAttachments,
    canManageTodoAttachments,
    uploadTodoAttachments,
    uploadDialogAttachments,
    scanDialogAttachment,
    previewDialogAttachment,
    downloadDialogAttachment,
    removeDialogAttachment,
    canPreviewDialogAttachment,
    getTodoAttachmentCount,
    getTodoAttachmentTooltip,
    beginDrag,
    endDrag,
    handleTodoPointerDown,
    shouldSuppressTodoCardClick,
  };
}
