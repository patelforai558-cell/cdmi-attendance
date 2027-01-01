import { Router } from 'express';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import { DateTime, IANAZone } from 'luxon';
import { User, Credential, Attendance, Notice, AuditLog } from '../models/index.js';
import { auth, fail, validIP } from '../middleware/index.js';
import { getSettings, dayKey, calculate } from '../services/attendance.js';
import { notifyAdmins } from '../sockets/index.js';

const r = Router();
r.use(auth('superadmin', 'admin'));
const superOnly = auth('superadmin');
const isSuper = req => req.user.role === 'superadmin';
const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const branchRegex = b => new RegExp(`^${esc(b)}$`, 'i');
const adminBranches = u => {
  const arr = Array.isArray(u?.branches) && u.branches.length
    ? u.branches
    : u?.branch ? [u.branch] : [];
  return [...new Set(arr.map(b => String(b).trim()).filter(Boolean))];
};
const pick = (body, keys) => Object.fromEntries(keys.filter(k => body[k] !== undefined).map(k => [k, body[k]]));
const fields = ['employeeId', 'fullName', 'email', 'phone', 'branch', 'branches', 'canSendNotice', 'monthlySalary', 'officeStartTime', 'officeEndTime', 'role'];
const log = (req, action, affectedUserId, description) => AuditLog.create({ adminId: req.user._id, action, affectedUserId, description });
const hash = p => String(p || '').length >= 8 ? bcrypt.hash(String(p), 12) : fail(400, 'Password needs 8+ characters');
const findAccount = async id => await User.findById(id) || fail(404, 'Account not found');
const employee = async id => await User.findOne({ _id: id, role: 'employee' }) || fail(404, 'Employee not found');
async function nextEmployeeId(branch, role = 'employee') {
  const prefix = role === 'superadmin'
    ? 'SUP'
    : (branch ? String(branch).replace(/[^a-zA-Z]/g, '').slice(0, 3).toUpperCase() : role === 'admin' ? 'ADM' : 'EMP') || 'EMP';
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
  const allowed = adminBranches(req.user);
  const filter = isSuper(req)
    ? {}
    : { role: 'employee', branch: allowed.length ? { $in: allowed.map(branchRegex) } : '__none__' };
  const users = await User.find(filter).sort({ createdAt: -1 });
  res.json(users.map(u => ({ ...u.toObject(), challenge: undefined, biometricRegistered: ids.has(u.id) })));
});
r.post('/employees', superOnly, async (req, res) => {
  const data = pick(req.body, fields);
  const role = ['superadmin', 'admin', 'employee'].includes(data.role) ? data.role : 'employee';
  data.role = role;
  if (role === 'admin') {
    const rawList = Array.isArray(data.branches) ? data.branches : (data.branch ? [data.branch] : []);
    const cleanBranches = [...new Set(rawList.map(b => String(b).trim()).filter(Boolean))];
    if (!cleanBranches.length) fail(400, 'Select at least one branch for Admin accounts');
    data.branches = cleanBranches;
    data.branch = cleanBranches[0];
    data.canSendNotice = Boolean(data.canSendNotice);
  } else if (role === 'employee') {
    if (!String(data.branch || '').trim()) fail(400, 'Branch is required for Employee accounts');
    data.branch = String(data.branch).trim();
    data.branches = [];
    data.canSendNotice = false;
  } else {
    delete data.branch;
    data.branches = [];
    data.canSendNotice = false;
  }
  if (!String(data.employeeId || '').trim()) data.employeeId = await nextEmployeeId(data.branch, role);
  if (data.monthlySalary !== undefined) {
    const sal = Number(data.monthlySalary);
    if (!Number.isFinite(sal) || sal < 0) fail(400, 'Enter a valid monthly salary');
    data.monthlySalary = Math.round(sal);
  }
  const u = await User.create({ ...data, password: await hash(req.body.password) });
  await log(req, 'CREATE_EMPLOYEE', u._id, `${u.employeeId} [${u.role}]${(u.branches?.length ? u.branches.join(',') : u.branch) ? ` (${u.branches?.length ? u.branches.join(', ') : u.branch})` : ''}`);
  res.status(201).json({ id: u.id, employeeId: u.employeeId });
});
r.patch('/employees/:id', superOnly, async (req, res) => {
  const u = await findAccount(req.params.id);
  const changes = pick(req.body, [...fields, 'isActive']);
  if (u.id === req.user.id) {
    if (changes.isActive === false) fail(400, 'You cannot deactivate your own account');
    if (changes.role && changes.role !== 'superadmin') fail(400, 'You cannot remove your own superadmin role');
  }
  if (changes.role !== undefined && !['superadmin', 'admin', 'employee'].includes(changes.role)) {
    fail(400, 'Invalid role');
  }
  const effectiveRole = changes.role ?? u.role;
  if (effectiveRole === 'admin') {
    if (changes.branches !== undefined || changes.branch !== undefined || changes.role === 'admin') {
      const rawList = Array.isArray(changes.branches)
        ? changes.branches
        : changes.branch
          ? [changes.branch]
          : adminBranches(u);
      const cleanBranches = [...new Set(rawList.map(b => String(b).trim()).filter(Boolean))];
      if (!cleanBranches.length) fail(400, 'Select at least one branch for Admin accounts');
      changes.branches = cleanBranches;
      changes.branch = cleanBranches[0];
    }
    if (changes.canSendNotice !== undefined) changes.canSendNotice = Boolean(changes.canSendNotice);
  } else if (effectiveRole === 'employee') {
    const effectiveBranch = String(changes.branch !== undefined ? changes.branch : (u.branch || '')).trim();
    if (!effectiveBranch) fail(400, 'Branch is required for Employee accounts');
    changes.branch = effectiveBranch;
    changes.branches = [];
    changes.canSendNotice = false;
  } else {
    changes.branch = undefined;
    changes.branches = [];
    changes.canSendNotice = false;
  }
  if (changes.monthlySalary !== undefined) {
    const sal = Number(changes.monthlySalary);
    if (!Number.isFinite(sal) || sal < 0) fail(400, 'Enter a valid monthly salary');
    changes.monthlySalary = Math.round(sal);
  }
  await u.set(changes).save();
  await log(req, 'UPDATE_EMPLOYEE', u._id, JSON.stringify(changes));
  res.json({ ok: true });
});
r.post('/employees/:id/reset-password', superOnly, async (req, res) => {
  const u = await findAccount(req.params.id);
  await u.set({ password: await hash(req.body.password), tokenVersion: u.tokenVersion + 1 }).save();
  await log(req, 'RESET_PASSWORD', u._id, 'Password reset');
  res.json({ ok: true });
});
r.delete('/employees/:id/passkey', superOnly, async (req, res) => {
  const u = await findAccount(req.params.id);
  await Credential.deleteMany({ userId: u._id });
  await log(req, 'RESET_PASSKEY', u._id, 'Passkey removed');
  res.json({ ok: true });
});

r.get('/dashboard', async (req, res) => {
  const s = await getSettings();
  const allowed = adminBranches(req.user);
  const userFilter = isSuper(req)
    ? { role: 'employee', isActive: true }
    : { role: 'employee', isActive: true, branch: allowed.length ? { $in: allowed.map(branchRegex) } : '__none__' };
  const users = await User.find(userFilter).select('fullName employeeId branch');
  const todayKey = dayKey(new Date(), s.timezone);
  const userIds = users.map(u => u._id);
  const todayStart = DateTime.now().setZone(s.timezone).startOf('day').toJSDate();
  const todayEnd = DateTime.now().setZone(s.timezone).endOf('day').toJSDate();
  const [records, sentTodayNotices] = await Promise.all([
    Attendance.find({ userId: { $in: userIds }, attendanceDate: todayKey }),
    Notice.find({
      recipientId: { $in: userIds },
      $or: [
        { quickNoticeDate: todayKey },
        { createdAt: { $gte: todayStart, $lte: todayEnd }, title: /^(Punch-In Left Reminder|Late Arrival Notice)\s*\(/i }
      ]
    }).select('recipientId')
  ]);
  const sentNoticeUserIds = [...new Set(sentTodayNotices.map(n => String(n.recipientId)))];
  const inOffice = records.filter(x => x.checkIn && !x.checkOut).length;
  const attended = records.filter(x => x.checkIn).length;
  res.json({ today: todayKey, total: users.length, present: inOffice, checkedOut: attended - inOffice, absentOrNotYetIn: users.length - attended,
    late: records.filter(x => x.lateMinutes > 0).length, sentNoticeUserIds, users, records });
});

// Use from = to for daily, or a 7-day / month range; userId for one person; branch for one branch
async function report(q, reqUser) {
  const filter = { attendanceDate: { $gte: String(q.from || ''), $lte: String(q.to || '9999') } };
  const isSuperUser = reqUser.role === 'superadmin';
  const allowed = adminBranches(reqUser);
  const allowedLower = new Set(allowed.map(b => b.toLowerCase()));
  const requestedBranch = String(q.branch || '').trim();
  if (q.userId) {
    const target = await User.findOne({ _id: String(q.userId), role: 'employee' }).select('_id branch');
    if (!target) return [];
    if (!isSuperUser && !allowedLower.has(String(target.branch || '').toLowerCase())) return [];
    filter.userId = target._id;
  } else if (isSuperUser) {
    if (requestedBranch) {
      const branchUsers = await User.find({ role: 'employee', branch: branchRegex(requestedBranch) }).select('_id');
      filter.userId = { $in: branchUsers.map(u => u._id) };
    }
  } else {
    if (!allowed.length) return [];
    if (requestedBranch && !allowedLower.has(requestedBranch.toLowerCase())) return [];
    const targets = requestedBranch ? [requestedBranch] : allowed;
    const branchUsers = await User.find({ role: 'employee', branch: { $in: targets.map(branchRegex) } }).select('_id');
    filter.userId = { $in: branchUsers.map(u => u._id) };
  }
  return Attendance.find(filter).populate('userId', 'employeeId fullName branch').sort({ attendanceDate: 1 });
}
r.get('/attendance', async (req, res) => res.json(await report(req.query, req.user)));
r.get('/attendance/export', async (req, res) => {
  const s = await getSettings();
  const time = d => d ? DateTime.fromJSDate(d, { zone: s.timezone }).toFormat('HH:mm') : '';
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('Attendance');
  sheet.addRow(['Date', 'Employee ID', 'Name', 'Branch', 'In', 'Out', 'Minutes', 'Late', 'Early', 'Overtime', 'Status']);
  for (const x of await report(req.query, req.user)) sheet.addRow([x.attendanceDate, x.userId?.employeeId, x.userId?.fullName, x.userId?.branch || '',
    time(x.checkIn), time(x.checkOut), x.totalWorkingMinutes, x.lateMinutes, x.earlyDepartureMinutes, x.overtimeMinutes, x.status]);
  res.attachment('attendance.xlsx');
  await book.xlsx.write(res);
  res.end();
});
r.put('/attendance/correct', async (req, res) => {
  const { userId, date, reason } = req.body;
  const u = await employee(userId), s = await getSettings();
  const allowedLower = new Set(adminBranches(req.user).map(b => b.toLowerCase()));
  if (!isSuper(req) && !allowedLower.has(String(u.branch || '').toLowerCase())) {
    fail(403, 'You can only correct attendance for employees in your assigned branch(es)');
  }
  const checkIn = new Date(req.body.checkIn), checkOut = new Date(req.body.checkOut);
  if (!String(reason || '').trim() || !(checkOut > checkIn) || dayKey(checkIn, s.timezone) !== date || checkOut > new Date())
    fail(400, 'Give a reason and valid past times on that date');
  const filter = { userId: u._id, attendanceDate: date };
  const before = await Attendance.findOne(filter);
  const record = await Attendance.findOneAndUpdate(filter,
    { checkIn, checkOut, ...await calculate(date, checkIn, checkOut, s, u) }, { upsert: true, new: true });
  await log(req, 'CORRECT_ATTENDANCE', u._id, JSON.stringify({ reason, before, after: record }));
  notifyAdmins(record, u.branch);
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

r.get('/branches', superOnly, async (req, res) => res.json(await listBranches()));
r.post('/branches', superOnly, async (req, res) => {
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
r.put('/branches/:name', superOnly, async (req, res) => {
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
    await User.updateMany({ branch: oldBranch }, { branch: nextBranch });
    await User.updateMany({ branches: oldBranch }, { $set: { 'branches.$[el]': nextBranch } }, { arrayFilters: [{ el: oldBranch }] });
  }
  await log(req, 'UPDATE_BRANCH', undefined, JSON.stringify({ from: oldBranch, to: nextBranch, latitude, longitude, radius }));
  res.json(await listBranches());
});
r.delete('/branches/:name', superOnly, async (req, res) => {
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
r.put('/settings', superOnly, async (req, res) => {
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
export default r;
