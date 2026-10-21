export type SelectOption<T> = { label: string; value: T };

/** `initialValue`: the option the cursor starts on, and the one `--yes` takes. */
export type SelectPromptOptions<T> = { initialValue?: T };

export type TextPromptOptions = {
  /** A hint only: an empty submit yields "", so every identifier prompt must also validate. */
  placeholder?: string;
  defaultValue?: string;
  /** Returns an error message for unusable input, or undefined when acceptable. */
  validate?: (value: string) => string | undefined;
};

export interface CliUI {
  intro(title: string): void;
  outro(message: string): void;
  confirm(q: string, opts?: { defaultYes?: boolean }): Promise<boolean>;
  select<T>(q: string, options: SelectOption<T>[], opts?: SelectPromptOptions<T>): Promise<T>;
  text(q: string, opts?: TextPromptOptions): Promise<string>;
  note(body: string, title?: string): void;
  snippet(code: string, title?: string): void;
  spinner<T>(label: string, work: () => Promise<T>): Promise<T>;
  openUrl(url: string): Promise<void>;
  log(message: string): void;
  error(message: string): void;
}
