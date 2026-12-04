import { BashProgram } from "../../access-intent/bash/program.ts";
import { getPathBearingToolPath } from "../../access-intent/tool-input-path.ts";
import {
  resolveShellInvocation,
  type ShellInvocation,
} from "../../access-intent/tool-kind.ts";
import type { DeclaredCommandEffects } from "../../config/command-effects-config.ts";
import type { ShellToolsConfig } from "../../config/config-schema.ts";
import type { SkillPromptEntry } from "../../exposure/skill-prompt-sanitizer.ts";
import type { PathNormalizer } from "../../path/path-normalizer.ts";
import type { InfrastructureReadScope } from "../../path/pi-infrastructure-read.ts";
import type { ScopedPermissionResolver } from "../../policy/permission-resolver.ts";
import type { ToolAccessExtractorLookup } from "../../tool-input/tool-access-extractor-registry.ts";
import type { ToolInputFormatterLookup } from "../../tool-input/tool-input-formatter-registry.ts";
import {
  ToolPreviewFormatter,
  type ToolPreviewFormatterOptions,
} from "../../tool-input/tool-preview-formatter.ts";
import type { DeepReadonly, PermissionCheckResult } from "../../types.ts";
import { resolveBashCommandCheck } from "./bash-command.ts";
import { describeBashExternalDirectoryGate } from "./bash-external-directory.ts";
import { describeBashPathGate } from "./bash-path.ts";
import { type GateResult, orderDenyFirst } from "./descriptor.ts";
import { describeExternalDirectoryGate } from "./external-directory.ts";
import { describePathGate } from "./path.ts";
import type { GateRunner } from "./runner.ts";
import { describeSkillReadGate } from "./skill-read.ts";
import { describeToolGate, type ToolPathAccess } from "./tool.ts";
import type { GateOutcome, ToolCallContext } from "./types.ts";

/**
 * Narrow interface the pipeline needs from its session-side dependency.
 *
 * The three query methods needed to assemble gate inputs.
 * The resolver is injected separately as a constructor parameter.
 *
 * `PermissionSession` satisfies this structurally at the construction call
 * site; no `implements` clause is needed and would create a layer-inversion
 * import from the domain module into the handler layer.
 */
export interface ToolCallGateInputs {
  /** Active skill prompt entries for the skill-read gate. */
  getActiveSkillEntries(): SkillPromptEntry[];
  /** Where infrastructure reads are auto-allowed (static + config-derived). */
  getInfrastructureReadScope(): InfrastructureReadScope;
  /** Resolved tool-preview formatter options from the current config. */
  getToolPreviewLimits(): ToolPreviewFormatterOptions;
  /** The session's path normalizer (platform + cwd baked in). */
  getPathNormalizer(): PathNormalizer;
  /**
   * The configured shell-tool aliases (`shellTools`), or `undefined` when none
   * are set. Consulted by {@link resolveShellInvocation} so an aliased shell
   * tool is gated through the bash stack at parity with native `bash` (#574).
   */
  getShellToolAliases(): DeepReadonly<ShellToolsConfig> | undefined;
  /**
   * The user's `commandEffects` declarations, scope stamped, so a declared
   * command's path operands route by their declared effect.
   */
  getCommandEffects(): DeclaredCommandEffects;
}

/**
 * Owns the ordered tool-call gate-producer assembly and the run loop.
 *
 * Constructed once in the composition root and injected into
 * `PermissionGateHandler`. `evaluate(tcc, runner)` encapsulates:
 * - bash-command extraction and single `BashProgram.parse` (#308)
 * - `ToolPreviewFormatter` construction from `getToolPreviewLimits()`
 * - infrastructure-read scope from `getInfrastructureReadScope()`
 * - all six gate producers in their prescribed order
 * - the run loop, which runs an unconditionally denying gate ahead of the
 *   rest and returns the first block outcome, or allow
 */
export class ToolCallGatePipeline {
  private declare readonly resolver: ScopedPermissionResolver;
  private declare readonly inputs: ToolCallGateInputs;
  private declare readonly customFormatters?: ToolInputFormatterLookup;
  private declare readonly customExtractors?: ToolAccessExtractorLookup;

  constructor(
    resolver: ScopedPermissionResolver,
    inputs: ToolCallGateInputs,
    customFormatters?: ToolInputFormatterLookup,
    customExtractors?: ToolAccessExtractorLookup,
  ) {
    this.resolver = resolver;
    this.inputs = inputs;
    this.customFormatters = customFormatters;
    this.customExtractors = customExtractors;
  }

  async evaluate(
    tcc: ToolCallContext,
    runner: GateRunner,
  ): Promise<GateOutcome> {
    // Resolve the shell invocation once: native `bash` and any tool recorded in
    // `shellTools` both yield a command (+ optional workdir); every other tool
    // yields null (#574). The three bash gates then share the single BashProgram
    // parsed from that command instead of each re-parsing (#308).
    const shell = resolveShellInvocation(
      tcc.toolName,
      tcc.input,
      this.inputs.getShellToolAliases(),
    );
    const normalizer = this.inputs.getPathNormalizer();
    const bashProgram = shell?.command
      ? await BashProgram.parse(shell.command, normalizer, {
          workdir: shell.workdir,
          commandEffects: this.inputs.getCommandEffects(),
        })
      : null;

    const formatter = new ToolPreviewFormatter(
      this.inputs.getToolPreviewLimits(),
      this.customFormatters,
    );

    const infraScope = this.inputs.getInfrastructureReadScope();

    const gateProducers: Array<() => GateResult | Promise<GateResult>> = [
      () =>
        describeSkillReadGate(tcc, normalizer, () =>
          this.inputs.getActiveSkillEntries(),
        ),
      () =>
        describePathGate(tcc, this.resolver, normalizer, this.customExtractors),
      () =>
        describeExternalDirectoryGate(
          tcc,
          infraScope,
          this.resolver,
          normalizer,
          this.customExtractors,
        ),
      () =>
        describeBashExternalDirectoryGate(
          tcc,
          bashProgram,
          this.resolver,
          normalizer,
        ),
      () => describeBashPathGate(tcc, bashProgram, this.resolver, normalizer),
      () => {
        const { toolCheck, pathAccess } = this.resolvePerToolCheck(
          tcc,
          shell,
          bashProgram,
          normalizer,
        );
        const toolDescriptor = describeToolGate(
          tcc,
          toolCheck,
          formatter,
          pathAccess,
          shell,
        );
        toolDescriptor.preCheck = toolCheck;
        return toolDescriptor;
      },
    ];

    // Produce every gate before running any of them, so an unconditional deny
    // on a later gate is known before an earlier one suspends the call on an
    // `ask` nobody's answer could change (#899). Producing is side-effect-free
    // — all logging and event emission happens inside `runner.run` — and the
    // loop below already produced every gate on any call it did not block.
    const gates: GateResult[] = [];
    for (const produce of gateProducers) {
      gates.push(await produce());
    }

    for (const gate of orderDenyFirst(gates)) {
      const outcome = await runner.run(gate, tcc.agentName);
      if (outcome.action === "block") {
        return outcome;
      }
    }

    return { action: "allow" };
  }

  /**
   * Resolve the per-tool gate's check, choosing the intent by tool shape:
   * bash chains its sub-commands; a path-bearing tool with a path emits an
   * `access-path` intent (so the per-tool surface matches lexical ∪ canonical,
   * #502); every other tool (and a path-bearing tool with no path) keeps the
   * raw `tool` intent the manager normalizes.
   *
   * Returns the resolved path alongside the check, already paired with the
   * session scope approving it grants — derived here, where the normalizer
   * lives, rather than inside the gate (#655).
   */
  private resolvePerToolCheck(
    tcc: ToolCallContext,
    shell: ShellInvocation | null,
    bashProgram: BashProgram | null,
    normalizer: PathNormalizer,
  ): { toolCheck: PermissionCheckResult; pathAccess?: ToolPathAccess } {
    if (shell) {
      if (bashProgram) {
        return {
          toolCheck: resolveBashCommandCheck(
            bashProgram.commandText(),
            bashProgram.commands(),
            tcc.agentName ?? undefined,
            this.resolver,
          ),
        };
      }
      // A shell invocation whose command did not parse (e.g. empty) still
      // resolves on the `bash` surface, so an aliased tool never falls through
      // to its own extension-tool surface.
      return {
        toolCheck: this.resolver.resolve({
          kind: "tool",
          surface: "bash",
          input: { command: shell.command },
          agentName: tcc.agentName ?? undefined,
        }),
      };
    }

    const filePath = getPathBearingToolPath(tcc.toolName, tcc.input);
    if (filePath !== null) {
      const accessPath = normalizer.forToolPath(tcc.toolName, filePath);
      return {
        pathAccess: {
          path: accessPath,
          approvalPatterns: normalizer.approvalPatternsFor(accessPath),
        },
        toolCheck: this.resolver.resolve({
          kind: "access-path",
          surface: tcc.toolName,
          path: accessPath,
          agentName: tcc.agentName ?? undefined,
        }),
      };
    }

    return {
      toolCheck: this.resolver.resolve({
        kind: "tool",
        surface: tcc.toolName,
        input: tcc.input,
        agentName: tcc.agentName ?? undefined,
      }),
    };
  }
}
