import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { User } from '../models/index.js';
import { auth, fail, getClientIP, checkBranchIP } from '../middleware/index.js';
import { getSettings } from '../services/attendance.js';

const r = Router();
const cookie = () => ({
  httpOnly: true,
  sameSite: process.env.COOKIE_SAMESITE || (process.env.NODE_ENV === 'production' ? 'none' : 'strict'),
  secure: process.env.NODE_ENV === 'production'
});
r.post('/login', rateLimit({ windowMs: 15 * 60e3, limit: 10, skipSuccessfulRequests: true }), async (req, res) => {
  const user = await User.findOne({ email: String(req.body.email || '').trim().toLowerCase() }).select('+password');
  if (!user?.isActive || !(await bcrypt.compare(String(req.body.password), user.password))) fail(401, 'Invalid login');
  const loginIP = getClientIP(req);
  if (user.role === 'employee' && user.branch) {
    const wifi = checkBranchIP(user, await getSettings(), loginIP);
    if (!wifi.authorized) {
      fail(403, wifi.configured
        ? `Connect to ${user.branch} branch Wi-Fi (and turn off any VPN) to log in`
        : wifi.message);
    }
  }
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
export default r;
