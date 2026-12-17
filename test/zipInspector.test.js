const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { inspectZipArchive, validateZipEntryPath } = require('../src/main/zipInspector');

function buildZip(entries, { comment = '' } = {}) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
        const method = entry.deflate ? 8 : 0;
        const payload = entry.deflate ? zlib.deflateRawSync(rawData) : rawData;
        const declaredUncompressed = entry.declaredUncompressedSize !== undefined
            ? entry.declaredUncompressedSize
            : rawData.length;
        const externalAttr = entry.externalAttr !== undefined ? entry.externalAttr : 0;

        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(0, 6);
        lfh.writeUInt16LE(method, 8);
        lfh.writeUInt32LE(payload.length, 18);
        lfh.writeUInt32LE(declaredUncompressed, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);
        lfh.writeUInt16LE(0, 28);

        localParts.push(lfh, nameBuf, payload);

        const cdh = Buffer.alloc(46);
        cdh.writeUInt32LE(0x02014b50, 0);
        cdh.writeUInt16LE(0x0314, 4);
        cdh.writeUInt16LE(20, 6);
        cdh.writeUInt16LE(0, 8);
        cdh.writeUInt16LE(method, 10);
        cdh.writeUInt32LE(payload.length, 20);
        cdh.writeUInt32LE(declaredUncompressed, 24);
        cdh.writeUInt16LE(nameBuf.length, 28);
        cdh.writeUInt16LE(0, 30);
        cdh.writeUInt16LE(0, 32);
        cdh.writeUInt32LE(externalAttr, 38);
        cdh.writeUInt32LE(offset, 42);

        centralParts.push(cdh, nameBuf);
        offset += lfh.length + nameBuf.length + payload.length;
    }

    const cdBuf = Buffer.concat(centralParts);
    const commentBuf = Buffer.from(comment, 'utf8');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(commentBuf.length, 20);

    return Buffer.concat([...localParts, cdBuf, eocd, commentBuf]);
}

function withTmpZip(buf, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dateback-zipinspector-'));
    const zipPath = path.join(dir, 'test.zip');
    fs.writeFileSync(zipPath, buf);
    return Promise.resolve()
        .then(() => fn(zipPath))
        .finally(() => {
            fs.rmSync(dir, { recursive: true, force: true });
        });
}

test('zipInspector parses valid deflated archive with EOCD comment and counts Saved Media', async () => {
    const jsonPayload = JSON.stringify({ 'Saved Media': [{ Date: '2026-01-01' }, { Date: '2026-01-02' }, { Date: '2026-01-03' }] });
    const buf = buildZip(
        [
            { name: 'json/', data: '' },
            { name: 'json/memories_history.json', data: jsonPayload, deflate: true }
        ],
        { comment: 'Snapchat export archive comment with extra bytes' }
    );

    await withTmpZip(buf, async (zipPath) => {
        const res = await inspectZipArchive(zipPath);
        assert.deepEqual(res, { found: true, count: 3 });
    });
});

test('zipInspector enforces hard inflate cap even when header lies with size 0', async () => {
    // Highly compressible payload (512 KB of spaces) whose header lies and claims size === 0
    const bombPayload = Buffer.alloc(512 * 1024, 0x20);
    const buf = buildZip([
        {
            name: 'json/memories_history.json',
            data: bombPayload,
            deflate: true,
            declaredUncompressedSize: 0
        }
    ]);

    await withTmpZip(buf, async (zipPath) => {
        const res = await inspectZipArchive(zipPath, { maxJsonBytes: 16 * 1024 });
        assert.equal(res.found, false);
        assert.match(res.error, /too large/i);
    });
});

test('zipInspector rejects Zip Slip paths (POSIX, Windows backslash, drive letters, leading slash, NUL)', async () => {
    const badNames = [
        '../escape.txt',
        'json/../../escape.txt',
        'json\\..\\..\\escape.txt',
        '/etc/passwd',
        '\\Windows\\win.ini',
        'C:\\evil.txt',
        'json/mem\0ory.json'
    ];

    for (const badName of badNames) {
        assert.equal(validateZipEntryPath(badName).ok, false, `expected ${JSON.stringify(badName)} to be rejected`);
        const buf = buildZip([{ name: badName, data: 'x' }]);
        await withTmpZip(buf, async (zipPath) => {
            const res = await inspectZipArchive(zipPath);
            assert.equal(res.found, false);
            assert.match(res.error, /path traversal/i);
        });
    }
});

test('zipInspector rejects symlink memories_history.json entry', async () => {
    const symlinkAttr = (0o120777 << 16) >>> 0;
    const buf = buildZip([
        {
            name: 'json/memories_history.json',
            data: '/etc/passwd',
            externalAttr: symlinkAttr
        }
    ]);

    await withTmpZip(buf, async (zipPath) => {
        const res = await inspectZipArchive(zipPath);
        assert.equal(res.found, false);
        assert.match(res.error, /symbolic link/i);
    });
});

test('zipInspector rejects archive with multiple memories_history.json entries', async () => {
    const buf = buildZip([
        { name: 'json/memories_history.json', data: '{"Saved Media":[]}' },
        { name: 'sub/json/memories_history.json', data: '{"Saved Media":[]}' }
    ]);

    await withTmpZip(buf, async (zipPath) => {
        const res = await inspectZipArchive(zipPath);
        assert.equal(res.found, false);
        assert.match(res.error, /multiple memories_history\.json/i);
    });
});

test('zipInspector enforces entry count cap', async () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}.txt`, data: 'a' }));
    const buf = buildZip(entries);

    await withTmpZip(buf, async (zipPath) => {
        const res = await inspectZipArchive(zipPath, { maxEntries: 10 });
        assert.equal(res.found, false);
        assert.match(res.error, /too many files/i);
    });
});
