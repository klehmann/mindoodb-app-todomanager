import { computed, onBeforeUnmount, ref } from "vue";
import { canLinkDocuments, copyDocumentLink } from "@/lib/documentLink";
import {
  createMindooDBAppBridge,
  type MindooDBAppActionInvoked,
  type MindooDBAppDatabase,
  type MindooDBAppDatabaseInfo,
  type MindooDBAppHostTheme,
  type MindooDBAppIncomingContent,
  type MindooDBAppIncomingResult,
  type MindooDBAppLaunchContext,
  type MindooDBAppSession,
  type MindooDBAppUiPreferences,
  type MindooDBAppViewport,
} from "mindoodb-app-sdk";

import { useTodoAgentTools } from "@/features/agent/useTodoAgentTools";
import { usePeriodicSync } from "@/features/sync/composables/usePeriodicSync";
import { useTodos } from "@/features/todos/composables/useTodos";
import { buildTodoSelectionKey, type TodoQuadrant, type TodoSyncMode } from "@/features/todos/composables/todoTypes";
import {
  INCOMING_FILES_ACCEPT_ID,
  INCOMING_TEXT_ACCEPT_ID,
  incomingTodoPrefill,
} from "@/features/incoming/incomingTodo";
import { formatDateTime, setLocale, t, tn } from "@/lib/i18n";
import { onDocumentsReverted } from "@/lib/revertedDocuments";
import { applyAppTheme, normalizeAppTheme } from "@/lib/theme";


function readErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

export function useTodoManagerApp() {
  const session = ref<MindooDBAppSession | null>(null);
  const launchContext = ref<MindooDBAppLaunchContext | null>(null);
  const databases = ref<MindooDBAppDatabaseInfo[]>([]);
  const openedDatabasesById = ref<Record<string, MindooDBAppDatabase>>({});
  const selectedDatabaseIds = ref<string[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const successMessage = ref<string | null>(null);
  /**
   * What runs right now, as an internal English key ("Saving todo", …). It is
   * never shown: it only makes the app busy and drives button spinners
   * (TodoDialog compares it), so it is deliberately not translated.
   */
  const busyAction = ref<string | null>(null);
  const hostTheme = ref(normalizeAppTheme());
  const hostViewport = ref<MindooDBAppViewport | null>(null);
  const hostUiPreferences = ref<MindooDBAppUiPreferences>({
    iosMultitaskingOptimized: false,
    reduceMotion: false,
  });
  const refreshMode = ref<TodoSyncMode>("off");
  const localViewportWidth = ref(typeof window !== "undefined" ? window.innerWidth : 1440);

  let stopThemeSync: (() => void) | null = null;

  let stopActions: (() => void) | null = null;
  let stopIncoming: (() => void) | null = null;
  let stopReverted: (() => void) | null = null;
  let stopViewportSync: (() => void) | null = null;
  let stopUiPreferencesSync: (() => void) | null = null;
  let stopLocaleSync: (() => void) | null = null;
  const handleWindowResize = () => {
    localViewportWidth.value = window.innerWidth;
  };

  const databaseInfoById = computed<Record<string, MindooDBAppDatabaseInfo>>(() =>
    Object.fromEntries(databases.value.map((entry) => [entry.id, entry])),
  );
  const selectedDatabaseInfos = computed(() =>
    selectedDatabaseIds.value
      .map((databaseId) => databaseInfoById.value[databaseId])
      .filter((entry): entry is MindooDBAppDatabaseInfo => Boolean(entry)),
  );
  const selectedReadableDatabases = computed(() =>
    selectedDatabaseInfos.value.filter((entry) => entry.capabilities.includes("read")),
  );
  const isTimeTravelActive = computed(() => launchContext.value?.timeTravelDate != null);
  const timeTravelDateLabel = computed(() =>
    launchContext.value?.timeTravelDate == null ? "" : formatDateTime(launchContext.value.timeTravelDate),
  );
  const canRead = computed(() => selectedReadableDatabases.value.length > 0);
  const canCreate = computed(() => !isTimeTravelActive.value && databases.value.some((entry) => entry.capabilities.includes("create")));
  const isBusy = computed(() => loading.value || Boolean(busyAction.value));
  const viewportWidth = computed(() => hostViewport.value?.width ?? localViewportWidth.value);
  const isCompactViewport = computed(() => viewportWidth.value < 880);
  const preferredDatabaseId = computed(() =>
    launchContext.value?.preferredDatabaseId
    ?? databases.value[0]?.id
    ?? null,
  );

  function setSuccess(message: string | null) {
    successMessage.value = message;
    if (message) {
      error.value = null;
    }
  }

  function setViewport(viewport: MindooDBAppViewport | null) {
    hostViewport.value = viewport;
    if (viewport) {
      localViewportWidth.value = viewport.width;
    }
  }

  function applyHostTheme(theme?: MindooDBAppHostTheme | null) {
    hostTheme.value = applyAppTheme(theme);
  }

  function setUiPreferences(uiPreferences: MindooDBAppUiPreferences) {
    hostUiPreferences.value = { ...uiPreferences };
  }

  function subscribeToHostEvents(nextSession: MindooDBAppSession, context: MindooDBAppLaunchContext) {
    stopThemeSync?.();
    stopViewportSync?.();
    stopUiPreferencesSync?.();
    stopLocaleSync?.();

    setLocale(context.locale);
    applyHostTheme(context.theme);
    setViewport(context.viewport);
    setUiPreferences(context.uiPreferences);

    stopThemeSync = nextSession.onThemeChange((theme) => {
      applyHostTheme(theme);
    });
    stopViewportSync = nextSession.onViewportChange((viewport) => {
      setViewport(viewport);
    });
    stopUiPreferencesSync = nextSession.onUiPreferencesChange((uiPreferences) => {
      setUiPreferences(uiPreferences);
    });
    stopLocaleSync = nextSession.onLocaleChange((locale) => {
      setLocale(locale);
    });
  }

  /**
   * Quick action `new-todo` from iOS Shortcuts / the Action Button ("Run Haven
   * action"): with text it creates the todo right away in the preferred
   * database, without text it opens the "New todo" dialog.
   */
  async function runAction(run: MindooDBAppActionInvoked) {
    if (run.id !== "new-todo") {
      return;
    }
    const subject = run.text?.trim() ?? "";
    if (!subject) {
      todos.startCreateTodo();
      return;
    }
    const databaseId = [preferredDatabaseId.value, ...selectedDatabaseIds.value, ...databases.value.map((entry) => entry.id)]
      .find((id) => id && todos.createTargetDatabases.value.some((entry) => entry.id === id && entry.capabilities.includes("create")));
    if (!databaseId) {
      error.value = t("createNotAllowed");
      return;
    }
    try {
      const { created } = await todos.createTodos([{ databaseId, fields: { subject } }], `Create "${subject}"`);
      todos.setSelectedTodoIds(created.map((entry) => buildTodoSelectionKey(entry.databaseId, entry.id)));
      setSuccess(t("created", { subject }));
    } catch (createError) {
      error.value = readErrorMessage(createError, t("createNotAllowed"));
    }
  }

  /**
   * "Send to app" and the share sheet (`accepts` in haven-app.json): the content
   * opens the "New todo" dialog prefilled, so the person picks quadrant, due date
   * and database as usual. The delivery waits until they press Create or close
   * the dialog; the answer links to the new todo for the app that sent it.
   */
  async function receiveIncoming(content: MindooDBAppIncomingContent): Promise<MindooDBAppIncomingResult> {
    if (content.acceptId !== INCOMING_TEXT_ACCEPT_ID && content.acceptId !== INCOMING_FILES_ACCEPT_ID) {
      return { status: "rejected" };
    }
    if (isTimeTravelActive.value) {
      return { status: "rejected", message: t("timeTravelReadOnly") };
    }
    if (!todos.canCreateAny.value) {
      return { status: "rejected", message: t("createNotAllowed") };
    }
    if (todos.dialogVisible.value && !todos.incomingTodo.value) {
      // Never replace a todo the person is editing.
      return { status: "rejected", message: t("incomingBusy") };
    }
    const prefill = await incomingTodoPrefill(content);
    if (!prefill) {
      return { status: "rejected", message: t("incomingEmpty") };
    }
    const subject = prefill.subject
      || (prefill.files.length === 1 ? prefill.files[0].name : tn("incomingFilesSubject", prefill.files.length));
    const created = await todos.startIncomingTodo({ ...prefill, subject });
    if (!created) {
      return { status: "rejected", message: t("incomingCancelled") };
    }
    const sentence = prefill.fromLabel
      ? t("incomingCreatedFrom", { subject: created.subject, app: prefill.fromLabel })
      : t("incomingCreated", { subject: created.subject });
    const notes = [
      ...(created.failedFiles ? [t("incomingAttachFailed")] : []),
      ...(prefill.skipped ? [tn("incomingSkipped", prefill.skipped)] : []),
    ];
    const message = [sentence, ...notes].join(" ");
    const current = session.value;
    const link = current && canLinkDocuments(current)
      ? await current.links.create({ databaseId: created.databaseId, docId: created.id, title: created.subject }).catch(() => null)
      : null;
    return {
      status: notes.length ? "partial" : "accepted",
      message,
      reply: [
        ...(link?.url ? [{ type: "text/uri-list", data: link.url }] : []),
        { type: "text/plain", data: message },
      ],
    };
  }

  function teardownSubscriptions() {
    stopActions?.();
    stopActions = null;
    stopIncoming?.();
    stopIncoming = null;
    stopReverted?.();
    stopReverted = null;
    stopLinks?.();
    stopLinks = null;
    stopThemeSync?.();
    stopThemeSync = null;
    stopViewportSync?.();
    stopViewportSync = null;
    stopUiPreferencesSync?.();
    stopUiPreferencesSync = null;
    stopLocaleSync?.();
    stopLocaleSync = null;
  }

  const todos = useTodos({
    selectedDatabaseIds,
    databases,
    preferredDatabaseId,
    getDatabase: async (databaseId) => await openDatabaseById(databaseId),
    isTimeTravelActive,
    loading,
    busyAction,
    error,
    setSuccess,
  });

  useTodoAgentTools({
    session,
    databases,
    selectedDatabaseIds,
    preferredDatabaseId,
    isTimeTravelActive,
    userName: computed(() => launchContext.value?.user.username ?? ""),
    getDatabase: async (databaseId) => await openDatabaseById(databaseId),
    todos,
  });

  const periodicSync = usePeriodicSync({
    refreshMode,
    onSync: async () => {
      await todos.refreshTodos();
    },
  });

  async function connect() {
    loading.value = true;
    error.value = null;
    setSuccess(null);

    try {
      const bridge = createMindooDBAppBridge();
      const nextSession = await bridge.connect();
      const context = await nextSession.getLaunchContext();

      session.value = nextSession;
      // Right after connecting: without a listener Haven reloads the window instead.
      stopReverted?.();
      stopReverted = onDocumentsReverted(nextSession, (databaseId, outcomes) => {
        void todos.followReverted(databaseId, outcomes).catch(() => undefined);
      });
      launchContext.value = context;
      databases.value = context.databases;
      openedDatabasesById.value = {};
      subscribeToHostEvents(nextSession, context);

      const initialDatabaseId = context.preferredDatabaseId
        ?? context.databases[0]?.id
        ?? null;
      if (initialDatabaseId) {
        await selectDatabases([initialDatabaseId]);
      } else {
        selectedDatabaseIds.value = [];
        await periodicSync.runSync("initial");
      }
      // A link to a todo (`/open/…`, from a chat or a mail) opens it in the dialog.
      stopLinks?.();
      stopLinks = canLinkDocuments(nextSession)
        ? nextSession.links.onOpened(({ databaseId, docId }) => openLinkedTodo(databaseId, docId))
        : null;
      // Listen once the board is loaded; a run that started the app waits in Haven until then.
      stopActions?.();
      stopActions = nextSession.actions?.onInvoked((run) => runAction(run)) ?? null;
      // Content sent to the app also waits in Haven until the board is loaded.
      stopIncoming?.();
      stopIncoming = typeof nextSession.onIncomingContent === "function"
        ? nextSession.onIncomingContent((content) => receiveIncoming(content))
        : null;
    } catch (connectError) {
      applyAppTheme();
      error.value = readErrorMessage(
        connectError,
        t("connectFailed"),
      );
    } finally {
      loading.value = false;
    }
  }

  let stopLinks: (() => void) | null = null;

  function notifyLink(severity: "info" | "error", text: string) {
    void session.value?.notify({ severity, text, durationMs: severity === "error" ? 10_000 : 3_000 }).catch(() => undefined);
  }

  async function openLinkedTodo(databaseId: string, docId: string) {
    if (!databases.value.some((entry) => entry.id === databaseId)) {
      notifyLink("error", t("linkMissing"));
      return;
    }
    if (!selectedDatabaseIds.value.includes(databaseId)) {
      await selectDatabases([...selectedDatabaseIds.value, databaseId]);
    }
    const key = buildTodoSelectionKey(databaseId, docId);
    if (!todos.todos.value.some((todo) => todo.selectionKey === key)) {
      notifyLink("error", t("linkMissing"));
      return;
    }
    await todos.openTodo(key);
  }

  /** "Copy link" in the todo dialog: Haven confirms it; only the app's own copy or a failure is said here. */
  async function copyTodoLink() {
    const current = session.value;
    const databaseId = todos.dialogDatabaseId.value;
    const docId = todos.dialogDocumentId.value;
    if (!current || !databaseId || !docId) return;
    try {
      const result = await copyDocumentLink(current, {
        databaseId,
        docId,
        title: todos.draft.value.subject.trim() || t("untitledTodo"),
      });
      if (result.status === "copiedByApp") notifyLink("info", t("linkCopied"));
      else if (result.status === "failed") notifyLink("error", t("linkCopyFailed", { url: result.url }));
    } catch (copyError) {
      notifyLink("error", t("linkCopyFailed", { url: readErrorMessage(copyError, "") }));
    }
  }

  const canLinkTodos = computed(() => canLinkDocuments(session.value));

  async function disconnect() {
    teardownSubscriptions();
    const currentSession = session.value;
    session.value = null;
    if (!currentSession) {
      return;
    }

    try {
      await currentSession.disconnect();
    } catch {
      // Ignore teardown errors.
    }
  }

  function normalizeDatabaseSelection(databaseIds: string[]) {
    const knownDatabaseIds = new Set(databases.value.map((entry) => entry.id));
    return Array.from(new Set(databaseIds)).filter((databaseId) => knownDatabaseIds.has(databaseId));
  }

  async function openDatabaseById(databaseId: string) {
    if (!session.value) {
      return null;
    }

    const existing = openedDatabasesById.value[databaseId];
    if (existing) {
      return existing;
    }

    const openedDatabase = await session.value.openDatabase(databaseId);
    openedDatabasesById.value = {
      ...openedDatabasesById.value,
      [databaseId]: openedDatabase,
    };
    return openedDatabase;
  }

  async function selectDatabases(databaseIds: string[]) {
    if (!session.value) {
      return;
    }

    const nextDatabaseIds = normalizeDatabaseSelection(databaseIds);

    loading.value = true;
    error.value = null;
    setSuccess(null);

    try {
      await Promise.all(nextDatabaseIds.map(async (databaseId) => {
        await openDatabaseById(databaseId);
      }));
      selectedDatabaseIds.value = nextDatabaseIds;
      await todos.refreshTodos();
    } catch (databaseError) {
      error.value = readErrorMessage(databaseError, t("loadDatabasesFailed"));
      throw databaseError;
    } finally {
      loading.value = false;
    }
  }

  async function refreshNow() {
    const succeeded = await periodicSync.runSync("manual");
    if (succeeded) {
      setSuccess(t("syncComplete"));
    } else if (periodicSync.syncError.value) {
      error.value = periodicSync.syncError.value;
    }
    return succeeded;
  }

  function setMobileQuadrant(quadrant: TodoQuadrant) {
    todos.activeMobileQuadrant.value = quadrant;
  }

  if (typeof window !== "undefined") {
    window.addEventListener("resize", handleWindowResize);
  }

  onBeforeUnmount(() => {
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
    }
    void disconnect();
  });

  return {
    session,
    loading,
    error,
    successMessage,
    busyAction,
    isBusy,
    launchContext,
    databases,
    openedDatabasesById,
    selectedDatabaseIds,
    selectedDatabaseInfos,
    selectedReadableDatabases,
    preferredDatabaseId,
    isTimeTravelActive,
    timeTravelDateLabel,
    canRead,
    canCreate,
    hostTheme,
    hostViewport,
    hostUiPreferences,
    refreshMode,
    syncState: periodicSync.syncState,
    syncError: periodicSync.syncError,
    lastSyncedAt: periodicSync.lastSyncedAt,
    viewportWidth,
    isCompactViewport,
    connect,
    selectDatabases,
    refreshNow,
    setRefreshMode: periodicSync.setRefreshMode,
    setMobileQuadrant,
    canLinkTodos,
    copyTodoLink,
    ...todos,
  };
}
