/**
 * pi-dent's footer and the usage tally's status line, with the stop state both
 * live on: while pi-dent draws the footer the tally is one of its segments, and
 * otherwise the status line follows the tally while an interactive terminal UI
 * is open (specs/footer.md#activation, specs/agent-tool.md#usage).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createFooterComponent } from "../footer.ts";
import type { HostSession } from "../host.ts";
import { USAGE_STATUS_KEY, type UsageTally } from "../usage.ts";
import { errorMessage, type Diagnostic } from "../util.ts";

export interface FooterTallyUiDeps {
  /** One per main session (specs/agent-tool.md#usage): the footer shows it, the status line follows it. */
  usageTally: UsageTally;
  /** The host API: the footer's live thinking level (specs/footer.md#stats-line). */
  pi: ExtensionAPI;
  /** The main session's host, read live: session_start sets it, session_shutdown clears it. */
  currentHost(): HostSession | undefined;
  /** specs/footer.md#configuration: the parsed footer.enabled; without it the status line follows the tally. */
  footerEnabled: boolean;
  /** This instance's diagnostics channel. */
  reportDiagnostic(diagnostic: Diagnostic): void;
}

/**
 * The footer/tally UI wiring of one extension instance (specs/footer.md#activation,
 * specs/agent-tool.md#usage). The entry holds the one instance, and its session handlers
 * read and write `stopUsageStatus` and `stopFooter` between the calls; every method takes
 * the session's own context, so host state is read live at each call.
 */
export class FooterTallyUi {
  /** The usage status line's subscription, one per open main session. */
  stopUsageStatus: (() => void) | undefined;
  /** specs/footer.md#activation: how to take pi-dent's footer down again, while one is set. */
  stopFooter: (() => void) | undefined;

  private readonly usageTally: UsageTally;
  private readonly pi: ExtensionAPI;
  private readonly currentHost: () => HostSession | undefined;
  private readonly footerEnabled: boolean;
  private readonly reportDiagnostic: (diagnostic: Diagnostic) => void;

  constructor(deps: FooterTallyUiDeps) {
    this.usageTally = deps.usageTally;
    this.pi = deps.pi;
    this.currentHost = deps.currentHost;
    this.footerEnabled = deps.footerEnabled;
    this.reportDiagnostic = deps.reportDiagnostic;
  }

  /**
   * specs/agent-tool.md#usage: the usage status line and its redraws, for a session pi-dent draws no
   * footer for. A UI that cannot set the text reports nothing.
   */
  followTallyStatus(ui: ExtensionContext["ui"]): () => void {
    const update = (): void => {
      try {
        ui.setStatus(
          USAGE_STATUS_KEY,
          this.usageTally.statusText((color, text) => ui.theme.fg(color, text)),
        );
        // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#usage
      } catch {
        // The dispatch and the tally are unaffected and no failure is reported (specs/agent-tool.md#usage).
      }
    };
    const unsubscribe = this.usageTally.subscribe(update);
    update();
    return unsubscribe;
  }

  /**
   * specs/footer.md#activation: draw pi-dent's footer for this session and return whether it is
   * pi-dent's. A host that refuses it keeps its own footer and is told so.
   */
  installFooter(ctx: ExtensionContext): boolean {
    const ui = ctx.ui;
    // specs/footer.md#stats-line: the effective compaction settings of the session's working directory; unknown
    // settings count as enabled. Read once, so a render never touches the settings files.
    let autoCompact = true;
    try {
      autoCompact = this.currentHost()?.compaction()?.enabled ?? true;
    } catch (error) {
      this.reportDiagnostic({
        level: "warning",
        message: `footer: compaction settings unreadable, counted as enabled: ${errorMessage(error)}`,
      });
    }
    const home = process.env.HOME || process.env.USERPROFILE;
    const stops: Array<() => void> = [];
    let redraw = (): void => {};
    let stopped = false;
    const stop = (): void => {
      stopped = true;
      redraw = () => {};
      for (const unsubscribe of stops.splice(0)) {
        try {
          unsubscribe();
          // ast-grep-ignore: no-empty-catch -- teardown: the footer is stopping
        } catch {
          // A listener that cannot be removed leaves the footer as it is.
        }
      }
    };
    const fail = (error: unknown): void => {
      if (stopped) return;
      stop();
      this.stopFooter = undefined;
      // specs/footer.md#activation: the built-in footer comes back and the failure is shown once. pi-dent no longer
      // draws the footer, so the tally's status line takes over (specs/agent-tool.md#usage).
      try {
        ui.notify(`pi-dent: footer failed: ${errorMessage(error)}`, "error");
        ui.setFooter(undefined);
        // ast-grep-ignore: no-empty-catch -- UI gone: the footer failure has no channel left
      } catch {
        // The UI is gone; the built-in footer or the process's exit covers the rest.
      }
      this.stopUsageStatus?.();
      this.stopUsageStatus = this.followTallyStatus(ui);
    };
    try {
      ui.setFooter((tui, theme, footerData) => {
        const component = createFooterComponent({
          paint: (color, text) => theme.fg(color, text),
          footerData,
          // Every append moves the leaf, so this key changes whenever the cached values can.
          sessionKey: () =>
            [
              ctx.sessionManager.getSessionId(),
              ctx.sessionManager.getLeafId() ?? "",
              ctx.model?.id ?? "",
              String(ctx.model?.contextWindow ?? 0),
            ].join("\u0000"),
          entries: () => ctx.sessionManager.getEntries(),
          contextUsage: () => ctx.getContextUsage(),
          values: () => ({
            cwd: ctx.cwd,
            home,
            sessionName: ctx.sessionManager.getSessionName(),
            model: ctx.model,
            thinkingLevel: this.pi.getThinkingLevel(),
            subscription: ctx.model !== undefined && ctx.modelRegistry.isUsingOAuth(ctx.model),
            autoCompact,
            tally: {
              tasks: this.usageTally.tasks,
              sum: this.usageTally.sum,
              partial: this.usageTally.partial,
            },
          }),
          failed: fail,
          // The host dropped the footer: it is not ours to restore any more.
          disposed: () => {
            stop();
            this.stopFooter = undefined;
          },
        });
        redraw = (): void => {
          try {
            tui.requestRender();
            // ast-grep-ignore: no-empty-catch -- TUI gone: the next session sets its own footer
          } catch {
            // The TUI is gone; the next session sets a footer of its own.
          }
        };
        stops.push(footerData.onBranchChange(() => redraw()));
        return component;
      });
    } catch (error) {
      stop();
      ui.notify(`pi-dent: footer could not be set: ${errorMessage(error)}`, "error");
      return false;
    }
    // specs/agent-tool.md#usage: the key stays clear while the footer shows the tally.
    try {
      ui.setStatus(USAGE_STATUS_KEY, undefined);
      // ast-grep-ignore: no-empty-catch -- UI gone: no status key left to clear
    } catch {
      // Nothing to clear on a UI that is already gone.
    }
    stops.push(this.usageTally.subscribe(() => redraw()));
    this.stopFooter = () => {
      stop();
      ui.setFooter(undefined);
    };
    return true;
  }

  /**
   * specs/agent-tool.md#usage and specs/footer.md#activation: the tally restarts with the session.
   * While pi-dent draws the footer the tally is one of its segments and the key stays clear;
   * otherwise the status line follows every change while an interactive terminal UI is open.
   * The reset fires the listener installed here, which clears the key when there is no tally.
   */
  sessionStart(ctx: ExtensionContext): void {
    this.stopUsageStatus?.();
    this.stopUsageStatus = undefined;
    // A footer the previous session's shutdown could not take down comes down here.
    if (this.stopFooter) {
      const previous = this.stopFooter;
      this.stopFooter = undefined;
      try {
        previous();
      } catch (error) {
        this.reportDiagnostic({
          level: "warning",
          message: `footer: the previous session's footer could not be restored: ${errorMessage(error)}`,
        });
      }
    }
    const interactive = ctx.hasUI && ctx.mode === "tui";
    const drewFooter = interactive && this.footerEnabled ? this.installFooter(ctx) : false;
    if (interactive && !drewFooter) this.stopUsageStatus = this.followTallyStatus(ctx.ui);
  }
}
