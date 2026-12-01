// Password hashing, random tokens, cookies, rate limits and CSRF checks.
const crypto = require('crypto');
const { promisify } = require('util');
const config = require('./config');

const scrypt = promisify(crypto.scrypt);

// ----- passwords (scrypt, built into Node: no native modules to build) -----
// N=2^15, r=8, p=1 follows OWASP's scrypt guidance. Parameters are stored with
// each hash so they can be raised later without breaking old hashes.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEYLEN = 32;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password.normalize('NFKC'), salt, KEYLEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64'), want.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024 });
  return crypto.timingSafeEqual(want, got);
}

// Used when the email isn't found, so a miss takes as long as a wrong password.
let dummyHash = null;
async function burnPasswordCheck(password) {
  if (!dummyHash) dummyHash = await hashPassword('not-a-real-password');
  await verifyPassword(password, dummyHash);
}

function passwordProblem(pw, email) {
  if (typeof pw !== 'string') return 'Enter a password';
  if (pw.length < 10) return 'Use at least 10 characters';
  if (pw.length > 200) return 'That password is too long';
  if (email && pw.toLowerCase().includes(String(email).split('@')[0].toLowerCase()) && pw.length < 16)
    return "Don't build the password from your email";
  if (/^(.)\1+$/.test(pw) || /^(0123456789|1234567890|password\d*|qwertyuiop)/i.test(pw)) return 'Pick a less guessable password';
  return null;
}

// ----- tokens -----
const newToken = () => crypto.randomBytes(32).toString('base64url');
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();

// ----- cookies -----
// __Host- prefix: Secure, Path=/, no Domain, so subdomains can't set or read it.
const SESSION_COOKIE = config.secure ? '__Host-tt_sid' : 'tt_sid';

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!(k in out)) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch {} }
  }
  return out;
}

function setCookie(res, name, value, { maxAge, sameSite = 'Lax' } = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', `SameSite=${sameSite}`];
  if (config.secure) bits.push('Secure');
  if (maxAge != null) bits.push(`Max-Age=${Math.floor(maxAge / 1000)}`);
  res.append('Set-Cookie', bits.join('; '));
}
const clearCookie = (res, name) => setCookie(res, name, '', { maxAge: 0 });

// ----- rate limits (in memory, per process; fine for one dyno) -----
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.start > windowMs) { b = { start: now, n: 0 }; buckets.set(key, b); }
  b.n++;
  return b.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now - b.start > 24 * 3600e3) buckets.delete(k);
}, 3600e3).unref();

function clientIp(req) {
  return req.ip || 'unknown'; // `trust proxy` is set, so this is the real client on Heroku
}

// ----- CSRF -----
// Session cookies are SameSite=Lax, and every state-changing request must come
// from our own origin (browsers always send Origin on cross-site POST/PATCH/DELETE).
function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  const site = req.get('sec-fetch-site');
  if (origin ? origin === config.APP_ORIGIN : site ? site === 'same-origin' : false) return next();
  res.status(403).json({ error: 'Cross-site request blocked' });
}

// ----- headers -----
function securityHeaders(req, res, next) {
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'", "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com", "img-src 'self' data:", "connect-src 'self'",
      "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin', // keeps invite/reset tokens in URLs from leaking to other sites
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  if (config.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}

const normEmail = e => String(e || '').trim().toLowerCase();
const validEmail = e => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

module.exports = {
  hashPassword, verifyPassword, burnPasswordCheck, passwordProblem,
  newToken, sha256, SESSION_COOKIE, parseCookies, setCookie, clearCookie,
  limited, clientIp, sameOrigin, securityHeaders, normEmail, validEmail,
};
