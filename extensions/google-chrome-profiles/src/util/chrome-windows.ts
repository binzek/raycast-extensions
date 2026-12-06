// Windows has no AppleScript, so this module drives the browser through its command line and Win32.
//
// To tell profiles' windows apart, it uses the AppUserModelID that Chromium assigns to every browser
// window on Windows (it's what groups the taskbar by profile). Chromium builds it in
// `GetProfileIdFromPath` (chrome/browser/shell_integration_win.cc): the default profile gets the
// browser's base ID, eg `Chrome`; any other profile gets `<base>.<user data dir>.<profile dir>`,
// keeping only ASCII letters, digits and dots, eg `Chrome.UserData.Profile1`.
import { execFile, spawn } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { win32 } from "path";
import { promisify } from "util";
import { environment } from "@raycast/api";
import { browserDataDirectory } from "./platform";
import { BrowserConfig, Profile } from "./types";

const { basename, join } = win32;
const execFileAsync = promisify(execFile);

export type WindowsTarget =
  | { action: "focus" }
  | { action: "newTab" }
  | { action: "newWindow" }
  | { action: "openUrl"; url: string };

const sanitize = (value: string) => value.replace(/[^A-Za-z0-9.]/g, "");
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A case-insensitive regex matching the AppUserModelID of the profile's windows.
 * The default profile has no suffix, so it matches any ID without another profile's suffix.
 */
export function profileWindowPattern(dataDirectory: string, profileDirectory: string): string {
  const userDataId = escapeRegex(sanitize(basename(dataDirectory)));
  return profileDirectory === "Default"
    ? `^(?!.*\\.${userDataId}\\.[A-Za-z0-9]+$)`
    : `\\.${userDataId}\\.${escapeRegex(sanitize(profileDirectory))}$`;
}

/** Find the profile whose windows use this AppUserModelID. */
export function profileForWindowId(appId: string, dataDirectory: string, profiles: Profile[]): Profile | undefined {
  return profiles.find((profile) =>
    new RegExp(profileWindowPattern(dataDirectory, profile.directory), "i").test(appId),
  );
}

export function launchArgumentsWindows(profile: Profile, target: WindowsTarget): string[] {
  const args = [`--profile-directory=${profile.directory}`];
  if (target.action === "newWindow") args.push("--new-window");
  // `--` ends Chromium's switches, so a URL can never be read as one.
  if (target.action === "openUrl") args.push("--", target.url);
  return args;
}

// Raycast starts extensions with only a handful of environment variables, without LOCALAPPDATA,
// USERPROFILE or SystemRoot. A browser started with that environment can't find its user data
// directory and creates a new one in the temp folder, so child processes get the user's own
// environment, as Windows builds it at sign-in (CreateEnvironmentBlock).

/** Merge environments; keys are case-insensitive on Windows, and later values win. */
export function mergeEnvironments(...environments: NodeJS.ProcessEnv[]): NodeJS.ProcessEnv {
  const merged = new Map<string, [string, string]>();
  for (const env of environments) {
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) merged.set(key.toUpperCase(), [key, value]);
    }
  }
  return Object.fromEntries(merged.values());
}

/** A best guess at the essential variables, enough to start PowerShell and ask Windows for the real ones. */
function fallbackEnvironment(): NodeJS.ProcessEnv {
  const home = homedir();
  const system32 = (process.env.PATH ?? "")
    .split(";")
    .map((entry) => entry.trim())
    .find((entry) => /\\system32$/i.test(entry));
  const systemRoot = process.env.SystemRoot ?? (system32 ? win32.dirname(system32) : "C:\\Windows");
  return mergeEnvironments(
    {
      SystemRoot: systemRoot,
      windir: systemRoot,
      USERPROFILE: home,
      LOCALAPPDATA: join(home, "AppData", "Local"),
      APPDATA: join(home, "AppData", "Roaming"),
    },
    process.env,
  );
}

let userEnvironmentPromise: Promise<NodeJS.ProcessEnv> | undefined;

/** The user's own environment, read once per command run. */
export function userEnvironment(): Promise<NodeJS.ProcessEnv> {
  userEnvironmentPromise ??= (async () => {
    const fallback = fallbackEnvironment();
    try {
      const output = await runWithHelper(`[RaycastChromeProfiles.BrowserWindows]::UserEnvironment()`, {}, fallback);
      const entries = output
        .split(/\r?\n/)
        .map((line) => /^([^=]+)=(.*)$/.exec(line))
        .filter((match): match is RegExpExecArray => !!match)
        .map((match) => [match[1], match[2]] as const);
      return entries.length > 0 ? mergeEnvironments(fallback, Object.fromEntries(entries)) : fallback;
    } catch {
      return fallback;
    }
  })();
  return userEnvironmentPromise;
}

const expandVariables = (path: string, env: NodeJS.ProcessEnv) =>
  path.replace(/%([^%]+)%/g, (match, name: string) => {
    const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
    return (key && env[key]) || match;
  });

async function registryAppPath(executable: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const hive of ["HKCU", "HKLM"]) {
    try {
      const { stdout } = await execFileAsync(
        "reg",
        ["query", `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executable}`, "/ve"],
        { timeout: 5000, windowsHide: true, env },
      );
      // The value's label is localized, so read the path after its type.
      const path = /REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(stdout)?.[1];
      if (path && existsSync(expandVariables(path, env))) return expandVariables(path, env);
    } catch {
      // No entry in this hive.
    }
  }
  return undefined;
}

export async function findExecutable(browser: BrowserConfig): Promise<string> {
  const config = browser.windows;
  if (!config) throw new Error(`${browser.appName} isn't supported on Windows`);
  const env = await userEnvironment();
  const fromRegistry = config.executable ? await registryAppPath(config.executable, env) : undefined;
  const path =
    fromRegistry ??
    config.installPaths.map((candidate) => expandVariables(candidate, env)).find((candidate) => existsSync(candidate));
  if (!path) throw new Error(`Could not find ${browser.appName}. Is it installed?`);
  return path;
}

/** Start the browser without waiting for it: on a cold start, the launched process is the browser itself. */
async function launch(executable: string, args: string[]): Promise<void> {
  const env = await userEnvironment();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { detached: true, stdio: "ignore", env });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

const helperSource = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace RaycastChromeProfiles {
  [StructLayout(LayoutKind.Sequential)] struct PropertyKey { public Guid FormatId; public uint PropertyId; }
  [StructLayout(LayoutKind.Sequential)] class PropVariant { public ushort Type; ushort r1, r2, r3; public IntPtr Value; IntPtr v2; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    void GetCount(out uint count); void GetAt(uint index, out PropertyKey key);
    void GetValue(ref PropertyKey key, [Out] PropVariant value); void SetValue(ref PropertyKey key, PropVariant value); void Commit();
  }

  public static class BrowserWindows {
    delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int size);
    [DllImport("shell32.dll")] static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);
    [DllImport("ole32.dll")] static extern int PropVariantClear(PropVariant value);
    [DllImport("userenv.dll")] static extern bool CreateEnvironmentBlock(out IntPtr environment, IntPtr token, bool inherit);
    [DllImport("userenv.dll")] static extern bool DestroyEnvironmentBlock(IntPtr environment);

    // The user's environment as Windows builds it at sign-in, one "NAME=value" per line.
    public static string UserEnvironment() {
      IntPtr block;
      if (!CreateEnvironmentBlock(out block, System.Security.Principal.WindowsIdentity.GetCurrent().Token, false)) return "";
      try {
        var lines = new StringBuilder();
        for (IntPtr entry = block; ; ) {
          string variable = Marshal.PtrToStringUni(entry);
          if (string.IsNullOrEmpty(variable)) break;
          if (!variable.StartsWith("=")) lines.Append(variable).Append('\n');
          entry = new IntPtr(entry.ToInt64() + (variable.Length + 1) * 2);
        }
        return lines.ToString();
      } finally { DestroyEnvironmentBlock(block); }
    }

    static string ImagePath(IntPtr hwnd) {
      uint processId; GetWindowThreadProcessId(hwnd, out processId);
      IntPtr process = OpenProcess(0x1000, false, processId);
      if (process == IntPtr.Zero) return "";
      try { var path = new StringBuilder(1024); int size = path.Capacity; return QueryFullProcessImageName(process, 0, path, ref size) ? path.ToString() : ""; }
      finally { CloseHandle(process); }
    }

    static string AppId(IntPtr hwnd) {
      Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"); IPropertyStore store;
      if (SHGetPropertyStoreForWindow(hwnd, ref iid, out store) != 0) return "";
      var key = new PropertyKey { FormatId = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), PropertyId = 5 };
      var value = new PropVariant();
      try { store.GetValue(ref key, value); return value.Type == 31 ? Marshal.PtrToStringUni(value.Value) : ""; }
      finally { PropVariantClear(value); Marshal.ReleaseComObject(store); }
    }

    // The executable's browser windows, front to back, as "hwnd|AppUserModelID".
    public static string[] List(string executable) {
      var windows = new List<string>();
      EnumWindows((hwnd, _) => {
        var className = new StringBuilder(64); GetClassName(hwnd, className, className.Capacity);
        bool toolWindow = (GetWindowLong(hwnd, -20) & 0x80) != 0;
        if (className.ToString() == "Chrome_WidgetWin_1" && IsWindowVisible(hwnd) && !toolWindow &&
            GetWindow(hwnd, 4) == IntPtr.Zero && GetWindowTextLength(hwnd) > 0 &&
            string.Equals(ImagePath(hwnd), executable, StringComparison.OrdinalIgnoreCase))
          windows.Add(hwnd.ToInt64() + "|" + AppId(hwnd));
        return true;
      }, IntPtr.Zero);
      return windows.ToArray();
    }

    public static long Find(string executable, string pattern) {
      foreach (var window in List(executable)) {
        var parts = window.Split(new[] { '|' }, 2);
        if (Regex.IsMatch(parts[1], pattern, RegexOptions.IgnoreCase)) return long.Parse(parts[0]);
      }
      return 0;
    }

    static bool WaitForForeground(IntPtr hwnd) {
      for (int i = 0; i < 20 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(25);
      return GetForegroundWindow() == hwnd;
    }

    public static bool Focus(long handle) {
      var hwnd = new IntPtr(handle);
      if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
      if (SetForegroundWindow(hwnd) && WaitForForeground(hwnd)) return true;
      // Windows only lets the process with the latest input take the foreground; a tap of Alt counts.
      keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
      SetForegroundWindow(hwnd);
      return WaitForForeground(hwnd);
    }

    public static void NewTab() {
      keybd_event(0x11, 0, 0, UIntPtr.Zero); keybd_event(0x54, 0, 0, UIntPtr.Zero);
      keybd_event(0x54, 0, 2, UIntPtr.Zero); keybd_event(0x11, 0, 2, UIntPtr.Zero);
    }
  }
}
`;

const helperAssembly = () =>
  join(
    environment.supportPath,
    `chrome-windows-${createHash("sha256").update(helperSource).digest("hex").slice(0, 12)}.dll`,
  );

/**
 * Run a PowerShell script with the window helper loaded. The helper is compiled once into the
 * extension's support folder, so later runs skip the C# compiler. Values reach the script as
 * environment variables, never as code.
 */
async function runWithHelper(
  script: string,
  variables: Record<string, string>,
  baseEnvironment?: NodeJS.ProcessEnv,
): Promise<string> {
  const env = baseEnvironment ?? (await userEnvironment());
  const assembly = helperAssembly();
  mkdirSync(environment.supportPath, { recursive: true });
  const prelude = existsSync(assembly)
    ? ""
    : `$source = @'\n${helperSource}\n'@
$temporary = "$env:RC_HELPER.$PID.tmp"
Add-Type -TypeDefinition $source -OutputAssembly $temporary
Move-Item -Force -LiteralPath $temporary -Destination $env:RC_HELPER -ErrorAction SilentlyContinue
`;
  const command = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
${prelude}Add-Type -LiteralPath $env:RC_HELPER
${script}`;
  const powershell = join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execFileAsync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64"),
    ],
    { timeout: 15000, windowsHide: true, env: mergeEnvironments(env, variables, { RC_HELPER: assembly }) },
  );
  return stdout.trim();
}

/** Bring the profile's frontmost window to the front, optionally opening a new tab in it. */
async function focusProfileWindow(
  executable: string,
  pattern: string,
  newTab: boolean,
): Promise<"focused" | "none" | "unfocused"> {
  const result = await runWithHelper(
    `$hwnd = [RaycastChromeProfiles.BrowserWindows]::Find($env:RC_EXECUTABLE, $env:RC_PATTERN)
if ($hwnd -eq 0) { 'none'; exit }
if (-not [RaycastChromeProfiles.BrowserWindows]::Focus($hwnd)) { 'unfocused'; exit }
if ($env:RC_NEW_TAB -eq '1') { [RaycastChromeProfiles.BrowserWindows]::NewTab() }
'focused'`,
    { RC_EXECUTABLE: executable, RC_PATTERN: pattern, RC_NEW_TAB: newTab ? "1" : "0" },
  );
  return result === "focused" || result === "unfocused" ? result : "none";
}

export async function openProfileWindows(
  profile: Profile,
  target: WindowsTarget,
  browser: BrowserConfig,
  focusWithoutNewWindow: boolean,
): Promise<void> {
  const executable = await findExecutable(browser);
  if (target.action === "focus" || target.action === "newTab") {
    const pattern = profileWindowPattern(browserDataDirectory(browser), profile.directory);
    const result = await focusProfileWindow(executable, pattern, target.action === "newTab");
    if (result === "focused") return;
    if (result === "unfocused" && target.action === "focus" && focusWithoutNewWindow) {
      throw new Error(`Windows did not let ${browser.appName} come to the front`);
    }
    // No open window: launching the profile opens one, with a new tab page.
    return launch(executable, launchArgumentsWindows(profile, { action: "focus" }));
  }
  return launch(executable, launchArgumentsWindows(profile, target));
}

/** The profile of the browser's frontmost window. */
export async function readCurrentProfileWindows(browser: BrowserConfig, profiles: Profile[]): Promise<Profile> {
  const executable = await findExecutable(browser);
  const windows = await runWithHelper(
    `[RaycastChromeProfiles.BrowserWindows]::List($env:RC_EXECUTABLE) | Select-Object -First 1`,
    { RC_EXECUTABLE: executable },
  );
  if (!windows) throw new Error("Open a regular browser window first");
  const appId = windows.split("|").slice(1).join("|");
  const profile = profileForWindowId(appId, browserDataDirectory(browser), profiles);
  if (!profile) throw new Error("Could not identify the active browser profile");
  return profile;
}

/** Whether any process of the browser is running, which keeps profile files open. */
export async function isBrowserRunning(browser: BrowserConfig): Promise<boolean> {
  const executable = await findExecutable(browser);
  const { stdout } = await execFileAsync(
    "tasklist",
    ["/FI", `IMAGENAME eq ${basename(executable)}`, "/FO", "CSV", "/NH"],
    { timeout: 10000, windowsHide: true, env: await userEnvironment() },
  );
  return stdout.toLowerCase().includes(`"${basename(executable).toLowerCase()}"`);
}
