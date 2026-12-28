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
export const auth = role => async (req, res, next) => {
  req.user = await userFromToken(req.cookies.token);
  if (!req.user) fail(401, 'Please log in');
  if (role && req.user.role !== role) fail(403, 'Not allowed');
  next();
};
export const normalizeIP = ip => String(ip).trim().replace(/^::ffff:/, '').toLowerCase();
export const validIP = ip => net.isIP(normalizeIP(ip)) > 0;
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
  // req.ip honours X-Forwarded-For only for the proxy hops set in TRUST_PROXY
  const status = checkBranchIP(req.user, settings, req.ip);
  if (!status.authorized) fail(403, status.message);
  next();
}
