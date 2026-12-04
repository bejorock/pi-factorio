import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AskDialogRelease } from "../authority/ask-dialog-queue.ts";
import type { AutoApproveLifecycle } from "../authority/auto-approval.ts";
import type { ConfigIssueReporting } from "../config/config-issue-reporter.ts";
import type { PolicyIssueReporting } from "../config/policy-issue-reporter.ts";
import type { DecisionSummaryWriter } from "../logging/decision-audit.ts";
import type { SessionLogger } from "../logging/session-logger.ts";
import type { ServiceLifecycle } from "../service/service-lifecycle.ts";
import type { PermissionSession } from "../session/permission-session.ts";

/** Minimal subset of SessionStartEvent used by this handler. */
interface SessionStartPayload {
  reason: string;
}

/** Minimal subset of ResourcesDiscoverEvent used by this handler. */
interface ResourcesDiscoverPayload {
  reason: string;
}

/**
 * Shown when project config is skipped because the project is untrusted, so the
 * reduced-scope state is never silent (#644). Exported for assertion in tests.
 */
/**
 * What a permission request still open at shutdown is answered with.
 *
 * Reaches the agent as the block reason and the review log as the decider's
 * `reason`, so both name the same thing (#726).
 */
export const SESSION_ENDED_REASON =
  "The session ended before this permission request was answered";

export const UNTRUSTED_PROJECT_MESSAGE =
  "pi-permission-system: project is not trusted — skipping project-scoped " +
  "permission configuration. Only global policy applies. Grant project trust " +
  "to load this project's permission rules.";

/**
 * Handles session lifecycle events: start, reload, and shutdown.
 *
 * Constructor deps:
 * - `session` — encapsulates all mutable session state and lifecycle operations
 * - `policyIssues` — reports what composing policy revealed (a fail-closed clamp,
 *   a port notice) for the agent the session names, latched per notice; driven
 *   here and on every turn, so a clamp caused mid-session is explained (#953)
 * - `serviceLifecycle` — owns the process-global service publication;
 *   `activate` publishes (skipped for registered subagent children) and emits
 *   the ready event; `teardown` unsubscribes all session listeners and unpublishes
 * - `logger` — injected directly; replaces the former `session.logger` reach-through
 * - `audit` — per-session decision counters; its summary is written on shutdown
 * - `configIssues` — reports what is wrong with the extension config, latched
 *   per issue; driven here and on every turn, so an issue already on disk when
 *   the session opens is shown rather than swallowed (#933)
 * - `dialogs` — the session's ask queue, released on shutdown so a gate waiting
 *   on a dialog nobody can answer any more is unblocked (#965)
 * - `autoApprove` — reads the `--auto-approve` launch flag as the session starts,
 *   before activation starts forwarding, and takes its indicator down at the end
 */
export class SessionLifecycleHandler {
  private declare readonly session: PermissionSession;
  private declare readonly policyIssues: PolicyIssueReporting;
  private declare readonly serviceLifecycle: ServiceLifecycle;
  private declare readonly logger: SessionLogger;
  private declare readonly audit: DecisionSummaryWriter;
  private declare readonly configIssues: ConfigIssueReporting;
  private declare readonly dialogs: AskDialogRelease;
  private declare readonly autoApprove: AutoApproveLifecycle;
  private declare readonly projectTrusted: (ctx: ExtensionContext) => boolean;

  constructor(
    session: PermissionSession,
    policyIssues: PolicyIssueReporting,
    serviceLifecycle: ServiceLifecycle,
    logger: SessionLogger,
    audit: DecisionSummaryWriter,
    configIssues: ConfigIssueReporting,
    dialogs: AskDialogRelease,
    autoApprove: AutoApproveLifecycle,
    projectTrusted: (ctx: ExtensionContext) => boolean = (ctx) => ctx.isProjectTrusted(),
  ) {
    this.session = session;
    this.policyIssues = policyIssues;
    this.serviceLifecycle = serviceLifecycle;
    this.logger = logger;
    this.audit = audit;
    this.configIssues = configIssues;
    this.dialogs = dialogs;
    this.autoApprove = autoApprove;
    this.projectTrusted = projectTrusted;
  }

  handleSessionStart(
    event: SessionStartPayload,
    ctx: ExtensionContext,
  ): Promise<void> {
    const projectTrusted = this.projectTrusted(ctx);
    // Before the reset: activation starts forwarding, and a headless node
    // serves only while its auto-approve answers forwarded asks.
    this.autoApprove.applyLaunchFlag(ctx);
    // Reset first among the session steps: it activates the session, binding the context that
    // `PermissionSession.notify` — and therefore `logger.warn` — delivers
    // through. A refresh before activation has no UI to report into, which is
    // how a config warning present at session start went unseen (#933).
    this.session.resetForNewSession(ctx, projectTrusted);
    this.session.refreshConfig(ctx, projectTrusted);
    this.session.logResolvedConfigPaths();
    // The config was just re-read above, and the session is activated, so a
    // warning has a UI to reach.
    this.configIssues.report();
    if (!projectTrusted) {
      this.warnProjectUntrusted(ctx, "session_start");
    }

    const agentName = this.session.resolveAgentName(ctx);
    this.policyIssues.report(agentName ?? undefined);

    if (event.reason === "reload") {
      this.logger.debug("lifecycle.reload", {
        triggeredBy: "session_start",
        reason: event.reason,
        cwd: ctx.cwd,
      });
    }

    // Publish the process-global service now that a ctx (and therefore the
    // session id) is available, so an in-process subagent child can be
    // identified and excluded. Emitting ready here keeps the
    // service-resolvable-when-ready ordering contract.
    this.serviceLifecycle.activate(ctx);
    return Promise.resolve();
  }

  handleResourcesDiscover(
    event: ResourcesDiscoverPayload,
    ctx: ExtensionContext,
  ): Promise<void> {
    if (event.reason !== "reload") {
      return Promise.resolve();
    }

    const projectTrusted = this.projectTrusted(ctx);
    this.session.reload(projectTrusted);
    if (!projectTrusted) {
      this.warnProjectUntrusted(ctx, "resources_discover");
    }
    this.logger.debug("lifecycle.reload", {
      triggeredBy: "resources_discover",
      reason: event.reason,
      cwd: this.session.getRuntimeContext()?.cwd ?? null,
    });
    return Promise.resolve();
  }

  /**
   * Record the project-trust skip in the review log and surface a loud warning
   * to the user, so the reduced (global-only) scope is never silent (#644).
   */
  private warnProjectUntrusted(
    ctx: ExtensionContext,
    phase: "session_start" | "resources_discover",
  ): void {
    this.logger.review("project_trust.skipped", { cwd: ctx.cwd, phase });
    this.logger.warn(UNTRUSTED_PROJECT_MESSAGE);
  }

  handleSessionShutdown(): Promise<void> {
    const ctx = this.session.getRuntimeContext();
    if (ctx) {
      this.autoApprove.clearStatus(ctx);
    }
    this.audit.writeSummary(this.logger);
    // Ahead of the session shutdown that stops forwarding: a drain awaiting a
    // forwarded ask can only write its response file once that ask is settled.
    this.dialogs.releaseAll(SESSION_ENDED_REASON);
    this.session.shutdown();
    this.serviceLifecycle.teardown();
    return Promise.resolve();
  }
}
