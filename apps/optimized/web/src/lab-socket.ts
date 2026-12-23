import { ref } from 'vue';

/** Whether the Performance Lab is currently keeping the application offline. */
export const blocked = ref(false);
export const socketTraffic = { bytes: 0 };

const sockets = new Set<WebSocket>();

const bytesOf = (data: unknown) => (typeof data === 'string' ? new Blob([data]).size : 0);

export function openSocket(url: string): WebSocket {
  if (blocked.value) throw new Error('Disconnected by the Performance Lab');
  const socket = new WebSocket(url);
  sockets.add(socket);
  socket.addEventListener('close', () => sockets.delete(socket));
  socket.addEventListener('message', ({ data }) => (socketTraffic.bytes += bytesOf(data)));
  const send = socket.send.bind(socket);
  socket.send = (data) => {
    socketTraffic.bytes += bytesOf(data);
    send(data);
  };
  return socket;
}

export function cutConnections(): void {
  blocked.value = true;
  for (const socket of sockets) socket.close();
}

export function allowConnections(): void {
  blocked.value = false;
  // Browsers fire this event when connectivity returns. The client reconnects at once.
  window.dispatchEvent(new Event('online'));
}
