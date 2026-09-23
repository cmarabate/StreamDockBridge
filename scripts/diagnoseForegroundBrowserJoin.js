// ContextBridge E3 diagnostic: foreground Windows browser HWND <-> ContextBridge
// PAGE/source correlation, run the way a consumer runs it.
//
//   node scripts/diagnoseForegroundBrowserJoin.js            live: the running service
//   node scripts/diagnoseForegroundBrowserJoin.js --self-hosted
//        hosts this checkout's bridge server on a loopback test port with a
//        throwaway secret, so the real auth path and the real foreground can be
//        exercised on a machine where the service is not installed. It seeds
//        nothing: the inventory is whatever real browsers connect (usually none).
//
// It reads the foreground window (HWND, PID, process image only), reads ONE
// snapshot through GET /contextbridge/v1/snapshot with the existing bridge
// secret, reads the foreground again, and prints the join verdict.
//
// Output is redacted by construction: no URL, hostname, title, provider id,
// display name or secret is ever printed. It must be run in the interactive
// desktop session; from a service or SSH session Windows reports no foreground.
// It never writes the secret file, never touches AgentOS, and never changes focus.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const dist = path.resolve(__dirname, '../packages/service/dist');
const { readForegroundWindow } = require(path.join(dist, 'foregroundWindow.js'));
const { resolveForegroundBrowser } = require(path.join(dist, 'foregroundBrowserJoin.js'));
const { fetchContextSnapshotV1, CONTEXT_SNAPSHOT_ROUTE } = require(path.join(dist, 'contextSnapshotClient.js'));

const SERVICE_PORT = 17337;
const SELF_HOSTED_PORT = 17463;

/** The existing secret, read only. SecretStore would CREATE one if missing; this must not. */
function readExistingSecret() {
  const file = path.join(process.env.APPDATA || '', 'StreamDockBridge', 'secret.key');
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch (_e) {
    return null;
  }
}

function statusOf(port, headers) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: CONTEXT_SNAPSHOT_ROUTE, method: 'GET', headers, timeout: 2000 },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(0));
    req.end();
  });
}

function hex(n) {
  return '0x' + Number(n).toString(16);
}

function redactForeground(fg) {
  return fg ? { hwnd: hex(fg.hwnd), pid: fg.pid, processName: fg.processName, browserFamily: fg.browserFamily } : null;
}

function redactSource(s) {
  return { sourceInstanceId: s.sourceInstanceId, browserFamily: s.browserFamily, role: s.role, connectionGeneration: s.connectionGeneration };
}

function redactPage(p) {
  if (!p) return null;
  return {
    ownerSourceInstanceId: p.source.sourceInstanceId,
    ownerConnectionGeneration: p.source.connectionGeneration,
    windowId: p.page.windowId,
    tabId: p.page.tabId,
    ageMs: p.observation.ageMs,
    ttlMs: p.observation.ttlMs,
    fresh: p.observation.fresh,
  };
}

function redactVerdict(v) {
  const out = { status: v.status, reason: v.reason || null, foreground: redactForeground(v.foreground) };
  if (v.status === 'joined') {
    out.source = redactSource(v.source);
    out.page = redactPage(v.page);
  }
  if (v.status === 'ambiguous') out.candidates = v.candidates.map(redactSource);
  return out;
}

async function main() {
  const selfHosted = process.argv.includes('--self-hosted');
  const evidence = {
    kind: 'contextbridge.e3.foreground-join.diagnostic',
    mode: selfHosted ? 'self-hosted' : 'live',
    host: os.hostname(),
    at: new Date().toISOString(),
  };

  let port = SERVICE_PORT;
  let secret = null;
  let server = null;
  let tempDir = null;

  if (selfHosted) {
    const { createBridgeServer } = require(path.join(dist, 'server.js'));
    const { SecretStore } = require(path.join(dist, 'secretStore.js'));
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdb-e3-diag-'));
    const store = new SecretStore(path.join(tempDir, 'secret.key'));
    secret = store.getSecret();
    port = SELF_HOSTED_PORT;
    server = createBridgeServer({ port, host: '127.0.0.1', secretStore: store, launcher: () => undefined });
    await server.start();
  } else {
    secret = readExistingSecret();
  }
  evidence.secretAvailable = !!secret;

  try {
    evidence.auth = {
      unauthenticatedStatus: await statusOf(port, {}),
      authenticatedStatus: secret ? await statusOf(port, { 'X-Bridge-Secret': secret }) : null,
    };

    let snapshotSeen = null;
    const verdict = await resolveForegroundBrowser({
      readForeground: () => readForegroundWindow(),
      readSnapshot: async () => {
        if (!secret) return null;
        snapshotSeen = await fetchContextSnapshotV1({ secret, port });
        return snapshotSeen;
      },
    });

    const summarize = (s) =>
      s
        ? {
            schemaVersion: s.schemaVersion,
            sources: s.sources.map(redactSource),
            page: redactPage(s.channels.page),
            mediaPresent: !!s.channels.media,
          }
        : null;
    evidence.snapshot = summarize(snapshotSeen);
    evidence.verdict = redactVerdict(verdict);
    // When the join refused before reading (no foreground, not a browser), show
    // what the inventory held anyway. Diagnostic only: it played no part in the verdict.
    if (!snapshotSeen && secret) {
      evidence.inventoryProbeNotUsedForVerdict = summarize(await fetchContextSnapshotV1({ secret, port }));
    }
  } finally {
    if (server) await server.stop();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }

  process.stdout.write(JSON.stringify(evidence, null, 2) + '\n');
}

main().catch((e) => {
  process.stderr.write(`diagnostic failed: ${e && e.message ? e.message : e}\n`);
  process.exit(1);
});
