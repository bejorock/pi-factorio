import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildPermissionScope } from "../child-policy.ts";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import { PURE_READER_CORE } from "./access-intent/bash/command-effects.ts";
import { warmBashParser } from "./access-intent/bash/parser.ts";
import { WRAPPER_COMMAND_NAMES } from "./access-intent/bash/wrapper-analysis.ts";
import { AskDialogQueue, type AskDialogAdmission, type AskDialogRelease } from "./authority/ask-dialog-queue.ts";
import { AuthorizerChainAudit } from "./authority/authorizer-chain-audit.ts";
import {
  AuthorizerRegistry,
  ObservedAuthorizerRegistrar,
} from "./authority/authorizer-registry.ts";
import { AuthorizerSelection } from "./authority/authorizer-selection.ts";
import { AutoApproval } from "./authority/auto-approval.ts";
import { registerAutoApproveCommand } from "./authority/auto-approve-command.ts";
import { ChildNodeAudit } from "./authority/child-node-audit.ts";
import { ForwardedRequestServer } from "./authority/forwarded-request-server.ts";
import {
  ForwardingLivenessJudge,
  ServingHeartbeatStore,
} from "./authority/forwarding-liveness.ts";
import { ForwardingManager } from "./authority/forwarding-manager.ts";
import {
  AncestorNodes,
  InheritingToolAccessExtractorLookup,
  InheritingToolInputFormatterLookup,
} from "./authority/inherited-registrations.ts";
import { PERMISSION_FORWARDING_TIMEOUT_MS } from "./authority/permission-forwarding.ts";
import { requestPermissionDecision } from "./authority/permission-prompt-component.ts";
import { PermissionPrompter } from "./authority/permission-prompter.ts";
import {
  composeServingAnnouncers,
  getServingSessionRegistry,
} from "./authority/serving-registry.ts";
import { SubagentDetection } from "./authority/subagent-detection.ts";
import { subscribeSubagentLifecycle } from "./authority/subagent-lifecycle-events.ts";
import { getSubagentSessionRegistry } from "./authority/subagent-registry.ts";
import { ConfigFileReader } from "./config/config-file-reader.ts";
import { ConfigIssueReporter } from "./config/config-issue-reporter.ts";
import { registerPermissionSystemCommand } from "./config/config-modal.ts";
import {
  getGlobalConfigPath,
  getGlobalLocalConfigPath,
} from "./config/config-paths.ts";
import { ConfigStore } from "./config/config-store.ts";
import { resolveDialogKeys } from "./config/dialog-keys.ts";
import { computeExtensionPaths } from "./config/extension-paths.ts";
import { PolicyIssueReporter } from "./config/policy-issue-reporter.ts";
import { GateRunner } from "./handlers/gates/runner.ts";
import { SkillInputGatePipeline } from "./handlers/gates/skill-input-gate-pipeline.ts";
import { ToolCallGatePipeline } from "./handlers/gates/tool-call-gate-pipeline.ts";
import { createFailClosedToolCall } from "./handlers/tool-call-boundary.ts";
import { DecisionAudit } from "./logging/decision-audit.ts";
import { GateDecisionReporter } from "./logging/decision-reporter.ts";
import { PermissionSessionLogger } from "./logging/session-logger.ts";
import { pathFlavorForPlatform } from "./path/path-flavor.ts";
import { PermissionManager } from "./policy/permission-manager.ts";
import { PermissionResolver } from "./policy/permission-resolver.ts";
import { ResolverServingPolicy } from "./policy/serving-policy.ts";
import { resolveRenderBudget } from "./presentation/dialog-renderer.ts";
import { LocalPermissionsService } from "./service/permissions-service.ts";
import { PermissionServiceLifecycle } from "./service/service-lifecycle.ts";
import { PermissionSession } from "./session/permission-session.ts";
import { SessionRules } from "./session/session-rules.ts";
import { registerBuiltinToolInputFormatters } from "./tool-input/builtin-tool-input-formatters.ts";
import { ToolAccessExtractorRegistry } from "./tool-input/tool-access-extractor-registry.ts";
import { ToolInputFormatterRegistry } from "./tool-input/tool-input-formatter-registry.ts";
import {
  AgentPrepHandler,
  PermissionGateHandler,
  SessionLifecycleHandler,
  SessionTurnPrep,
} from "./handlers/index.ts";
import { getPermissionsService, type PermissionsService } from "./service.ts";

export const AUTO_APPROVE_FLAG = "factorio-auto-approve";

interface RuntimeOptions {
  shouldActivate(ctx: ExtensionContext): boolean | Promise<boolean>;
  onStarted?(ctx: ExtensionContext): void | Promise<void>;
  dialogs?: AskDialogAdmission & AskDialogRelease;
  useNativeConfirm?: () => boolean;
  child?: ChildPermissionScope;
  childConnectionSignal?: AbortSignal;
}

export default function piPermissionSystemExtension(pi: ExtensionAPI, options: RuntimeOptions) {
  let state: "off" | "starting" | "ready" = "off";
  let shutdown = new AbortController();
  const agentDir = options.child?.agentDir ?? resolve(getAgentDir());
  // getPackageDir() is Pi's own install dir; auto-allow it for read-only tools
  // so the agent can read Pi's bundled docs/examples regardless of layout.
  // PI_CODING_AGENT_SESSION_DIR relocates Pi's session store; the forwarding
  // tree follows it (see ExtensionPathOptions.sessionDir for why only the
  // inherited variable).
  const paths = computeExtensionPaths(agentDir, {
    piPackageDir: getPackageDir(),
    sessionDir: options.child?.sessionDir ?? process.env.PI_CODING_AGENT_SESSION_DIR,
  });
  // The single process.platform read for the whole extension, resolved once
  // into the path-language flavor that every consumer shares (the session's
  // PathNormalizer, rule evaluation, and subagent detection). Interior modules
  // must not read process.platform (enforced by the eslint guard scoped to
  // src/) and never re-derive the win32 flavor — they receive this product.
  const hostFlavor = pathFlavorForPlatform(process.platform);
  const sessionRules = new SessionRules();
  const subagentRegistry = getSubagentSessionRegistry();
  // Process-global, like subagentRegistry: an in-process child reads it from a
  // separate jiti instance to learn whether its parent is draining its inbox.
  const servingRegistry = getServingSessionRegistry();
  // Single owner of subagent detection, shared across every consumer instead of
  // threading the (subagentSessionsDir, platform, registry) triple into each.
  const subagentDetection = new SubagentDetection({
    subagentSessionsDir: paths.subagentSessionsDir,
    flavor: hostFlavor,
    registry: subagentRegistry,
  });
  const formatterRegistry = new ToolInputFormatterRegistry();
  registerBuiltinToolInputFormatters(formatterRegistry);
  const accessExtractorRegistry = new ToolAccessExtractorRegistry();
  // One registry instance backs both the registerAuthorizer service surface and
  // AuthorizerSelection's chain resolution, so a registration is visible to
  // composition.
  const authorizerRegistry = new AuthorizerRegistry();

  // Both `configStore` and `session` are forward-declared so the logger's
  // lazy thunks can close over them without a cast or null-init holder.
  // TypeScript exempts closure captures from definite-assignment analysis;
  // all synchronous reads occur after the assignments below.
  // eslint-disable-next-line prefer-const -- forward-declared let; `const` requires an initializer
  let configStore: ConfigStore;
  // eslint-disable-next-line prefer-const -- forward-declared let; `const` requires an initializer
  let session: PermissionSession;

  // One reader for the extension settings and the policy, so both derive from
  // one parse of each config file. Built here, per factory run, so a session
  // switch starts with an empty cache.
  const configFiles = new ConfigFileReader();

  const permissionManager = new PermissionManager({
    agentDir,
    flavor: hostFlavor,
    configFiles,
  });

  const logger = new PermissionSessionLogger({
    globalLogsDir: paths.globalLogsDir,
    getConfig: () => configStore.current(),
    notify: (message) => session.notify(message),
  });

  configStore = new ConfigStore({
    agentDir,
    configFiles,
    policyPaths: permissionManager,
    logger,
    coreCommandWords: PURE_READER_CORE,
    wrapperCommandWords: WRAPPER_COMMAND_NAMES,
  });

  const prompter = new PermissionPrompter({ logger });

  // One queue per factory invocation, so it is rebuilt with the session rather
  // than outliving it: the host holds a single inline dialog slot, and a second
  // presentation there strands the first ask's promise (#965).
  const askDialogQueue = options.dialogs ?? new AskDialogQueue();

  // Pi fills a flag's value after this factory returns. A child cannot enable it.
  if (!options.child) pi.registerFlag(AUTO_APPROVE_FLAG, {
    type: "boolean",
    description:
      "When Factorio permissions are enabled, auto-approve deferred asks in this session and its subagents; a deny still denies",
  });

  // This session's auto-approve scopes, in memory only: built here so a
  // session switch, which re-runs the factory, starts with none but the flag's.
  const autoApproval = new AutoApproval(
    () => !options.child && pi.getFlag(AUTO_APPROVE_FLAG) === true,
  );

  // The filesystem half of the serving announcement. `servingRegistry` reaches
  // an in-process child through `globalThis`; a child in its own process shares
  // nothing but this directory, so the served session publishes a heartbeat
  // there too (#721).
  const servingHeartbeats = new ServingHeartbeatStore({
    forwardingDir: paths.forwardingDir,
    logger,
  });
  // The read side of both channels, routed by how the target was resolved.
  const servingLiveness = new ForwardingLivenessJudge({
    registry: servingRegistry,
    heartbeats: servingHeartbeats,
  });

  const authorizerSelection = new AuthorizerSelection({
    detection: subagentDetection,
    events: pi.events,
    dialogs: askDialogQueue,
    getPromptPreferences: () => ({
      doublePressToConfirm: configStore.current().doublePressToConfirm,
      budget: resolveRenderBudget(configStore.current()),
      dialogKeys: resolveDialogKeys(configStore.current()).keys,
      promptNotifications: configStore.current().promptNotifications ?? [],
      promptTimeoutMs: configStore.current().promptTimeoutMs,
      nativeConfirmation: configStore.current().promptStyle !== "advanced" && options.useNativeConfirm?.() === true,
      shutdownSignal: shutdown.signal,
    }),
    requestPermissionDecision,
    forwardingDir: paths.forwardingDir,
    factorioParent: options.child && { sessionId: options.child.parentSessionId, agentName: options.child.agentName },
    registry: subagentRegistry,
    serving: servingLiveness,
    getForwardingTimeoutMs: () =>
      configStore.current().forwardingTimeoutMs ??
      PERMISSION_FORWARDING_TIMEOUT_MS,
    getForwardingSignal: () => options.childConnectionSignal
      ? AbortSignal.any([shutdown.signal, options.childConnectionSignal])
      : shutdown.signal,
    logger,
    prompter,
    // The published service is the narrow, session-scoped PermissionQuery a
    // chain link is handed (it routes bash/path at gate parity against the live
    // session cwd). A thunk because `permissionsService` is constructed below;
    // it resolves at session_start (activate), well after assignment.
    getPermissionQuery: () => permissionsService,
    // Same registry instance the registerAuthorizer service surface writes to,
    // resolved in config order at activation.
    authorizerRegistry,
    getAuthorizerChain: () => configStore.current().authorizerChain ?? [],
    // Records each configured name this node could not resolve, and tells the
    // operator once per name — the ask is decided without the judge they
    // asked for, and the review log alone never said so (#861).
    chainAudit: new AuthorizerChainAudit(logger),
    autoApproval,
  });

  // Resolver composes the manager + session ruleset and owns the
  // access-path → path-values unwrap. Constructed here (before `session`) so
  // the forwarded-request server's ServingPolicy can resolve against it; the
  // service and gates below share this one instance.
  const resolver = new PermissionResolver(permissionManager, sessionRules);

  // Serving a forwarded request is resolution: resolve the child-fixed
  // ForwardedAccessIntent (ADR 0008) directly against the serving node's
  // composed ruleset, agent-scoped to the requester (§3) — the match values
  // are used as fixed by the child, never re-derived through this session's
  // PathNormalizer/cwd (#597).
  const servingPolicy = new ResolverServingPolicy(resolver);

  // Constructed here rather than beside the gate runner below: the serving
  // side broadcasts its own decisions, so both readers share one reporter over
  // this session's event bus.
  const reporter = new GateDecisionReporter(logger, pi.events);

  const requestServer = new ForwardedRequestServer({
    forwardingDir: paths.forwardingDir,
    logger,
    policy: servingPolicy,
    escalator: authorizerSelection,
    getSessionSignal: () => shutdown.signal,
    // The forwarded ask's own gate lives in the requesting session, so the
    // serving side announces the terminal decision on this session's bus.
    broadcaster: reporter,
    // Records a whole-session grant into the same SessionRules the resolver and
    // gate runner read, so a serving-scope grant governs the parent and future
    // forwarded resolutions.
    recorder: sessionRules,
    registry: subagentRegistry,
  });

  session = new PermissionSession(
    paths,
    new ForwardingManager({
      forwarder: requestServer,
      serving: composeServingAnnouncers(servingRegistry, servingHeartbeats),
      logger,
      // A headless node serves its subagents while auto-approve answers their
      // forwarded asks, so `pi -p --auto-approve` keeps working with subagents.
      servesWithoutUI: () => autoApproval.answersForwardedAsks(),
      relayOnly: options.child !== undefined,
    }),
    permissionManager,
    sessionRules,
    configStore,
    authorizerSelection,
    hostFlavor,
    options.child?.project,
    options.child?.agentName,
  );

  if (!options.child) {
    // Keep the upstream detailed runtime settings, inspection and session controls.
    const commandApi: Pick<ExtensionAPI, "registerCommand"> = {
      registerCommand(name, command) {
        pi.registerCommand(name, { ...command, handler: (args, ctx) => {
          if (state === "ready") return command.handler(args, ctx);
          ctx.ui.notify("Enable Factorio permissions and /reload first.", "warning");
          return Promise.resolve();
        } });
      },
    };
    registerPermissionSystemCommand(commandApi, {
      config: configStore,
      configPath: getGlobalConfigPath(agentDir),
      localConfigPath: getGlobalLocalConfigPath(agentDir),
      getActiveAgentConfigRules: () =>
        permissionManager.getComposedConfigRules(
          session.lastKnownActiveAgentName ?? undefined,
        ),
      autoApprove: autoApproval,
    });
    registerAutoApproveCommand(commandApi, { approval: autoApproval, role: authorizerSelection });
  }

  // Explicitly annotated to break a type-inference cycle: the selection's
  // `getPermissionQuery` thunk closes over this service, and the service's
  // registrar closes back over the selection. Both are resolved at call time
  // at runtime; `tsc` needs one of the two typed by hand to unwind them.
  const permissionsService: PermissionsService = new LocalPermissionsService(
    resolver,
    session,
    formatterRegistry,
    accessExtractorRegistry,
    // Sibling extensions register through the observing decorator, so a link
    // offered to a node whose chain never runs is accepted and recorded rather
    // than vanishing (ADR 0012 decision 4). Chain resolution keeps reading the
    // undecorated registry above.
    new ObservedAuthorizerRegistrar(
      authorizerRegistry,
      authorizerSelection,
      logger,
    ),
  );

  // Subscribe to @gotgenes/pi-subagents' child lifecycle events so child
  // sessions register/unregister without the core calling us (ADR 0002), and
  // so a child that bound its extensions without loading one of ours is
  // reported rather than silently ungated (#792). The lookup is a thunk over
  // the locator, never a cached reference, per the guidance in service.ts.
  const childNodeAudit = new ChildNodeAudit(
    (sessionId) => getPermissionsService(sessionId) !== undefined,
    logger,
  );
  const unsubSubagentLifecycle = subscribeSubagentLifecycle(
    pi.events,
    subagentRegistry,
    childNodeAudit,
  );

  // PermissionServiceLifecycle owns the process-global service publication:
  // activate() publishes this node's service under its own session id, then
  // announces the node's session id and chain role on the ready channel;
  // teardown() unsubscribes all session listeners and unpublishes.
  // Deferred to session_start because both facts come from ctx, unavailable at
  // factory-init time.
  const serviceLifecycle = new PermissionServiceLifecycle(
    permissionsService,
    authorizerSelection,
    pi.events,
    [unsubSubagentLifecycle],
  );

  const toolRegistry = {
    getAll: () => pi.getAllTools(),
    getActive: () => pi.getActiveTools(),
    setActive: (names: string[]) => pi.setActiveTools(names),
  };

  const audit = new DecisionAudit();
  // Reads the store's issue list and tells the operator what is new, through
  // the logger's warn sink rather than a ctx parameter — which is what the
  // factory-time priming refresh lacked, so every config issue already on disk
  // was recorded as delivered and never shown (#933). Driven at session_start
  // and on every turn; the latch keeps an unchanged issue quiet.
  const configIssueReporter = new ConfigIssueReporter(configStore, logger);
  // What composing policy revealed (a fail-closed clamp, a port notice) is
  // agent-scoped, so each driver hands over the agent name it resolved (#953).
  const policyIssueReporter = new PolicyIssueReporter(resolver, logger);
  const lifecycle = new SessionLifecycleHandler(
    session,
    policyIssueReporter,
    serviceLifecycle,
    logger,
    audit,
    configIssueReporter,
    askDialogQueue,
    autoApproval,
    (ctx) => options.child?.project.trusted ?? ctx.isProjectTrusted(),
  );
  const turnPrep = new SessionTurnPrep(
    session,
    () => {
      void warmBashParser();
    },
    serviceLifecycle,
    configIssueReporter,
  );
  const agentPrep = new AgentPrepHandler(
    turnPrep,
    session,
    resolver,
    toolRegistry,
    logger,
    subagentDetection,
    policyIssueReporter,
  );

  const gateRunner = new GateRunner(
    resolver,
    sessionRules,
    authorizerSelection,
    reporter,
  );
  // This node's ancestors in the current process. The gates read their
  // fact-shaping registrations through the inheriting lookups below, so a
  // child whose own registry is missing an extractor still sees the path its
  // tool touches (ADR 0012 decision 1, the fact-shaping clause; #793).
  // Registration itself is untouched: the service's registrars still write to
  // the undecorated registries, so an entry lands in this node alone.
  const ancestorNodes = new AncestorNodes(
    serviceLifecycle,
    subagentRegistry,
    getPermissionsService,
  );
  const toolCallGatePipeline = new ToolCallGatePipeline(
    resolver,
    session,
    new InheritingToolInputFormatterLookup(formatterRegistry, ancestorNodes),
    new InheritingToolAccessExtractorLookup(
      accessExtractorRegistry,
      ancestorNodes,
    ),
  );
  const skillInputGatePipeline = new SkillInputGatePipeline(resolver);
  const gates = new PermissionGateHandler(
    session,
    toolRegistry,
    toolCallGatePipeline,
    skillInputGatePipeline,
    gateRunner,
  );

  pi.on("session_start", async (event, ctx) => {
    state = "starting";
    shutdown = new AbortController();
    // A failed settings read must not silently turn enforcement off.
    if (!(await options.shouldActivate(ctx))) { state = "off"; return; }
    await lifecycle.handleSessionStart(event, ctx);
    state = "ready";
    await options.onStarted?.(ctx);
  });
  pi.on("resources_discover", async (event, ctx) => {
    if (state === "ready") await lifecycle.handleResourcesDiscover(event, ctx);
  });
  pi.on("session_shutdown", async ({ reason }) => {
    if (state === "off") { serviceLifecycle.teardown(); return; }
    const restore = state === "ready" && reason === "reload" && !options.child;
    shutdown.abort();
    state = "starting"; // No new tool may pass a session being torn down.
    try {
      if (restore) {
        // Pi carries the active loadout through reload. Restore only what this
        // gate withheld, so a disabled engine leaves Pi's tool selection alone.
        const { exposed, restored } = session.resolveExposedTools({ active: pi.getActiveTools(),
          registered: new Set(pi.getAllTools().map(({ name }) => name)) }, () => true);
        if (restored.length) pi.setActiveTools([...exposed]);
      }
    } finally {
      await lifecycle.handleSessionShutdown();
    }
  });
  pi.on("before_agent_start", (event, ctx) => state === "ready" ? agentPrep.handle(event, ctx) : undefined);
  pi.on("input", (event, ctx) => state === "ready" ? gates.handleInput(event, ctx) : undefined);
  const handle = createFailClosedToolCall((event, ctx) => gates.handleToolCall(event, ctx), reporter, audit, logger);
  pi.on("tool_call", (event, ctx) => {
    if (state === "off" && !options.child) return undefined;
    if (state !== "ready") return { block: true, reason: "Factorio permissions did not start. Reload and check the session diagnostics." };
    return handle(event, ctx);
  });
  return {
    active: () => state !== "off",
    ready: () => state === "ready",
    catchAll: (surface: string) => state === "ready"
      ? permissionManager.getEffectiveCatchAll(surface, session.lastKnownActiveAgentName ?? undefined)
      : undefined,
  };
}
