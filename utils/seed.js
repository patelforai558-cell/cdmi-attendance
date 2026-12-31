import 'dotenv/config';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { User } from '../models/index.js';
const { MONGO_URI, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
if (!ADMIN_EMAIL || !(ADMIN_PASSWORD?.length >= 8)) throw new Error('Set ADMIN_EMAIL and an 8+ character ADMIN_PASSWORD');
await mongoose.connect(MONGO_URI);
if (!await User.exists({ role: 'superadmin' }))
  await User.create({ employeeId: 'ADMIN', fullName: 'Super Administrator', email: ADMIN_EMAIL.trim().toLowerCase(), role: 'superadmin', password: await bcrypt.hash(ADMIN_PASSWORD, 12) });
console.log('Superadmin ready');
await mongoose.disconnect();
