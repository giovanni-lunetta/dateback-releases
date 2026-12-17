const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const AdmZip = require('adm-zip');

function loadWithMockedElectron(userDataDir) {
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') {
            return {
                app: {
                    getPath: () => userDataDir,
                    getName: () => 'DateBack',
                    getVersion: () => '1.5.4',
                    isPackaged: false
                }
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        delete require.cache[require.resolve('../src/logger')];
        delete require.cache[require.resolve('../src/supportLogs')];
        const Logger = require('../src/logger');
        const SupportLogs = require('../src/supportLogs');
        return { Logger, SupportLogs };
    } finally {
        Module._load = originalLoad;
    }
}

test('supportLogs skips symlinks, directories, and non-matching filenames', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dateback-support-'));
    try {
        const { Logger, SupportLogs } = loadWithMockedElectron(tmpRoot);
        const logger = new Logger('main');
        const supportLogs = new SupportLogs(logger);
        const logDir = logger.getLogDirectory();

        const validLog = path.join(logDir, 'main-2026-12-17.log');
        const secretFile = path.join(tmpRoot, 'secret.txt');
        fs.writeFileSync(secretFile, 'TOP_SECRET_DATA', 'utf8');
        fs.writeFileSync(validLog, JSON.stringify({
            timestamp: '2026-12-17T01:00:00.000Z',
            level: 'info',
            source: 'main',
            message: 'ok'
        }) + '\n', 'utf8');

        // Symlink disguised as a valid log filename
        const symlinkLog = path.join(logDir, 'main-2026-12-16.log');
        fs.symlinkSync(secretFile, symlinkLog);

        // Non-matching filename and subdirectory ending in .log
        fs.writeFileSync(path.join(logDir, 'random.log'), 'ignored\n', 'utf8');
        fs.mkdirSync(path.join(logDir, 'main-2026-12-15.log'));

        const syncFiles = supportLogs.collectLogFiles().map(f => path.basename(f));
        const asyncFiles = (await supportLogs.collectLogFilesAsync()).map(f => path.basename(f));

        assert.ok(syncFiles.includes('main-2026-12-17.log'));
        assert.ok(!syncFiles.includes('main-2026-12-16.log'), 'symlink must be excluded');
        assert.ok(!syncFiles.includes('random.log'), 'non-matching filename must be excluded');
        assert.ok(!syncFiles.includes('main-2026-12-15.log'), 'directory must be excluded');
        assert.deepEqual(asyncFiles.sort(), syncFiles.sort());

        const zipPath = path.join(tmpRoot, 'support.zip');
        await supportLogs.createSupportZip(zipPath);

        const zip = new AdmZip(zipPath);
        const entryNames = zip.getEntries().map(e => e.entryName);
        assert.ok(entryNames.includes('system.json'));
        assert.ok(entryNames.includes('logs/main-2026-12-17.log'));
        assert.ok(!entryNames.includes('logs/main-2026-12-16.log'), 'symlink must not be zipped');
        assert.ok(!entryNames.includes('logs/random.log'));

        await logger.flush();
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('supportLogs.generateErrorReport redacts error.message and error.stack', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dateback-report-'));
    try {
        const { Logger, SupportLogs } = loadWithMockedElectron(tmpRoot);
        const logger = new Logger('main');
        const supportLogs = new SupportLogs(logger);

        const err = new Error('ENOENT: open /Users/John Doe/Downloads/mydata~123.zip from https://u:p@cdn.example.com/a?token=secret');
        err.stack = 'Error: boom\n    at /Users/John Doe/app/main.js:10:5';

        const report = supportLogs.generateErrorReport(err, 'Processing /Users/John Doe/file.zip');
        assert.ok(!report.includes('John Doe'), `error report leaked username: ${report}`);
        assert.ok(!report.includes('mydata~123.zip'), `error report leaked zip filename: ${report}`);
        assert.ok(!report.includes('token=secret'), `error report leaked URL token: ${report}`);
        assert.ok(!report.includes('u:p@'), `error report leaked URL userinfo: ${report}`);

        await logger.flush();
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('supportLogs.getLogTimeRange handles Invalid Date and lines larger than 4KB', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dateback-range-'));
    try {
        const { Logger, SupportLogs } = loadWithMockedElectron(tmpRoot);
        const logger = new Logger('main');
        const supportLogs = new SupportLogs(logger);
        const logDir = logger.getLogDirectory();

        const bigLog = path.join(logDir, 'main-2026-12-17.log');
        const hugePayload = 'x'.repeat(20000);
        const lines = [
            JSON.stringify({ timestamp: 'not-a-date', level: 'info', message: 'bad' }),
            JSON.stringify({ timestamp: '2026-12-17T01:00:00.000Z', level: 'info', message: 'first' }),
            JSON.stringify({ timestamp: '2026-12-17T05:30:00.000Z', level: 'info', message: hugePayload })
        ];
        fs.writeFileSync(bigLog, lines.join('\n') + '\n', 'utf8');

        const range = await supportLogs.getLogTimeRange([bigLog]);
        assert.equal(range.start, '2026-12-17T01:00:00.000Z');
        assert.equal(range.end, '2026-12-17T05:30:00.000Z');

        await logger.flush();
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});
