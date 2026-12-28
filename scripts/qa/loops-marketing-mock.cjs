/* Temporary staging-only provider + SMTP sink. No external network calls.
 * Run on isolated Docker network with both fixed aliases. Never expose ports.
 */
const http = require('node:http');
const net = require('node:net');
const { randomUUID } = require('node:crypto');

const users = new Set(
  (process.env.QA_USER_IDS || '')
    .split(',')
    .filter(Boolean)
    .map((id) => `zenlot-staging:${id}`),
);
if (
  users.size < 1 ||
  users.size > 2 ||
  [...users].some((id) => !/^zenlot-staging:[0-9a-f-]{36}$/.test(id))
)
  process.exit(2);
const lists = ['staging-test-product', 'staging-test-tips'];
const contacts = new Map();
const counts = { create: 0, update: 0, delete: 0, rejects: 0 };
const mail = [];
const auth = (req) =>
  req.headers.authorization === 'Bearer synthetic-test-only';
const json = (res, code, body) => {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
};
const fail = (res, code = 400) => {
  counts.rejects++;
  json(res, code, { success: false });
};
const readBody = async (req) => {
  let chunks = '';
  for await (const chunk of req) {
    chunks += chunk;
    if (chunks.length > 8192) throw new Error('oversize');
  }
  return JSON.parse(chunks);
};

const server = http.createServer(async (req, res) => {
  try {
    if (!auth(req)) return fail(res, 401);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/__qa/state' && req.method === 'GET') {
      return json(res, 200, {
        counts,
        contacts: [...contacts.values()].map(
          ({ userId, id, subscribed, mailingLists }) => ({
            userId,
            id,
            subscribed,
            mailingLists,
          }),
        ),
        mail,
      });
    }
    if (url.pathname === '/__qa/revoke' && req.method === 'POST') {
      const body = await readBody(req),
        c = contacts.get(body.userId);
      if (!c || !users.has(body.userId)) return fail(res, 404);
      if (body.scope === 'global') c.subscribed = false;
      else if (body.scope === 'deleted') contacts.delete(body.userId);
      else if (lists.includes(body.scope)) c.mailingLists[body.scope] = false;
      else return fail(res);
      return json(res, 200, { success: true });
    }
    if (url.pathname === '/api/v1/contacts/find' && req.method === 'GET') {
      const id = url.searchParams.get('userId'),
        email = url.searchParams.get('email');
      if (id && !users.has(id)) return fail(res, 403);
      if (email && !email.endsWith('@example.invalid')) return fail(res, 403);
      return json(
        res,
        200,
        [...contacts.values()].filter(
          (c) => c.userId === id || c.email === email,
        ),
      );
    }
    const body = await readBody(req),
      id = body.userId;
    if (!users.has(id)) return fail(res, 403);
    if (url.pathname === '/api/v1/contacts/create' && req.method === 'POST') {
      if (contacts.has(id)) return json(res, 409, { success: false });
      if (
        typeof body.email !== 'string' ||
        !body.email.endsWith('@example.invalid') ||
        body.subscribed !== true ||
        !lists.every((key) => typeof body.mailingLists?.[key] === 'boolean') ||
        Object.keys(body.mailingLists).some((key) => !lists.includes(key))
      )
        return fail(res);
      const contact = {
        id: randomUUID(),
        userId: id,
        email: body.email,
        subscribed: true,
        mailingLists: { ...body.mailingLists },
      };
      contacts.set(id, contact);
      counts.create++;
      return json(res, 200, { success: true, id: contact.id });
    }
    if (url.pathname === '/api/v1/contacts/update' && req.method === 'PUT') {
      const c = contacts.get(id);
      if (
        !c ||
        body.email !== undefined ||
        body.subscribed === true ||
        Object.entries(body.mailingLists || {}).some(
          ([k, v]) => !lists.includes(k) || v !== false,
        )
      )
        return fail(res);
      if (body.subscribed === false) c.subscribed = false;
      Object.assign(c.mailingLists, body.mailingLists);
      counts.update++;
      return json(res, 200, { success: true, id: c.id });
    }
    if (url.pathname === '/api/v1/contacts/delete' && req.method === 'POST') {
      contacts.delete(id);
      counts.delete++;
      return json(res, 200, { success: true });
    }
    fail(res, 404);
  } catch {
    fail(res);
  }
});
server.listen(8787, '0.0.0.0');

// Tiny SMTP sink, rejects any recipient except the synthetic support mailbox
// and any sender except the dedicated synthetic adapter. Stores metadata only.
net
  .createServer((socket) => {
    let buf = '',
      data = false,
      message = '',
      from = false,
      rcpt = false;
    const reply = (line) => socket.write(line + '\r\n');
    socket.setTimeout(15000, () => socket.destroy());
    reply('220 zenlot-loops-mail-mock ESMTP');
    socket.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 65536) {
        socket.destroy();
        return;
      }
      let at;
      while ((at = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 2);
        if (data) {
          if (line === '.') {
            const match = message
              .split('\r\n\r\n', 1)[0]
              .replace(/\r\n[ \t]+/g, ' ')
              .match(
                /^Subject:\s*[^\r\n]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/im,
              );
            if (!match || mail.length >= 20) {
              reply('550 invalid synthetic subject');
              counts.rejects++;
            } else {
              mail.push({
                requestId: match[1],
                recipient: 'support@marketing.test',
              });
              reply('250 stored');
            }
            data = false;
            message = '';
            from = rcpt = false;
          } else {
            message += line + '\r\n';
            if (message.length > 65536) {
              socket.destroy();
              return;
            }
          }
        } else if (/^EHLO |^HELO /i.test(line)) {
          reply('250-marketing-test');
          reply('250 SIZE 65536');
        } else if (
          /^MAIL FROM:<zenlot-test@marketing\.test>(?:\s|$)/i.test(line)
        ) {
          from = true;
          rcpt = false;
          reply('250 ok');
        } else if (
          /^RCPT TO:<support@marketing\.test>(?:\s|$)/i.test(line) &&
          from &&
          !rcpt
        ) {
          rcpt = true;
          reply('250 ok');
        } else if (/^DATA$/i.test(line) && from && rcpt) {
          data = true;
          reply('354 message follows');
        } else if (/^RSET$/i.test(line)) {
          from = rcpt = false;
          reply('250 ok');
        } else if (/^NOOP$/i.test(line)) reply('250 ok');
        else if (/^QUIT$/i.test(line)) {
          reply('221 bye');
          socket.end();
        } else {
          counts.rejects++;
          reply('550 synthetic addresses only');
        }
      }
    });
    socket.on('error', () => {});
  })
  .listen(1025, '0.0.0.0');
console.log('Synthetic Loops/SMTP mock ready');
