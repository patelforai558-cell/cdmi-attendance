import { Server } from 'socket.io';
import { parse } from 'cookie';
import { userFromToken } from '../middleware/index.js';
let io;
export function initSockets(server) {
  io = new Server(server, { cors: { origin: String(process.env.CLIENT_ORIGIN || '').replace(/\/+$/, ''), credentials: true } });
  io.use(async (socket, next) => {
    const token = parse(socket.handshake.headers.cookie || '').token || socket.handshake.auth?.token;
    const user = await userFromToken(token);
    if (!user || !['superadmin', 'admin'].includes(user.role)) return next(new Error('Not allowed'));
    if (user.role === 'superadmin') socket.join('superadmins');
    else {
      const list = Array.isArray(user.branches) && user.branches.length
        ? user.branches
        : user.branch ? [user.branch] : [];
      for (const b of list) {
        socket.join(`branch:${String(b).trim().toLowerCase()}`);
      }
    }
    setTimeout(() => socket.disconnect(true), 15 * 60e3).unref(); // forces re-authentication
    next();
  });
}
// Only a signal; the dashboard refetches through the protected API
export const notifyAdmins = (x, branch) => {
  if (!io) return;
  const payload = { userId: x.userId };
  io.to('superadmins').emit('attendance:changed', payload);
  if (branch) io.to(`branch:${String(branch).trim().toLowerCase()}`).emit('attendance:changed', payload);
};
