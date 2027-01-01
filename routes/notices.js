import { Router } from 'express';
import { DateTime } from 'luxon';
import { Notice, User, AuditLog } from '../models/index.js';
import { auth, fail } from '../middleware/index.js';
import { getSettings, dayKey } from '../services/attendance.js';

const QUICK_NOTICE_TITLE_RE = /^(Punch-In Left Reminder|Late Arrival Notice)\s*\(/i;

const r = Router();
r.use(auth());

const canSend = u => u.role === 'superadmin' || (u.role === 'admin' && Boolean(u.canSendNotice));
const adminBranches = u => {
  const arr = Array.isArray(u?.branches) && u.branches.length
    ? u.branches
    : u?.branch ? [u.branch] : [];
  return [...new Set(arr.map(b => String(b).trim().toLowerCase()).filter(Boolean))];
};

// Superadmin sees all sent notices.
// Permitted branch admin with ?box=sent sees notices they sent.
// Admin / Employee default sees notices sent to them (inbox).
r.get('/', async (req, res) => {
  if (req.user.role === 'superadmin') {
    const list = await Notice.find()
      .populate('recipientId', 'fullName employeeId role branch branches')
      .populate('senderId', 'fullName role')
      .sort({ createdAt: -1 });
    return res.json(list);
  }
  if (req.query.box === 'sent') {
    if (!canSend(req.user)) fail(403, 'Not allowed to send notices');
    const list = await Notice.find({ senderId: req.user._id })
      .populate('recipientId', 'fullName employeeId role branch branches')
      .populate('senderId', 'fullName role')
      .sort({ createdAt: -1 });
    return res.json(list);
  }
  const list = await Notice.find({ recipientId: req.user._id })
    .populate('senderId', 'fullName role')
    .sort({ createdAt: -1 });
  res.json(list);
});

r.post('/', auth('superadmin', 'admin'), async (req, res) => {
  if (!canSend(req.user)) fail(403, 'You do not have permission to send notices');
  const recipientId = String(req.body.recipientId || '').trim();
  const title = String(req.body.title || '').trim();
  const body = String(req.body.body || '').trim();
  if (!recipientId) fail(400, 'Please search and select an employee');
  if (!title) fail(400, 'Notice title is required');
  if (!body) fail(400, 'Notice message is required');
  const recipient = await User.findById(recipientId).select('fullName employeeId role branch');
  if (!recipient) fail(404, 'Selected employee not found');
  if (req.user.role === 'admin') {
    const allowed = new Set(adminBranches(req.user));
    if (recipient.role !== 'employee' || !allowed.has(String(recipient.branch || '').trim().toLowerCase())) {
      fail(403, 'You can only send notices to employees in your assigned branch(es)');
    }
  }
  const isQuickNotice = Boolean(req.body.quickNotice);
  let quickNoticeDate;
  if (isQuickNotice) {
    const s = await getSettings();
    const todayKey = dayKey(new Date(), s.timezone);
    const todayStart = DateTime.now().setZone(s.timezone).startOf('day').toJSDate();
    const todayEnd = DateTime.now().setZone(s.timezone).endOf('day').toJSDate();
    const alreadySent = await Notice.findOne({
      recipientId: recipient._id,
      $or: [
        { quickNoticeDate: todayKey },
        { createdAt: { $gte: todayStart, $lte: todayEnd }, title: QUICK_NOTICE_TITLE_RE }
      ]
    }).select('_id');
    if (alreadySent) fail(409, `Message already sent today to ${recipient.fullName}. You can send again tomorrow.`);
    quickNoticeDate = todayKey;
  }
  let notice;
  try {
    notice = await Notice.create({
      recipientId: recipient._id,
      senderId: req.user._id,
      title,
      body,
      ...(quickNoticeDate ? { quickNoticeDate } : {})
    });
  } catch (err) {
    if (err?.code === 11000 && quickNoticeDate) {
      fail(409, `Message already sent today to ${recipient.fullName}. You can send again tomorrow.`);
    }
    throw err;
  }
  await AuditLog.create({
    adminId: req.user._id,
    action: 'SEND_NOTICE',
    affectedUserId: recipient._id,
    description: `${title} -> ${recipient.employeeId}`
  });
  const populated = await Notice.findById(notice._id)
    .populate('recipientId', 'fullName employeeId role branch branches')
    .populate('senderId', 'fullName role');
  res.status(201).json(populated);
});

r.get('/unread-count', auth('admin', 'employee'), async (req, res) => {
  const count = await Notice.countDocuments({ recipientId: req.user._id, readAt: null });
  res.json({ count });
});

r.post('/mark-seen', auth('admin', 'employee'), async (req, res) => {
  await Notice.updateMany({ recipientId: req.user._id, readAt: null }, { $set: { readAt: new Date() } });
  res.json({ count: 0 });
});

r.delete('/:id', auth('superadmin', 'admin'), async (req, res) => {
  if (!canSend(req.user)) fail(403, 'Not allowed');
  const filter = req.user.role === 'superadmin'
    ? { _id: req.params.id }
    : { _id: req.params.id, senderId: req.user._id };
  const removed = await Notice.findOneAndDelete(filter);
  if (!removed) fail(404, 'Notice not found');
  await AuditLog.create({
    adminId: req.user._id,
    action: 'DELETE_NOTICE',
    affectedUserId: removed.recipientId,
    description: removed.title
  });
  res.json({ ok: true });
});

export default r;
