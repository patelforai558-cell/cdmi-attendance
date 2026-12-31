import { Router } from 'express';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import { DateTime, IANAZone } from 'luxon';
import { User, Credential, Attendance, Holiday, AuditLog } from '../models/index.js';
import { auth, fail, validIP } from '../middleware/index.js';
import { getSettings, dayKey, calculate } from '../services/attendance.js';
import { notifyAdmins } from '../sockets/index.js';

const r = Router();
r.use(auth('admin'));
const pick = (body, keys) => Object.fromEntries(keys.filter(k => body[k] !== undefined).map(k => [k, body[k]]));
const fields = ['employeeId', 'fullName', 'email', 'phone', 'branch', 'officeStartTime', 'officeEndTime'];
const log = (req, action, affectedUserId, description) => AuditLog.create({ adminId: req.user._id, action, affectedUserId, description });
const hash = p => String(p || '').length >= 8 ? bcrypt.hash(String(p), 12) : fail(400, 'Password needs 8+ characters');
const employee = async id => await User.findOne({ _id: id, role: 'employee' }) || fail(404, 'Employee not found');
async function nextEmployeeId(branch) {
  const prefix = (branch ? String(branch).replace(/[^a-zA-Z]/g, '').slice(0, 3).toUpperCase() : 'EMP') || 'EMP';
  const existing = await User.find({ employeeId: new RegExp(`^${prefix}-\\d+$`) }).select('employeeId').lean();
  let max = 0;
  for (const u of existing) {
    const n = Number(String(u.employeeId).split('-')[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

r.get('/employees', async (req, res) => {
  const ids = new Set((await Credential.distinct('userId')).map(String));
  res.json((await User.find({ role: 'employee' })).map(u => ({ ...u.toObject(), challenge: undefined, biometricRegistered: ids.has(u.id) })));
});
r.post('/employees', async (req, res) => {
  const data = pick(req.body, fields);
  if (!String(data.employeeId || '').trim()) data.employeeId = await nextEmployeeId(data.branch);
  const u = await User.create({ ...data, password: await hash(req.body.password) });
  await log(req, 'CREATE_EMPLOYEE', u._id, `${u.employeeId}${u.branch ? ` (${u.branch})` : ''}`);
  res.status(201).json({ id: u.id, employeeId: u.employeeId });
});
r.patch('/employees/:id', async (req, res) => {
  const u = await employee(req.params.id);
  const changes = pick(req.body, [...fields, 'isActive']);
  await u.set(changes).save();
  await log(req, 'UPDATE_EMPLOYEE', u._id, JSON.stringify(changes));
  res.json({ ok: true });
});
r.post('/employees/:id/reset-password', async (req, res) => {
  const u = await employee(req.params.id);
  await u.set({ password: await hash(req.body.password), tokenVersion: u.tokenVersion + 1 }).save();
  await log(req, 'RESET_PASSWORD', u._id, 'Password reset');
  res.json({ ok: true });
});
r.delete('/employees/:id/passkey', async (req, res) => {
  const u = await employee(req.params.id);
  await Credential.deleteMany({ userId: u._id });
  await log(req, 'RESET_PASSKEY', u._id, 'Passkey removed');
  res.json({ ok: true });
});

r.get('/dashboard', async (req, res) => {
  const s = await getSettings();
  const users = await User.find({ role: 'employee', isActive: true }).select('fullName employeeId branch');
  const records = await Attendance.find({ userId: { $in: users.map(u => u._id) }, attendanceDate: dayKey(new Date(), s.timezone) });
  const inOffice = records.filter(x => x.checkIn && !x.checkOut).length;
  const attended = records.filter(x => x.checkIn).length;
  res.json({ total: users.length, present: inOffice, checkedOut: attended - inOffice, absentOrNotYetIn: users.length - attended,
    late: records.filter(x => x.lateMinutes > 0).length, users, records });
});

// Use from = to for daily, or a 7-day / month range; userId for one person; branch for one branch
async function report(q) {
  const filter = { attendanceDate: { $gte: String(q.from || ''), $lte: String(q.to || '9999') } };
  if (q.userId) {
    filter.userId = String(q.userId);
  } else if (q.branch) {
    const branchUsers = await User.find({ role: 'employee', branch: String(q.branch) }).select('_id');
    filter.userId = { $in: branchUsers.map(u => u._id) };
  }
  return Attendance.find(filter).populate('userId', 'employeeId fullName branch').sort({ attendanceDate: 1 });
}
r.get('/attendance', async (req, res) => res.json(await report(req.query)));
r.get('/attendance/export', async (req, res) => {
  const s = await getSettings();
  const time = d => d ? DateTime.fromJSDate(d, { zone: s.timezone }).toFormat('HH:mm') : '';
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('Attendance');
  sheet.addRow(['Date', 'Employee ID', 'Name', 'Branch', 'In', 'Out', 'Minutes', 'Late', 'Early', 'Overtime', 'Status']);
  for (const x of await report(req.query)) sheet.addRow([x.attendanceDate, x.userId?.employeeId, x.userId?.fullName, x.userId?.branch || '',
    time(x.checkIn), time(x.checkOut), x.totalWorkingMinutes, x.lateMinutes, x.earlyDepartureMinutes, x.overtimeMinutes, x.status]);
  res.attachment('attendance.xlsx');
  await book.xlsx.write(res);
  res.end();
});
r.put('/attendance/correct', async (req, res) => {
  const { userId, date, reason } = req.body;
  const u = await employee(userId), s = await getSettings();
  const checkIn = new Date(req.body.checkIn), checkOut = new Date(req.body.checkOut);
  if (!String(reason || '').trim() || !(checkOut > checkIn) || dayKey(checkIn, s.timezone) !== date || checkOut > new Date())
    fail(400, 'Give a reason and valid past times on that date');
  const filter = { userId: u._id, attendanceDate: date };
  const before = await Attendance.findOne(filter);
  const record = await Attendance.findOneAndUpdate(filter,
    { checkIn, checkOut, ...await calculate(date, checkIn, checkOut, s, u) }, { upsert: true, new: true });
  await log(req, 'CORRECT_ATTENDANCE', u._id, JSON.stringify({ reason, before, after: record }));
  notifyAdmins(record);
  res.json(record);
});

function parseIPList(input, branch) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[,\s]+/);
  const ips = [...new Set(raw.map(ip => String(ip).trim()).filter(Boolean))];
  if (!ips.every(validIP)) fail(400, `Invalid IP address${branch ? ` in ${branch} branch` : ''}`);
  return ips;
}
function parseBranchGeo(body, existing = {}) {
  const latRaw = body.latitude !== undefined && body.latitude !== '' ? body.latitude : existing.latitude;
  const lngRaw = body.longitude !== undefined && body.longitude !== '' ? body.longitude : existing.longitude;
  const radiusRaw = body.radius !== undefined && body.radius !== '' ? body.radius : (existing.radius ?? 30);
  const latitude = Number(latRaw);
  const longitude = Number(lngRaw);
  const radius = Math.round(Number(radiusRaw));
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) fail(400, 'Enter a valid latitude (-90 to 90)');
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) fail(400, 'Enter a valid longitude (-180 to 180)');
  if (!Number.isFinite(radius) || radius < 10 || radius > 1000) fail(400, 'Allowed radius must be between 10 and 1000 meters');
  return { latitude, longitude, radius };
}
async function listBranches() {
  const s = await getSettings();
  const counts = await User.aggregate([
    { $match: { role: 'employee', branch: { $exists: true, $ne: '' } } },
    { $group: { _id: { $toLower: '$branch' }, total: { $sum: 1 }, active: { $sum: { $cond: ['$isActive', 1, 0] } } } }
  ]);
  const map = Object.fromEntries(counts.map(c => [c._id, c]));
  return (s.branchIPs || []).map(b => {
    const stat = map[String(b.branch).toLowerCase()] || { total: 0, active: 0 };
    return {
      branch: b.branch,
      latitude: b.latitude ?? null,
      longitude: b.longitude ?? null,
      radius: b.radius ?? 30,
      ips: b.ips || [],
      employeeCount: stat.total,
      activeCount: stat.active
    };
  });
}

r.get('/branches', async (req, res) => res.json(await listBranches()));
r.post('/branches', async (req, res) => {
  const branch = String(req.body.branch || '').trim();
  if (!branch) fail(400, 'Branch name is required');
  const { latitude, longitude, radius } = parseBranchGeo(req.body);
  const ips = req.body.ips ? parseIPList(req.body.ips, branch) : [];
  const s = await getSettings();
  if ((s.branchIPs || []).some(b => String(b.branch).trim().toLowerCase() === branch.toLowerCase()))
    fail(409, `Branch "${branch}" already exists`);
  s.branchIPs.push({ branch, latitude, longitude, radius, ips });
  await s.save();
  await log(req, 'ADD_BRANCH', undefined, JSON.stringify({ branch, latitude, longitude, radius }));
  res.status(201).json(await listBranches());
});
r.put('/branches/:name', async (req, res) => {
  const currentName = String(req.params.name || '').trim();
  const s = await getSettings();
  const idx = (s.branchIPs || []).findIndex(b => String(b.branch).trim().toLowerCase() === currentName.toLowerCase());
  if (idx === -1) fail(404, 'Branch not found');
  const oldBranch = s.branchIPs[idx].branch;
  const nextBranch = req.body.branch !== undefined ? String(req.body.branch).trim() : oldBranch;
  if (!nextBranch) fail(400, 'Branch name is required');
  if (nextBranch.toLowerCase() !== oldBranch.toLowerCase() &&
      s.branchIPs.some((b, i) => i !== idx && String(b.branch).trim().toLowerCase() === nextBranch.toLowerCase()))
    fail(409, `Branch "${nextBranch}" already exists`);
  const { latitude, longitude, radius } = parseBranchGeo(req.body, s.branchIPs[idx]);
  const nextIPs = req.body.ips !== undefined ? parseIPList(req.body.ips, nextBranch) : (s.branchIPs[idx].ips || []);
  s.branchIPs[idx].branch = nextBranch;
  s.branchIPs[idx].latitude = latitude;
  s.branchIPs[idx].longitude = longitude;
  s.branchIPs[idx].radius = radius;
  s.branchIPs[idx].ips = nextIPs;
  s.markModified('branchIPs');
  await s.save();
  if (nextBranch !== oldBranch) {
    await User.updateMany({ role: 'employee', branch: oldBranch }, { branch: nextBranch });
  }
  await log(req, 'UPDATE_BRANCH', undefined, JSON.stringify({ from: oldBranch, to: nextBranch, latitude, longitude, radius }));
  res.json(await listBranches());
});
r.delete('/branches/:name', async (req, res) => {
  const target = String(req.params.name || '').trim().toLowerCase();
  const s = await getSettings();
  const idx = (s.branchIPs || []).findIndex(b => String(b.branch).trim().toLowerCase() === target);
  if (idx === -1) fail(404, 'Branch not found');
  const removed = s.branchIPs[idx].branch;
  s.branchIPs.splice(idx, 1);
  await s.save();
  await log(req, 'DELETE_BRANCH', undefined, removed);
  res.json(await listBranches());
});

r.get('/settings', async (req, res) => res.json(await getSettings()));
r.put('/settings', async (req, res) => {
  const changes = pick(req.body, ['authorizedIPs', 'branchIPs', 'officeStartTime', 'officeEndTime', 'gracePeriod',
    'requiredWorkingMinutes', 'halfDayWorkingMinutes', 'weeklyOffDays', 'timezone']);
  if (changes.authorizedIPs && !(Array.isArray(changes.authorizedIPs) && changes.authorizedIPs.every(validIP))) fail(400, 'Invalid IP address');
  if (changes.branchIPs !== undefined) {
    if (!Array.isArray(changes.branchIPs)) fail(400, 'Invalid branch IP settings');
    const seen = new Set();
    changes.branchIPs = changes.branchIPs.map(entry => {
      const branch = String(entry?.branch || '').trim();
      if (!branch) fail(400, 'Branch name cannot be empty');
      const key = branch.toLowerCase();
      if (seen.has(key)) fail(400, `Duplicate branch: ${branch}`);
      seen.add(key);
      const ips = [...new Set((Array.isArray(entry.ips) ? entry.ips : []).map(ip => String(ip).trim()).filter(Boolean))];
      if (!ips.every(validIP)) fail(400, `Invalid IP address in ${branch} branch`);
      return { branch, ips };
    });
  }
  if (changes.timezone && !IANAZone.isValidZone(changes.timezone)) fail(400, 'Invalid timezone');
  const s = await getSettings();
  await s.set(changes).save();
  await log(req, 'UPDATE_SETTINGS', undefined, JSON.stringify(changes));
  res.json(s);
});
r.get('/holidays', async (req, res) => res.json(await Holiday.find().sort({ date: 1 })));
r.post('/holidays', async (req, res) => {
  const h = await Holiday.create(pick(req.body, ['title', 'date', 'description']));
  await log(req, 'ADD_HOLIDAY', undefined, h.date);
  res.status(201).json(h);
});
r.delete('/holidays/:id', async (req, res) => {
  await Holiday.findByIdAndDelete(req.params.id);
  await log(req, 'DELETE_HOLIDAY', undefined, req.params.id);
  res.json({ ok: true });
});
export default r;
