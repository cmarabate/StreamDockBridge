import { execFileSync } from 'child_process';

/**
 * The OS foreground window, as Windows reports it, and nothing else.
 *
 * This is the half of the foreground-browser join that ContextBridge refuses to
 * know. It is read here, OUTSIDE ContextBridge, by a consumer that correlates
 * it with a snapshot. It carries the window handle, the owning process id and
 * that process's image name — never the window title, which is page content by
 * another name and must not leak into evidence or logs.
 */
export interface ForegroundWindowV1 {
  /** The HWND as a number. Never 0: an empty foreground is `null`, not a window. */
  hwnd: number;
  pid: number;
  /** Process image name without `.exe`, lowercased, e.g. `chrome`, `brave`, `msedge`. */
  processName: string;
  /** When this process read it, on the same clock as a snapshot's `readAt`. */
  sampledAt: number;
}

export type ForegroundWindowExecutor = (executable: string, args: string[]) => string;

const WIRE_KIND = 'SDB_FOREGROUND_WINDOW';

/**
 * Win32 via PowerShell, read-only: GetForegroundWindow, GetWindowThreadProcessId,
 * then the process image name. No window-title read, no window enumeration, no
 * activation — reading which window is in front must never change it.
 *
 * Run from a session without a desktop (a service, an SSH shell) this reports
 * hwnd 0, which `parseForegroundWindow` turns into `null`: no foreground is an
 * answer, not a guess.
 */
export const FOREGROUND_WINDOW_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -Namespace SdbForeground -Name Win32 -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint processId);'",
  '$hwnd = [SdbForeground.Win32]::GetForegroundWindow()',
  '[uint32]$fgPid = 0',
  '[void][SdbForeground.Win32]::GetWindowThreadProcessId($hwnd, [ref]$fgPid)',
  "$name = ''",
  'if ($fgPid -ne 0) { $p = Get-Process -Id $fgPid -ErrorAction SilentlyContinue; if ($p) { $name = $p.ProcessName } }',
  `[pscustomobject]@{ kind = '${WIRE_KIND}'; hwnd = $hwnd.ToInt64(); pid = [int64]$fgPid; processName = $name } | ConvertTo-Json -Compress`,
].join('; ');

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function parseForegroundWindow(raw: string, sampledAt: number): ForegroundWindowV1 | null {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (_error) {
    return null;
  }
  if (!parsed || parsed.kind !== WIRE_KIND) return null;

  const hwnd = positiveInteger(parsed.hwnd);
  const pid = positiveInteger(parsed.pid);
  const processName =
    typeof parsed.processName === 'string' ? parsed.processName.trim().toLowerCase() : '';
  if (hwnd === null || pid === null || !processName) return null;

  return { hwnd, pid, processName: processName.replace(/\.exe$/, ''), sampledAt };
}

function defaultExecutor(executable: string, args: string[]): string {
  return execFileSync(executable, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * Read the current foreground window, or null when there is none to read.
 *
 * Never throws. On a non-Windows host, or if the read fails in any way, the
 * answer is null — which every consumer must already treat as "unavailable".
 */
export function readForegroundWindow(
  executor: ForegroundWindowExecutor = defaultExecutor,
  now: () => number = Date.now,
  platform: NodeJS.Platform = process.platform
): ForegroundWindowV1 | null {
  if (platform !== 'win32') return null;
  try {
    const raw = executor('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      FOREGROUND_WINDOW_SCRIPT,
    ]);
    return parseForegroundWindow(raw, now());
  } catch (_error) {
    return null;
  }
}
