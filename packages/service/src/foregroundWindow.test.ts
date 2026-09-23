import {
  FOREGROUND_WINDOW_SCRIPT,
  parseForegroundWindow,
  readForegroundWindow,
} from './foregroundWindow';

const wire = (fields: Record<string, unknown>) =>
  JSON.stringify({ kind: 'SDB_FOREGROUND_WINDOW', ...fields });

describe('parseForegroundWindow', () => {
  it('reads hwnd, pid and a normalised process name', () => {
    expect(parseForegroundWindow(wire({ hwnd: 131844, pid: 9120, processName: 'Chrome' }), 5)).toEqual({
      hwnd: 131844,
      pid: 9120,
      processName: 'chrome',
      sampledAt: 5,
    });
    expect(parseForegroundWindow(wire({ hwnd: 1, pid: 2, processName: 'brave.exe' }), 5)?.processName).toBe('brave');
  });

  it('treats an empty foreground (hwnd 0, as seen from a session without a desktop) as none', () => {
    expect(parseForegroundWindow(wire({ hwnd: 0, pid: 0, processName: '' }), 5)).toBeNull();
    expect(parseForegroundWindow(wire({ hwnd: 7, pid: 0, processName: 'chrome' }), 5)).toBeNull();
    expect(parseForegroundWindow(wire({ hwnd: 7, pid: 8, processName: '' }), 5)).toBeNull();
  });

  it('rejects anything that is not its own wire shape', () => {
    expect(parseForegroundWindow('not json', 5)).toBeNull();
    expect(parseForegroundWindow(JSON.stringify({ hwnd: 7, pid: 8, processName: 'chrome' }), 5)).toBeNull();
    expect(parseForegroundWindow(wire({ hwnd: '7', pid: 8, processName: 'chrome' }), 5)).toBeNull();
    expect(parseForegroundWindow(wire({ hwnd: -7, pid: 8, processName: 'chrome' }), 5)).toBeNull();
  });
});

describe('readForegroundWindow', () => {
  it('runs one read-only PowerShell query and stamps the sample', () => {
    const executor = jest.fn(() => wire({ hwnd: 42, pid: 43, processName: 'msedge' }));
    const result = readForegroundWindow(executor, () => 777, 'win32');
    expect(result).toEqual({ hwnd: 42, pid: 43, processName: 'msedge', sampledAt: 777 });
    expect(executor).toHaveBeenCalledTimes(1);
    const [exe, args] = executor.mock.calls[0] as unknown as [string, string[]];
    expect(exe).toBe('powershell.exe');
    expect(args[args.length - 1]).toBe(FOREGROUND_WINDOW_SCRIPT);
  });

  it('never reads a window title and never changes focus', () => {
    expect(FOREGROUND_WINDOW_SCRIPT).toContain('GetForegroundWindow');
    expect(FOREGROUND_WINDOW_SCRIPT).toContain('GetWindowThreadProcessId');
    expect(FOREGROUND_WINDOW_SCRIPT).not.toMatch(/GetWindowText|MainWindowTitle|SetForegroundWindow|EnumWindows|ShowWindow/);
  });

  it('is null off Windows and on any executor failure, without throwing', () => {
    const executor = jest.fn(() => wire({ hwnd: 42, pid: 43, processName: 'chrome' }));
    expect(readForegroundWindow(executor, () => 1, 'linux')).toBeNull();
    expect(executor).not.toHaveBeenCalled();
    expect(
      readForegroundWindow(() => {
        throw new Error('timeout');
      }, () => 1, 'win32')
    ).toBeNull();
  });
});
