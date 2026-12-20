const MAX_BYTES   = 100 * 1024 * 1024;
const RETENTION_H = 24;
const ALLOWED     = ['pdf','doc','docx','ppt','pptx','xls','xlsx','txt','jpg','jpeg','png','zip'];
const KEY_RE      = /^secure_[0-9a-f-]{36}_[A-Za-z0-9._-]{1,150}$/;

const now  = () => Math.floor(Date.now() / 1000);
const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const b64  = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const rand = (n = 24) => b64(crypto.getRandomValues(new Uint8Array(n))).replace(/[+/=]/g, '').slice(0, n * 1.3 | 0);

/* ---------- password (PBKDF2, bcrypt Workers me nahi hota) ---------- */
async function derive(pw, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, k, 256));
}
async function hashPw(pw) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return b64(salt) + ':' + b64(await derive(pw, salt));
}
async function checkPw(pw, stored) {
  const [s, h] = stored.split(':');
  const a = await derive(pw, unb64(s)), b = unb64(h);
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/* ---------- rate limit (D1) ---------- */
async function blocked(env, k, max, win) {
  const r = await env.DB.prepare('SELECT COUNT(*) c FROM attempts WHERE k=? AND ts>?').bind(k, now() - win).first();
  return r.c >= max;
}
const record = (env, k) => env.DB.prepare('INSERT INTO attempts(k,ts) VALUES(?,?)').bind(k, now()).run();

async function removeFile(env, key) {
  await env.BUCKET.delete(key);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM files WHERE key=?').bind(key),
    env.DB.prepare('DELETE FROM tokens WHERE key=?').bind(key),
  ]);
}

const worker = {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    const ip = req.headers.get('cf-connecting-ip') || 'x';
    try {
      /* 1) upload shuru: settings save + upload URL */
      if (p === '/api/upload/init' && req.method === 'POST') {
        if (await blocked(env, 'up:' + ip, 20, 3600)) return json({ success: false, error: 'Too many uploads. Try again later.' }, 429);
        await record(env, 'up:' + ip);
        if (Math.random() < 0.05) ctx.waitUntil(worker.scheduled(null, env));
        const b = await req.json();
        const name = (String(b.filename || '').split(/[\\/]/).pop() || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 150);
        const ext  = name.split('.').pop().toLowerCase();
        const size = Number(b.filesize) || 0;
        if (!name || !ALLOWED.includes(ext)) return json({ success: false, error: 'File type not allowed.' }, 400);
        if (size <= 0 || size > MAX_BYTES)   return json({ success: false, error: 'Invalid file size. Max limit is 100MB.' }, 400);
        const pw = String(b.password || '');
        if (pw && (pw.length < 4 || pw.length > 72)) return json({ success: false, error: 'Password must be between 4 and 72 characters.' }, 400);
        const expire = b.expire_after_download !== false;
        const show   = pw ? true : b.show_page !== false;
        const isPublic = !pw && b.is_public === true;
        const key = 'secure_' + crypto.randomUUID() + '_' + name;
        const tok = rand(32);
        await env.DB.prepare('INSERT INTO files(key,name,size,pw_hash,expire,show_page,upload_token,created_at,is_public) VALUES(?,?,?,?,?,?,?,?,?)')
          .bind(key, name, size, pw ? await hashPw(pw) : null, expire ? 1 : 0, show ? 1 : 0, tok, now(), isPublic ? 1 : 0).run();
        return json({
          success: true,
          uploadUrl: `/api/upload/put?key=${encodeURIComponent(key)}&t=${tok}`,
          downloadUrl: `${url.origin}/droponce/d.html?key=${encodeURIComponent(key)}`,
          expire_after_download: expire, show_page: show, protected: !!pw, is_public: isPublic,
        });
      }

      /* 2) file R2 me upload (Worker ke through) */
      if (p === '/api/upload/put' && req.method === 'PUT') {
        const key = url.searchParams.get('key') || '', t = url.searchParams.get('t') || '';
        if (!KEY_RE.test(key)) return json({ success: false, error: 'Invalid link' }, 400);
        const row = await env.DB.prepare('SELECT size,upload_token,created_at FROM files WHERE key=?').bind(key).first();
        if (!row || row.upload_token !== t || now() - row.created_at > 3600) return json({ success: false, error: 'Upload not allowed.' }, 403);
        const len = Number(req.headers.get('content-length') || 0);
        if (!len || len > row.size || len > MAX_BYTES) return json({ success: false, error: 'Size mismatch.' }, 400);
        await env.BUCKET.put(key, req.body);
        await env.DB.prepare("UPDATE files SET upload_token='' WHERE key=?").bind(key).run();   // token dobara use nahi hoga
        return json({ success: true });
      }

      /* 3) file ki info (download page + polling) */
      if (p === '/api/info' && req.method === 'GET') {
        const key = url.searchParams.get('key') || '';
        if (!KEY_RE.test(key)) return json({ success: false, error: 'Invalid link' }, 400);
        if (await blocked(env, 'info:' + ip, 600, 3600)) return json({ success: false }, 429);
        await record(env, 'info:' + ip);
        const row = await env.DB.prepare('SELECT name,size,pw_hash,expire,show_page FROM files WHERE key=?').bind(key).first();
        const obj = row ? await env.BUCKET.head(key) : null;
        if (!obj) { if (row) await env.DB.prepare('DELETE FROM files WHERE key=? AND upload_token=\'\'').bind(key).run(); return json({ success: true, exists: false }); }
        return json({ success: true, exists: true, name: row.name, size: obj.size,
          protected: !!row.pw_hash, expire: !!row.expire, show_page: !!row.show_page });
      }

      /* 4) download button: password check -> single-use token */
      if (p === '/api/start' && req.method === 'POST') {
        const b = await req.json();
        const key = String(b.key || '');
        if (!KEY_RE.test(key)) return json({ success: false, error: 'Invalid link' }, 400);
        if (await blocked(env, 'start:' + ip, 30, 3600)) return json({ success: false, error: 'Too many requests. Try again later.' }, 429);
        await record(env, 'start:' + ip);
        const row = await env.DB.prepare('SELECT pw_hash FROM files WHERE key=?').bind(key).first();
        if (!row || !(await env.BUCKET.head(key))) return json({ success: false, error: 'This file is no longer available.' }, 404);
        if (row.pw_hash) {
          if (await blocked(env, 'pw:' + key + ':' + ip, 6, 900) || await blocked(env, 'pwk:' + key, 50, 3600))
            return json({ success: false, error: 'Too many incorrect attempts. Please wait 15 minutes and try again.' }, 429);
          const pw = String(b.password || '');
          if (!pw) return json({ success: false, error: 'Please enter the password.', code: 'bad_password' }, 400);
          if (!(await checkPw(pw, row.pw_hash))) {
            await record(env, 'pw:' + key + ':' + ip); await record(env, 'pwk:' + key);
            return json({ success: false, error: 'Incorrect password. Please try again.', code: 'bad_password' }, 403);
          }
        }
        const token = rand(32);
        await env.DB.prepare('INSERT INTO tokens(token,key,exp) VALUES(?,?,?)').bind(token, key, now() + 120).run();
        return json({ success: true, url: '/api/file?token=' + token });
      }

      /* 5) asli download (token ek hi baar chalta hai) */
      if (p === '/api/file' && req.method === 'GET') {
        const token = url.searchParams.get('token') || '';
        const t = await env.DB.prepare('SELECT key,exp FROM tokens WHERE token=?').bind(token).first();
        await env.DB.prepare('DELETE FROM tokens WHERE token=?').bind(token).run();
        if (!t || t.exp < now()) return new Response('Link expired.', { status: 410 });
        const row = await env.DB.prepare('SELECT name,expire FROM files WHERE key=?').bind(t.key).first();
        const obj = row && await env.BUCKET.get(t.key);
        if (!obj) return new Response('File not available.', { status: 404 });
        const headers = new Headers({
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="${row.name}"`,
          'content-length': String(obj.size),
          'cache-control': 'no-store', 'x-robots-tag': 'noindex',
        });
        if (!row.expire) return new Response(obj.body, { headers });
        // one-time: poori file bhej ke hi delete (beech me cancel hua to file bachi rehti hai)
        const { readable, writable } = new FixedLengthStream(obj.size);
        ctx.waitUntil(obj.body.pipeTo(writable).then(() => removeFile(env, t.key)).catch(() => {}));
        return new Response(readable, { headers });
      }

      /* Public file directory */
      if (p === '/api/public-files' && req.method === 'GET') {
        if (await blocked(env, 'public:' + ip, 120, 3600)) {
          return json({ success: false, error: 'Too many requests. Try again later.' }, 429);
        }
        await record(env, 'public:' + ip);
        const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
        const { results } = await env.DB.prepare(`
          SELECT key, name, size, created_at
          FROM files
          WHERE is_public = 1
            AND pw_hash IS NULL
            AND upload_token = ''
            AND name LIKE ?
          ORDER BY created_at DESC
          LIMIT 100
        `).bind('%' + q + '%').all();
        const files = await Promise.all(results.map(async (file) => {
          const object = await env.BUCKET.head(file.key);
          if (!object) return null;
          return {
            name: file.name,
            size: object.size,
            uploaded: file.created_at,
            downloadUrl: '/droponce/d.html?key=' + encodeURIComponent(file.key),
          };
        }));
        return json({ success: true, files: files.filter(Boolean) });
      }

      /* tips list (D1 se) */
      if (p === '/api/tips' && req.method === 'GET') {
        const { results } = await env.DB
          .prepare('SELECT id, category_slug, badge, title, description, steps_html FROM tips ORDER BY id ASC')
          .all();
        return new Response(JSON.stringify(results), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'public, max-age=60',
          },
        });
      }

      return json({ success: false, error: 'Not found' }, 404);
    } catch (e) {
      console.error(e);
      return json({ success: false, error: 'Server error' }, 500);
    }
  },

  async scheduled(_e, env) {
    const cutoff = now() - RETENTION_H * 3600;
    const { results } = await env.DB.prepare('SELECT key FROM files WHERE created_at<?').bind(cutoff).all();
    for (const r of results) await removeFile(env, r.key);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM tokens WHERE exp<?').bind(now()),
      env.DB.prepare('DELETE FROM attempts WHERE ts<?').bind(now() - 86400),
    ]);
  },
};


export const onRequest = (c) => worker.fetch(c.request, c.env, { waitUntil: c.waitUntil.bind(c) });
