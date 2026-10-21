import pc from "picocolors";
import type { CliUI, SelectOption, SelectPromptOptions } from "./contract";
import { importEsm } from "../util/esm";

type LoggingUIOptions = {
  yes?: boolean;
  force?: boolean;
  printOnly?: boolean;
  /**
   * In --json mode stdout is reserved for the single result object, so all
   * human-facing chrome is written to stderr instead.
   */
  json?: boolean;
  answers?: Record<string, string | boolean>;
};

function nonInteractiveMessage(question: string): string {
  return `Cannot ask "${question}" without an interactive terminal. Re-run in a TTY, or pass --yes together with the matching flag to answer it up front.`;
}

function jsonModeMessage(question: string): string {
  return `Cannot ask "${question}" in --json mode. Pass the value explicitly as an argument or flag so the run stays deterministic.`;
}

/**
 * Answers prompts without a terminal. In `--json` mode a select throws instead of taking the first
 * option: it picks a concrete entity, so automation has to name it.
 */
export function createLoggingUI(opts: LoggingUIOptions = {}): CliUI {
  const yes = opts.yes ?? false;
  const json = opts.json ?? false;
  const answers = opts.answers ?? {};
  const stream = json ? process.stderr : process.stdout;
  const line = (message: string) => stream.write(`${message}\n`);

  return {
    intro(title) {
      line(pc.bold(pc.cyan(`\n${title}\n`)));
    },
    outro(message) {
      line(pc.green(`\n${message}\n`));
    },
    async confirm(q, confirmOpts) {
      if (typeof answers[q] === "boolean") return answers[q] as boolean;
      const def = confirmOpts?.defaultYes ?? true;
      if (yes) {
        line(`${q} ${pc.dim(`→ ${def ? "yes" : "no"}`)}`);
        return def;
      }
      throw new Error(nonInteractiveMessage(q));
    },
    async select<T>(q: string, options: SelectOption<T>[], selectOpts?: SelectPromptOptions<T>): Promise<T> {
      if (answers[q] !== undefined) {
        const match = options.find((o) => String(o.value) === String(answers[q]));
        if (match) return match.value;
      }
      if (json) throw new Error(jsonModeMessage(q));
      const chosen = options.find((o) => o.value === selectOpts?.initialValue) ?? options[0];
      if (yes && chosen) {
        line(`${q} ${pc.dim(`→ ${chosen.label}`)}`);
        return chosen.value;
      }
      throw new Error(nonInteractiveMessage(q));
    },
    async text(q, textOpts) {
      const check = (value: string): string => {
        const problem = textOpts?.validate?.(value);
        if (problem) throw new Error(`${q} ${problem}`);
        return value.trim();
      };
      if (typeof answers[q] === "string") return check(answers[q] as string);
      if (textOpts?.defaultValue && yes) {
        line(`${q} ${pc.dim(`→ ${textOpts.defaultValue}`)}`);
        return check(textOpts.defaultValue);
      }
      throw new Error(nonInteractiveMessage(q));
    },
    note(body, title) {
      if (title) line(pc.bold(title));
      line(body);
    },
    snippet(code, title) {
      if (title) line(pc.bold(title));
      line(code);
    },
    async spinner<T>(label: string, work: () => Promise<T>): Promise<T> {
      stream.write(`${pc.dim(label)}… `);
      try {
        const result = await work();
        line(pc.green("done"));
        return result;
      } catch (err) {
        line(pc.red("failed"));
        throw err;
      }
    },
    async openUrl(url) {
      if (opts.printOnly || yes || json) {
        line(pc.cyan(url));
        return;
      }
      const open = await importEsm<typeof import("open")>("open");
      await open.default(url);
      line(pc.dim(`Opened ${url}`));
    },
    log(message) {
      line(message);
    },
    error(message) {
      console.error(pc.red(message));
    },
  };
}
