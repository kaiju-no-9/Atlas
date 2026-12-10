import type { PageObservation } from "../perception/types.ts";
import type { AgentGateway } from "../protocol/MessageRouter.ts";
import { ChromeToolAdapter } from "../browser/ChromeToolAdapter.ts";
import { ScriptInjector } from "../browser/ScriptInjector.ts";
import { PolicyEngine } from "../policy/engine.ts";
import type { StorageRepository } from "../storage/StorageRepository.ts";
import { TaskRepository } from "./TaskRepository.ts";
import { TaskCompiler } from "./compiler.ts";
import { TaskController } from "./controller.ts";
import { OpenRouterPlanner } from "./OpenRouterPlanner.ts";
import { OpenRouterProvider } from "./provider.ts";
import { TERMINAL_STATES, WAITING_STATES } from "./states.ts";
import { SourceReader } from "../research/sourceReader.ts";
import { buildGroundedReport } from "../research/citationVerifier.ts";
import { calculateResearchQualityMetrics, synthesizeEvidenceClaims } from "./evidence.ts";
import { BraveSearchAdapter } from "../research/searchAdapter.ts";

/** Trusted service-worker runtime that assembles the provider, controller, browser tools, and storage. */
export class AgentRuntime implements AgentGateway {
  private readonly chats: StorageRepository;
  private readonly tasks: TaskRepository;
  private readonly controller: TaskController;

  constructor(chats: StorageRepository, provider: OpenRouterProvider, injector = new ScriptInjector()) {
    this.chats = chats;
    this.tasks = new TaskRepository();
    const observer = {
      captureSnapshot: async (taskId: string, tabId: number, mode: "interactive") =>
        await injector.observePage(tabId, taskId, mode) as unknown as PageObservation,
    };
    const planner = new OpenRouterPlanner(provider);
    this.controller = new TaskController(this.tasks, new TaskCompiler(provider), observer,
      new ChromeToolAdapter(injector).createPipeline(), new PolicyEngine(), planner);
  }

  async start(taskId: string, goal: string): Promise<void> {
    const tab = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((tabs) => tabs[0]);
    if (tab?.id === undefined) throw new Error("Open a browser tab before starting a task.");
    await this.controller.compileTask(taskId, goal, tab.id);
  }

  async latest(): Promise<unknown> {
    const [entry] = await this.chats.getChatIndex();
    if (!entry) return null;
    const chat = await this.chats.getChat(entry.chatId);
    if (!chat) return null;
    const snapshot = await this.tasks.getTaskSnapshot(chat.task.taskId);
    if (!snapshot) return null;
    const spec = await this.tasks.getTaskSpec(chat.task.taskId);
    const evidence = await this.tasks.getEvidenceAuditTrail(snapshot.taskId);
    if (!evidence) return { snapshot, spec, evidence, report: null, quality: null };
    const ledger = await this.tasks.getEvidenceLedger(snapshot.taskId);
    const report = buildGroundedReport(ledger);
    const quality = await this.tasks.getResearchQualityMetrics(snapshot.taskId) ?? await this.saveResearchMetrics(ledger, report, snapshot);
    return { snapshot, spec, evidence, report, quality };
  }

  async searchResearchCandidates(query: string): Promise<unknown> {
    const settings = await this.chats.getSettings();
    if (!settings.braveSearchApiKey) throw new Error("Add a Brave Search API key in Settings to search for research candidates.");
    return new BraveSearchAdapter(settings.braveSearchApiKey).search({ query, maxResults: 8 });
  }

  async captureResearchSource(): Promise<unknown> {
    const current = await this.latestWithTaskId();
    if (!current) throw new Error("Start a research task before recording a source.");
    const tab = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((tabs) => tabs[0]);
    if (tab?.id === undefined) throw new Error("Open a web page before recording it as a source.");
    return this.recordResearchTab(current, tab.id);
  }

  async openResearchCandidate(rawUrl: string): Promise<unknown> {
    const current = await this.latestWithTaskId();
    if (!current) throw new Error("Start a research task before opening a candidate source.");
    const url = safeCandidateUrl(rawUrl);
    if (!url) throw new Error("Research candidates must be HTTPS URLs without embedded credentials.");
    const initialPermission = await chrome.permissions.contains({ origins: [hostPermissionPattern(url)] });
    if (!initialPermission) throw new Error("Grant access to this site's host permission before opening the candidate.");

    const ledger = await this.tasks.getEvidenceLedger(current.snapshot.taskId);
    if (ledger.getAllSources().length >= current.spec.budgets.maxTabs) {
      throw new Error(`This task has reached its ${current.spec.budgets.maxTabs}-source inspection limit.`);
    }
    const created = await chrome.tabs.create({ url: url.toString(), active: true });
    if (created.id === undefined) throw new Error("The candidate tab could not be created.");
    const loaded = await this.waitForTabLoad(created.id);
    const resolvedUrl = safeCandidateUrl(loaded.url ?? "");
    if (!resolvedUrl) throw new Error("The candidate redirected to an unsupported page. The tab was left open for you to review.");
    if (resolvedUrl.hostname !== url.hostname && !(await chrome.permissions.contains({ origins: [hostPermissionPattern(resolvedUrl)] }))) {
      throw new Error("The candidate redirected to a different site. Grant permission for that site and record the page after reviewing it.");
    }
    return this.recordResearchTab(current, created.id);
  }

  private async recordResearchTab(
    current: NonNullable<Awaited<ReturnType<AgentRuntime["latestWithTaskId"]>>>,
    tabId: number,
  ): Promise<unknown> {
    const ledger = await this.tasks.getEvidenceLedger(current.snapshot.taskId);
    if (ledger.getAllSources().length >= current.spec.budgets.maxTabs) {
      throw new Error(`This task has reached its ${current.spec.budgets.maxTabs}-source inspection limit.`);
    }
    const page = await new SourceReader().readTabContent(tabId);
    const source = ledger.recordSource(page);
    for (const section of page.sectionsRead.slice(0, 25)) {
      const excerpt = section.text.trim().slice(0, 300);
      if (excerpt) ledger.addSnippet(source.sourceId, excerpt, section.locator, section.charOffset);
    }
    synthesizeEvidenceClaims(ledger);
    await this.tasks.saveEvidenceLedger(ledger);
    const evidence = await this.tasks.getEvidenceAuditTrail(current.snapshot.taskId);
    const report = buildGroundedReport(ledger);
    const quality = await this.saveResearchMetrics(ledger, report, current.snapshot);
    return {
      snapshot: current.snapshot,
      spec: current.spec,
      evidence,
      report,
      quality,
    };
  }

  private async waitForTabLoad(tabId: number): Promise<chrome.tabs.Tab> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error("The candidate page did not finish loading within 30 seconds.")), 30_000);
      const onUpdated = (updatedId: number, change: chrome.tabs.TabChangeInfo) => {
        if (updatedId === tabId && change.status === "complete") void chrome.tabs.get(tabId).then((tab) => finish(undefined, tab), (error: unknown) => finish(error));
      };
      const onRemoved = (removedId: number) => { if (removedId === tabId) finish(new Error("The candidate tab was closed before inspection.")); };
      const finish = (error?: unknown, tab?: chrome.tabs.Tab) => {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        if (error) reject(error);
        else if (tab) resolve(tab);
        else reject(new Error("The candidate tab could not be inspected."));
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
      void chrome.tabs.get(tabId).then((tab) => { if (tab.status === "complete") finish(undefined, tab); }, (error: unknown) => finish(error));
    });
  }

  private async saveResearchMetrics(
    ledger: Awaited<ReturnType<TaskRepository["getEvidenceLedger"]>>,
    report: ReturnType<typeof buildGroundedReport>,
    snapshot: NonNullable<Awaited<ReturnType<TaskRepository["getTaskSnapshot"]>>>,
  ) {
    const trail = ledger.exportAuditTrail();
    const metrics = calculateResearchQualityMetrics({
      ledger,
      citationGroundingRate: trail.claims.length ? report.verification.groundingRate : 0,
      durationMs: Math.max(0, Date.now() - snapshot.budgetsUsed.startTime),
      totalTokensUsed: snapshot.budgetsUsed.tokens,
      estimatedCostUsd: snapshot.budgetsUsed.estimatedCostUsd,
    });
    await this.tasks.saveResearchQualityMetrics(metrics);
    return metrics;
  }

  async control(action: "run" | "pause" | "resume" | "stop"): Promise<unknown> {
    const current = await this.latestWithTaskId();
    if (!current) throw new Error("There is no agent task to control.");
    let snapshot = current.snapshot;
    if (action === "run") {
      if (snapshot.state === "AwaitingPlanApproval") snapshot = await this.controller.approvePlan(snapshot.taskId, true);
      else if (snapshot.state === "Paused") snapshot = await this.controller.resume(snapshot.taskId);
      else if (snapshot.state !== "Observing" && snapshot.state !== "Planning" && snapshot.state !== "Executing" && snapshot.state !== "Verifying" && snapshot.state !== "Recovering") {
        throw new Error("This task is not ready to run.");
      }
      await this.chats.updateTaskStatus(current.chatId, "running");
      return this.pump(snapshot.taskId);
    }
    if (action === "resume") {
      snapshot = await this.controller.resume(snapshot.taskId);
      await this.chats.updateTaskStatus(current.chatId, "running");
      return this.pump(snapshot.taskId);
    }
    if (action === "pause") {
      snapshot = await this.controller.pause(snapshot.taskId);
      await this.chats.updateTaskStatus(current.chatId, "paused");
      return { snapshot, spec: current.spec };
    }
    snapshot = await this.controller.cancel(snapshot.taskId);
    await this.chats.updateTaskStatus(current.chatId, "cancelled");
    await this.clearRecoveryAlarmWhenIdle();
    return { snapshot, spec: current.spec };
  }

  async approveAction(token: string, approved: boolean): Promise<unknown> {
    const current = await this.latestWithTaskId();
    if (!current) throw new Error("There is no agent task to approve.");
    const snapshot = await this.controller.approveAction(current.snapshot.taskId, token, approved);
    if (snapshot.state === "Cancelled") {
      await this.chats.updateTaskStatus(current.chatId, "cancelled");
      await this.clearRecoveryAlarmWhenIdle();
      return { snapshot, spec: current.spec };
    }
    return this.pump(snapshot.taskId);
  }

  async editAction(token: string, args: Record<string, unknown>): Promise<unknown> {
    const current = await this.latestWithTaskId();
    if (!current) throw new Error("There is no agent action awaiting review.");
    const snapshot = await this.controller.editPendingAction(current.snapshot.taskId, token, args);
    if (snapshot.state === "Cancelled") {
      await this.chats.updateTaskStatus(current.chatId, "cancelled");
      await this.clearRecoveryAlarmWhenIdle();
    }
    return { snapshot, spec: await this.tasks.getTaskSpec(snapshot.taskId) };
  }

  async provideClarification(answer: string): Promise<unknown> {
    const current = await this.latestWithTaskId();
    if (!current) throw new Error("There is no agent task awaiting clarification.");
    const snapshot = await this.controller.provideClarification(current.snapshot.taskId, answer);
    if (snapshot.state === "Planning") return this.pump(snapshot.taskId);
    if (snapshot.state === "Failed") await this.chats.updateTaskStatus(current.chatId, "failed");
    return { snapshot, spec: await this.tasks.getTaskSpec(snapshot.taskId) };
  }

  async recover(): Promise<void> {
    const index = await this.chats.getChatIndex();
    for (const entry of index) {
      const chat = await this.chats.getChat(entry.chatId);
      if (!chat || chat.task.status !== "running") continue;
      const snapshot = await this.tasks.getTaskSnapshot(chat.task.taskId);
      if (!snapshot || TERMINAL_STATES.has(snapshot.state) || WAITING_STATES.has(snapshot.state)) continue;
      await this.pump(snapshot.taskId);
    }
  }

  private async pump(taskId: string): Promise<unknown> {
    let snapshot = await this.tasks.getTaskSnapshot(taskId);
    if (!snapshot) throw new Error("The saved agent task could not be restored.");
    const spec = await this.tasks.getTaskSpec(taskId);
    for (let tick = 0; tick < 6; tick += 1) {
      if (TERMINAL_STATES.has(snapshot.state) || WAITING_STATES.has(snapshot.state)) break;
      snapshot = await this.controller.tick(taskId);
    }
    if (!TERMINAL_STATES.has(snapshot.state) && !WAITING_STATES.has(snapshot.state)) {
      await chrome.alarms.create("atlas_task_recovery_heartbeat", { delayInMinutes: 0.5, periodInMinutes: 1 });
    }
    if (snapshot.state === "Completed" || snapshot.state === "Failed" || snapshot.state === "Cancelled") {
      for (const item of await this.chats.getChatIndex()) {
        const record = await this.chats.getChat(item.chatId);
        if (record?.task.taskId === taskId) {
          await this.chats.updateTaskStatus(item.chatId, snapshot.state.toLowerCase() as "completed" | "failed" | "cancelled");
          break;
        }
      }
    }
    return { snapshot, spec };
  }

  private async latestWithTaskId(): Promise<{ chatId: string; snapshot: NonNullable<Awaited<ReturnType<TaskRepository["getTaskSnapshot"]>>>; spec: Awaited<ReturnType<TaskRepository["getTaskSpec"]>> } | null> {
    const [entry] = await this.chats.getChatIndex();
    if (!entry) return null;
    const chat = await this.chats.getChat(entry.chatId);
    if (!chat) return null;
    const snapshot = await this.tasks.getTaskSnapshot(chat.task.taskId);
    if (!snapshot) return null;
    return { chatId: entry.chatId, snapshot, spec: await this.tasks.getTaskSpec(chat.task.taskId) };
  }

  private async clearRecoveryAlarmWhenIdle(): Promise<void> {
    for (const entry of await this.chats.getChatIndex()) {
      const chat = await this.chats.getChat(entry.chatId);
      if (chat?.task.status === "running") return;
    }
    await chrome.alarms.clear("atlas_task_recovery_heartbeat");
  }
}

function safeCandidateUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url;
  } catch { return null; }
}

function hostPermissionPattern(url: URL): string { return `${url.protocol}//${url.hostname}/*`; }
