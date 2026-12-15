import { Text } from "@earendil-works/pi-tui";
import { messageText } from "./util.ts";

/** specs/model-guidance.md#guidance-message */

export interface GuidanceTheme {
  fg(color: "customMessageLabel" | "muted", text: string): string;
  bold(text: string): string;
}

export interface GuidanceRenderOptions {
  expanded: boolean;
  outputPad: number;
  keyHint(keybinding: "app.tools.expand", description: string): string;
}

/** specs/model-guidance.md#guidance-message */
export function renderGuidanceMessage(
  message: { customType: string; content: unknown },
  options: GuidanceRenderOptions,
  theme: GuidanceTheme,
): Text | undefined {
  if (options.expanded) return undefined;
  const count = messageText(message.content).split("\n").length;
  const line = [
    theme.fg("customMessageLabel", theme.bold(`[${message.customType}]`)),
    theme.fg("muted", ` ${count} lines (`),
    options.keyHint("app.tools.expand", "to expand"),
    theme.fg("muted", ")"),
  ].join("");
  return new Text(line, options.outputPad, 0);
}
