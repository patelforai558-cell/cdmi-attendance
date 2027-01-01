import { Router } from 'express';
import * as wa from '@simplewebauthn/server';
import { User, Credential, Attendance } from '../models/index.js';
import { auth, branchLocationOnly, fail, getClientIP, coordsFromReq, checkBranchLocation, checkBranchIP } from '../middleware/index.js';
import { getSettings, dayKey, calculate } from '../services/attendance.js';
import { notifyAdmins } from '../sockets/index.js';

const r = Router();
r.use(auth('employee'));
const rpID = () => process.env.RP_ID;
const expected = c => ({ expectedChallenge: c, expectedOrigin: String(process.env.CLIENT_ORIGIN || '').replace(/\/+$/, ''), expectedRPID: rpID(), requireUserVerification: true });
const save = (user, value, action) => User.updateOne({ _id: user._id }, { challenge: { value, action, expires: new Date(Date.now() + 120000) } });
// Atomic read-and-delete: each challenge works once
async function take(user, action) {
  const old = await User.findOneAndUpdate({ _id: user._id, 'challenge.action': action }, { $unset: { challenge: 1 } });
  if (!old || old.challenge.expires < new Date()) fail(400, 'Request expired, try again');
  return old.challenge.value;
}

// Reverse-geocode the employee's actual punch GPS coordinates (never the branch coordinates)
async function resolveLocationName(lat, lng) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18&addressdetails=1`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'CDMI-Attendance-System/1.0' },
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return '';
    const data = await res.json();
    const addr = data?.address || {};
    const parts = [
      addr.amenity || addr.building || addr.road,
      addr.neighbourhood || addr.suburb || addr.quarter || addr.residential || addr.village,
      addr.city || addr.town || addr.county || addr.state_district
    ].filter(Boolean);
    const unique = [...new Set(parts.map(p => String(p).trim()))];
    if (unique.length) return unique.slice(0, 3).join(', ');
    if (data?.display_name) return String(data.display_name).split(',').slice(0, 3).map(p => p.trim()).filter(Boolean).join(', ');
    return '';
  } catch {
    return '';
  }
}

// The first passkey can be enrolled once; replacing it needs an admin reset
r.post('/passkey/register/options', branchLocationOnly, async (req, res) => {
  if (await Credential.exists({ userId: req.user._id })) fail(409, 'Already registered; ask the admin to reset it');
  const options = await wa.generateRegistrationOptions({
    rpName: 'Attendance', rpID: rpID(), userName: req.user.email, userID: Buffer.from(req.user.id),
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' }
  });
  await save(req.user, options.challenge, 'register');
  res.json(options);
});
r.post('/passkey/register/verify', branchLocationOnly, async (req, res) => {
  const challenge = await take(req.user, 'register');
  const out = await wa.verifyRegistrationResponse({ response: req.body, ...expected(challenge) }).catch(e => fail(400, e.message));
  if (!out.verified) fail(400, 'Verification failed');
  if (await Credential.exists({ userId: req.user._id })) fail(409, 'Already registered');
  const { credential: c, credentialDeviceType, credentialBackedUp } = out.registrationInfo;
  await Credential.create({ userId: req.user._id, credentialID: c.id, publicKey: Buffer.from(c.publicKey),
    counter: c.counter, transports: c.transports, deviceType: credentialDeviceType, backedUp: credentialBackedUp });
  res.json({ verified: true });
});

const action = a => ['in', 'out'].includes(a) ? a : fail(404, 'Unknown action');
r.post('/punch/:action/options', branchLocationOnly, async (req, res) => {
  const a = action(req.params.action);
  const creds = await Credential.find({ userId: req.user._id });
  if (!creds.length) fail(400, 'Register your passkey first');
  const options = await wa.generateAuthenticationOptions({ rpID: rpID(), userVerification: 'required',
    allowCredentials: creds.map(c => ({ id: c.credentialID, transports: c.transports })) });
  await save(req.user, options.challenge, a);
  res.json(options);
});
r.post('/punch/:action/verify', branchLocationOnly, async (req, res) => {
  const a = action(req.params.action);
  const challenge = await take(req.user, a);
  const c = await Credential.findOne({ userId: req.user._id, credentialID: String(req.body.id) });
  if (!c) fail(400, 'Unknown passkey');
  const out = await wa.verifyAuthenticationResponse({ response: req.body, ...expected(challenge),
    credential: { id: c.credentialID, publicKey: new Uint8Array(c.publicKey), counter: c.counter, transports: c.transports }
  }).catch(e => fail(400, e.message));
  if (!out.verified) fail(400, 'Verification failed');
  await c.updateOne({ counter: out.authenticationInfo.newCounter });

  const s = await getSettings(), now = new Date(), key = dayKey(now, s.timezone), ip = getClientIP(req);
  const resolvedName = req.branchLocation?.lat !== undefined
    ? await resolveLocationName(req.branchLocation.lat, req.branchLocation.lng)
    : '';
  const locPoint = req.branchLocation?.lat !== undefined
    ? {
        ...(resolvedName ? { name: resolvedName } : {}),
        lat: req.branchLocation.lat,
        lng: req.branchLocation.lng,
        accuracy: req.branchLocation.accuracy,
        distance: req.branchLocation.distance
      }
    : undefined;
  const filter = { userId: req.user._id, attendanceDate: key };
  let record;
  if (a === 'in') {
    record = await Attendance.create({
      ...filter,
      checkIn: now,
      checkInIP: ip,
      ...(locPoint ? { checkInLocation: locPoint } : {}),
      ...await calculate(key, now, null, s, req.user)
    }).catch(e => e.code === 11000 ? fail(409, 'Attendance already exists for today') : Promise.reject(e));
  } else {
    const open = await Attendance.findOne({ ...filter, checkIn: { $ne: null }, checkOut: null });
    if (!open) fail(409, 'No open check-in for today');
    record = await Attendance.findOneAndUpdate({ _id: open._id, checkOut: null },
      {
        checkOut: now,
        checkOutIP: ip,
        ...(locPoint ? { checkOutLocation: locPoint } : {}),
        ...await calculate(key, open.checkIn, now, s, req.user)
      }, { new: true });
    if (!record) fail(409, 'Already checked out');
  }
  notifyAdmins(record, req.user.branch);
  res.json(record);
});

r.get('/today', async (req, res) => {
  const s = await getSettings(), now = new Date();
  const loc = req.user?.branch
    ? checkBranchLocation(req.user, s, coordsFromReq(req))
    : checkBranchIP(req.user, s, getClientIP(req));
  res.json({
    serverTime: now,
    timezone: s.timezone,
    location: loc,
    biometricRegistered: Boolean(await Credential.exists({ userId: req.user._id })),
    record: await Attendance.findOne({ userId: req.user._id, attendanceDate: dayKey(now, s.timezone) })
  });
});
r.get('/history', async (req, res) => res.json(await Attendance.find({ userId: req.user._id }).sort({ attendanceDate: -1 }).limit(366)));
export default r;
