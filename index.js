// Membuka Discord web di Chromium headless, masuk voice channel, menonton share screen,
// lalu menyiarkan layar browser sebagai MJPEG ke halaman web di PORT.
const express = require('express');
const puppeteer = require('puppeteer-core');

const PORT = process.env.PORT || 3000;
const { TOKEN, GUILD_ID, CHANNEL_ID } = process.env;
// Atur lewat variable Railway: SELF_MUTE (default true), SELF_DEAFEN (default false).
const flag = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const ACTIONS = [];
if (flag(process.env.SELF_DEAFEN, false)) ACTIONS.push('Deafen');
if (flag(process.env.SELF_MUTE, true)) ACTIONS.push('Mute');
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const W = 1280, H = 720;

const app = express();
const clients = new Set();
let lastFrame = null;
let status = 'memulai...';
let lastLogged = '';
setInterval(() => { if (status !== lastLogged) { lastLogged = status; console.log('Status:', status); } }, 1000).unref();

app.get('/', (req, res) => {
  res.type('html').send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Stream Viewer</title>
<style>html,body{margin:0;height:100%;background:#000;color:#aaa;font:14px sans-serif}
img{width:100vw;height:100vh;object-fit:contain;display:block}
#s{position:fixed;left:8px;bottom:8px;background:#000a;padding:4px 8px;border-radius:4px}</style>
<img src="/stream"><div id=s>memuat...</div>
<script>setInterval(()=>fetch('/status').then(r=>r.text()).then(t=>s.textContent=t),2000)</script>`);
});
app.get('/status', (req, res) => res.send(status));
app.get('/health', (req, res) => res.send('ok'));
app.get('/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  clients.add(res);
  if (lastFrame) send(res, lastFrame);
  req.on('close', () => clients.delete(res));
});
function send(res, buf) {
  res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
  res.write(buf);
  res.write('\r\n');
}
function broadcast(buf) {
  lastFrame = buf;
  for (const c of clients) send(c, buf);
}
app.listen(PORT, '0.0.0.0', () => console.log(`Web server aktif di port ${PORT}`));
// Screencast hanya mengirim frame saat halaman berubah; ulangi frame terakhir agar koneksi tidak putus.
setInterval(() => { if (lastFrame) broadcast(lastFrame); }, 3000).unref();

// Video stream dibuat memenuhi viewport agar yang tersiar hanya videonya.
const CSS = `video{position:fixed!important;top:0;left:0;width:100vw!important;height:100vh!important;
z-index:2147483647!important;background:#000;object-fit:contain!important}`;

async function clickByText(page, texts) {
  return page.evaluate((texts) => {
    for (const b of document.querySelectorAll('button,[role=button]')) {
      const t = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
      if (texts.some((x) => t === x || t.startsWith(x))) { b.click(); return t; }
    }
    return null;
  }, texts);
}

async function run() {
  if (!TOKEN || !GUILD_ID || !CHANNEL_ID) {
    status = 'TOKEN, GUILD_ID, atau CHANNEL_ID belum diisi';
    console.error(status);
    return;
  }
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM_PATH,
    headless: 'new',
    defaultViewport: { width: W, height: H },
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=en-US', '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows', `--window-size=${W},${H}`],
  });
  browser.on('disconnected', () => { console.error('Browser tertutup, keluar.'); process.exit(1); });
  const page = await browser.newPage();
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

  const cdp = await page.createCDPSession();
  cdp.on('Page.screencastFrame', async (f) => {
    broadcast(Buffer.from(f.data, 'base64'));
    try { await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }); } catch {}
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: W, maxHeight: H });

  status = 'login ke Discord...';
  await page.goto('https://discord.com/login', { waitUntil: 'domcontentloaded' });
  await page.evaluate((token) => {
    const f = document.createElement('iframe');
    document.body.appendChild(f);
    f.contentWindow.localStorage.setItem('token', JSON.stringify(token));
  }, TOKEN);
  const url = `https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  console.log('Membuka', url);

  let tick = 0;
  let lastJoin = 0, joinSeenSince = 0;
  let busy = false;
  setInterval(async () => {
    if (busy) return; // cegah loop tumpang tindih
    busy = true;
    try {
      if (page.url().includes('/login')) { status = 'login gagal (token tidak valid?)'; return; }
      if (!page.url().includes(`/channels/${GUILD_ID}/${CHANNEL_ID}`)) {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        return;
      }
      // Tutup dialog yang bisa menghalangi (mis. "Are you still there?", error koneksi).
      await clickByText(page, ['i\'m still here', 'still here', 'got it', 'okay']);
      // Deteksi status voice. Hanya bertindak bila ada bukti pasti BELUM di voice (tombol Join Voice terlihat
      // dan tombol Disconnect tidak ada). Jika sedang connecting/ragu, jangan lakukan apa pun, karena
      // klik/reload berulang justru membuat akun keluar-masuk terus.
      const v = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('button,[role=button]')];
        const label = (b) => (b.getAttribute('aria-label') || b.innerText || '').trim();
        const inVoice = btns.some((b) => /^(disconnect|leave call)/i.test(label(b)));
        const canJoin = btns.some((b) => /^(join voice|join call)/i.test(label(b)));
        const canReconnect = btns.some((b) => /^(reconnect|rejoin)/i.test(label(b)));
        return { inVoice, canJoin, canReconnect };
      });
      if (v.inVoice) {
        joinSeenSince = 0;
        // Hanya self mute (tanpa deafen). Label "Mute" hanya ada bila belum aktif;
        // setelah aktif labelnya berubah jadi "Unmute", jadi tidak akan di-toggle balik.
        const m = await page.evaluate((ACTIONS) => {
          const out = [];
          for (const name of ACTIONS) {
            const b = [...document.querySelectorAll('button,[role=button]')]
              .find((x) => (x.getAttribute('aria-label') || '').trim().toLowerCase() === name.toLowerCase());
            if (b) { b.click(); out.push(name); }
          }
          return out;
        }, ACTIONS);
        if (m.length) console.log('Self mute/deaf:', m.join(', '));
      }
      else if (v.canJoin || v.canReconnect) {
        if (!joinSeenSince) joinSeenSince = Date.now();
        // Tunggu 20 detik berturut-turut sebelum join ulang, lalu cooldown 60 detik antar klik.
        if (Date.now() - joinSeenSince > 20000 && Date.now() - lastJoin > 60000) {
          const j = await clickByText(page, ['join voice', 'join call', 'reconnect', 'rejoin']);
          if (j) { lastJoin = Date.now(); status = 'masuk voice channel'; console.log('Klik:', j); return; }
        }
      } else joinSeenSince = 0;
      // Stream asli adalah MediaStream (srcObject), bukan file video biasa.
      const hasVideo = await page.evaluate(() => [...document.querySelectorAll('video')].some((v) => v.srcObject));
      if (hasVideo) {
        await page.addStyleTag({ content: CSS }).catch(() => {});
        status = 'menonton stream';
        return;
      }
      const w = await clickByText(page, ['watch stream']);
      if (w) { status = 'membuka stream'; console.log('Klik:', w); return; }
      status = v.canJoin && !v.inVoice ? 'belum di voice channel, mencoba masuk' : 'di voice channel, menunggu ada yang share screen';
      if (++tick % 6 === 0) {
        const info = await page.evaluate(() => ({
          url: location.href,
          buttons: [...document.querySelectorAll('button,[role=button]')].map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 30),
        }));
        console.log('Halaman:', JSON.stringify(info));
      }
    } catch (e) {
      console.error('loop error:', e.message);
    } finally { busy = false; }
  }, 5000);
}

run().catch((e) => { console.error(e); process.exit(1); });
