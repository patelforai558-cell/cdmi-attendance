import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import cron from 'node-cron';
import bcrypt from 'bcryptjs';
import authRoutes from './routes/auth.js';
import attendanceRoutes from './routes/attendance.js';
import adminRoutes from './routes/admin.js';
import noticeRoutes from './routes/notices.js';
import leaveRoutes from './routes/leaves.js';
import placementRoutes from './routes/placements.js';
import positionRoutes from './routes/positions.js';
import salaryRoutes from './routes/salary.js';
import { User } from './models/index.js';
import { initSockets } from './sockets/index.js';
import { processYesterday } from './services/attendance.js';

for (const k of ['MONGO_URI', 'JWT_SECRET', 'CLIENT_ORIGIN', 'RP_ID']) if (!process.env[k]) throw new Error(`Missing ${k}`);
const clientOrigin = process.env.CLIENT_ORIGIN.replace(/\/+$/, '');
const app = express();
app.set('trust proxy', Number(process.env.TRUST_PROXY || 0));
app.use(helmet(), cors({ origin: clientOrigin, credentials: true }), express.json({ limit: '50kb' }), cookieParser());
app.use(rateLimit({ windowMs: 60e3, limit: 600 })); // generous: staff share one Wi-Fi IP
app.use('/api/auth', authRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/notices', noticeRoutes);
app.use('/api/leaves', leaveRoutes);
app.use('/api/placements', placementRoutes);
app.use('/api/positions', positionRoutes);
app.use('/api/salary', salaryRoutes);
app.use((err, req, res, next) => {
  const status = err.status || (err.code === 11000 ? 409 : ['ValidationError', 'CastError'].includes(err.name) ? 400 : 500);
  if (status === 500) console.error(err);
  res.status(status).json({
    message: status === 500 ? 'Server error' : err.code === 11000 ? 'Already exists' : err.message,
    ...(err.code && typeof err.code === 'string' ? { code: err.code } : {})
  });
});
await mongoose.connect(process.env.MONGO_URI);
// Upgrade existing seeded admin account (employeeId: 'ADMIN') to superadmin
const upgraded = await User.updateMany({ employeeId: 'ADMIN', role: 'admin' }, { $set: { role: 'superadmin' } });
if (upgraded.modifiedCount) console.log(`Upgraded ${upgraded.modifiedCount} existing admin account(s) to superadmin`);
if (!await User.exists({ role: 'superadmin' }) && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD?.length >= 8) {
  await User.create({
    employeeId: 'ADMIN',
    fullName: 'Super Administrator',
    email: process.env.ADMIN_EMAIL.trim().toLowerCase(),
    role: 'superadmin',
    password: await bcrypt.hash(process.env.ADMIN_PASSWORD, 12)
  });
  console.log('Superadmin account created automatically');
}
const server = http.createServer(app);
initSockets(server);
const daily = () => processYesterday().catch(console.error);
cron.schedule('10 * * * *', daily);
daily();
server.listen(process.env.PORT || 5000, () => console.log('API running'));
