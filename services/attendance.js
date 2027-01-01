import { DateTime } from 'luxon';
import { Settings, Attendance, User, DEFAULT_BRANCHES } from '../models/index.js';

export async function getSettings() {
  const s = await Settings.findOneAndUpdate({}, {}, { upsert: true, new: true, setDefaultsOnInsert: true });
  if (!Array.isArray(s.branchIPs)) {
    s.branchIPs = DEFAULT_BRANCHES.map(branch => ({ branch, ips: [] }));
    await s.save();
  }
  return s;
}
export const dayKey = (date, zone) => DateTime.fromJSDate(date, { zone }).toISODate();
const at = (key, time, zone) => DateTime.fromISO(`${key}T${time}`, { zone });
const minutes = (a, b) => Math.max(0, Math.floor((a - b) / 60000));
export async function isOff(key, s) {
  return s.weeklyOffDays.includes(DateTime.fromISO(key).weekday);
}
export async function calculate(key, checkIn, checkOut, s, user = null) {
  const off = await isOff(key, s);
  const startTime = user?.officeStartTime || s.officeStartTime;
  const endTime = user?.officeEndTime || s.officeEndTime;
  const start = at(key, startTime, s.timezone), end = at(key, endTime, s.timezone);
  const shiftMinutes = end > start ? minutes(end.toJSDate(), start.toJSDate()) : s.requiredWorkingMinutes;
  const required = user?.officeStartTime && user?.officeEndTime && shiftMinutes > 0 ? shiftMinutes : s.requiredWorkingMinutes;
  const halfDay = user?.officeStartTime && user?.officeEndTime && shiftMinutes > 0 ? Math.floor(shiftMinutes / 2) : s.halfDayWorkingMinutes;
  const late = !off && checkIn > start.plus({ minutes: s.gracePeriod }).toJSDate();
  const total = checkOut ? minutes(checkOut, checkIn) : 0;
  return {
    totalWorkingMinutes: total,
    lateMinutes: late ? minutes(checkIn, start.toJSDate()) : 0,
    earlyDepartureMinutes: checkOut && !off ? minutes(end.toJSDate(), checkOut) : 0,
    overtimeMinutes: off ? total : Math.max(0, total - required),
    status: !checkOut ? 'present' : total >= required ? 'full-day'
      : total >= halfDay ? 'half-day' : 'absent'
  };
}
// Closes out yesterday; safe to run repeatedly
export async function processYesterday() {
  const s = await getSettings();
  const day = DateTime.now().setZone(s.timezone).minus({ days: 1 });
  const key = day.toISODate();
  await Attendance.updateMany({ attendanceDate: { $lte: key }, status: 'present', checkOut: null }, { status: 'missed-checkout' });
  if (await isOff(key, s)) return;
  // Skip the day an account was created; absent marking starts the next calendar day
  const users = await User.find({ role: 'employee', isActive: true, createdAt: { $lt: day.startOf('day').toJSDate() } });
  for (const u of users) await Attendance.updateOne({ userId: u._id, attendanceDate: key },
    { $setOnInsert: { status: 'absent' } }, { upsert: true });
}
