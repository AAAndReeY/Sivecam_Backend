const normalizeIp = (value?: string | null): string | null => {
  if (!value) return null;
  const ip = value.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!ip) return null;
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
};

const isLoopback = (value?: string | null) => {
  const ip = normalizeIp(value);
  return ip === '::1' || ip === '127.0.0.1' || ip?.startsWith('127.');
};

/**
 * Trust X-Real-IP only when the TCP peer is the local Nginx reverse proxy.
 * Nginx must overwrite this header with $remote_addr; never use client XFF here.
 */
export const getClientIp = (req: any): string | null => {
  const peer = normalizeIp(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress);
  const realIp = typeof req?.headers?.['x-real-ip'] === 'string'
    ? normalizeIp(req.headers['x-real-ip'])
    : null;
  return isLoopback(peer) ? realIp : peer;
};

export const parseInternalAccessIps = (value?: string | null): Set<string> =>
  new Set((value ?? '').split(',').map(normalizeIp).filter((ip): ip is string => !!ip));

export const isInternalAccessAllowed = (
  networkAccess: string,
  ip: string | null,
  allowedIps: Set<string>,
) => {
  if (networkAccess !== 'INTERNAL') return true;

  const normalized = normalizeIp(ip);
  if (!normalized) return false;
  if (allowedIps.has(normalized)) return true;

  for (const allowed of allowedIps) {
    if (allowed.endsWith('/24')) {
      const prefix = allowed.slice(0, -4); // ej. '192.168.30.0/24' -> '192.168.30.'
      if (normalized.startsWith(prefix)) return true;
    }
  }

  return false;
};