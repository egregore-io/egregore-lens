import {
  TASKS_SCHEMA_MUTATION_ID,
  TASKS_SCHEMA_SUBJECT,
  taskTables,
} from "@/tasks/core/schema";
import { createTaskService, type TaskService } from "@/tasks/core/service";
import {
  TICKETS_SCHEMA_MUTATION_ID,
  TICKETS_SCHEMA_SUBJECT,
  ticketTables,
} from "@/tickets/core/schema";
import { createTicketService, type TicketService } from "@/tickets/core/service";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";
import { coreTakeoverTables, type CoreTakeoverReport } from "./coreTakeover";
import { lensPluginIpc } from "./lensPluginIpc";
import { onLocalGatewayChange } from "./localGateway";
import type { Subscribe } from "./pluginEvents";
import { pluginStore } from "./pluginStore";
import {
  takeoverLegacyBoard,
  takeoverLegacyTasks,
  type LegacyBoardTakeoverReport,
} from "./takeoverLegacyBoard";

export interface SharedBoardHostParts {
  readonly dataHome: string;
  readonly legacyDbPath?: string;
  readonly taskStorage: (options: { signal: AbortSignal }) => Promise<LensStoreTransport>;
  readonly ticketStorage?: (options: { signal: AbortSignal }) => Promise<LensStoreTransport>;
  readonly projectManagementEnabled?: boolean;
  readonly warn?: (event: string) => void;
  readonly onTakeoverNotice?: (notice: string) => void;
  readonly now?: () => number;
}

export interface SharedBoardHost {
  readonly tasks: TaskService;
  readonly tickets: TicketService;
  start(): Promise<boolean>;
  stop(): void;
  visit(): string | null;
  lastTakeover(): LegacyBoardTakeoverReport | null;
  tasksTakeover(): CoreTakeoverReport | null;
  projectManagementEnabled(): boolean;
  setProjectManagementEnabled(enabled: boolean): Promise<boolean>;
  pluginRequired(): boolean;
  tooOld(): boolean;
  retryPlugin(): void;
}

/**
 * Host composition root for the Action Board (`tasks`) and optional Project
 * Management overlay (`tickets`).
 *
 * Dependency direction stays strictly one-way:
 * - `src/tasks/core` knows nothing about tickets.
 * - `src/tickets/core` depends on `TaskService` and attaches via `setTicketContributor`.
 * - Turning Project Management off stops ticket reads/subscriptions and detaches
 *   the contributor while all tasks remain readable and writable without loss.
 */
export function sharedBoardHost(parts: SharedBoardHostParts): SharedBoardHost {
  let taskController: AbortController | null = null;
  let ticketController: AbortController | null = null;
  let activeTaskStore: LensStoreTransport | null = null;
  let activeTasks: TaskService | null = null;
  let activeTickets: TicketService | null = null;
  let activeVisit: string | null = null;
  let pmEnabled = parts.projectManagementEnabled ?? Boolean(parts.ticketStorage);
  let needPlugin = false;
  let needNewerNexus = false;
  let stopped = false;
  let takeoverReport: LegacyBoardTakeoverReport | null = null;
  let tasksTakeoverReport: CoreTakeoverReport | null = null;

  const warn = parts.warn ?? (() => {});

  function emitTakeoverNotices(report: LegacyBoardTakeoverReport): void {
    if (report.tasksReport.notice) parts.onTakeoverNotice?.(report.tasksReport.notice);
    if (report.ticketsReport.notice) parts.onTakeoverNotice?.(report.ticketsReport.notice);
  }

  function stopTickets(): void {
    activeTickets?.stop();
    activeTickets = null;
    ticketController?.abort();
    ticketController = null;
    activeTasks?.setTicketContributor(null);
  }

  async function startTickets(taskStore: LensStoreTransport, taskService: TaskService): Promise<boolean> {
    if (!parts.ticketStorage) return false;
    stopTickets();
    const controller = new AbortController();
    ticketController = controller;
    let canAttach = false;
    const isCurrent = (): boolean =>
      !stopped &&
      !controller.signal.aborted &&
      ticketController === controller &&
      activeTasks === taskService &&
      pmEnabled;
    // Isolate all contributor writes (including createTicketService's constructor
    // attach and post-loadSnapshot reattaches) strictly to this active attempt.
    const scopedTasks: TaskService = {
      ...taskService,
      setTicketContributor(contributor) {
        if (!canAttach || !isCurrent()) return;
        taskService.setTicketContributor(contributor);
      },
    };
    try {
      const ticketStore = await parts.ticketStorage({ signal: controller.signal });
      if (!isCurrent()) {
        return false;
      }
      const report = await takeoverLegacyBoard({
        dataHome: parts.dataHome,
        legacyDbPath: parts.legacyDbPath,
        taskTransport: taskStore,
        ticketTransport: ticketStore,
        now: parts.now,
      });
      if (!isCurrent()) {
        return false;
      }
      takeoverReport = report;
      tasksTakeoverReport = report.tasksReport;
      emitTakeoverNotices(report);
      const ticketService = createTicketService({
        transport: ticketStore,
        tasks: scopedTasks,
        onError: () => warn("board.tickets.change_stream_error"),
      });
      // Warm the ticket snapshot BEFORE attaching or starting change streams.
      await ticketService.countTickets();
      if (!isCurrent()) {
        return false;
      }
      needPlugin = false;
      needNewerNexus = false;
      canAttach = true;
      ticketService.start();
      activeTickets = ticketService;
      return true;
    } catch (error) {
      if (ticketController === controller) {
        if (error instanceof LensStoreError) {
          if (error.kind === "plugin_required") needPlugin = true;
          else if (error.kind === "nexus_too_old") needNewerNexus = true;
        }
        const reason = error instanceof Error ? error.message : String(error);
        warn(`board.tickets.start_failed:${reason}`);
        stopTickets();
      }
      return false;
    }
  }

  async function start(): Promise<boolean> {
    if (stopped) return false;
    if (activeTasks && activeVisit) return true;
    stopTickets();
    taskController?.abort();
    const controller = new AbortController();
    taskController = controller;
    needPlugin = false;
    needNewerNexus = false;
    try {
      const taskStore = await parts.taskStorage({ signal: controller.signal });
      if (stopped || controller.signal.aborted || taskController !== controller) return false;
      const taskService = createTaskService({
        transport: taskStore,
        onError: () => warn("board.tasks.change_stream_error"),
      });
      taskService.start();
      activeTaskStore = taskStore;
      activeTasks = taskService;
      activeVisit = `visit:${Date.now()}`;

      if (pmEnabled && parts.ticketStorage) {
        const pmStarted = await startTickets(taskStore, taskService);
        if (!pmStarted && (stopped || controller.signal.aborted || taskController !== controller)) {
          stop();
          return false;
        }
        if (!pmStarted && !ticketController && !takeoverReport) {
          const report = await takeoverLegacyTasks({
            dataHome: parts.dataHome,
            legacyDbPath: parts.legacyDbPath,
            taskTransport: taskStore,
            now: parts.now,
          });
          if (stopped || controller.signal.aborted || taskController !== controller) {
            stop();
            return false;
          }
          tasksTakeoverReport = report;
          if (report.notice) parts.onTakeoverNotice?.(report.notice);
        }
      } else {
        const report = await takeoverLegacyTasks({
          dataHome: parts.dataHome,
          legacyDbPath: parts.legacyDbPath,
          taskTransport: taskStore,
          now: parts.now,
        });
        if (stopped || controller.signal.aborted || taskController !== controller) {
          stop();
          return false;
        }
        tasksTakeoverReport = report;
        if (report.notice) parts.onTakeoverNotice?.(report.notice);
      }
      return true;
    } catch (error) {
      if (error instanceof LensStoreError) {
        if (error.kind === "plugin_required") needPlugin = true;
        else if (error.kind === "nexus_too_old") needNewerNexus = true;
      }
      const reason = error instanceof Error ? error.message : String(error);
      warn(`board.tasks.start_failed:${reason}`);
      stopTickets();
      activeTasks?.stop();
      activeTasks = null;
      activeTaskStore = null;
      activeVisit = null;
      return false;
    }
  }

  function stop(): void {
    stopped = true;
    stopTickets();
    activeTasks?.stop();
    activeTasks = null;
    activeTaskStore = null;
    activeVisit = null;
    taskController?.abort();
    taskController = null;
  }

  async function setProjectManagementEnabled(enabled: boolean): Promise<boolean> {
    pmEnabled = enabled;
    if (!enabled) {
      stopTickets();
      return true;
    }
    if (stopped || !activeTaskStore || !activeTasks) return false;
    if (activeTickets) return true;
    return startTickets(activeTaskStore, activeTasks);
  }

  function requireTasks(): TaskService {
    if (!activeTasks) {
      throw new LensStoreError("unavailable", "Action Board bridge is not active.");
    }
    return activeTasks;
  }

  function requireTickets(): TicketService {
    if (!pmEnabled) {
      throw new LensStoreError(
        "plugin_required",
        "Project Management is turned off for this board.",
      );
    }
    if (!activeTickets) {
      throw new LensStoreError("unavailable", "Project Management bridge is not active.");
    }
    return activeTickets;
  }

  const tasks: TaskService = {
    start: () => { void start(); },
    stop,
    invalidate: () => activeTasks?.invalidate(),
    setTicketContributor: (contributor) => requireTasks().setTicketContributor(contributor),
    subscribe: (listener) => (activeTasks ? activeTasks.subscribe(listener) : () => {}),
    listTasks: async (options) => requireTasks().listTasks(options),
    getTask: async (id) => requireTasks().getTask(id),
    countTasks: async (options) => requireTasks().countTasks(options),
    createTask: async (input) => requireTasks().createTask(input),
    updateTask: async (id, patch) => requireTasks().updateTask(id, patch),
    moveTask: async (id, status, options) => requireTasks().moveTask(id, status, options),
    archiveTask: async (id, options) => requireTasks().archiveTask(id, options),
    touchTask: async (id, at) => requireTasks().touchTask(id, at),
    deleteTask: async (id, options) => requireTasks().deleteTask(id, options),
    addTaskUpdate: async (input) => requireTasks().addTaskUpdate(input),
    listTaskUpdates: async (taskId) => requireTasks().listTaskUpdates(taskId),
    addTaskDocument: async (input) => requireTasks().addTaskDocument(input),
    removeTaskDocument: async (id) => requireTasks().removeTaskDocument(id),
    listTaskDocuments: async (taskId) => requireTasks().listTaskDocuments(taskId),
    setTaskDependencies: async (taskId, deps) => requireTasks().setTaskDependencies(taskId, deps),
    listStageHistory: async (options) => requireTasks().listStageHistory(options),
    listColumns: async (scope) => requireTasks().listColumns(scope),
    saveColumn: async (input) => requireTasks().saveColumn(input),
    reorderColumns: async (scope, orderedIds) => requireTasks().reorderColumns(scope, orderedIds),
    deleteColumn: async (scope, id) => requireTasks().deleteColumn(scope, id),
  };

  const tickets: TicketService = {
    start: () => { void setProjectManagementEnabled(true); },
    stop: () => { void setProjectManagementEnabled(false); },
    invalidate: () => activeTickets?.invalidate(),
    subscribe: (listener) => (activeTickets ? activeTickets.subscribe(listener) : () => {}),
    listTickets: async (options) => requireTickets().listTickets(options),
    getTicket: async (idOrRef) => requireTickets().getTicket(idOrRef),
    countTickets: async (options) => requireTickets().countTickets(options),
    createTicket: async (input) => requireTickets().createTicket(input),
    promoteTaskToTicket: async (taskId, input) => requireTickets().promoteTaskToTicket(taskId, input),
    updateTicket: async (taskId, patch) => requireTickets().updateTicket(taskId, patch),
    addTicketLink: async (input) => requireTickets().addTicketLink(input),
    removeTicketLink: async (id) => requireTickets().removeTicketLink(id),
    recordReview: async (input) => requireTickets().recordReview(input),
    listTracks: async (projectId) => requireTickets().listTracks(projectId),
    saveTrack: async (input) => requireTickets().saveTrack(input),
    listDecisions: async (projectId) => requireTickets().listDecisions(projectId),
    saveDecision: async (input) => requireTickets().saveDecision(input),
  };

  return {
    tasks,
    tickets,
    start,
    stop,
    visit: () => activeVisit,
    lastTakeover: () => takeoverReport,
    tasksTakeover: () => tasksTakeoverReport,
    projectManagementEnabled: () => pmEnabled,
    setProjectManagementEnabled,
    pluginRequired: () => needPlugin,
    tooOld: () => needNewerNexus,
    retryPlugin: () => {
      if (stopped) return;
      if (!activeVisit) {
        void start();
        return;
      }
      if (
        pmEnabled &&
        parts.ticketStorage &&
        !activeTickets &&
        !ticketController &&
        activeTaskStore &&
        activeTasks
      ) {
        needPlugin = false;
        needNewerNexus = false;
        void startTickets(activeTaskStore, activeTasks);
      }
    },
  };
}

/** Local Action Board + optional Project Management host wired to Nexus `lens` plugin bridge. */
export const localBoardHost = ({
  nexusHome,
  dataHome,
  legacyDbPath,
  projectManagementEnabled = true,
  subscribeSaved,
  warn,
  onTakeoverNotice,
  now,
}: {
  nexusHome: string;
  dataHome: string;
  legacyDbPath?: string;
  projectManagementEnabled?: boolean;
  subscribeSaved?: Subscribe;
  warn?: (event: string) => void;
  onTakeoverNotice?: (notice: string) => void;
  now?: () => number;
}): SharedBoardHost => {
  let stopWatch: (() => void) | null = null;
  const host = sharedBoardHost({
    dataHome,
    legacyDbPath,
    projectManagementEnabled,
    warn,
    onTakeoverNotice,
    now,
    taskStorage: ({ signal }) => {
      if (!nexusHome) {
        return Promise.reject(new LensStoreError("unavailable", "Nexus home is not configured."));
      }
      return pluginStore(lensPluginIpc(nexusHome), signal, subscribeSaved, {
        subject: TASKS_SCHEMA_SUBJECT,
        mutationId: TASKS_SCHEMA_MUTATION_ID,
        tables: [...taskTables, ...coreTakeoverTables],
        checkDiscussionRules: false,
      });
    },
    ticketStorage: ({ signal }) => {
      if (!nexusHome) {
        return Promise.reject(new LensStoreError("unavailable", "Nexus home is not configured."));
      }
      return pluginStore(lensPluginIpc(nexusHome), signal, subscribeSaved, {
        subject: TICKETS_SCHEMA_SUBJECT,
        mutationId: TICKETS_SCHEMA_MUTATION_ID,
        tables: [...ticketTables, ...coreTakeoverTables],
        checkDiscussionRules: false,
      });
    },
  });
  if (nexusHome) {
    stopWatch = onLocalGatewayChange(nexusHome, () => {
      host.retryPlugin();
    });
  }
  const baseStop = host.stop;
  return {
    ...host,
    stop() {
      stopWatch?.();
      stopWatch = null;
      baseStop();
    },
  };
};
