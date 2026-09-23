import {
  CONTEXT_SNAPSHOT_SCHEMA_VERSION,
  ContextEvidenceV1,
  ContextSnapshotV1,
  ContextSourceV1,
} from './contextBridge';
import { ForegroundWindowV1 } from './foregroundWindow';

/**
 * Foreground browser join (E3): which connected ContextBridge source, if any,
 * owns the window the OS says is in front — and is its PAGE the one to use?
 *
 * This is CONSUMER logic and lives outside ContextBridge on purpose.
 * ContextBridge publishes evidence and explicitly does not know OS foreground;
 * this module brings the foreground in, correlates the two, and fails closed
 * whenever the correlation is not exact. ContextBridge never imports it.
 *
 * The only correlation key is the browser FAMILY: the foreground process's
 * image name on one side, a source's self-reported `browserFamily` on the
 * other. Nothing else can tie a HWND to an extension instance — every window
 * of one profile, and every profile sharing a user-data directory, lives in
 * the same browser process, so neither the HWND nor the PID names a source.
 * That is why the rule is "exactly one connected source of that family": with
 * one, the family names it; with two, it names neither, and this refuses to
 * pick.
 *
 * It never infers project identity. It reads no title, URL, hostname, repo
 * name or provider id to decide anything; the PAGE evidence is passed through
 * untouched for a downstream authority. No AgentOS, no `registryKey`.
 */

/**
 * Process image name → the family the extension reports for that browser.
 *
 * Exact names only; anything unlisted is not a browser as far as this join is
 * concerned. The right-hand side must match `detectBrowserFamily` in the
 * extension: Brave says `brave`, Edge `edge`, Opera `opera`, everything else
 * Chromium `chrome`.
 */
export const BROWSER_PROCESS_FAMILIES: Readonly<Record<string, string>> = Object.freeze({
  chrome: 'chrome',
  brave: 'brave',
  msedge: 'edge',
  opera: 'opera',
});

/** Roles that may own PAGE. A MEDIA_BROWSER or DISABLED source never does. */
const PAGE_PUBLISHING_ROLES: ReadonlySet<string> = new Set(['WORK_BROWSER', 'HYBRID']);

/**
 * How far apart the foreground sample and the snapshot's `readAt` may be.
 *
 * Both are read by the same consumer moments apart; a larger gap means one of
 * them describes a different moment, and pairing them would reuse a PAGE the
 * foreground no longer vouches for.
 */
export const FOREGROUND_SNAPSHOT_MAX_SKEW_MS = 2_000;

export type ForegroundJoinUnavailableReason =
  | 'no_foreground_window'
  | 'foreground_changed_during_read'
  | 'foreground_not_browser'
  | 'snapshot_unavailable'
  | 'snapshot_schema_unsupported'
  | 'samples_not_concurrent'
  | 'no_connected_source_for_family'
  | 'source_not_page_publisher'
  | 'page_unavailable'
  | 'page_owner_mismatch'
  | 'page_not_fresh';

export interface ForegroundBrowserV1 {
  hwnd: number;
  pid: number;
  processName: string;
  /** Null when the process is not a browser this join recognises. */
  browserFamily: string | null;
}

export interface ForegroundJoinedV1 {
  status: 'joined';
  foreground: ForegroundBrowserV1 & { browserFamily: string };
  source: ContextSourceV1;
  /** ContextBridge's PAGE evidence, unchanged. Its identity questions stay open. */
  page: ContextEvidenceV1;
}

export interface ForegroundUnavailableV1 {
  status: 'unavailable';
  reason: ForegroundJoinUnavailableReason;
  foreground: ForegroundBrowserV1 | null;
}

export interface ForegroundAmbiguousV1 {
  status: 'ambiguous';
  reason: 'multiple_sources_for_family';
  foreground: ForegroundBrowserV1 & { browserFamily: string };
  /** The same-family sources, any of which could own the foreground window. */
  candidates: ContextSourceV1[];
}

export type ForegroundBrowserJoinV1 =
  | ForegroundJoinedV1
  | ForegroundUnavailableV1
  | ForegroundAmbiguousV1;

export interface ForegroundJoinInput {
  /** The foreground sampled BEFORE the snapshot was read. */
  foreground: ForegroundWindowV1 | null;
  /**
   * The foreground sampled again AFTER the snapshot was read. When given, the
   * two must name the same window, so the snapshot is bracketed by one
   * unchanged foreground rather than straddling a focus change.
   */
  foregroundAfter?: ForegroundWindowV1 | null;
  snapshot: ContextSnapshotV1 | null;
  maxSkewMs?: number;
}

export function browserFamilyForProcess(processName: string): string | null {
  const key = processName.trim().toLowerCase().replace(/\.exe$/, '');
  return Object.prototype.hasOwnProperty.call(BROWSER_PROCESS_FAMILIES, key)
    ? BROWSER_PROCESS_FAMILIES[key]
    : null;
}

function describe(foreground: ForegroundWindowV1): ForegroundBrowserV1 {
  return {
    hwnd: foreground.hwnd,
    pid: foreground.pid,
    processName: foreground.processName,
    browserFamily: browserFamilyForProcess(foreground.processName),
  };
}

function sameWindow(a: ForegroundWindowV1, b: ForegroundWindowV1): boolean {
  return a.hwnd === b.hwnd && a.pid === b.pid && a.processName === b.processName;
}

export function joinForegroundBrowser(input: ForegroundJoinInput): ForegroundBrowserJoinV1 {
  const { foreground, snapshot } = input;
  const maxSkewMs = input.maxSkewMs ?? FOREGROUND_SNAPSHOT_MAX_SKEW_MS;

  if (!foreground) {
    return { status: 'unavailable', reason: 'no_foreground_window', foreground: null };
  }
  const described = describe(foreground);
  const unavailable = (reason: ForegroundJoinUnavailableReason): ForegroundUnavailableV1 => ({
    status: 'unavailable',
    reason,
    foreground: described,
  });

  if (input.foregroundAfter !== undefined) {
    if (!input.foregroundAfter || !sameWindow(foreground, input.foregroundAfter)) {
      return unavailable('foreground_changed_during_read');
    }
  }

  const family = described.browserFamily;
  if (family === null) return unavailable('foreground_not_browser');

  if (!snapshot || typeof snapshot !== 'object') return unavailable('snapshot_unavailable');
  if (
    snapshot.schemaVersion !== CONTEXT_SNAPSHOT_SCHEMA_VERSION ||
    !Array.isArray(snapshot.sources) ||
    !snapshot.channels ||
    typeof snapshot.readAt !== 'number'
  ) {
    return unavailable('snapshot_schema_unsupported');
  }

  const latestSample = input.foregroundAfter ? input.foregroundAfter.sampledAt : foreground.sampledAt;
  if (
    snapshot.readAt < foreground.sampledAt - maxSkewMs ||
    snapshot.readAt > latestSample + maxSkewMs
  ) {
    return unavailable('samples_not_concurrent');
  }

  /**
   * Every connected source of the family counts, whatever its role. A
   * DISABLED or MEDIA_BROWSER profile of the same browser can own the window
   * in front just as well as the WORK one; if it does, the WORK profile's PAGE
   * is not what the person is looking at. Role decides eligibility only after
   * the family has named exactly one source.
   */
  const sameFamily = snapshot.sources.filter((source) => source.browserFamily === family);
  const foregroundBrowser = { ...described, browserFamily: family };

  if (sameFamily.length === 0) return unavailable('no_connected_source_for_family');
  if (sameFamily.length > 1) {
    return {
      status: 'ambiguous',
      reason: 'multiple_sources_for_family',
      foreground: foregroundBrowser,
      candidates: sameFamily,
    };
  }

  const [source] = sameFamily;
  if (!PAGE_PUBLISHING_ROLES.has(source.role)) return unavailable('source_not_page_publisher');

  const page = snapshot.channels.page;
  if (!page) return unavailable('page_unavailable');
  if (
    page.source.sourceInstanceId !== source.sourceInstanceId ||
    page.source.connectionGeneration !== source.connectionGeneration
  ) {
    return unavailable('page_owner_mismatch');
  }
  if (page.observation.fresh !== true || page.observation.ageMs > page.observation.ttlMs) {
    return unavailable('page_not_fresh');
  }

  return { status: 'joined', foreground: foregroundBrowser, source, page };
}

export interface ForegroundJoinReaders {
  readForeground: () => ForegroundWindowV1 | null;
  /** Reads one snapshot through the existing authenticated route; null on any failure. */
  readSnapshot: () => Promise<ContextSnapshotV1 | null>;
}

/**
 * Sample foreground, read one snapshot, sample foreground again, join.
 *
 * The second sample is what makes a PAGE safe to use: the snapshot was read
 * while one unchanged window was in front, and that window's family named
 * exactly one source, which owns PAGE.
 */
export async function resolveForegroundBrowser(
  readers: ForegroundJoinReaders,
  maxSkewMs = FOREGROUND_SNAPSHOT_MAX_SKEW_MS
): Promise<ForegroundBrowserJoinV1> {
  const foreground = readers.readForeground();
  if (!foreground) return joinForegroundBrowser({ foreground: null, snapshot: null });
  if (browserFamilyForProcess(foreground.processName) === null) {
    return joinForegroundBrowser({ foreground, snapshot: null, maxSkewMs });
  }
  let snapshot: ContextSnapshotV1 | null;
  try {
    snapshot = await readers.readSnapshot();
  } catch (_error) {
    snapshot = null;
  }
  const foregroundAfter = readers.readForeground();
  return joinForegroundBrowser({ foreground, foregroundAfter, snapshot, maxSkewMs });
}
