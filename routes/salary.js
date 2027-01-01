import { Router } from 'express';
import ExcelJS from 'exceljs';
import { DateTime } from 'luxon';
import { User, Attendance, Leave, Settings, AuditLog } from '../models/index.js';
import { auth, fail } from '../middleware/index.js';
import { getSettings } from '../services/attendance.js';

const r = Router();
r.use(auth('superadmin'));

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const branchRegex = b => new RegExp(`^${esc(b)}$`, 'i');

export function normalizeMonthHolidays(dates, month) {
  if (!Array.isArray(dates) || !MONTH_RE.test(String(month || ''))) return [];
  const prefix = `${month}-`;
  const set = new Set();
  for (const raw of dates) {
    const d = String(raw || '').trim();
    if (!DATE_RE.test(d) || !d.startsWith(prefix)) continue;
    const dt = DateTime.fromISO(d).startOf('day');
    if (!dt.isValid || dt.toISODate() !== d) continue;
    if (dt.weekday === 7) continue; // Sundays are already weekly off
    set.add(d);
  }
  return [...set].sort();
}

async function getHolidaysForMonth(month) {
  const s = await getSettings();
  return normalizeMonthHolidays(s.paidHolidays || [], month);
}

export function getMonthWorkingDays(month) {
  const start = DateTime.fromISO(`${month}-01`).startOf('day');
  const daysInMonth = start.daysInMonth;
  let sundaysInMonth = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    if (start.set({ day: d }).weekday === 7) sundaysInMonth++;
  }
  const workingDays = Math.max(1, daysInMonth - sundaysInMonth);
  return { daysInMonth, sundaysInMonth, workingDays };
}
const adminBranches = u => {
  const arr = Array.isArray(u?.branches) && u.branches.length
    ? u.branches
    : u?.branch ? [u.branch] : [];
  return [...new Set(arr.map(b => String(b).trim()).filter(Boolean))];
};

function hhmmToMinutes(hhmm, fallback) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// Expand approved leave date ranges into YYYY-MM-DD strings inside the given month
// Excludes Sundays (weekly off) and official paid holidays so there is never a double deduction.
function leaveDatesInMonth(leaves, month, holidaySet = new Set()) {
  const dates = new Set();
  const monthStart = DateTime.fromISO(`${month}-01`);
  const monthEnd = monthStart.endOf('month').startOf('day');
  for (const lv of leaves) {
    let cur = DateTime.fromISO(lv.fromDate).startOf('day');
    const end = DateTime.fromISO(lv.toDate).startOf('day');
    if (!cur.isValid || !end.isValid) continue;
    if (cur < monthStart) cur = monthStart;
    const stop = end > monthEnd ? monthEnd : end;
    while (cur <= stop) {
      const iso = cur.toISODate();
      if (cur.weekday !== 7 && !holidaySet.has(iso)) dates.add(iso);
      cur = cur.plus({ days: 1 });
    }
  }
  return dates;
}

export function computeEmployeeSalary(user, records, approvedLeaves, month, holidayList = [], timezone = 'Asia/Kolkata') {
  const { daysInMonth, sundaysInMonth, workingDays } = getMonthWorkingDays(month);
  const holidays = normalizeMonthHolidays(holidayList, month);
  const holidaySet = new Set(holidays);
  const createdDateKey = user?.createdAt
    ? DateTime.fromJSDate(new Date(user.createdAt), { zone: timezone }).toISODate()
    : null;
  const monthlySalary = Math.max(0, Number(user.monthlySalary) || 0);
  const perDaySalary = monthlySalary / workingDays;

  const startMin = hhmmToMinutes(user.officeStartTime || '08:00', 480);
  const endMin = hhmmToMinutes(user.officeEndTime || '20:00', 1200);
  const shiftMinutes = endMin > startMin ? endMin - startMin : 720;
  const perMinuteSalary = shiftMinutes > 0 ? perDaySalary / shiftMinutes : 0;

  const leaveDates = leaveDatesInMonth(approvedLeaves, month, holidaySet);

  let fullDays = 0;
  let halfDays = 0;
  let absentDays = 0;
  let missedCheckouts = 0;
  const missedCheckoutDates = [];
  let presentToday = 0;
  let lateMinutes = 0;
  let earlyMinutes = 0;
  let totalWorkingMinutes = 0;

  for (const rec of records) {
    totalWorkingMinutes += rec.totalWorkingMinutes || 0;
    earlyMinutes += rec.earlyDepartureMinutes || 0;

    const isSunday = DateTime.fromISO(rec.attendanceDate).weekday === 7;
    const isHoliday = holidaySet.has(rec.attendanceDate);
    const isCreatedDay = Boolean(createdDateKey && rec.attendanceDate === createdDateKey);

    // Official paid holiday: zero deduction (absent, missed-checkout, half-day, or late)
    if (isHoliday) {
      if (rec.status === 'full-day') fullDays++;
      else if (rec.status === 'present') presentToday++;
      continue;
    }

    lateMinutes += rec.lateMinutes || 0;

    if (rec.status === 'full-day') {
      fullDays++;
    } else if (rec.status === 'present') {
      presentToday++;
    } else if (rec.status === 'half-day') {
      halfDays++;
    } else if (rec.status === 'absent') {
      if (!isSunday && !isCreatedDay && !leaveDates.has(rec.attendanceDate)) absentDays++;
    } else if (rec.status === 'missed-checkout') {
      if (!isSunday && !isCreatedDay && !leaveDates.has(rec.attendanceDate)) {
        missedCheckouts++;
        missedCheckoutDates.push(rec.attendanceDate);
      }
    }
  }

  missedCheckoutDates.sort();
  const leaveDays = leaveDates.size;
  const absentTotalDays = absentDays + missedCheckouts;

  const pureAbsentDeduction = absentDays * perDaySalary;
  const missedCheckoutDeduction = missedCheckouts * perDaySalary;
  const absentDeduction = absentTotalDays * perDaySalary;
  const halfDayDeduction = halfDays * 0.5 * perDaySalary;
  const leaveDeduction = leaveDays * perDaySalary;
  const lateDeduction = lateMinutes * perMinuteSalary;

  const totalDeductions = absentDeduction + halfDayDeduction + leaveDeduction + lateDeduction;
  const netSalary = Math.max(0, Math.round(monthlySalary - totalDeductions));

  return {
    userId: user._id,
    employeeId: user.employeeId,
    fullName: user.fullName,
    role: user.role,
    branch: user.branch || '',
    branches: user.branches || [],
    officeStartTime: user.officeStartTime || '08:00',
    officeEndTime: user.officeEndTime || '20:00',
    shiftMinutes,
    month,
    daysInMonth,
    sundaysInMonth,
    workingDays,
    holidays,
    holidayCount: holidays.length,
    monthlySalary: round2(monthlySalary),
    perDaySalary: round2(perDaySalary),
    perMinuteSalary: round2(perMinuteSalary),
    fullDays,
    presentToday,
    halfDays,
    absentDays,
    missedCheckouts,
    missedCheckoutDates,
    leaveDays,
    totalWorkingMinutes,
    lateMinutes,
    earlyMinutes,
    pureAbsentDeduction: round2(pureAbsentDeduction),
    missedCheckoutDeduction: round2(missedCheckoutDeduction),
    absentDeduction: round2(absentDeduction),
    halfDayDeduction: round2(halfDayDeduction),
    leaveDeduction: round2(leaveDeduction),
    lateDeduction: round2(lateDeduction),
    totalDeductions: round2(totalDeductions),
    netSalary
  };
}

async function buildPayroll(reqUser, month, requestedBranch) {
  const userFilter = { role: 'employee' };
  if (requestedBranch) userFilter.branch = branchRegex(requestedBranch);

  const [users, settings] = await Promise.all([
    User.find(userFilter).sort({ fullName: 1 }),
    getSettings()
  ]);
  const holidays = normalizeMonthHolidays(settings.paidHolidays || [], month);
  const tz = settings.timezone || 'Asia/Kolkata';
  if (!users.length) return { rows: [], holidays };
  const userIds = users.map(u => u._id);

  const monthStart = `${month}-01`;
  const monthEnd = DateTime.fromISO(`${month}-01`).endOf('month').toISODate();

  const [records, leaves] = await Promise.all([
    Attendance.find({
      userId: { $in: userIds },
      attendanceDate: { $gte: monthStart, $lte: monthEnd }
    }),
    Leave.find({
      userId: { $in: userIds },
      status: 'approved',
      fromDate: { $lte: monthEnd },
      toDate: { $gte: monthStart }
    })
  ]);

  const recMap = new Map();
  for (const rec of records) {
    const k = String(rec.userId);
    if (!recMap.has(k)) recMap.set(k, []);
    recMap.get(k).push(rec);
  }
  const lvMap = new Map();
  for (const lv of leaves) {
    const k = String(lv.userId);
    if (!lvMap.has(k)) lvMap.set(k, []);
    lvMap.get(k).push(lv);
  }

  return {
    holidays,
    rows: users.map(u =>
      computeEmployeeSalary(u, recMap.get(String(u._id)) || [], lvMap.get(String(u._id)) || [], month, holidays, tz)
    )
  };
}

async function resolveMonth(qMonth) {
  if (qMonth && MONTH_RE.test(String(qMonth))) return String(qMonth);
  const s = await getSettings();
  return DateTime.now().setZone(s.timezone).toFormat('yyyy-MM');
}

r.get('/holidays', async (req, res) => {
  const month = await resolveMonth(req.query.month);
  const holidays = await getHolidaysForMonth(month);
  res.json({ month, holidays, ...getMonthWorkingDays(month) });
});

r.put('/holidays', async (req, res) => {
  const month = String(req.body?.month || '').trim();
  if (!MONTH_RE.test(month)) fail(400, 'Please select a valid month (YYYY-MM)');
  if (!Array.isArray(req.body?.dates)) fail(400, 'Holiday dates list is required');

  const holidays = normalizeMonthHolidays(req.body.dates, month);
  const s = await getSettings();
  const others = (s.paidHolidays || []).filter(d => !String(d).startsWith(`${month}-`));
  const next = [...new Set([...others, ...holidays])].sort();

  await Settings.findByIdAndUpdate(s._id, { $set: { paidHolidays: next } });
  await AuditLog.create({
    adminId: req.user._id,
    action: 'UPDATE_SALARY_HOLIDAYS',
    description: `${month}: ${holidays.length} paid holiday(s)${holidays.length ? ` (${holidays.join(', ')})` : ''}`
  });

  res.json({ month, holidays, ...getMonthWorkingDays(month) });
});

r.get('/', async (req, res) => {
  const month = await resolveMonth(req.query.month);
  const branch = String(req.query.branch || '').trim();
  const { rows, holidays } = await buildPayroll(req.user, month, branch);
  res.json({ month, holidays, ...getMonthWorkingDays(month), rows });
});

r.get('/export', async (req, res) => {
  const month = await resolveMonth(req.query.month);
  const branch = String(req.query.branch || '').trim();
  const { rows } = await buildPayroll(req.user, month, branch);

  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet(`Salary ${month}`);
  sheet.addRow([
    'Employee ID', 'Name', 'Branch', 'Monthly Salary', 'Month Days', 'Sundays', 'Working Days', 'Official Holidays (Paid)', 'Per Day Rate',
    'Full Days', 'Half Days', 'Absent', 'Missed Punch Out', 'Missed Out Dates', 'Approved Leave',
    'Late (min)',
    'Absent Deduction', 'Missed Out Deduction', 'Half-Day Deduction', 'Leave Deduction', 'Late Deduction',
    'Total Deductions', 'Net Salary'
  ]);
  for (const x of rows) {
    sheet.addRow([
      x.employeeId, x.fullName, x.branch, x.monthlySalary, x.daysInMonth, x.sundaysInMonth, x.workingDays, x.holidayCount, x.perDaySalary,
      x.fullDays + x.presentToday, x.halfDays, x.absentDays, x.missedCheckouts, x.missedCheckoutDates.join(', '), x.leaveDays,
      x.lateMinutes,
      x.pureAbsentDeduction, x.missedCheckoutDeduction, x.halfDayDeduction, x.leaveDeduction, x.lateDeduction,
      x.totalDeductions, x.netSalary
    ]);
  }
  res.attachment(`salary-${month}.xlsx`);
  await book.xlsx.write(res);
  res.end();
});

export default r;
