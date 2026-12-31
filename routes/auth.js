import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { User } from '../models/index.js';
import { auth, fail, getClientIP, coordsFromReq, checkBranchLocation } from '../middleware/index.js';
import { getSettings } from '../services/attendance.js';

const r = Router();
const cookie = () => ({
  httpOnly: true,
  sameSite: process.env.COOKIE_SAMESITE || (process.env.NODE_ENV === 'production' ? 'none' : 'strict'),
  secure: process.env.NODE_ENV === 'production'
});
const loginLimiter = rateLimit({
  windowMs: 15 * 60e3,
  limit: 20,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode < 400 || res.statusCode === 403,
  keyGenerator: req => `${getClientIP(req)}:${String(req.body?.email || '').trim().toLowerCase()}`,
  message: { message: 'Too many failed login attempts. Please wait a few minutes and try again.' }
});
r.post('/login', loginLimiter, async (req, res) => {
  const user = await User.findOne({ email: String(req.body.email || '').trim().toLowerCase() }).select('+password');
  if (!user?.isActive || !(await bcrypt.compare(String(req.body.password), user.password))) fail(401, 'Invalid login');
  const loginIP = getClientIP(req);
  let lastLoginLocation;
  if (user.role === 'employee' && user.branch) {
    const settings = await getSettings();
    const loc = checkBranchLocation(user, settings, coordsFromReq(req));
    if (!loc.authorized) {
      throw Object.assign(new Error(loc.message), {
        status: 403,
        code: loc.needsLocation ? 'LOCATION_REQUIRED' : 'OUT_OF_RANGE'
      });
    }
    lastLoginLocation = { lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy, distance: loc.distance };
  }
  const updates = { lastLoginIP: loginIP, lastLoginAt: new Date() };
  if (lastLoginLocation) updates.lastLoginLocation = lastLoginLocation;
  await User.updateOne({ _id: user._id }, updates);
  const token = jwt.sign({ id: user.id, v: user.tokenVersion }, process.env.JWT_SECRET, { expiresIn: '8h' });
  const { challenge, password, ...safeUser } = user.toObject();
  res.cookie('token', token, { ...cookie(), maxAge: 8 * 36e5 }).json({
    id: user.id,
    name: user.fullName,
    role: user.role,
    branch: user.branch,
    loginIP,
    token,
    user: { ...safeUser, lastLoginIP: loginIP, ...(lastLoginLocation ? { lastLoginLocation } : {}) }
  });
});
r.post('/logout', (req, res) => res.clearCookie('token', cookie()).json({ ok: true }));
r.get('/me', auth(), (req, res) => { const { challenge, ...user } = req.user.toObject(); res.json(user); });
export default r;
