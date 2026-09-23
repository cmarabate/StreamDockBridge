import * as fs from 'fs';
import * as path from 'path';
import { BrowserMode, ContextChannelStore, SourceIdentity, SOURCE_TTL_MS } from './contextChannels';
import { ContextRecord } from './contextStore';
import { ContextSnapshotV1, buildContextSnapshotV1 } from './contextBridge';
import { ForegroundWindowV1 } from './foregroundWindow';
import {
  FOREGROUND_SNAPSHOT_MAX_SKEW_MS,
  browserFamilyForProcess,
  joinForegroundBrowser,
  resolveForegroundBrowser,
} from './foregroundBrowserJoin';

/**
 * E3: foreground HWND ↔ ContextBridge source correlation.
 *
 * Every snapshot here is built by the real ContextBridge projection over a real
 * ContextChannelStore, so fencing, TTL and ownership are the store's, not the
 * test's. Only the foreground is synthetic.
 */

const T = 1_000_000;

function identity(
  id: string,
  family: string,
  mode: BrowserMode = 'WORK_BROWSER',
  connectionGeneration = 1
): SourceIdentity {
  return { browserInstanceId: id, browserFamily: family, displayName: id, mode, connectionGeneration };
}

function page(url: string, title: string, windowId = 2, tabId = 1): ContextRecord {
  return {
    url,
    hostname: new URL(url).hostname,
    rawTitle: title,
    documentTitle: title,
    ogTitle: '',
    twitterTitle: '',
    jsonLdTitle: '',
    jsonLdSeriesTitle: '',
    canonicalTitle: title,
    tabId,
    windowId,
    timestamp: T,
  };
}

function publishPage(
  store: ContextChannelStore,
  source: SourceIdentity,
  record: ContextRecord,
  sequence: number,
  observedAt = T
) {
  return store.observe(
    {
      source,
      channel: 'page',
      payload: record,
      tabId: record.tabId,
      windowId: record.windowId,
      observationSequence: sequence,
      observedAt,
    },
    observedAt
  );
}

function fg(processName: string, sampledAt = T, hwnd = 0x1a2b, pid = 4242): ForegroundWindowV1 {
  return { hwnd, pid, processName, sampledAt };
}

const CHROME_WORK = identity('chrome-work', 'chrome');

describe('browserFamilyForProcess', () => {
  it('maps exact browser image names to the families the extension reports', () => {
    expect(browserFamilyForProcess('chrome')).toBe('chrome');
    expect(browserFamilyForProcess('chrome.exe')).toBe('chrome');
    expect(browserFamilyForProcess('Brave')).toBe('brave');
    expect(browserFamilyForProcess('msedge')).toBe('edge');
    expect(browserFamilyForProcess('opera')).toBe('opera');
  });

  it('recognises nothing else, including near-misses and prototype keys', () => {
    for (const name of ['code', 'explorer', 'windowsterminal', 'chromedriver', 'chrome_proxy', 'msedgewebview2', 'firefox', 'constructor', '__proto__', '']) {
      expect(browserFamilyForProcess(name)).toBeNull();
    }
  });
});

describe('joinForegroundBrowser', () => {
  it('joins deterministically when the foreground family has exactly one source and it owns PAGE', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const snapshot = buildContextSnapshotV1(store, T + 50);

    const first = joinForegroundBrowser({ foreground: fg('chrome'), snapshot });
    const second = joinForegroundBrowser({ foreground: fg('chrome'), snapshot });

    expect(first).toEqual(second);
    expect(first.status).toBe('joined');
    if (first.status !== 'joined') return;
    expect(first.source.sourceInstanceId).toBe('chrome-work');
    expect(first.page).toBe(snapshot.channels.page);
    expect(first.foreground).toEqual({ hwnd: 0x1a2b, pid: 4242, processName: 'chrome', browserFamily: 'chrome' });
  });

  it('does not treat several windows of one source/profile as ambiguity', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/w1', 'Window one', 11, 101), 1, T);
    publishPage(store, CHROME_WORK, page('https://example.test/w2', 'Window two', 12, 202), 2, T + 10);
    const snapshot = buildContextSnapshotV1(store, T + 20);

    expect(snapshot.sources).toHaveLength(1);
    const joined = joinForegroundBrowser({ foreground: fg('chrome', T + 20), snapshot });
    expect(joined.status).toBe('joined');
    if (joined.status !== 'joined') return;
    // PAGE is the last-focused window's active tab; the join passes it through untouched.
    expect(joined.page.page.windowId).toBe(12);
  });

  it('fails closed as ambiguous with two same-family sources, even though one owns PAGE', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    store.registerSource(identity('chrome-personal', 'chrome', 'HYBRID'), T);
    const snapshot = buildContextSnapshotV1(store, T + 10);

    const result = joinForegroundBrowser({ foreground: fg('chrome', T + 10), snapshot });
    expect(result.status).toBe('ambiguous');
    if (result.status !== 'ambiguous') return;
    expect(result.reason).toBe('multiple_sources_for_family');
    expect(result.candidates.map((c) => c.sourceInstanceId)).toEqual(['chrome-personal', 'chrome-work']);
    expect(result).not.toHaveProperty('page');
    expect(result).not.toHaveProperty('source');
  });

  it('counts a DISABLED or MEDIA_BROWSER same-family source toward ambiguity', () => {
    for (const mode of ['DISABLED', 'MEDIA_BROWSER'] as BrowserMode[]) {
      const store = new ContextChannelStore();
      publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
      store.registerSource(identity('chrome-other', 'chrome', mode), T);
      const result = joinForegroundBrowser({
        foreground: fg('chrome', T),
        snapshot: buildContextSnapshotV1(store, T),
      });
      expect(result.status).toBe('ambiguous');
    }
  });

  it('is not made ambiguous by a source of a different family', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    store.registerSource(identity('brave-media', 'brave', 'MEDIA_BROWSER'), T);
    const result = joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: buildContextSnapshotV1(store, T) });
    expect(result.status).toBe('joined');
  });

  it('is unavailable for a non-browser foreground and never reuses the fresh PAGE', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const snapshot = buildContextSnapshotV1(store, T);
    expect(snapshot.channels.page).not.toBeNull();

    for (const name of ['code', 'windowsterminal', 'explorer']) {
      const result = joinForegroundBrowser({ foreground: fg(name, T), snapshot });
      expect(result).toEqual({
        status: 'unavailable',
        reason: 'foreground_not_browser',
        foreground: { hwnd: 0x1a2b, pid: 4242, processName: name, browserFamily: null },
      });
    }
  });

  it('is unavailable when the foreground browser family has no connected source', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const result = joinForegroundBrowser({ foreground: fg('brave', T), snapshot: buildContextSnapshotV1(store, T) });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'no_connected_source_for_family' });
  });

  it('is unavailable when the only same-family source may not publish PAGE', () => {
    const store = new ContextChannelStore();
    store.registerSource(identity('chrome-media', 'chrome', 'MEDIA_BROWSER'), T);
    const result = joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: buildContextSnapshotV1(store, T) });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'source_not_page_publisher' });
  });

  it('is unavailable when the one source has no PAGE', () => {
    const store = new ContextChannelStore();
    store.registerSource(CHROME_WORK, T);
    const result = joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: buildContextSnapshotV1(store, T) });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'page_unavailable' });
  });

  it('is unavailable when PAGE belongs to a source of another family', () => {
    const store = new ContextChannelStore();
    publishPage(store, identity('brave-work', 'brave'), page('https://example.test/b', 'B'), 1);
    store.registerSource(CHROME_WORK, T);
    const result = joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: buildContextSnapshotV1(store, T) });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'page_owner_mismatch' });
  });

  it('is unavailable when PAGE is attributed to an older connection generation of the source', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const snapshot = buildContextSnapshotV1(store, T);
    const tampered: ContextSnapshotV1 = {
      ...snapshot,
      sources: [{ ...snapshot.sources[0], connectionGeneration: 2 }],
    };
    const result = joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: tampered });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'page_owner_mismatch' });
  });

  it('never uses a PAGE that has aged out, and rejects a snapshot claiming a stale PAGE is fresh', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const late = T + SOURCE_TTL_MS + 1;
    const expired = buildContextSnapshotV1(store, late);
    expect(expired.channels.page).toBeNull();
    expect(joinForegroundBrowser({ foreground: fg('chrome', late), snapshot: expired }).status).toBe('unavailable');

    const fresh = buildContextSnapshotV1(new ContextChannelStore(), T);
    const store2 = new ContextChannelStore();
    publishPage(store2, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const good = buildContextSnapshotV1(store2, T);
    const lying: ContextSnapshotV1 = {
      ...good,
      channels: {
        ...good.channels,
        page: { ...good.channels.page!, observation: { ...good.channels.page!.observation, ageMs: SOURCE_TTL_MS + 1 } },
      },
    };
    expect(fresh.channels.page).toBeNull();
    expect(joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: lying })).toMatchObject({
      status: 'unavailable',
      reason: 'page_not_fresh',
    });
  });

  it('refuses to pair a foreground sample with a snapshot from a different moment', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const snapshot = buildContextSnapshotV1(store, T);

    const tooOld = joinForegroundBrowser({ foreground: fg('chrome', T + FOREGROUND_SNAPSHOT_MAX_SKEW_MS + 1), snapshot });
    const tooNew = joinForegroundBrowser({ foreground: fg('chrome', T - FOREGROUND_SNAPSHOT_MAX_SKEW_MS - 1), snapshot });
    expect(tooOld).toMatchObject({ status: 'unavailable', reason: 'samples_not_concurrent' });
    expect(tooNew).toMatchObject({ status: 'unavailable', reason: 'samples_not_concurrent' });
  });

  it('is unavailable when the foreground changed while the snapshot was read', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const snapshot = buildContextSnapshotV1(store, T);

    expect(
      joinForegroundBrowser({ foreground: fg('chrome', T), foregroundAfter: fg('chrome', T, 0x9999), snapshot })
    ).toMatchObject({ status: 'unavailable', reason: 'foreground_changed_during_read' });
    expect(
      joinForegroundBrowser({ foreground: fg('chrome', T), foregroundAfter: null, snapshot })
    ).toMatchObject({ status: 'unavailable', reason: 'foreground_changed_during_read' });
    expect(
      joinForegroundBrowser({ foreground: fg('chrome', T), foregroundAfter: fg('chrome', T + 5), snapshot }).status
    ).toBe('joined');
  });

  it('is unavailable with no foreground, no snapshot, or a snapshot of another schema', () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const snapshot = buildContextSnapshotV1(store, T);

    expect(joinForegroundBrowser({ foreground: null, snapshot })).toEqual({
      status: 'unavailable',
      reason: 'no_foreground_window',
      foreground: null,
    });
    expect(joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: null })).toMatchObject({
      reason: 'snapshot_unavailable',
    });
    expect(
      joinForegroundBrowser({
        foreground: fg('chrome', T),
        snapshot: { ...snapshot, schemaVersion: 'contextbridge.snapshot.v2' } as unknown as ContextSnapshotV1,
      })
    ).toMatchObject({ reason: 'snapshot_schema_unsupported' });
  });

  it('decides nothing from titles, URLs or provider ids, and emits no identity', () => {
    const store = new ContextChannelStore();
    publishPage(
      store,
      CHROME_WORK,
      page('https://chatgpt.com/g/g-p-0123abcd-streamdockbridge/c/0f0e0d0c-0b0a-4908-8706-050403020100', 'StreamDockBridge — github.com/cmarabate/StreamDockBridge'),
      1
    );
    // A second Chrome profile whose page "looks like" the same project must still be ambiguity, not a match.
    publishPage(store, identity('chrome-personal', 'chrome', 'HYBRID'), page('https://github.com/cmarabate/StreamDockBridge', 'StreamDockBridge'), 1);
    const ambiguous = joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: buildContextSnapshotV1(store, T) });
    expect(ambiguous.status).toBe('ambiguous');

    const single = new ContextChannelStore();
    publishPage(single, CHROME_WORK, page('https://chatgpt.com/g/g-p-0123abcd-streamdockbridge', 'StreamDockBridge'), 1);
    const joined = joinForegroundBrowser({ foreground: fg('chrome', T), snapshot: buildContextSnapshotV1(single, T) });
    expect(joined.status).toBe('joined');
    const { page: evidence, ...rest } = joined as any;
    const outsideEvidence = JSON.stringify(rest).toLowerCase();
    for (const forbidden of ['registrykey', 'projectkey', 'projectname', 'localrepopath', 'streamdockbridge', 'g-p-', 'title', 'url']) {
      expect(outsideEvidence).not.toContain(forbidden);
    }
    // The provider evidence is ContextBridge's, passed through, and still only provider evidence.
    expect(evidence.providerContext).toMatchObject({ provider: 'chatgpt', scope: 'project' });
    expect(JSON.stringify(joined).toLowerCase()).not.toContain('registrykey');
  });
});

describe('resolveForegroundBrowser', () => {
  it('brackets one snapshot read between two foreground samples', async () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const calls: string[] = [];
    const result = await resolveForegroundBrowser({
      readForeground: () => {
        calls.push('fg');
        return fg('chrome', T);
      },
      readSnapshot: async () => {
        calls.push('snapshot');
        return buildContextSnapshotV1(store, T + 1);
      },
    });
    expect(calls).toEqual(['fg', 'snapshot', 'fg']);
    expect(result.status).toBe('joined');
  });

  it('does not read the snapshot at all when the foreground is not a browser', async () => {
    const readSnapshot = jest.fn(async () => null);
    const result = await resolveForegroundBrowser({ readForeground: () => fg('code', T), readSnapshot });
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'unavailable', reason: 'foreground_not_browser' });
  });

  it('treats a snapshot reader failure as unavailable', async () => {
    const result = await resolveForegroundBrowser({
      readForeground: () => fg('chrome', T),
      readSnapshot: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'snapshot_unavailable' });
  });

  it('fails closed when the foreground moves to another window during the read', async () => {
    const store = new ContextChannelStore();
    publishPage(store, CHROME_WORK, page('https://example.test/a', 'A'), 1);
    const samples = [fg('chrome', T), fg('code', T + 5, 0x7777, 99)];
    const result = await resolveForegroundBrowser({
      readForeground: () => samples.shift() ?? null,
      readSnapshot: async () => buildContextSnapshotV1(store, T + 2),
    });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'foreground_changed_during_read' });
  });
});

describe('boundary', () => {
  const src = (name: string) => fs.readFileSync(path.join(__dirname, name), 'utf8');

  it('keeps the join outside ContextBridge: ContextBridge never imports it or the foreground reader', () => {
    for (const file of ['contextBridge.ts', 'contextBridgeProviders.ts', 'contextChannels.ts']) {
      expect(src(file)).not.toMatch(/foregroundBrowserJoin|foregroundWindow|contextSnapshotClient/);
    }
  });

  it('keeps AgentOS, the project registry and the service internals out of the join', () => {
    for (const file of ['foregroundBrowserJoin.ts', 'foregroundWindow.ts', 'contextSnapshotClient.ts']) {
      const text = src(file);
      expect(text).not.toMatch(/from '\.\/(projectRegistry|server|contextChannels|contextStore|secretStore)'/);
      expect(text).not.toMatch(/agent-?os[\\/]|project-registry\.json/i);
      expect(text).not.toMatch(/GetWindowText|EnumWindows|SetForegroundWindow/);
    }
  });
});
