import { Router } from 'express';
import { Position, AuditLog } from '../models/index.js';
import { auth, fail } from '../middleware/index.js';

const r = Router();
r.use(auth());

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// All authenticated roles can read positions for the Success Placed dropdown
r.get('/', async (req, res) => {
  res.json(await Position.find().sort({ name: 1 }));
});

r.post('/', auth('superadmin'), async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) fail(400, 'Position name is required');
  if (await Position.exists({ name: new RegExp(`^${esc(name)}$`, 'i') })) {
    fail(409, `Position "${name}" already exists`);
  }
  const pos = await Position.create({ name });
  await AuditLog.create({ adminId: req.user._id, action: 'ADD_POSITION', description: name });
  res.status(201).json(pos);
});

r.put('/:id', auth('superadmin'), async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) fail(400, 'Position name is required');
  const dup = await Position.exists({ _id: { $ne: req.params.id }, name: new RegExp(`^${esc(name)}$`, 'i') });
  if (dup) fail(409, `Position "${name}" already exists`);
  const pos = await Position.findByIdAndUpdate(req.params.id, { name }, { new: true });
  if (!pos) fail(404, 'Position not found');
  await AuditLog.create({ adminId: req.user._id, action: 'UPDATE_POSITION', description: name });
  res.json(pos);
});

r.delete('/:id', auth('superadmin'), async (req, res) => {
  const removed = await Position.findByIdAndDelete(req.params.id);
  if (!removed) fail(404, 'Position not found');
  await AuditLog.create({ adminId: req.user._id, action: 'DELETE_POSITION', description: removed.name });
  res.json({ ok: true });
});

export default r;
