import { homedir, platform } from "os";
import { join } from "path";
import type { BrowserConfig } from "./types";

export const isWindows = () => platform() === "win32";

/** The browser's user data directory, which holds `Local State` and one folder per profile. */
export function browserDataDirectory(browser: BrowserConfig): string {
  if (!isWindows()) return join(homedir(), browser.dataPath);
  if (!browser.windows) throw new Error(`${browser.appName} isn't supported on Windows`);
  return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), browser.windows.dataPath);
}
