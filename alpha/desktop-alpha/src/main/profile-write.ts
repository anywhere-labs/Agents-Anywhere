import { randomUUID } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";

export class ProfileReplaceError extends Error {
  readonly code = "EXDEV";

  constructor() {
    super("Cannot atomically replace the local profile file (EXDEV)");
  }
}

/** Never fall back to copying over the current settings or sealed secrets. */
export function writeProfileJson(file: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const bytes = `${JSON.stringify(data, null, 2)}\n`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") throw new ProfileReplaceError();
      throw error;
    }
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Preserve the original failure even when cleanup is blocked.
    }
    throw error;
  }
}

export function profileWarning(tr: (zh: string, en: string) => string): Electron.MessageBoxOptions {
  return {
    type: "error",
    message: tr("无法保存本机设置或安全存储", "Could not save local settings or secure storage"),
    detail: tr(
      "系统无法替换本机配置文件 (EXDEV)。项目列表可能不完整。请检查应用数据目录是否支持文件重命名，恢复后重试刚才的操作。",
      "The system could not replace a local profile file (EXDEV). Projects may be missing from the list. Check that files can be renamed in the app data directory, then retry the operation.",
    ),
  };
}

/** Coalesce failed startup writes while the warning is visible. Leave retry to the caller. */
export function profileWriteNotice(show: () => Promise<unknown>): (error: unknown) => void {
  let pending = false;
  return (error) => {
    if (!(error instanceof ProfileReplaceError) || pending) return;
    pending = true;
    void Promise.resolve().then(show).catch(() => undefined).finally(() => {
      pending = false;
    });
  };
}
