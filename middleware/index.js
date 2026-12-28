import jwt from 'jsonwebtoken';
import net from 'node:net';
import { User } from '../models/index.js';
import { getSettings } from '../services/attendance.js';

export const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export async function userFromToken(token) {
  try {
    const { id, v } = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    return await User.findOne({ _id: id, tokenVersion: v, isActive: true });
  } catch { return null; }
}
export const normalizeIP = ip => String(ip || '').trim().replace(/^::ffff:/, '').toLowerCase();
export const validIP = ip => net.isIP(normalizeIP(ip)) > 0;
export function isPrivateIP(raw) {
  const ip = normalizeIP(raw);
  if (!ip) return true;
  if (ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('127.') || ip.startsWith('169.254.') || ip.startsWith('192.168.')) return true;
  const m172 = ip.match(/^172\.(\d{1,3})\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  return false;
}
export function getClientIP(req) {
  const trustProxy = Number(process.env.TRUST_PROXY || 0);
  if (trustProxy > 0) {
    // Render + Cloudflare overwrite True-Client-IP and CF-Connecting-IP at the edge,
    // avoiding both Render's internal 10.x.x.x hop and Cloudflare's 104.x.x.x edge hop.
    const edgeIP = normalizeIP(req.headers['true-client-ip'] || req.headers['cf-connecting-ip']);
    if (edgeIP && validIP(edgeIP)) return edgeIP;
  }
  const primary = normalizeIP(req.ip);
  if (isPrivateIP(primary) && trustProxy > 0) {
    const xff = String(req.headers['x-forwarded-for'] || '')
      .split(',').map(normalizeIP).filter(Boolean).reverse();
    const firstPublic = xff.find(addr => validIP(addr) && !isPrivateIP(addr));
    if (firstPublic) return firstPublic;
  }
  return primary;
}
export function extractToken(req) {
  const cookieToken = req?.cookies?.token;
  if (cookieToken) return cookieToken;
  const header = String(req?.headers?.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}
export const auth = role => async (req, res, next) => {
  req.user = await userFromToken(extractToken(req));
  if (!req.user) fail(401, 'Please log in');
  if (role && req.user.role !== role) fail(403, 'Not allowed');
  next();
};
export function checkBranchIP(user, settings, rawIP) {
  const ip = normalizeIP(rawIP);
  if (user?.branch) {
    const target = String(user.branch).trim().toLowerCase();
    const entry = (settings.branchIPs || []).find(b => String(b.branch).trim().toLowerCase() === target);
    const allowed = (entry?.ips || []).map(normalizeIP);
    if (!allowed.length) {
      return {
        ip,
        branch: user.branch,
        configured: false,
        authorized: false,
        message: `No authorized Wi-Fi IP is configured for the ${user.branch} branch. Contact your administrator.`
      };
    }
    const authorized = allowed.includes(ip);
    return {
      ip,
      branch: user.branch,
      configured: true,
      authorized,
      message: authorized
        ? `Connected to ${user.branch} branch Wi-Fi`
        : `Connect to the ${user.branch} branch Wi-Fi (and turn off any VPN) to mark attendance`
    };
  }
  const allowed = (settings.authorizedIPs || []).map(normalizeIP);
  const authorized = allowed.includes(ip);
  return {
    ip,
    branch: null,
    configured: allowed.length > 0,
    authorized,
    message: authorized
      ? 'Connected to institute Wi-Fi'
      : 'Connect to the institute Wi-Fi (and turn off any VPN) to mark attendance'
  };
}
export async function wifiOnly(req, res, next) {
  const settings = await getSettings();
  const status = checkBranchIP(req.user, settings, getClientIP(req));
  if (!status.authorized) fail(403, status.message);
  next();
}
