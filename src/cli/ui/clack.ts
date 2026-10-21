import * as p from "@clack/prompts";
import pc from "picocolors";
import type { CliUI, SelectOption, SelectPromptOptions, TextPromptOptions } from "./contract";
import { importEsm } from "../util/esm";

export function createClackUI(): CliUI {
  return {
    intro(title: string): void {
      p.intro(title);
    },
    outro(message: string): void {
      p.outro(message);
    },
    async confirm(q: string, opts?: { defaultYes?: boolean }): Promise<boolean> {
      const res = await p.confirm({
        message: q,
        initialValue: opts?.defaultYes ?? true,
      });
      if (p.isCancel(res)) {
        p.cancel("Operation cancelled.");
        process.exit(130);
      }
      return res;
    },
    async select<T>(q: string, options: SelectOption<T>[], opts?: SelectPromptOptions<T>): Promise<T> {
      const res = await p.select({
        message: q,
        ...(opts?.initialValue !== undefined ? { initialValue: opts.initialValue } : {}),
        options: options.map((opt) => ({
          label: opt.label,
          value: opt.value,
        })) as unknown as Parameters<typeof p.select>[0]["options"],
      });
      if (p.isCancel(res)) {
        p.cancel("Operation cancelled.");
        process.exit(130);
      }
      return res as T;
    },
    async text(q: string, opts?: TextPromptOptions): Promise<string> {
      const res = await p.text({
        message: q,
        ...(opts?.placeholder ? { placeholder: opts.placeholder } : {}),
        ...(opts?.defaultValue ? { initialValue: opts.defaultValue } : {}),
        ...(opts?.validate
          ? { validate: (value: string | undefined) => opts.validate!(value ?? "") }
          : {}),
      });
      if (p.isCancel(res)) {
        p.cancel("Operation cancelled.");
        process.exit(130);
      }
      return res.trim();
    },
    note(body: string, title?: string): void {
      p.note(body, title);
    },
    snippet(code: string, title?: string): void {
      p.note(code, title);
    },
    async spinner<T>(label: string, work: () => Promise<T>): Promise<T> {
      const s = p.spinner();
      s.start(label);
      try {
        const result = await work();
        s.stop(label);
        return result;
      } catch (err) {
        s.stop(`${label} failed`);
        throw err;
      }
    },
    async openUrl(url: string): Promise<void> {
      const open = await importEsm<typeof import("open")>("open");
      await open.default(url);
      p.log.info(pc.dim(`Opened ${url}`));
    },
    log(message: string): void {
      p.log.info(message);
    },
    error(message: string): void {
      p.log.error(message);
    },
  };
}
