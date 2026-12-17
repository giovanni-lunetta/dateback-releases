const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');

const { createLineBuffer, appendTailCapped } = require('../src/main/lineBuffer');

function loadPathsModuleWithHome(homeDir) {
    const pathsModulePath = path.resolve(__dirname, '..', 'src', 'main', 'security', 'paths.js');
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') {
            return {
                app: {
                    getPath: (name) => (name === 'home' ? homeDir : homeDir)
                }
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[pathsModulePath];
    const mod = require(pathsModulePath);
    Module._load = originalLoad;
    return mod;
}

function loadMainExportsForUnitTests() {
    const mainPath = path.resolve(__dirname, '..', 'main.js');
    const indexHtmlUrl = pathToFileURL(path.resolve(__dirname, '..', 'src', 'index.html')).toString();
    const originalLoad = Module._load;
    const originalSetInterval = global.setInterval;
    const originalSetTimeout = global.setTimeout;
    const prevTestMode = process.env.DATEBACK_TEST_MODE;
    process.env.DATEBACK_TEST_MODE = '1';

    const electronStub = {
        app: {
            isPackaged: false,
            name: 'DateBack',
            getPath: () => '/home/test',
            getVersion: () => '0.0.0-test',
            whenReady: () => ({ then: () => { } }),
            on: () => { },
            quit: () => { }
        },
        BrowserWindow: class {
            constructor() {
                this.webContents = {
                    send: () => { },
                    getURL: () => indexHtmlUrl,
                    once: () => { },
                    on: () => { },
                    setWindowOpenHandler: () => { },
                    session: {
                        setPermissionRequestHandler: () => { },
                        setPermissionCheckHandler: () => { }
                    },
                    mainFrame: { processId: 1, routingId: 1 }
                };
            }
            on() { }
            loadFile() { }
            isDestroyed() { return false; }
        },
        ipcMain: { handle: () => { }, on: () => { } },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }) },
        shell: { openPath: async () => '', openExternal: async () => { }, showItemInFolder: () => { } },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => { } },
        powerSaveBlocker: { start: () => 1, stop: () => { }, isStarted: () => false },
        powerMonitor: { isOnBatteryPower: () => false }
    };

    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') return electronStub;
        if (request === 'electron-updater') return { autoUpdater: { on: () => { }, checkForUpdates: () => { }, downloadUpdate: () => { }, quitAndInstall: () => { } } };
        if (request === './src/logger') return class { getLogDirectory() { return '/tmp'; } info() { } warn() { } error() { } debug() { } flush() { return Promise.resolve(); } };
        if (request === './src/supportLogs') return class { };
        if (request === 'dotenv') return { config: () => ({}) };
        return originalLoad.call(this, request, parent, isMain);
    };

    global.setInterval = () => ({ unref() { } });
    global.setTimeout = () => ({ unref() { } });

    delete require.cache[mainPath];
    const exportsObj = require(mainPath);

    Module._load = originalLoad;
    global.setInterval = originalSetInterval;
    global.setTimeout = originalSetTimeout;
    if (prevTestMode === undefined) {
        delete process.env.DATEBACK_TEST_MODE;
    } else {
        process.env.DATEBACK_TEST_MODE = prevTestMode;
    }

    return exportsObj;
}

const mainExports = loadMainExportsForUnitTests();

test('lineBuffer reassembles JSON split across multiple chunks and flushes trailing line on close', () => {
    const lines = [];
    const lb = createLineBuffer((line) => lines.push(line));

    const event1 = JSON.stringify({ type: 'progress', count: 1, emoji: '🎉' });
    const event2 = JSON.stringify({ type: 'complete', stats: { ok: 42 } });
    const raw = Buffer.from(`${event1}\r\n${event2}`);

    // Split right in the middle of the multi-byte emoji and in the middle of JSON
    lb.push(raw.subarray(0, 20));
    lb.push(raw.subarray(20, 38));
    lb.push(raw.subarray(38, 55));
    lb.push(raw.subarray(55));
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { type: 'progress', count: 1, emoji: '🎉' });

    lb.flush();
    assert.equal(lines.length, 2);
    assert.deepEqual(JSON.parse(lines[1]), { type: 'complete', stats: { ok: 42 } });
});

test('appendTailCapped retains only the trailing window up to maxChars', () => {
    let buf = '';
    for (let i = 0; i < 100; i += 1) {
        buf = appendTailCapped(buf, `chunk-${String(i).padStart(3, '0')}-` + 'x'.repeat(20), 100);
    }
    assert.equal(buf.length, 100);
    assert.ok(buf.includes('chunk-099-'));
});

test('findNearestExistingPath terminates and throws when root does not exist', () => {
    const calls = [];
    assert.throws(() => {
        mainExports.findNearestExistingPath('/nonexistent/a/b/c', (p) => {
            calls.push(p);
            return false;
        });
    }, /Path root does not exist/);
    assert.deepEqual(calls, ['/nonexistent/a/b/c', '/nonexistent/a/b', '/nonexistent/a', '/nonexistent', '/']);
});

test('isSensitiveRoot blocks case-variant home dirs, OS roots, trailing slashes, and Windows system/UNC roots', () => {
    const { isSensitiveRoot, sanitizePathInput } = loadPathsModuleWithHome('/Users/Alice');

    // sanitizePathInput rejects CR
    assert.throws(() => sanitizePathInput('/tmp/bad\rpath'), /invalid characters/i);

    const blocked = [
        '/',
        '/Users',
        '/users/',
        '/Applications',
        '/System/',
        '/Library',
        '/Volumes',
        '/Volumes/MyDrive',
        '/Volumes/MyDrive/',
        '/private',
        '/etc',
        '/usr',
        '/var',
        '/bin',
        '/sbin',
        '/opt',
        '/tmp',
        '/tmp/',
        '/Users/Alice',
        '/users/alice/documents',
        '/USERS/ALICE/DOWNLOADS/',
        '/Users/Alice/Desktop',
        '/Users/Alice/Pictures',
        '/Users/Alice/Library',
        'C:\\',
        'C:/',
        'c:\\windows',
        'C:\\Windows\\',
        'C:\\Program Files',
        'C:\\Program Files (x86)\\',
        'C:\\ProgramData',
        'C:\\Users',
        '\\\\?\\C:\\',
        '\\\\?\\C:\\Windows\\',
        '\\\\server',
        '\\\\server\\',
        '\\\\server\\share',
        '\\\\server\\share\\',
        '\\\\?\\UNC\\server\\share'
    ];

    for (const candidate of blocked) {
        assert.equal(isSensitiveRoot(candidate), true, `expected sensitive root to be blocked: ${candidate}`);
    }

    const allowed = [
        '/Users/Alice/Pictures/SnapchatMemories',
        '/Volumes/MyDrive/DateBack_Output',
        'C:\\DateBack_Output',
        '\\\\server\\share\\DateBack_Output'
    ];

    for (const candidate of allowed) {
        assert.equal(isSensitiveRoot(candidate), false, `expected subfolder to be allowed: ${candidate}`);
    }
});

test('buildOrganizerProcessEnv preserves Windows system variables and deduplicates PATH/Path', () => {
    const fakeWinEnv = {
        Path: 'C:\\Windows\\System32;C:\\Python310',
        PATH: 'C:\\Duplicate\\ShouldNotProduceTwoKeys',
        SystemRoot: 'C:\\Windows',
        WINDIR: 'C:\\Windows',
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
        USERPROFILE: 'C:\\Users\\Alice',
        HOMEDRIVE: 'C:',
        HOMEPATH: '\\Users\\Alice',
        APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
        SYSTEMDRIVE: 'C:',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        NUMBER_OF_PROCESSORS: '8',
        PROCESSOR_ARCHITECTURE: 'AMD64',
        TEMP: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
        SECRET_TOKEN: 'must-not-leak'
    };

    const result = mainExports.buildOrganizerProcessEnv('C:\\DateBack\\ffmpeg.exe', fakeWinEnv, 'win32');

    assert.equal(result.FFMPEG_PATH, 'C:\\DateBack\\ffmpeg.exe');
    assert.equal(result.SystemRoot, 'C:\\Windows');
    assert.equal(result.WINDIR, 'C:\\Windows');
    assert.equal(result.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(result.USERPROFILE, 'C:\\Users\\Alice');
    assert.equal(result.HOMEDRIVE, 'C:');
    assert.equal(result.HOMEPATH, '\\Users\\Alice');
    assert.equal(result.APPDATA, 'C:\\Users\\Alice\\AppData\\Roaming');
    assert.equal(result.LOCALAPPDATA, 'C:\\Users\\Alice\\AppData\\Local');
    assert.equal(result.SYSTEMDRIVE, 'C:');
    assert.equal(result.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.equal(result.NUMBER_OF_PROCESSORS, '8');
    assert.equal(result.PROCESSOR_ARCHITECTURE, 'AMD64');
    assert.equal(result.TEMP, 'C:\\Users\\Alice\\AppData\\Local\\Temp');
    assert.equal(result.SECRET_TOKEN, undefined);

    const pathKeys = Object.keys(result).filter((k) => k.toLowerCase() === 'path');
    assert.deepEqual(pathKeys, ['PATH']);
});

test('buildOrganizerVerificationTokens excludes user data paths and requires all tokens to match', () => {
    const tokens = mainExports.buildOrganizerVerificationTokens({
        command: '/Applications/DateBack.app/Contents/Resources/bin/memory-organizer',
        args: ['--zip', '/Users/Alice/Downloads/mydata~1234.zip', '--output', '/Users/Alice/Pictures/SnapchatMemories']
    });

    assert.ok(tokens.length >= 1);
    assert.ok(!tokens.some((t) => t.includes('mydata~1234.zip')), 'must not include user ZIP path in verification tokens');
    assert.ok(!tokens.some((t) => t.includes('snapchatmemories')), 'must not include user output path in verification tokens');

    // Require ALL tokens (.every)
    const state = { verificationTokens: ['python3', '/app/python/cli.py'] };
    assert.equal(mainExports.trackedWorkerStateMatchesCommand(state, 'python3 /other/script.py'), false);
    assert.equal(mainExports.trackedWorkerStateMatchesCommand(state, 'python3 /app/python/cli.py --zip x.zip'), true);
});
