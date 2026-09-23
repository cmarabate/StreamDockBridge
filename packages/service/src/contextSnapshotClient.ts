import * as http from 'http';
import { CONTEXT_SNAPSHOT_SCHEMA_VERSION, ContextSnapshotV1 } from './contextBridge';

export const CONTEXT_SNAPSHOT_ROUTE = '/contextbridge/v1/snapshot';

export interface ContextSnapshotClientOptions {
  /** The existing bridge secret. Sent as `X-Bridge-Secret`; never logged or returned. */
  secret: string;
  host?: string;
  port?: number;
  timeoutMs?: number;
}

/**
 * One read of the ContextBridge snapshot through its existing authenticated
 * route, as a consumer outside the service sees it.
 *
 * Loopback only, the existing port, the existing secret. Resolves null on any
 * failure — refused connection, 401/403, timeout, malformed body, a schema it
 * does not understand — because a consumer that cannot read the snapshot must
 * treat that exactly like a snapshot that says nothing.
 */
export function fetchContextSnapshotV1(
  options: ContextSnapshotClientOptions
): Promise<ContextSnapshotV1 | null> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 17337;
  const timeoutMs = options.timeoutMs ?? 2_000;

  return new Promise((resolve) => {
    const req = http.request(
      {
        host,
        port,
        path: CONTEXT_SNAPSHOT_ROUTE,
        method: 'GET',
        headers: { 'X-Bridge-Secret': options.secret },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            const body = JSON.parse(raw);
            const snapshot = body && body.success === true ? body.snapshot : null;
            resolve(
              snapshot && snapshot.schemaVersion === CONTEXT_SNAPSHOT_SCHEMA_VERSION
                ? (snapshot as ContextSnapshotV1)
                : null
            );
          } catch (_error) {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}
