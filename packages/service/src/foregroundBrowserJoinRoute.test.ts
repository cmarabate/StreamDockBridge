import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { createBridgeServer } from './server';
import { SecretStore } from './secretStore';
import { SourceIdentity, contextChannels } from './contextChannels';
import { fetchContextSnapshotV1 } from './contextSnapshotClient';
import { resolveForegroundBrowser } from './foregroundBrowserJoin';
import { ForegroundWindowV1 } from './foregroundWindow';

/**
 * The E3 join as a consumer runs it: one snapshot read through the real
 * authenticated loopback route, correlated with a foreground sample.
 *
 * The store is seeded directly rather than through POST /context so this test
 * exercises only the read side a consumer touches.
 */

const PORT = 17453;

let server: ReturnType<typeof createBridgeServer>;
let secret: string;
let tempDir: string;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdb-e3-'));
  const secretStore = new SecretStore(path.join(tempDir, 'secret.key'));
  secret = secretStore.getSecret();
  server = createBridgeServer({
    port: PORT,
    host: '127.0.0.1',
    secretStore,
    launcher: () => undefined,
    iconService: { resolve: async () => ({ status: 'local_host' }) } as never,
  });
  await server.start();
});

afterAll(async () => {
  await server.stop();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  contextChannels.clear();
});

function source(id: string, family: string, mode: SourceIdentity['mode'] = 'WORK_BROWSER'): SourceIdentity {
  return { browserInstanceId: id, browserFamily: family, displayName: id, mode, connectionGeneration: 1 };
}

function seedPage(owner: SourceIdentity, now: number) {
  contextChannels.observe(
    {
      source: owner,
      channel: 'page',
      payload: {
        url: 'https://example.test/page',
        hostname: 'example.test',
        rawTitle: 'Example',
        documentTitle: 'Example',
        ogTitle: '',
        twitterTitle: '',
        jsonLdTitle: '',
        jsonLdSeriesTitle: '',
        canonicalTitle: 'Example',
        tabId: 7,
        windowId: 8,
        timestamp: now,
      },
      tabId: 7,
      windowId: 8,
      observationSequence: 1,
      observedAt: now,
    },
    now
  );
}

const foreground = (processName: string): ForegroundWindowV1 => ({
  hwnd: 0x5150,
  pid: 5151,
  processName,
  sampledAt: Date.now(),
});

describe('fetchContextSnapshotV1', () => {
  it('reads the snapshot with the bridge secret and returns null without it', async () => {
    seedPage(source('chrome-work', 'chrome'), Date.now());

    const authed = await fetchContextSnapshotV1({ secret, port: PORT });
    expect(authed?.schemaVersion).toBe('contextbridge.snapshot.v1');
    expect(authed?.sources.map((s) => s.sourceInstanceId)).toEqual(['chrome-work']);

    expect(await fetchContextSnapshotV1({ secret: 'wrong', port: PORT })).toBeNull();
    expect(await fetchContextSnapshotV1({ secret: '', port: PORT })).toBeNull();
  });

  it('is null when nothing is listening', async () => {
    expect(await fetchContextSnapshotV1({ secret, port: 1, timeoutMs: 500 })).toBeNull();
  });
});

describe('resolveForegroundBrowser over the real route', () => {
  const readers = (processName: string, key = secret) => ({
    readForeground: () => foreground(processName),
    readSnapshot: () => fetchContextSnapshotV1({ secret: key, port: PORT }),
  });

  it('joins the single same-family source that owns PAGE', async () => {
    seedPage(source('chrome-work', 'chrome'), Date.now());
    const result = await resolveForegroundBrowser(readers('chrome'));
    expect(result.status).toBe('joined');
    if (result.status !== 'joined') return;
    expect(result.source.sourceInstanceId).toBe('chrome-work');
    expect(result.page.source.sourceInstanceId).toBe('chrome-work');
  });

  it('fails closed as ambiguous with a second same-family profile connected', async () => {
    const now = Date.now();
    seedPage(source('chrome-work', 'chrome'), now);
    contextChannels.registerSource(source('chrome-personal', 'chrome', 'HYBRID'), now);
    const result = await resolveForegroundBrowser(readers('chrome'));
    expect(result).toMatchObject({ status: 'ambiguous', reason: 'multiple_sources_for_family' });
  });

  it('is unavailable for a mismatched or non-browser foreground', async () => {
    seedPage(source('chrome-work', 'chrome'), Date.now());
    expect(await resolveForegroundBrowser(readers('brave'))).toMatchObject({
      status: 'unavailable',
      reason: 'no_connected_source_for_family',
    });
    expect(await resolveForegroundBrowser(readers('code'))).toMatchObject({
      status: 'unavailable',
      reason: 'foreground_not_browser',
    });
  });

  it('is unavailable when the snapshot cannot be read through auth', async () => {
    seedPage(source('chrome-work', 'chrome'), Date.now());
    expect(await resolveForegroundBrowser(readers('chrome', 'wrong-secret'))).toMatchObject({
      status: 'unavailable',
      reason: 'snapshot_unavailable',
    });
  });
});
