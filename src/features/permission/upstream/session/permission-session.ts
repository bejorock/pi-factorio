import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AuthorizerSelectionLifecycle } from "../authority/authorizer-selection.ts";
import type { ForwardingController } from "../authority/forwarding-manager.ts";
import type { DeclaredCommandEffects } from "../config/command-effects-config.ts";
import type { SessionConfigStore } from "../config/config-store.ts";
import type { ReadonlyExtensionConfig } from "../config/extension-config.ts";
import type { ExtensionPaths } from "../config/extension-paths.ts";
import type { SkillPromptEntry } from "../exposure/skill-prompt-sanitizer.ts";
import {
  ToolSurfaceBaseline,
  type ToolSurfaceObservation,
  type ToolSurfaceResolution,
} from "../exposure/tool-surface-baseline.ts";
import type { ToolCallGateInputs } from "../handlers/gates/tool-call-gate-pipeline.ts";
import type { PathFlavor } from "../path/path-flavor.ts";
import { PathNormalizer } from "../path/path-normalizer.ts";
import type { InfrastructureReadScope } from "../path/pi-infrastructure-read.ts";
import type { ScopedPermissionManager } from "../policy/permission-manager.ts";
import {
  resolveToolPreviewLimits,
  type ToolPreviewFormatterOptions,
} from "../tool-input/tool-preview-formatter.ts";
import {
  getActiveAgentName,
  getActiveAgentNameFromSystemPrompt,
} from "./active-agent.ts";
import type { SessionRules } from "./session-rules.ts";

/**
 * Encapsulates all mutable session state and exposes operations instead of
 * fields.
 *
 * Replaces the `SessionState` interface + scattered handler field mutations
 * with a single class that owns the `PermissionManager`, `SessionRules`,
 * cache keys, skill entries, and runtime context.
 *
 * Constructor deps:
 * - `ExtensionPaths` — immutable path constants
 * - `ForwardingController` — polling lifecycle
 * - `SessionConfigStore` — owns extension config; provides refresh, log, read
 * - `AuthorizerSelectionLifecycle` — authorizer-selection lifecycle forwarded via activate/deactivate
 */
export class PermissionSession implements ToolCallGateInputs {
  private context: ExtensionContext | null = null;
  private skillEntries: SkillPromptEntry[] = [];
  private knownAgentName: string | null = null;
  private pathNormalizer: PathNormalizer;
  private readonly toolSurfaceBaseline = new ToolSurfaceBaseline();

  private declare readonly paths: ExtensionPaths;
  private declare readonly forwarding: ForwardingController;
  private declare readonly permissionManager: ScopedPermissionManager;
  private declare readonly sessionRules: SessionRules;
  private declare readonly configStore: SessionConfigStore;
  private declare readonly authorizerSelection: AuthorizerSelectionLifecycle;
  private declare readonly flavor: PathFlavor;
  private declare readonly projectScope?: { cwd: string; trusted: boolean };
  private declare readonly assignedAgentName?: string;

  constructor(
    paths: ExtensionPaths,
    forwarding: ForwardingController,
    permissionManager: ScopedPermissionManager,
    sessionRules: SessionRules,
    configStore: SessionConfigStore,
    authorizerSelection: AuthorizerSelectionLifecycle,
    flavor: PathFlavor,
    projectScope?: { cwd: string; trusted: boolean },
    assignedAgentName?: string,
  ) {
    this.paths = paths;
    this.forwarding = forwarding;
    this.permissionManager = permissionManager;
    this.sessionRules = sessionRules;
    this.configStore = configStore;
    this.authorizerSelection = authorizerSelection;
    this.flavor = flavor;
    this.projectScope = projectScope;
    this.assignedAgentName = assignedAgentName;
    // Placeholder until the first activate(ctx) binds the real cwd; every gate
    // evaluate runs after activate (handleToolCall activates first), so this
    // empty-cwd value is never read.
    this.pathNormalizer = new PathNormalizer(flavor, "");
  }

  // ── Context lifecycle ──────────────────────────────────────────────────

  /**
   * Store the current extension context, rebuild the path normalizer for its
   * cwd, start forwarding, and activate the gateway.
   *
   * The normalizer is (re)built here rather than only at `resetForNewSession`
   * so it always tracks the active context's cwd — `ctx.cwd` is stable within a
   * session, so this is a no-op rebuild in production, but it closes the
   * fail-open gap if a tool call ever arrives before `session_start`.
   */
  activate(ctx: ExtensionContext): void {
    this.context = ctx;
    this.pathNormalizer = new PathNormalizer(this.flavor, ctx.cwd);
    this.forwarding.start(ctx);
    this.authorizerSelection.activate(ctx);
  }

  /** Clear the context, stop forwarding, and deactivate the authorizer selection. */
  deactivate(): void {
    this.context = null;
    this.forwarding.stop();
    this.authorizerSelection.deactivate();
  }

  /** Return the current runtime context, or null if not activated. */
  getRuntimeContext(): ExtensionContext | null {
    return this.context;
  }

  // ── UI notifications ────────────────────────────────────────────────────

  /** Surface a warning message to the user via the active UI context, if any. */
  notify(message: string): void {
    this.context?.ui.notify(message, "warning");
  }

  // ── Session lifecycle ────────────────────────────────────────────────────

  /**
   * Reset all mutable state for a new session.
   *
   * Configures the injected PermissionManager for `ctx.cwd` (or global-only
   * when `projectTrusted` is `false`, withholding the project cwd so an
   * untrusted project's policy scopes are not loaded, #644), clears skill
   * entries, and activates the new context.
   */
  resetForNewSession(ctx: ExtensionContext, projectTrusted: boolean): void {
    this.permissionManager.configureForCwd(
      this.policyCwd(ctx, projectTrusted),
    );
    this.skillEntries = [];
    this.toolSurfaceBaseline.reset();
    this.activate(ctx);
  }

  /**
   * Shut down the session: clear rules, skill entries, and deactivate
   * context + forwarding.
   */
  shutdown(): void {
    this.sessionRules.clear();
    this.skillEntries = [];
    this.toolSurfaceBaseline.reset();
    this.deactivate();
  }

  /**
   * Reload permission manager and clear skill entries for the current context.
   * Used on config reload (e.g. `resources_discover` with reason "reload").
   *
   * When `projectTrusted` is `false` the project cwd is withheld, so a reload
   * in an untrusted project reloads only global policy; a trust grant on a
   * later reload re-includes the project scope (#644).
   */
  reload(projectTrusted: boolean): void {
    this.permissionManager.configureForCwd(
      this.policyCwd(this.context ?? undefined, projectTrusted),
    );
    this.skillEntries = [];
    // The tool-surface baseline deliberately survives a reload: a reload is
    // when a relaxed policy arrives, and reseeding from the already-filtered
    // active set would strand the tool it just un-denied (#873).
  }

  // ── Tool surface ───────────────────────────────────────────────────────

  /**
   * Answer which tools the agent may see this turn, applying `isExposed` to
   * the session's pre-filter tool surface rather than to the previous turn's
   * filtered result.
   */
  resolveExposedTools(
    observation: ToolSurfaceObservation,
    isExposed: (toolName: string) => boolean,
  ): ToolSurfaceResolution {
    return this.toolSurfaceBaseline.resolveExposed(observation, isExposed);
  }

  // ── Skill entries ──────────────────────────────────────────────────────

  getActiveSkillEntries(): SkillPromptEntry[] {
    return this.skillEntries;
  }

  setActiveSkillEntries(entries: SkillPromptEntry[]): void {
    this.skillEntries = entries;
  }

  // ── Agent name ─────────────────────────────────────────────────────────

  /**
   * Resolve the active agent name from the session context, system prompt,
   * or last known name. Updates lastKnownActiveAgentName as a side effect.
   */
  resolveAgentName(
    ctx: ExtensionContext,
    systemPrompt?: string,
  ): string | null {
    if (this.assignedAgentName) {
      this.knownAgentName = this.assignedAgentName;
      return this.assignedAgentName;
    }
    const fromSession = getActiveAgentName(ctx);
    if (fromSession) {
      this.knownAgentName = fromSession;
      return fromSession;
    }
    const fromSystemPrompt = getActiveAgentNameFromSystemPrompt(systemPrompt);
    if (fromSystemPrompt) {
      this.knownAgentName = fromSystemPrompt;
      return fromSystemPrompt;
    }
    return this.knownAgentName;
  }

  // Read by the `index.ts` config-modal adapter closure:
  // `permissionManager.getComposedConfigRules(session.lastKnownActiveAgentName ?? undefined)`.
  get lastKnownActiveAgentName(): string | null {
    return this.knownAgentName;
  }

  // ── Config ─────────────────────────────────────────────────────────────

  /**
   * Reload merged config from disk.
   *
   * When `projectTrusted` is `false`, the project scope is withheld so an
   * untrusted project's runtime config is not merged (#644).
   *
   * The status bar is not config's to set: it shows auto-approve, which lives
   * in memory and owns its own indicator.
   */
  refreshConfig(
    ctx: ExtensionContext | undefined,
    projectTrusted: boolean,
  ): void {
    this.configStore.refresh(this.projectScope?.cwd ?? ctx?.cwd, this.projectScope?.trusted ?? projectTrusted);
  }

  /** Project rules are portable across a Factorio delegate's working directory. */
  private policyCwd(ctx: ExtensionContext | undefined, projectTrusted: boolean): string | undefined {
    if (this.projectScope) return this.projectScope.trusted ? this.projectScope.cwd : undefined;
    return projectTrusted ? ctx?.cwd : undefined;
  }

  /** Write the resolved config path set to the review and debug logs. */
  logResolvedConfigPaths(): void {
    this.configStore.logResolvedPaths(this.projectScope?.cwd ?? this.context?.cwd);
  }

  /** Read current extension config. */
  get config(): ReadonlyExtensionConfig {
    return this.configStore.current();
  }

  // ── Infrastructure paths ───────────────────────────────────────────────

  /**
   * Where infrastructure reads are auto-allowed: the static roots from
   * `ExtensionPaths` plus the config-derived `piInfrastructureReadPaths`.
   */
  getInfrastructureReadScope(): InfrastructureReadScope {
    return {
      dirs: [
        ...this.paths.piInfrastructureDirs,
        ...(this.config.piInfrastructureReadPaths ?? []),
      ],
      excludedDirs: this.paths.piInfrastructureExcludedDirs,
    };
  }

  /**
   * Resolved tool-preview formatter options from the current config.
   *
   * Replaces the handler's `resolveToolPreviewLimits(session.config)` reach
   * so the pipeline reads a clean value rather than pulling raw config.
   */
  getToolPreviewLimits(): ToolPreviewFormatterOptions {
    return resolveToolPreviewLimits();
  }

  /**
   * The configured shell-tool aliases (`shellTools`), mapping a non-`bash` tool
   * name to the input arguments holding its command and optional working
   * directory. `undefined` when no aliases are configured. Consumed by the
   * gate pipeline's {@link resolveShellInvocation} consult (#574).
   */
  getShellToolAliases(): ReadonlyExtensionConfig["shellTools"] {
    return this.config.shellTools;
  }

  /**
   * The user's `commandEffects` declarations, scope stamped, which the gate
   * pipeline hands to `BashProgram.parse` so a declared command's operands
   * route by their declared effect.
   */
  getCommandEffects(): DeclaredCommandEffects {
    return this.configStore.declaredCommandEffects();
  }

  // ── Path normalization ────────────────────────────────────────────────

  /**
   * The session's {@link PathNormalizer}, carrying the host path flavor and the
   * session cwd. Rebuilt on every `resetForNewSession` so a session switch
   * rebinds the cwd.
   */
  getPathNormalizer(): PathNormalizer {
    return this.pathNormalizer;
  }
}
