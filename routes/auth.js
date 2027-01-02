import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { User } from '../models/index.js';
import { auth, fail, getClientIP } from '../middleware/index.js';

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
  await User.updateOne({ _id: user._id }, { lastLoginIP: loginIP, lastLoginAt: new Date() });
  const token = jwt.sign({ id: user.id, v: user.tokenVersion }, process.env.JWT_SECRET, { expiresIn: '8h' });
  const { challenge, password, ...safeUser } = user.toObject();
  res.cookie('token', token, { ...cookie(), maxAge: 8 * 36e5 }).json({
    id: user.id,
    name: user.fullName,
    role: user.role,
    branch: user.branch,
    loginIP,
    token,
    user: { ...safeUser, lastLoginIP: loginIP }
  });
});
r.post('/logout', (req, res) => res.clearCookie('token', cookie()).json({ ok: true }));
r.get('/me', auth(), (req, res) => { const { challenge, ...user } = req.user.toObject(); res.json(user); });

// Self-service profile update: strictly limited to fullName, email, phone, and optional password
r.put('/me', auth(), async (req, res) => {
  const fullName = String(req.body?.fullName ?? '').trim();
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const phone = String(req.body?.phone ?? '').trim();
  const rawPassword = req.body?.password !== undefined && req.body?.password !== null
    ? String(req.body.password)
    : '';

  if (!fullName) fail(400, 'Name is required');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address');

  const existing = await User.findOne({ email, _id: { $ne: req.user._id } }).select('_id');
  if (existing) fail(409, 'Email address is already in use');

  const updates = { fullName, email, phone };
  if (rawPassword.length > 0) {
    updates.password = await bcrypt.hash(rawPassword, 12);
  }

  let updated;
  try {
    updated = await User.findByIdAndUpdate(
      req.user._id,
      { $set: updates },
      { new: true, runValidators: true }
    );
  } catch (err) {
    if (err?.code === 11000) fail(409, 'Email address is already in use');
    throw err;
  }
  if (!updated) fail(404, 'Account not found');
  const { challenge, password, ...safeUser } = updated.toObject();
  res.json(safeUser);
});

export default r;
