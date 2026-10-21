import type { CliUI } from "../ui/contract";

/**
 * When --json is set, commands emit a single JSON object on stdout and suppress
 * interactive chrome. Hosts (Cursor/Claude) parse this for automation.
 */
type JsonEmitter = {
  enabled: boolean;
  emit(payload: unknown): void;
};

export function createJsonEmitter(enabled: boolean, _ui?: CliUI): JsonEmitter {
  void _ui;
  return {
    enabled,
    emit(payload: unknown) {
      if (!enabled) return;
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    },
  };
}
