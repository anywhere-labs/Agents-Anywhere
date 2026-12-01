let installed = false;

/**
 * Suppresses Node.js ExperimentalWarning emitted when importing `node:sqlite`
 * so `aa-connector serve --rpc` never writes noisy warnings to `stderr`.
 */
export function installSqliteWarningFilter(): void {
  if (installed) return;
  installed = true;
  const originalEmitWarning = process.emitWarning.bind(process) as (
    warning: string | Error,
    ...args: unknown[]
  ) => void;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const message = typeof warning === "string" ? warning : warning.message;
    const type =
      typeof warning === "string"
        ? typeof args[0] === "string"
          ? args[0]
          : (args[0] as { type?: string } | undefined)?.type
        : warning.name;
    if (type === "ExperimentalWarning" && /sqlite/i.test(message)) {
      return;
    }
    originalEmitWarning(warning, ...args);
  }) as typeof process.emitWarning;
}
