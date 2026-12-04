import { basename, join } from "node:path";
import type { DecisionBroadcaster } from "../logging/decision-reporter.ts";
import type { DebugReviewLogger } from "../logging/session-logger.ts";
import { buildForwardedAskPayload } from "../presentation/forwarded-ask-payload.ts";
import type { PermissionDecisionEvent } from "../service/permission-events.ts";
import { SessionApproval } from "../session/session-approval.ts";
import type { SessionApprovalRecorder } from "../session/session-approval-recorder.ts";
import type { PermissionCheckResult } from "../types.ts";
import type { AskEscalator } from "./authorizer-selection.ts";
import { resolutionFor } from "./decision-resolution.ts";
import type { DecisionSource } from "./decision-source.ts";
import {
  FORWARDED_REQUEST_EXPIRED,
  FORWARDED_REQUEST_WITHDRAWN,
  ForwardedRequestLifetime,
  waitForLiveDecision,
} from "./forwarded-request-lifetime.ts";
import { type ForwarderContext, getSessionId } from "./forwarder-context.ts";
import {
  claimForwardedRequest,
  cleanupPermissionForwardingLocationIfEmpty,
  ensureDirectoryExists,
  formatUnknownErrorMessage,
  getExistingPermissionForwardingLocation,
  listRequestFiles,
  logPermissionForwardingError,
  logPermissionForwardingWarning,
  readForwardedPermissionRequest,
  safeDeleteFile,
  writeJsonFileAtomic,
} from "./forwarding-io.ts";
import {
  createDeniedPermissionDecision,
  createUnavailablePermissionDecision,
  type PermissionPromptDecision,
} from "./permission-dialog.ts";
import {
  type ForwardedAccessFacts,
  type ForwardedAccessIntent,
  type ForwardedPermissionRequest,
  type ForwardedPermissionResponse,
  isForwardedPermissionRequestForSession,
  type PermissionForwardingLocation,
} from "./permission-forwarding.ts";
import { type PromptPermissionDetails, reviewPromptDecision } from "./permission-prompter.ts";
import type { SubagentSessionRegistry } from "./subagent-registry.ts";

/**
 * Narrow seam describing what `ForwardingManager` needs from the server: a
 * single method that drains this session's forwarded-permission inbox.
 *
 * Depending on the interface (not the concrete `ForwardedRequestServer`)
 * keeps the manager's unit tests free of casts — they inject a plain
 * `{ processInbox: vi.fn() }` mock.
 */
export interface InboxProcessor {
  processInbox(ctx: ForwarderContext): Promise<void>;
}

/**
 * Recorded-authority view the serving node resolves a forwarded request
 * against: answer one {@link ForwardedAccessIntent} query on the serving
 * session's composed ruleset, agent-scoped to the requester
 * (`principal.agentName`, ADR 0008 §3) — the child-fixed `matchValues` are
 * used as-is, never re-derived through this session's `PathNormalizer`/cwd.
 *
 * The answer honors the floor the child raised (`intent.floor`): a serving
 * `allow` rule does not answer an ask the child's own gate floored. A bash
 * chain is judged on every unit the child left asking (`intent.askingUnits`),
 * each with its own floor and in the spellings the child fixed for it, since
 * this answer approves the whole tool call.
 *
 * Narrow by design (ISP): the server needs one decision, not the whole
 * resolver. The composition root satisfies it with `ResolverServingPolicy`
 * (`src/policy/serving-policy.ts`), over the same `resolve` entry point
 * `LocalPermissionsService` composes.
 */
export interface ServingPolicy {
  resolve(intent: ForwardedAccessIntent): PermissionCheckResult;
}

/** Constructor config for `ForwardedRequestServer`. */
export interface ForwardedRequestServerDeps {
  forwardingDir: string;
  logger: DebugReviewLogger;
  /** Recorded-authority resolution for a forwarded `ForwardedAccessIntent`. */
  policy: ServingPolicy;
  /** Escalation seam to the serving session's selected `Authorizer` on `ask`. */
  escalator: AskEscalator;
  getSessionSignal?: () => AbortSignal;
  /**
   * Terminal-decision broadcast for an ask this session served.
   *
   * A forwarded ask is prompted here but gated in the requesting session — on
   * another event bus for an out-of-process child — so without this the
   * parent's own consumers observe a prompt that never ends (#610).
   */
  broadcaster: DecisionBroadcaster;
  /**
   * The serving session's `SessionRules`. Records a whole-session grant when a
   * human approves a forwarded request for the entire serving session.
   */
  recorder: SessionApprovalRecorder;
  /** In-process subagent registry, read only by the one-hop canary. */
  registry?: SubagentSessionRegistry;
}

// ── Module-private helpers ────────────────────────────────────────────────

/**
 * Map a forwarded request onto the escalated ask's details, carrying the
 * forwarded provenance (requester agent/session + the child's original display
 * projection) so `LocalUserAuthorizer` emits a non-degraded broadcast (#292),
 * plus the child-fixed access facts so the serving node's `Authorizer` chain
 * judges a forwarded ask on the same evidence as a local one (ADR 0008; #635).
 *
 * The display `surface` and the fact `surface` are distinct and both belong
 * here: the former is the child's tool name (what the UI shows), the latter the
 * gate surface the rule fired on (what the bounded-delegation checkpoint
 * excludes on).
 */
function buildForwardedAskDetails(
  request: ForwardedPermissionRequest,
  requestSignal: AbortSignal,
): PromptPermissionDetails {
  const payload = buildForwardedAskPayload(request);
  return {
    requestId: request.id,
    source: request.source ?? "tool_call",
    agentName: request.requesterAgentName || null,
    payload,
    surface: request.surface ?? null,
    value: request.value ?? null,
    requestSignal,
    forwarding: {
      requesterAgentName: request.requesterAgentName || null,
      requesterSessionId: request.requesterSessionId || null,
    },
    // Carries the child's suggestion so LocalUserAuthorizer can offer the
    // whole-session grant scope; absent for a legacy/version-skew request.
    ...(request.sessionApproval
      ? { sessionApproval: request.sessionApproval }
      : {}),
    // Absent for a version-skew request that carried no intent — which the
    // delegation envelope reads as "surface undetermined" and fail-safes to
    // excluded, so absence must stay absence rather than become `undefined`.
    ...(request.accessIntent
      ? { accessIntent: toAccessFacts(request.accessIntent) }
      : {}),
  };
}

/**
 * Project the wire intent down to the child-fixed access facts an `Authorizer`
 * may see.
 *
 * Field-by-field rather than a spread, because this is a disclosure boundary:
 * `requesterCwd` and `principal` are requester identity for the serving node's
 * own resolution (ADR 0008 §3) and stay off the ask details. A link that needs
 * requester identity reads `details.forwarding`. `ForwardedAccessIntent`
 * extends `ForwardedAccessFacts`, so a spread would type-check while widening
 * disclosure at runtime. The explicit return type catches a new *required*
 * field on `ForwardedAccessFacts`; an optional one compiles when omitted, so
 * each optional fact needs its own projection test.
 */
function toAccessFacts(intent: ForwardedAccessIntent): ForwardedAccessFacts {
  return {
    surface: intent.surface,
    matchValues: intent.matchValues,
    boundaryValue: intent.boundaryValue,
    ...(intent.floor === undefined ? {} : { floor: intent.floor }),
    ...(intent.askingUnits === undefined
      ? {}
      : { askingUnits: intent.askingUnits }),
    ...(intent.delegationLicense === undefined
      ? {}
      : { delegationLicense: intent.delegationLicense }),
  };
}

/**
 * Build the terminal `permissions:decision` for an ask this session served.
 *
 * Rendered from the same {@link PromptPermissionDetails} the `ui_prompt`
 * broadcast was built from, so prompt and decision carry one projection by
 * construction rather than by convention — which is what makes them joinable
 * beyond the shared request id.
 *
 * `origin` and `matchedPattern` are `null` by construction: an escalated
 * request is one recorded authority did *not* decide, so no rule won. The
 * decider stays off the bus, which discloses request facts and verdicts only
 * (ADR 0011 §6, #726).
 */
function buildServedDecisionEvent(
  details: PromptPermissionDetails,
  decision: PermissionPromptDecision,
): PermissionDecisionEvent {
  const facts = details.payload.request;
  return {
    requestId: details.requestId,
    // The child's display projection, falling back to the payload's own facts
    // for a version-skewed request that carried none. Both are non-nullable
    // there, so the event's non-null contract holds without a sentinel.
    surface: details.surface ?? facts.surface,
    value: details.value ?? facts.value,
    agentName: details.agentName,
    result: decision.approved ? "allow" : "deny",
    resolution: resolutionFor(decision.decidedBy, {
      approved: decision.approved,
      // The grant scope is reported as the human chose it. The server
      // rewrites a whole-serving-session grant to a plain approval on the
      // wire, but that translation is about what the *child* records, not
      // about what was allowed here.
      forSession:
        decision.state === "approved_for_session" ||
        decision.state === "approved_for_serving_session",
    }),
    origin: null,
    matchedPattern: null,
    forwarding: details.forwarding ?? null,
  };
}

// ── ForwardedRequestServer ────────────────────────────────────────────────

/**
 * Owner of the serving-down role of the forwarded-permission behavior:
 * draining this session's forwarded-permission inbox and answering each
 * request the same way the session resolves a local action — resolving its
 * `ForwardedAccessIntent` against recorded authority (`ServingPolicy`), then
 * escalation to its selected `Authorizer` (`AskEscalator`) on `ask` (ADR
 * 0008).
 */
export class ForwardedRequestServer implements InboxProcessor {
  private readonly forwardingDir: string;
  private readonly logger: DebugReviewLogger;
  private readonly policy: ServingPolicy;
  private readonly escalator: AskEscalator;
  private readonly getSessionSignal: ForwardedRequestServerDeps["getSessionSignal"];
  private readonly broadcaster: DecisionBroadcaster;
  private readonly recorder: SessionApprovalRecorder;
  private readonly registry: SubagentSessionRegistry | undefined;

  constructor(deps: ForwardedRequestServerDeps) {
    this.forwardingDir = deps.forwardingDir;
    this.logger = deps.logger;
    this.policy = deps.policy;
    this.escalator = deps.escalator;
    this.getSessionSignal = deps.getSessionSignal;
    this.broadcaster = deps.broadcaster;
    this.recorder = deps.recorder;
    this.registry = deps.registry;
  }

  /** Drain and respond to this session's forwarded-permission inbox. */
  async processInbox(ctx: ForwarderContext): Promise<void> {
    const currentSessionId = getSessionId(ctx);
    const sessionSignal = this.getSessionSignal?.();
    const location = getExistingPermissionForwardingLocation(
      this.forwardingDir,
      currentSessionId,
    );
    if (!location) {
      return;
    }

    const requestFiles = listRequestFiles(this.logger, location.requestsDir);
    if (requestFiles.length === 0) {
      return;
    }

    // Defensively recreate responses/ before writing any response — a
    // concurrent cleanup pass may have removed it between the requestsDir
    // existence check above and the write inside processSingleForwardedRequest
    // (the ENOENT write loop reported in issue #398).
    if (
      !ensureDirectoryExists(
        this.logger,
        location.responsesDir,
        "permission forwarding responses",
      )
    ) {
      return;
    }

    for (const fileName of requestFiles) {
      if (sessionSignal?.aborted) break;
      const requestPath = join(location.requestsDir, fileName);
      const request = readForwardedPermissionRequest(this.logger, requestPath);
      if (!request) {
        safeDeleteFile(
          this.logger,
          requestPath,
          `${location.label} forwarded permission request`,
        );
        continue;
      }

      await this.processSingleForwardedRequest(
        request,
        location,
        requestPath,
        currentSessionId,
        sessionSignal,
      );
    }

    cleanupPermissionForwardingLocationIfEmpty(this.logger, location);
  }

  // ── Private methods ────────────────────────────────────────────────────

  private async processSingleForwardedRequest(
    request: ForwardedPermissionRequest,
    location: PermissionForwardingLocation,
    requestPath: string,
    currentSessionId: string,
    sessionSignal: AbortSignal | undefined,
  ): Promise<void> {
    if (!isForwardedPermissionRequestForSession(request, currentSessionId)) {
      logPermissionForwardingWarning(
        this.logger,
        `Ignoring forwarded permission request '${request.id}' because it targets session '${request.targetSessionId}' instead of '${currentSessionId}'`,
      );
      safeDeleteFile(
        this.logger,
        requestPath,
        `${location.label} forwarded permission request`,
      );
      return;
    }

    this.warnOnMultiHop(request, currentSessionId);

    const forwardedPermissionLogDetails = {
      requestId: request.id,
      source: location.label,
      requesterAgentName: request.requesterAgentName,
      requesterSessionId: request.requesterSessionId,
      targetSessionId: request.targetSessionId,
      requestPath,
    };

    const lifetime = new ForwardedRequestLifetime(requestPath, request.expiresAt, sessionSignal);
    let ask: PromptPermissionDetails | undefined;
    const abandon = (reason: string) => {
      this.logger.review("forwarded_permission.abandoned", { ...forwardedPermissionLogDetails, reason });
      if (ask) this.reportAsk(ask, createUnavailablePermissionDecision(reason));
      if (reason === FORWARDED_REQUEST_EXPIRED) {
        safeDeleteFile(this.logger, requestPath, "expired forwarded permission request");
      }
    };
    try {
      const inactive = lifetime.endReason();
      if (inactive) return abandon(inactive);

      const check = request.accessIntent ? this.policy.resolve(request.accessIntent) : null;
      let decision: PermissionPromptDecision | undefined;
      if (check && check.state !== "ask") {
        decision = this.ruleDecision(check, request.accessIntent);
      } else {
        const floor = request.accessIntent?.floor;
        this.logger.review(
          "forwarded_permission.prompted",
          floor === undefined ? forwardedPermissionLogDetails : { ...forwardedPermissionLogDetails, floor },
        );
        const details = buildForwardedAskDetails(request, lifetime.signal);
        ask = details;
        decision = await waitForLiveDecision(lifetime.signal, () => this.escalateAsk(details));
      }

      // A UI that returns late cannot approve, even before the next polling tick.
      const ended = lifetime.endReason();
      if (!decision || ended) return abandon(ended ?? FORWARDED_REQUEST_WITHDRAWN);
      const claimed = claimForwardedRequest(this.logger, requestPath);
      if (!claimed) {
        return abandon(lifetime.endReason() ?? "The forwarded permission request could not be claimed");
      }
      try {
        // A serving-session grant translates to a single approval on the child.
        const response = decision.state === "approved_for_serving_session"
          ? { approved: true, state: "approved" as const, decidedBy: decision.decidedBy }
          : decision;
        const writeFailure = this.writeResponse(request, location, requestPath, currentSessionId, response);
        if (writeFailure) return abandon(writeFailure);
        this.recordServingGrant(request, decision, forwardedPermissionLogDetails);
        if (ask) this.reportAsk(ask, decision);
        else {
          this.logger.review(decision.approved ? "forwarded_permission.auto_approved" : "forwarded_permission.auto_denied", {
            ...forwardedPermissionLogDetails, decidedBy: decision.decidedBy,
          });
        }
      } finally {
        safeDeleteFile(this.logger, claimed, "answered forwarded permission request");
      }
    } finally {
      lifetime.close();
    }
  }

  private reportAsk(details: PromptPermissionDetails, decision: PermissionPromptDecision): void {
    reviewPromptDecision(this.logger, details, decision);
    this.broadcaster.emitDecision(buildServedDecisionEvent(details, decision));
  }

  /** Record the grant shown to the human, never the original suggestion if narrowed. */
  private recordServingGrant(
    request: ForwardedPermissionRequest,
    decision: PermissionPromptDecision,
    logDetails: Record<string, unknown>,
  ): void {
    if (decision.state !== "approved_for_serving_session") return;
    const grants = decision.narrowedGrants ?? request.sessionApproval?.grants;
    if (grants !== undefined && grants.length > 0) {
      const approval = SessionApproval.forGrants(grants).atWidth(decision.sessionGrantWidth ?? "proven");
      this.recorder.recordSessionApproval(approval);
      this.logger.review("forwarded_permission.session_recorded", { ...logDetails, grants: approval.grants });
    }
  }

  private writeResponse(
    request: ForwardedPermissionRequest,
    location: PermissionForwardingLocation,
    requestPath: string,
    currentSessionId: string,
    decision: PermissionPromptDecision,
  ): string | undefined {
    const respondedAt = Date.now();
    if (request.expiresAt !== undefined && respondedAt >= request.expiresAt) return FORWARDED_REQUEST_EXPIRED;
    // Use the drained filename, not a value read from the request body.
    const responsePath = join(location.responsesDir, basename(requestPath));
    try {
      const published = writeJsonFileAtomic(this.logger, responsePath, {
        approved: decision.approved,
        state: decision.state,
        denialReason: decision.denialReason,
        responderSessionId: currentSessionId,
        respondedAt,
        decidedBy: decision.decidedBy,
        // For a child-scoped grant, preserve any narrowing and width on the wire.
        sessionGrantWidth: decision.sessionGrantWidth,
        ...(decision.narrowedGrants === undefined ? {} : { narrowedGrants: decision.narrowedGrants }),
      } satisfies ForwardedPermissionResponse, request.expiresAt);
      if (!published) return FORWARDED_REQUEST_EXPIRED;
    } catch (error) {
      logPermissionForwardingError(
        this.logger,
        `Failed to write ${location.label} forwarded permission response '${responsePath}'`,
        error,
      );
      return "The forwarded permission response could not be written";
    }
    this.logger.review(decision.approved ? "forwarded_permission.approved" : "forwarded_permission.denied", {
      requestId: request.id,
      source: location.label,
      requesterAgentName: request.requesterAgentName,
      requesterSessionId: request.requesterSessionId,
      targetSessionId: request.targetSessionId,
      responsePath,
      resolution: decision.state,
      denialReason: decision.denialReason ?? null,
      decidedBy: decision.decidedBy,
    });
    return undefined;
  }

  private ruleDecision(check: PermissionCheckResult, intent: ForwardedAccessIntent | undefined): PermissionPromptDecision {
    const decidedBy: DecisionSource = {
      kind: "rule",
      surface: intent?.surface ?? check.toolName,
      pattern: check.matchedPattern ?? null,
      origin: check.origin,
    };
    return check.state === "allow"
      ? { approved: true, state: "approved", decidedBy }
      : { ...createDeniedPermissionDecision(check.reason), decidedBy };
  }

  /** An escalation that fails is a gate error, not a human denial. */
  private async escalateAsk(
    details: PromptPermissionDetails,
  ): Promise<PermissionPromptDecision> {
    try {
      return await this.escalator.escalate(details);
    } catch (error) {
      const reason = formatUnknownErrorMessage(error);
      logPermissionForwardingError(
        this.logger,
        `Failed to escalate forwarded permission request '${details.requestId}'`,
        error,
      );
      return {
        approved: false,
        state: "denied",
        decidedBy: { kind: "gate_error", reason },
      };
    }
  }

  /**
   * One-hop canary: forwarding is depth-1 (child → root). If the requester is
   * itself a registered subagent whose parent is not this serving session, the
   * request came through more than one hop (or was misrouted) — resolution is
   * still well-defined, so keep serving, but warn loudly so a future
   * recursion-guard break is visible rather than silent. Unregistered
   * (external file-based) requesters have no recorded parent and are silent.
   */
  private warnOnMultiHop(
    request: ForwardedPermissionRequest,
    currentSessionId: string,
  ): void {
    const requesterInfo = this.registry?.get(request.requesterSessionId);
    if (
      requesterInfo?.parentSessionId &&
      requesterInfo.parentSessionId !== currentSessionId
    ) {
      logPermissionForwardingWarning(
        this.logger,
        `Forwarded permission request '${request.id}' violates the one-hop ` +
          `invariant: requester '${request.requesterSessionId}' is a registered ` +
          `subagent whose parent '${requesterInfo.parentSessionId}' is not this ` +
          `serving session '${currentSessionId}' (multi-hop or misrouted).`,
      );
    }
  }
}
