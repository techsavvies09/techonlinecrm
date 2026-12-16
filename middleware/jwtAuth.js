// Tech Savvies CRM - Stateless JWT Authentication Middleware (Zero external dependencies)
const crypto = require('crypto');

const JWT_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET || 'tech_savvies_jwt_secret_2026';
const TOKEN_TTL_SECONDS = 24 * 60 * 60; // 24 hours

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input) {
  let str = input.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64').toString('utf8');
}

function signToken(payload, expiresInSeconds = TOKEN_TTL_SECONDS) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(JSON.stringify({
    ...payload,
    iat: now,
    exp: now + expiresInSeconds
  }));
  const signature = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const decoded = JSON.parse(base64UrlDecode(body));
    if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return decoded;
  } catch (e) {
    return null;
  }
}

function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

function requireAuth(req, res, next) {
  const token = extractBearerToken(req);
  const decoded = verifyToken(token);
  if (!decoded || decoded.type !== 'staff') {
    return res.status(401).json({ success: false, error: 'Authentication required. Please log in.' });
  }
  req.user = decoded;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ success: false, error: 'Admin privileges required.' });
  }
  next();
}

function requireEmployee(req, res, next) {
  if (!req.user || (req.user.role !== 'employee' && req.user.role !== 'admin')) {
    return res.status(403).json({ success: false, error: 'Employee privileges required.' });
  }
  next();
}

function requireCustomer(req, res, next) {
  const token = extractBearerToken(req);
  const decoded = verifyToken(token);
  if (!decoded || decoded.type !== 'customer') {
    return res.status(401).json({ success: false, error: 'Customer authentication required.' });
  }
  req.customer = decoded;
  next();
}

module.exports = {
  signToken,
  verifyToken,
  requireAuth,
  requireAdmin,
  requireEmployee,
  requireCustomer
};
