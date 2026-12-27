/* Temporary FTP diagnostics (delete after use). */
const { Client } = require('basic-ftp');
const { Readable } = require('stream');

async function withClient(fn) {
    const client = new Client(12000);
    client.ftp.verbose = true;
    try {
        await client.access({
            host: process.env.FTP_HOST,
            user: process.env.FTP_USER,
            password: process.env.FTP_PASSWORD,
            port: parseInt(process.env.FTP_PORT || '21', 10),
            secure: false
        });
        return await fn(client);
    } finally {
        try { client.close(); } catch (e) { /* noop */ }
    }
}

async function step(name, fn) {
    const t = Date.now();
    try {
        const res = await withClient(fn);
        console.log(`STEP ${name} OK (${Date.now() - t}ms)`, res === undefined ? '' : String(res).slice(0, 400));
    } catch (e) {
        console.log(`STEP ${name} FAIL (${Date.now() - t}ms):`, e.message);
    }
}

(async () => {
    console.log('host(b64)=', Buffer.from(String(process.env.FTP_HOST || '')).toString('base64'));
    console.log('user(b64)=', Buffer.from(String(process.env.FTP_USER || '')).toString('base64'));
    console.log('port=', process.env.FTP_PORT);

    await step('pwd', (c) => c.pwd());
    await step('cd /', (c) => c.cd('/'));
    await step('list /', async (c) => (await c.list('/')).map((f) => f.name).join(', '));
    await step('list /tv', async (c) => (await c.list('/tv')).map((f) => f.name).join(', '));
    await step('ensureDir /tv/api', (c) => c.ensureDir('/tv/api'));
    await step('upload /tv/api/ftp-debug.txt', (c) =>
        c.uploadFrom(Readable.from(['hello ' + new Date().toISOString() + '\n']), '/tv/api/ftp-debug.txt'));
    await step('upload /public_html/tv/api/ftp-debug.txt', (c) =>
        c.uploadFrom(Readable.from(['hello ' + new Date().toISOString() + '\n']), '/public_html/tv/api/ftp-debug.txt'));
    await step('upload /tv/ftp-debug-root.txt', (c) =>
        c.uploadFrom(Readable.from(['hello root\n']), '/tv/ftp-debug-root.txt'));
})();
