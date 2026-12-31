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
export const auth = (...roles) => async (req, res, next) => {
  req.user = await userFromToken(extractToken(req));
  if (!req.user) fail(401, 'Please log in');
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'Not allowed');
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
export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function parseCoords(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  const lat = Number(obj.lat ?? obj.latitude);
  const lng = Number(obj.lng ?? obj.lon ?? obj.longitude);
  const accuracy = obj.accuracy !== undefined && obj.accuracy !== null && obj.accuracy !== ''
    ? Number(obj.accuracy)
    : 0;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  if (!Number.isFinite(accuracy) || accuracy < 0) return null;
  return { lat, lng, accuracy };
}

export function coordsFromReq(req) {
  if (req.body?.location) return parseCoords(req.body.location);
  if (req.headers?.['x-location']) return parseCoords(req.headers['x-location']);
  if (req.query?.lat !== undefined && req.query?.lng !== undefined) {
    return parseCoords({ lat: req.query.lat, lng: req.query.lng, accuracy: req.query.accuracy });
  }
  return null;
}

export function hasBranchCoords(entry) {
  return (
    entry &&
    typeof entry.latitude === 'number' &&
    typeof entry.longitude === 'number' &&
    Number.isFinite(entry.latitude) &&
    Number.isFinite(entry.longitude)
  );
}

export function checkBranchLocation(user, settings, coords) {
  if (!user?.branch) {
    return {
      branch: null,
      mode: 'legacy-ip',
      configured: false,
      authorized: false,
      message: 'No branch assigned. Contact your administrator.'
    };
  }
  const target = String(user.branch).trim().toLowerCase();
  const entry = (settings.branchIPs || []).find(b => String(b.branch).trim().toLowerCase() === target);
  if (!hasBranchCoords(entry)) {
    return {
      branch: user.branch,
      mode: 'location',
      configured: false,
      authorized: false,
      message: `No GPS location is configured for the ${user.branch} branch. Contact your administrator.`
    };
  }
  const radius = Number(entry.radius) >= 10 ? Number(entry.radius) : 30;
  if (!coords) {
    return {
      branch: user.branch,
      mode: 'location',
      configured: true,
      authorized: false,
      needsLocation: true,
      radius,
      message: `Allow GPS location access to verify you are at ${user.branch} branch.`
    };
  }
  const maxAccuracy = Math.max(radius * 2, Number(process.env.GPS_MAX_ACCURACY || 200));
  const roundedAcc = Math.round(coords.accuracy);
  const distance = Math.round(haversineMeters(coords.lat, coords.lng, entry.latitude, entry.longitude));
  if (coords.accuracy > maxAccuracy) {
    return {
      branch: user.branch,
      mode: 'location',
      configured: true,
      authorized: false,
      distance,
      radius,
      accuracy: roundedAcc,
      message: `GPS accuracy is too weak (±${roundedAcc}m). Enable High Accuracy GPS or move near a window and try again.`
    };
  }
  const authorized = distance <= radius;
  return {
    branch: user.branch,
    mode: 'location',
    configured: true,
    authorized,
    lat: coords.lat,
    lng: coords.lng,
    distance,
    radius,
    accuracy: roundedAcc,
    message: authorized
      ? `Verified inside ${user.branch} branch (${distance}m away · ±${roundedAcc}m)`
      : `You are ${distance}m away from ${user.branch} branch (allowed: ${radius}m). Move inside the branch area.`
  };
}

export async function branchLocationOnly(req, res, next) {
  const settings = await getSettings();
  if (req.user?.branch) {
    const status = checkBranchLocation(req.user, settings, coordsFromReq(req));
    if (!status.authorized) {
      throw Object.assign(new Error(status.message), {
        status: 403,
        code: status.needsLocation ? 'LOCATION_REQUIRED' : 'OUT_OF_RANGE'
      });
    }
    req.branchLocation = status;
    return next();
  }
  // Legacy employees without a branch continue using IP verification
  const status = checkBranchIP(req.user, settings, getClientIP(req));
  if (!status.authorized) fail(403, status.message);
  next();
}

export async function wifiOnly(req, res, next) {
  const settings = await getSettings();
  const status = checkBranchIP(req.user, settings, getClientIP(req));
  if (!status.authorized) fail(403, status.message);
  next();
}
