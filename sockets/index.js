import { Server } from 'socket.io';
import { parse } from 'cookie';
import { userFromToken } from '../middleware/index.js';
let io;
export function initSockets(server) {
  io = new Server(server, { cors: { origin: String(process.env.CLIENT_ORIGIN || '').replace(/\/+$/, ''), credentials: true } });
  io.use(async (socket, next) => {
    const token = parse(socket.handshake.headers.cookie || '').token || socket.handshake.auth?.token;
    const user = await userFromToken(token);
    if (user?.role !== 'admin') return next(new Error('Not allowed'));
    socket.join('admins');
    setTimeout(() => socket.disconnect(true), 15 * 60e3).unref(); // forces re-authentication
    next();
  });
}
// Only a signal; the dashboard refetches through the protected API
export const notifyAdmins = x => io?.to('admins').emit('attendance:changed', { userId: x.userId });
