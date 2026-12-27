const http = require('http');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const h = http.createServer();
const s = new Server(h);
s.of('/games/search').on('connection', (c) => {
  c.onAny((e, ...a) => console.log('ANY', e, a.length, a[0] && a[0].length));
  c.on('disconnect', (r) => console.log('srv disc', r));
});
h.listen(0, () => {
  const sock = io('http://127.0.0.1:' + h.address().port + '/games/search', { transports: ['websocket'], forceNew: true });
  sock.on('connect', () => {
    const p = Array.from({ length: 2000 }, () => ({ _placeholder: true, num: 0 }));
    sock.io.engine.write('51-/games/search,' + JSON.stringify(['made:up', ...p]));
    sock.io.engine.write(Buffer.alloc(512 * 1024, 0xff));
    sock.emit('ping2');
    setTimeout(() => process.exit(0), 1000);
  });
  sock.on('disconnect', (r) => console.log('cli disc', r));
});
