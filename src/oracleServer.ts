import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { PrivateKey, PublicKey } from 'o1js';
import {
  OracleService,
  type OpenBankingApiResponse,
} from './OracleService.js';

const HOST = process.env.ORACLE_HOST || '127.0.0.1';
const PORT = Number(process.env.ORACLE_PORT || '3001');
const MAX_REQUEST_BYTES = 4096;
const MAX_UPSTREAM_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 10_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 20;
const MIN_API_TOKEN_LEN = 32;

const rateBuckets = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;

  if (rateBuckets.size > 1000) {
    for (const [key, timestamps] of rateBuckets) {
      const kept = timestamps.filter((t) => t > cutoff);
      if (kept.length === 0) {
        rateBuckets.delete(key);
      } else {
        rateBuckets.set(key, kept);
      }
    }
  }

  const recent = (rateBuckets.get(ip) ?? []).filter((t) => t > cutoff);
  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateBuckets.set(ip, recent);
    return true;
  }
  recent.push(now);
  rateBuckets.set(ip, recent);
  return false;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: Record<string, unknown>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(payload);
}

function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (!expectedToken || expectedToken.length < MIN_API_TOKEN_LEN) {
    return false;
  }
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(
  req: http.IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_REQUEST_BYTES) {
      const err = new Error('Request body exceeds 4 KB limit');
      (err as Error & { statusCode?: number }).statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8');
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('Expected JSON object body');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }
  return parsed as Record<string, unknown>;
}

function postOpenBankingHttps(
  endpointUrl: string,
  consentToken: string,
  body: { accountId: string; tenantPublicKey: string }
): Promise<OpenBankingApiResponse> {
  const parsedUrl = new URL(endpointUrl);
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('OPEN_BANKING_API_URL must use https://');
  }

  const payload = JSON.stringify(body);

  return new Promise<OpenBankingApiResponse>((resolve, reject) => {
    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        timeout: UPSTREAM_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
          Authorization: `Bearer ${consentToken}`,
          Accept: 'application/json',
        },
      },
      (upstreamRes) => {
        const chunks: Buffer[] = [];
        let total = 0;

        upstreamRes.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_UPSTREAM_BYTES) {
            req.destroy(new Error('Upstream Open Banking response exceeded 1 MB'));
            return;
          }
          chunks.push(chunk);
        });

        upstreamRes.on('end', () => {
          const status = upstreamRes.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`Open Banking upstream returned HTTP ${status}`));
            return;
          }
          try {
            const data = JSON.parse(
              Buffer.concat(chunks).toString('utf8')
            ) as OpenBankingApiResponse;
            if (!data || !Array.isArray(data.transactions)) {
              reject(new Error('Invalid Open Banking response shape'));
              return;
            }
            resolve(data);
          } catch {
            reject(new Error('Failed to parse Open Banking JSON response'));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Open Banking request timed out'));
    });
    req.on('error', (err) => {
      reject(err);
    });

    req.write(payload);
    req.end();
  });
}

function main(): void {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error(`Invalid ORACLE_PORT: ${process.env.ORACLE_PORT}`);
  }

  const rawOracleKey = process.env.ORACLE_PRIVATE_KEY?.trim() ?? '';
  if (!rawOracleKey) {
    console.error('ORACLE_PRIVATE_KEY is required; refusing to start.');
    process.exit(1);
  }

  const oracleKey = PrivateKey.fromBase58(rawOracleKey);
  const oraclePublicKey = oracleKey.toPublicKey().toBase58();
  const apiToken = process.env.ORACLE_API_TOKEN?.trim() ?? '';
  const openBankingUrl = process.env.OPEN_BANKING_API_URL?.trim() ?? '';

  if (openBankingUrl) {
    const parsed = new URL(openBankingUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error('OPEN_BANKING_API_URL must use https://');
    }
  }

  const configured = Boolean(openBankingUrl && apiToken.length >= MIN_API_TOKEN_LEN);

  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url ?? '').split('?')[0];
    const ip =
      (req.headers['x-forwarded-for'] as string | undefined)
        ?.split(',')[0]
        ?.trim() ||
      req.socket.remoteAddress ||
      'unknown';

    if (reqPath === '/api/oracle/health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, {
        status: 'ok',
        configured,
        oraclePublicKey,
        minTlsVersion: 'TLSv1.2',
      });
      return;
    }

    if (reqPath === '/api/oracle/attest') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      if (isRateLimited(ip)) {
        sendJson(res, 429, { error: 'Too many requests' });
        return;
      }
      if (!configured) {
        sendJson(res, 503, {
          error:
            'Oracle Open Banking integration is not configured on this server.',
        });
        return;
      }
      if (!verifyBearerToken(req.headers.authorization, apiToken)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (!(req.headers['content-type'] ?? '').includes('application/json')) {
        sendJson(res, 415, { error: 'Expected application/json' });
        return;
      }

      try {
        const body = await readJsonBody(req);
        const rawTenant =
          typeof body.tenantPublicKey === 'string'
            ? body.tenantPublicKey.trim()
            : '';
        const accountId =
          typeof body.accountId === 'string' ? body.accountId.trim() : '';
        const consentToken =
          typeof body.consentToken === 'string' ? body.consentToken.trim() : '';

        if (!rawTenant || !accountId || !consentToken) {
          sendJson(res, 400, {
            error:
              'tenantPublicKey, accountId, and consentToken are required strings.',
          });
          return;
        }

        let tenantPublicKey: PublicKey;
        try {
          tenantPublicKey = PublicKey.fromBase58(rawTenant);
        } catch {
          sendJson(res, 400, { error: 'Invalid tenantPublicKey format.' });
          return;
        }

        const scopedOracle = new OracleService(oracleKey, {
          fetcher: async (reqAccountId, reqTenantKey) =>
            await postOpenBankingHttps(openBankingUrl, consentToken, {
              accountId: reqAccountId,
              tenantPublicKey: reqTenantKey.toBase58(),
            }),
        });

        const attestation = await scopedOracle.attestFromOpenBanking(
          accountId,
          tenantPublicKey,
          { timestampMs: BigInt(Date.now()) }
        );
        const serialized = OracleService.serialize(attestation);

        sendJson(
          res,
          200,
          serialized as unknown as Record<string, unknown>
        );
      } catch (err) {
        const status =
          (err as Error & { statusCode?: number })?.statusCode ?? 502;
        const msg =
          status === 413 || status === 400
            ? (err as Error).message
            : 'Attestation failed; verify Open Banking consent and try again.';
        console.warn(`[oracle] Request failed (HTTP ${status})`);
        sendJson(res, status, { error: msg });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  server.listen(PORT, HOST, () => {
    console.log(
      `[oracle] Listening on http://${HOST}:${PORT} | configured=${configured} | oraclePublicKey=${oraclePublicKey}`
    );
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
