import { existsSync } from "node:fs";
import { PERMISSION_FORWARDING_POLL_INTERVAL_MS } from "./permission-forwarding.ts";

export const FORWARDED_REQUEST_WITHDRAWN = "The subagent stopped waiting for this permission request";
export const FORWARDED_REQUEST_EXPIRED = "The forwarded permission request expired";
export const FORWARDING_SESSION_ENDED = "The serving session ended before this permission request was answered";

/** Dismisses a queued or visible prompt when its request file is withdrawn or expires. */
export class ForwardedRequestLifetime {
  private readonly controller = new AbortController();
  private readonly requestPath: string;
  private readonly expiresAt: number | undefined;
  private readonly sessionSignal: AbortSignal | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stoppedBecause: string | undefined;
  readonly signal = this.controller.signal;

  constructor(requestPath: string, expiresAt: number | undefined, sessionSignal: AbortSignal | undefined) {
    this.requestPath = requestPath;
    this.expiresAt = expiresAt;
    this.sessionSignal = sessionSignal;
    sessionSignal?.addEventListener("abort", this.check, { once: true });
    this.check();
  }

  /** Check synchronously at the decision boundary, rather than trusting the last poll. */
  endReason(now = Date.now()): string | undefined {
    if (this.stoppedBecause !== undefined) return this.stoppedBecause;
    if (this.sessionSignal?.aborted) return FORWARDING_SESSION_ENDED;
    if (this.expiresAt !== undefined && now >= this.expiresAt) return FORWARDED_REQUEST_EXPIRED;
    if (!existsSync(this.requestPath)) return FORWARDED_REQUEST_WITHDRAWN;
    return undefined;
  }

  close(): void {
    clearTimeout(this.timer);
    this.sessionSignal?.removeEventListener("abort", this.check);
  }

  private readonly check = (): void => {
    const now = Date.now();
    const reason = this.endReason(now);
    if (reason !== undefined) {
      this.stoppedBecause = reason;
      this.close();
      this.controller.abort(reason);
      return;
    }
    const remaining = this.expiresAt === undefined ? Infinity : this.expiresAt - now;
    this.timer = setTimeout(this.check, Math.min(remaining, PERMISSION_FORWARDING_POLL_INTERVAL_MS));
  };
}

/** Release the inbox even if an authorizer does not cooperate with cancellation. */
export async function waitForLiveDecision<T>(signal: AbortSignal, decide: () => Promise<T>): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const cancel = () => resolve(undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([decide(), promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
