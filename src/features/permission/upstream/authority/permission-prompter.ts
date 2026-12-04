import type { ReviewLogger } from "../logging/session-logger.ts";
import type { PromptPayload } from "../presentation/prompt-payload.ts";
import { renderReviewLogFacts } from "../presentation/review-log-renderer.ts";
import type { SessionGrantWidth } from "../session/approval-grant.ts";
import type { TerminalAuthorizer } from "./authorizer.ts";
import type { DecisionSource } from "./decision-source.ts";
import type { PermissionPromptDecision } from "./permission-dialog.ts";
import type {
  ForwardedAccessFacts,
  ForwardedSessionApproval,
} from "./permission-forwarding.ts";

export type PermissionReviewSource = "tool_call" | "skill_input" | "skill_read";

/**
 * The width a decision's session grant was recorded at, or `undefined` when it
 * granted nothing for the session.
 *
 * Absent means "proven" everywhere else this value travels, but the review log
 * is read rather than consumed, so a session-granting entry states its width
 * explicitly instead of leaving the reader to know the default (#813).
 */
function recordedGrantWidth(
  decision: PermissionPromptDecision,
): SessionGrantWidth | undefined {
  const grantsForSession =
    decision.state === "approved_for_session" ||
    decision.state === "approved_for_serving_session";
  return grantsForSession
    ? (decision.sessionGrantWidth ?? "proven")
    : undefined;
}

/**
 * Provenance of a forwarded ask: who is really asking, one hop below.
 *
 * Present on {@link PromptPermissionDetails} only when the ask was forwarded
 * from a subagent. Structurally identical to the event's `ForwardedPromptContext`
 * so the details flow straight into `buildUiPrompt`, but declared here to keep
 * the prompter layer free of an events-module import.
 */
export interface ForwardedAskProvenance {
  requesterAgentName: string | null;
  requesterSessionId: string | null;
}

/** Details passed when prompting the user for a permission decision. */
export interface PromptPermissionDetails {
  requestId: string;
  source: PermissionReviewSource;
  agentName: string | null;
  /**
   * The complete structured description of this ask (ADR 0011 §2).
   *
   * Required: every ask carries one, and the type is what guarantees it rather
   * than a convention each gate has to remember. Every consumer — the dialog,
   * the wire, the broadcast, the review log, the agent-facing denial text — is
   * a render over it, so no two of them can disagree.
   */
  payload: PromptPayload;
  toolCallId?: string;
  toolName?: string;
  skillName?: string;
  path?: string;
  command?: string;
  target?: string;
  toolInputPreview?: string;
  /** Override label for the "for this session" dialog option. */
  sessionLabel?: string;
  /** Explicit display-surface override (a forwarded ask carries the child's original). */
  surface?: string | null;
  /** Explicit display-value override (a forwarded ask carries the child's original). */
  value?: string | null;
  /** Present iff this ask was forwarded from a subagent; drives the non-degraded broadcast + "(Subagent)" title. */
  forwarding?: ForwardedAskProvenance;
  /** Cancellation of the pending forwarded request, independent of any dialog timer. */
  requestSignal?: AbortSignal;
  /**
   * The session-approval suggestion for this ask. On the child's escalation it
   * rides into the forwarded request; on the serving node it lets the dialog
   * offer a whole-session grant scope. Absent when the gate computed no
   * suggestion.
   */
  sessionApproval?: ForwardedSessionApproval;
  /**
   * The child-fixed access facts the raising gate computed (surface + match
   * set). Rides through the runner to the escalation edge, which completes
   * them into a `ForwardedAccessIntent` by stamping `requesterCwd` and
   * `principal`. On a serving node these facts are projected back off the
   * forwarded request, so a forwarded ask reaches the `Authorizer` chain with
   * the same evidence as a local one; only a version-skew request that carried
   * no intent leaves this absent.
   */
  accessIntent?: ForwardedAccessFacts;
}

/**
 * Narrow seam onto {@link PermissionPrompter}.
 *
 * Kept separate from the concrete class so consumers (e.g. `AuthorizerSelection`)
 * can inject a plain `{ prompt: vi.fn() }` mock in tests — a private field on
 * the concrete class would create a nominal brand that a structural mock
 * cannot satisfy without a cast.
 */
export interface PermissionPrompterApi {
  prompt(
    authorizer: TerminalAuthorizer,
    details: PromptPermissionDetails,
  ): Promise<PermissionPromptDecision>;
}

/** Dependencies required by {@link PermissionPrompter}. */
export interface PermissionPrompterDeps {
  /** Write structured entries to the permission review log. */
  logger: ReviewLogger;
}

/**
 * Brackets the ask-path flow with review-log entries and delegates the
 * live decision to the selected {@link TerminalAuthorizer}:
 *   1. Review-log "waiting" entry.
 *   2. `authorizer.authorize(details)`.
 *   3. Review-log "approved" / "denied" entry.
 *
 * The UI/forwarding branching this class previously owned now lives on the
 * individual `Authorizer` implementations (`LocalUserAuthorizer`,
 * `ParentAuthorizer`, `DenyingAuthorizer`) — this class no longer threads
 * `ExtensionContext` per call.
 *
 * Auto-approve is a terminal like the others (`AutoApprovingAuthorizer`),
 * selected per ask by `AuthorizerSelection`, so this class has no
 * auto-approve knowledge.
 */
export class PermissionPrompter implements PermissionPrompterApi {
  private declare readonly deps: PermissionPrompterDeps;

  constructor(deps: PermissionPrompterDeps) {
    this.deps = deps;
  }

  async prompt(
    authorizer: TerminalAuthorizer,
    details: PromptPermissionDetails,
  ): Promise<PermissionPromptDecision> {
    writeReviewEntry(this.deps.logger, "permission_request.waiting", details);

    const decision = await authorizer.authorize(details);
    // A forwarded prompt is only a proposed decision until the server claims
    // the live request. Only the server may record its terminal outcome.
    if (!details.requestSignal) reviewPromptDecision(this.deps.logger, details, decision);
    return decision;
  }
}

export function reviewPromptDecision(
  logger: ReviewLogger,
  details: PromptPermissionDetails,
  decision: PermissionPromptDecision,
): void {
  writeReviewEntry(logger, decision.approved ? "permission_request.approved" : "permission_request.denied", {
    ...details,
    resolution: decision.confirmationUnavailable ? "confirmation_unavailable" : decision.state,
    denialReason: decision.denialReason,
    decidedBy: decision.decidedBy,
    sessionGrantWidth: recordedGrantWidth(decision),
  });
}

/** A waiting entry has no decider: nobody has ruled yet. */
function writeReviewEntry(
  logger: ReviewLogger,
  event: string,
  details: PromptPermissionDetails & {
    resolution?: string;
    denialReason?: string;
    decidedBy?: DecisionSource;
    sessionGrantWidth?: SessionGrantWidth;
  },
): void {
  logger.review(event, {
    ...(details.decidedBy ? { decidedBy: details.decidedBy } : {}),
    ...(details.sessionGrantWidth ? { sessionGrantWidth: details.sessionGrantWidth } : {}),
    requestId: details.requestId,
    source: details.source,
    agentName: details.agentName,
    ...renderReviewLogFacts(details.payload),
    toolCallId: details.toolCallId ?? null,
    toolName: details.toolName ?? null,
    skillName: details.skillName ?? null,
    path: details.path ?? null,
    command: details.command ?? null,
    target: details.target ?? null,
    toolInputPreview: details.toolInputPreview ?? null,
    resolution: details.resolution ?? null,
    denialReason: details.denialReason ?? null,
  });
}
