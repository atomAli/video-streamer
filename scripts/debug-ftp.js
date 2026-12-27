/* Temporary FTPS test + host cleanup (delete after use). */
const { Client } = require('basic-ftp');
const { Readable, PassThrough } = require('stream');
const fs = require('fs');

async function withClient(fn, timeoutMs) {
    const client = new Client(timeoutMs || 30000);
    client.ftp.verbose = false;
    try {
        await client.access({
            host: process.env.FTP_HOST,
            user: process.env.FTP_USER,
            password: process.env.FTP_PASSWORD,
            port: parseInt(process.env.FTP_PORT || '21', 10),
            secure: true,
            secureOptions: { rejectUnauthorized: false }
        });
        return await fn(client);
    } finally {
        try { client.close(); } catch (e) { /* noop */ }
    }
}

async function step(name, fn, timeoutMs) {
    const t = Date.now();
    try {
        const res = await withClient(fn, timeoutMs);
        console.log(`STEP ${name} OK (${Date.now() - t}ms)`, res === undefined ? '' : String(res).slice(0, 800));
    } catch (e) {
        console.log(`STEP ${name} FAIL (${Date.now() - t}ms):`, e.message);
    }
}

(async () => {
    await step('FTPS upload 5MB', async (c) => {
        const buf = Buffer.alloc(5 * 1024 * 1024, 'z');
        await c.uploadFrom(Readable.from([buf]), '/public_html/tv/api/big5.bin');
        return 'size=' + await c.size('/public_html/tv/api/big5.bin');
    }, 120000);

    await step('FTPS upload text + read back', async (c) => {
        await c.uploadFrom(Readable.from(['{"hello":"world"}']), '/public_html/tv/api/roundtrip.json');
        const pt = new PassThrough();
        const chunks = [];
        pt.on('data', (d) => chunks.push(d));
        await c.downloadTo(pt, '/public_html/tv/api/roundtrip.json');
        return Buffer.concat(chunks).toString('utf-8');
    }, 30000);

    await step('cleanup', async (c) => {
        const files = [
            '/public_html/tv/api/php-test.php', '/public_html/tv/api/pasv-test.bin',
            '/public_html/tv/api/ftps-test.bin', '/public_html/tv/api/curl-epsv.bin',
            '/public_html/tv/api/curl-pasv.bin', '/public_html/tv/api/big.bin',
            '/public_html/tv/api/test.php', '/public_html/tv/api/ftp-debug2.txt',
            '/public_html/tv/api/download.php', '/public_html/tv/api/big5.bin',
            '/public_html/tv/api/roundtrip.json',
            '/tv/api/ftp-debug.txt', '/tv/ftp-debug-root.txt', '/tv/api/new1.txt',
            '/tv/api/new2.txt', '/tv/api/test.php', '/tv/api/download.php',
            '/ftp-root-debug.txt'
        ];
        const out = [];
        for (const f of files) {
            try { await c.remove(f); out.push('removed ' + f); }
            catch (e) { out.push('skip ' + f + ' (' + e.message.slice(0, 40) + ')'); }
        }
        try { await c.removeEmptyDir('/public_html/tv/api'); out.push('rmdir api'); }
        catch (e) { out.push('rmdir api skipped: ' + e.message.slice(0, 40)); }
        return '\n' + out.join('\n');
    }, 60000);
})();
