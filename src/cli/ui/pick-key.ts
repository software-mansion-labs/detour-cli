import type { CliUI, SelectOption } from "./contract";

/**
 * The key a command acts on when none was given, picked at the prompt. A run that cannot ask (`--yes`,
 * `--json`) is refused with the keys it could name, so it never acts on whichever is listed first.
 */
export async function pickKey(
  ui: CliUI,
  input: { command: string; canAsk: boolean; question: string; options: SelectOption<string>[] }
): Promise<string> {
  if (!input.canAsk) {
    const keys = input.options.map((option) => option.value).join(", ");
    throw new Error(`Non-interactive \`${input.command}\` requires the experiment key (one of: ${keys}).`);
  }
  return ui.select(input.question, input.options);
}
