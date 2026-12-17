const { app, BrowserWindow, ipcMain, dialog, shell, Menu, powerSaveBlocker, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');
const checkDiskSpace = require('check-disk-space').default;
const { autoUpdater } = require('electron-updater');
const Logger = require('./src/logger');
const SupportLogs = require('./src/supportLogs');
const { DEFAULT_CACHE_GB, DEFAULT_CACHE_LOW_GB, DEFAULT_MAX_UPLOAD_RETRIES } = require('./src/constants');
const {
    realpathSyncNative,
    normalizePathForCompare,
    sanitizePathInput,
    getCanonicalPath,
    isSensitiveRoot,
    getSensitiveRootError,
    isNormalizedPathInSet,
    createValidateAndCanonicalizeOutputDir
} = require('./src/main/security/paths');
const { openExternalSafely } = require('./src/main/security/urls');
const { inspectZipArchive } = require('./src/main/zipInspector');
const { createLineBuffer, appendTailCapped } = require('./src/main/lineBuffer');

// Load environment variables from .env file only during local development.
if (!app.isPackaged) {
    try {
        require('dotenv').config();
    } catch (_dotenvError) {
        // dotenv is optional in development/test environments.
    }
}

// Configure auto-updater
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.allowDowngrade = false;  // Prevent downgrade attacks
autoUpdater.allowPrerelease = false; // Only stable releases

let mainWindow;
let organizerProcess = null;
let jobStarting = false;
let powerSaveBlockerId = null; // Electron powerSaveBlocker handle
let currentValidatedOutputDir = null; // Store validated output dir for secure resume
let approvedOutputDirs = new Set(); // Track user-approved output directories
let approvedAutoUploadDestinationDirs = new Set(); // Track user-approved cloud destination directories
let approvedAutoUploadStagingDirs = new Set(); // Track user-approved explicit staging directories
let approvedRevealOnlyDirs = new Set(); // Reveal-only set for ZIP folders (survives start-processing, never grants write/delete)
let approvedDiscoveryReadDirs = new Set(); // User-selected folders approved for ZIP discovery/read
let approvedZipFiles = new Set(); // Track exact ZIP files chosen through the file picker
let trustedRendererDocumentKey = null;
let pendingUpdateInfo = null; // Deferred update-available info when a job is running
let pendingUpdateDownloaded = false; // Deferred update-downloaded prompt when a job is running
const TRUSTED_RENDERER_PROTOCOLS = new Set(['file:', 'app:']);
const DEBUG_SECURITY = String(process.env.DATEBACK_DEBUG_SECURITY || '').toLowerCase();
const SECURITY_DEBUG_ENABLED = DEBUG_SECURITY === '1' || DEBUG_SECURITY === 'true' || DEBUG_SECURITY === 'yes' || DEBUG_SECURITY === 'on';

const ORGANIZER_WORKER_STATE_FILE = 'organizer-worker-state.json';
const STOP_REQUEST_FILENAME = '.dateback_stop_request';
const MAX_MANIFEST_BYTES = 50 * 1024 * 1024; // 50 MiB cap on manifest JSON reads
const STOP_GRACE_POSIX_MS = 15000;
const STOP_GRACE_WIN_MS = 20000;
const FOLDER_SELECTION_PURPOSES = new Set(['output', 'destination', 'staging']);

// Support Logs System
let logger = null;
let supportLogs = null;
let lastError = null;
let isQuitting = false;
let allowWindowCloseDuringJob = false;
let isQuitAndInstall = false;
let lastPythonSampleLogAt = 0; // Rate limit for Python stdout sampling

function getDialogParentWindow() {
    return (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
}

function respondError(message, errorType) {
    const payload = { success: false, error: message };
    if (errorType) payload.errorType = errorType;
    return payload;
}

function setOrganizerProcess(proc) {
    organizerProcess = proc;
}

function clearOrganizerProcess(proc = null) {
    if (!proc || organizerProcess === proc) {
        organizerProcess = null;
        if (pendingUpdateDownloaded) {
            pendingUpdateDownloaded = false;
            setImmediate(() => showUpdateDownloadedDialog());
        } else if (pendingUpdateInfo) {
            const info = pendingUpdateInfo;
            pendingUpdateInfo = null;
            setImmediate(() => showUpdateAvailableDialog(info));
        }
    }
}

function setSessionOutputDir(dirPath) {
    currentValidatedOutputDir = dirPath;
}

function clearSessionOutputDir() {
    currentValidatedOutputDir = null;
}

function restoreSessionOutputDir(previousDir) {
    currentValidatedOutputDir = previousDir;
}

function stopSleepPreventionSafely() {
    try {
        const blocker = getMainDep('powerSaveBlocker', powerSaveBlocker);
        if (powerSaveBlockerId !== null && blocker) {
            if (typeof blocker.isStarted !== 'function' || blocker.isStarted(powerSaveBlockerId)) {
                blocker.stop(powerSaveBlockerId);
            }
        }
    } catch (e) {
        console.warn('Could not stop sleep prevention:', e.message);
    } finally {
        powerSaveBlockerId = null;
    }
}

function startSleepPreventionSafely() {
    try {
        const blocker = getMainDep('powerSaveBlocker', powerSaveBlocker);
        if (!blocker || typeof blocker.start !== 'function') {
            return;
        }
        if (powerSaveBlockerId !== null && (typeof blocker.isStarted !== 'function' || blocker.isStarted(powerSaveBlockerId))) {
            return;
        }
        powerSaveBlockerId = blocker.start('prevent-app-suspension');
    } catch (e) {
        console.warn('Sleep prevention not available:', e.message);
        powerSaveBlockerId = null;
    }
}

function getAppPath(name) {
    const appGetPath = getMainDep('appGetPath', app.getPath.bind(app));
    return appGetPath(name);
}

function getWorkerStateFilePath() {
    const getWorkerStateFilePathFn = getMainDep(
        'getWorkerStateFilePath',
        () => path.join(getAppPath('userData'), ORGANIZER_WORKER_STATE_FILE)
    );
    return getWorkerStateFilePathFn();
}

function normalizeWorkerMatchToken(value) {
    if (typeof value !== 'string') {
        return '';
    }
    let normalized = value.trim();
    if (!normalized) {
        return '';
    }
    if (path.isAbsolute(normalized)) {
        normalized = getCanonicalPath(normalized);
    }
    normalized = path.normalize(normalized);
    if (process.platform === 'win32' || process.platform === 'darwin') {
        normalized = normalized.toLowerCase();
    }
    return normalized;
}

function isGenericInterpreterCommand(command) {
    const base = path.basename(String(command || '').trim()).toLowerCase();
    return /^python(\d+(\.\d+)*)?(\.exe)?$/.test(base);
}

function buildOrganizerVerificationTokens(organizer) {
    if (!organizer || typeof organizer !== 'object') {
        return [];
    }

    const tokens = [];
    const seen = new Set();
    const addToken = (candidate) => {
        const normalized = normalizeWorkerMatchToken(candidate);
        if (!normalized || seen.has(normalized)) {
            return;
        }
        seen.add(normalized);
        tokens.push(normalized);
    };

    const cmd = typeof organizer.command === 'string' ? organizer.command.trim() : '';
    const isGenericPython = isGenericInterpreterCommand(cmd);

    if (cmd) {
        if (!isGenericPython) {
            addToken(cmd);
            addToken(path.basename(cmd));
        } else {
            addToken(path.basename(cmd));
        }
    }

    // Only include the bundled/dev worker script path (e.g. python/cli.py), never user data paths (--zip / --output).
    if (Array.isArray(organizer.args) && organizer.args.length > 0) {
        const firstArg = organizer.args[0];
        if (typeof firstArg === 'string' && firstArg.trim() && !firstArg.trim().startsWith('-')) {
            const trimmed = firstArg.trim();
            if (isGenericPython || trimmed.toLowerCase().endsWith('cli.py')) {
                addToken(trimmed);
            }
        }
    }

    // If command is a generic interpreter without an identifying script token, refuse to generate weak tokens.
    if (isGenericPython && tokens.length < 2) {
        return [];
    }

    return tokens;
}

function buildTrackedWorkerState(proc, organizer, extra = {}) {
    const pid = Number(proc?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
        return null;
    }
    const verificationTokens = buildOrganizerVerificationTokens(organizer);
    if (verificationTokens.length === 0) {
        return null;
    }
    return {
        pid,
        command: typeof organizer?.command === 'string' ? organizer.command : null,
        verificationTokens,
        updatedAt: new Date().toISOString(),
        ...extra
    };
}

function loadTrackedWorkerStateRecord() {
    const filePath = getWorkerStateFilePath();
    if (!filePath || typeof filePath !== 'string') {
        return { filePath, state: null, parseError: false };
    }

    try {
        if (!fs.existsSync(filePath)) {
            return { filePath, state: null, parseError: false };
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        const state = JSON.parse(raw);
        if (!state || typeof state !== 'object') {
            throw new Error('Worker state file does not contain a JSON object');
        }
        return { filePath, state, parseError: false };
    } catch (error) {
        console.warn('[Cleanup] Could not read worker state file:', error.message);
        return { filePath, state: null, parseError: true };
    }
}

function writeTrackedWorkerState(state) {
    if (!state || typeof state !== 'object') {
        return;
    }

    const filePath = getWorkerStateFilePath();
    if (!filePath || typeof filePath !== 'string') {
        return;
    }

    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(filePath, JSON.stringify({
            ...state,
            updatedAt: new Date().toISOString()
        }), 'utf8');
    } catch (error) {
        console.warn('[Cleanup] Could not persist worker state:', error.message);
    }
}

function clearTrackedWorkerState(expectedPid = null) {
    const { filePath, state, parseError } = loadTrackedWorkerStateRecord();
    if (!filePath || typeof filePath !== 'string') {
        return;
    }
    if (!fs.existsSync(filePath)) {
        return;
    }
    if (!parseError && expectedPid !== null && Number(state?.pid) !== Number(expectedPid)) {
        return;
    }

    try {
        fs.unlinkSync(filePath);
    } catch (error) {
        console.warn('[Cleanup] Could not clear worker state file:', error.message);
    }
}

function updateTrackedWorkerState(expectedPid, patch) {
    const { state } = loadTrackedWorkerStateRecord();
    if (!state || Number(state.pid) !== Number(expectedPid)) {
        return;
    }
    writeTrackedWorkerState({
        ...state,
        ...patch
    });
}

function getTrackedWorkerCommandText(pid) {
    const getTrackedWorkerCommandTextFn = getMainDep('getTrackedWorkerCommandText', (targetPid) => {
        const parsedPid = Number(targetPid);
        if (!Number.isInteger(parsedPid) || parsedPid <= 0) {
            return '';
        }
        const spawnSyncFn = getMainDep('spawnSync', spawnSync);

        if (process.platform === 'win32') {
            const result = spawnSyncFn(
                'powershell.exe',
                [
                    '-NoProfile',
                    '-Command',
                    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${parsedPid}" | Select-Object -First 1; ` +
                    `if ($null -ne $p) { if ($p.CommandLine) { $p.CommandLine }; if ($p.ExecutablePath) { $p.ExecutablePath } }`
                ],
                { shell: false, encoding: 'utf8' }
            );
            if (result.error || result.status !== 0) {
                return '';
            }
            return (result.stdout || '').trim();
        }

        const result = spawnSyncFn('ps', ['-p', String(parsedPid), '-o', 'command='], {
            shell: false,
            encoding: 'utf8'
        });
        if (result.error || result.status !== 0) {
            return '';
        }
        return (result.stdout || '').trim();
    });

    return getTrackedWorkerCommandTextFn(pid);
}

function trackedWorkerStateMatchesCommand(state, commandText) {
    if (!state || !Array.isArray(state.verificationTokens) || state.verificationTokens.length === 0) {
        return false;
    }
    if (typeof commandText !== 'string' || !commandText.trim()) {
        return false;
    }

    const haystack = (process.platform === 'win32' || process.platform === 'darwin')
        ? commandText.toLowerCase()
        : commandText;

    return state.verificationTokens.every((token) => {
        if (typeof token !== 'string' || !token.trim()) {
            return false;
        }
        const normalizedToken = (process.platform === 'win32' || process.platform === 'darwin')
            ? token.toLowerCase()
            : token;
        return haystack.includes(normalizedToken);
    });
}

function signalProcessGroupOrPid(pid, signal) {
    const processKill = getMainDep('processKill', process.kill.bind(process));
    try {
        // Negative PID targets the entire detached process group on POSIX
        processKill(-pid, signal);
        return true;
    } catch (groupErr) {
        if (groupErr && groupErr.code === 'ESRCH') {
            // Process group gone; try direct PID as fallback
            try {
                processKill(pid, signal);
                return true;
            } catch (pidErr) {
                if (pidErr && pidErr.code === 'ESRCH') {
                    return false;
                }
                throw pidErr;
            }
        }
        // EPERM or unsupported: try direct PID
        try {
            processKill(pid, signal);
            return true;
        } catch (pidErr) {
            if (pidErr && pidErr.code === 'ESRCH') {
                return false;
            }
            throw pidErr;
        }
    }
}

function terminateTrackedWorkerProcessTree(pid, { force = false } = {}) {
    const terminateTrackedWorkerProcessTreeFn = getMainDep('terminateTrackedWorkerProcessTree', (targetPid, opts = {}) => {
        const parsedPid = Number(targetPid);
        if (!Number.isInteger(parsedPid) || parsedPid <= 0) {
            return false;
        }
        const spawnSyncFn = getMainDep('spawnSync', spawnSync);

        if (process.platform === 'win32') {
            const result = spawnSyncFn('taskkill', ['/F', '/PID', String(parsedPid), '/T'], {
                shell: false,
                encoding: 'utf8'
            });
            if (result.error) {
                throw result.error;
            }
            return result.status === 0;
        }

        return signalProcessGroupOrPid(parsedPid, opts.force ? 'SIGKILL' : 'SIGTERM');
    });

    return terminateTrackedWorkerProcessTreeFn(pid, { force });
}

function clearStopEscalationTimer(proc) {
    if (proc && proc._stopEscalationTimer) {
        clearTimeout(proc._stopEscalationTimer);
        proc._stopEscalationTimer = null;
    }
}

function stopOrganizerProcessGracefully(proc, reason, { immediateForceOnWin = false } = {}) {
    if (!proc) {
        return;
    }

    // Carry the flag on the process object so back-to-back runs can't cross-contaminate.
    proc._intentionallyStopped = true;
    clearStopEscalationTimer(proc);

    const pid = Number(proc.pid);
    const hasPid = Number.isInteger(pid) && pid > 0;

    if (hasPid) {
        updateTrackedWorkerState(pid, {
            stopRequested: true,
            stopReason: reason,
            stopRequestedAt: new Date().toISOString()
        });
    }

    if (process.platform === 'win32') {
        let stopFileWritten = false;
        const stopDir = proc._sessionOutputDir || currentValidatedOutputDir;
        if (stopDir && typeof stopDir === 'string') {
            try {
                const stopFile = path.join(stopDir, STOP_REQUEST_FILENAME);
                if (isPathInsideDir(stopFile, stopDir)) {
                    fs.writeFileSync(stopFile, '', 'utf8');
                    stopFileWritten = true;
                }
            } catch (err) {
                console.warn('[Stop] Could not write Windows stop request file:', err.message);
            }
        }

        if (immediateForceOnWin || !stopFileWritten) {
            if (hasPid) {
                try {
                    terminateTrackedWorkerProcessTree(pid, { force: true });
                } catch (err) {
                    console.warn('[Stop] Windows force kill failed:', err.message);
                    try { proc.kill(); } catch { /* best effort */ }
                }
            } else if (typeof proc.kill === 'function') {
                try { proc.kill(); } catch { /* best effort */ }
            }
            return;
        }

        const timer = setTimeout(() => {
            proc._stopEscalationTimer = null;
            if (organizerProcess !== proc || proc.exitCode !== null) {
                return;
            }
            if (hasPid) {
                try {
                    terminateTrackedWorkerProcessTree(pid, { force: true });
                } catch (err) {
                    console.warn('[Stop] Windows escalated taskkill failed:', err.message);
                    try { proc.kill(); } catch { /* best effort */ }
                }
            } else if (typeof proc.kill === 'function') {
                try { proc.kill(); } catch { /* best effort */ }
            }
        }, STOP_GRACE_WIN_MS);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        proc._stopEscalationTimer = timer;
        return;
    }

    // macOS / Linux: send SIGTERM to detached process group, escalate to SIGKILL after grace period
    if (hasPid) {
        try {
            terminateTrackedWorkerProcessTree(pid, { force: false });
        } catch (error) {
            console.warn('[Stop] Failed to SIGTERM process group:', error.message);
            try {
                proc.kill('SIGTERM');
            } catch {
                // Best-effort fallback
            }
        }
    } else if (typeof proc.kill === 'function') {
        try {
            proc.kill('SIGTERM');
        } catch {
            // Best-effort cleanup
        }
    }

    const timer = setTimeout(() => {
        proc._stopEscalationTimer = null;
        if (organizerProcess !== proc || proc.exitCode !== null) {
            return;
        }
        if (hasPid) {
            try {
                terminateTrackedWorkerProcessTree(pid, { force: true });
            } catch (err) {
                console.warn('[Stop] Escalated SIGKILL failed:', err.message);
                try { proc.kill('SIGKILL'); } catch { /* best effort */ }
            }
        } else if (typeof proc.kill === 'function') {
            try { proc.kill('SIGKILL'); } catch { /* best effort */ }
        }
    }, STOP_GRACE_POSIX_MS);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    proc._stopEscalationTimer = timer;
}

function persistTrackedWorkerForProcess(proc, organizer, extra = {}) {
    const state = buildTrackedWorkerState(proc, organizer, extra);
    if (state) {
        writeTrackedWorkerState(state);
    }
}

function requestOrganizerShutdown(reason) {
    const activeProc = organizerProcess;
    if (!activeProc) {
        return;
    }
    stopOrganizerProcessGracefully(activeProc, reason, { immediateForceOnWin: true });
}

// Security: Normalize renderer document URLs for strict trust checks across dev + packaged builds.
function normalizeRendererDocumentKey(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return null;
    }
    try {
        const parsed = new URL(rawUrl);
        const protocol = (parsed.protocol || '').toLowerCase();
        if (!TRUSTED_RENDERER_PROTOCOLS.has(protocol)) {
            return null;
        }
        if (protocol === 'file:') {
            let filePath = fileURLToPath(parsed);
            filePath = path.normalize(filePath);
            if (process.platform === 'win32') {
                filePath = filePath.toLowerCase();
            }
            return `file://${filePath}`;
        }

        let pathname = parsed.pathname || '/';
        try {
            pathname = decodeURIComponent(pathname);
        } catch {
            // Keep encoded pathname when decode fails.
        }
        pathname = pathname.replace(/\/+$/, '') || '/';
        return `${protocol}//${parsed.host.toLowerCase()}${pathname}`;
    } catch {
        return null;
    }
}

function redactUrlForLog(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return '(none)';
    }
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === 'file:') {
            if (SECURITY_DEBUG_ENABLED) {
                return parsed.toString();
            }
            let basename = '';
            try {
                basename = path.basename(fileURLToPath(parsed));
            } catch {
                basename = path.basename(parsed.pathname || '');
            }
            return basename ? `file://.../${basename}` : 'file://...(redacted)';
        }
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
        return SECURITY_DEBUG_ENABLED ? String(rawUrl) : '(redacted)';
    }
}

function currentMainWindowUrl() {
    if (!mainWindow || mainWindow.isDestroyed()) {
        return '';
    }
    return mainWindow.webContents.getURL() || '';
}

function getTrustedRendererDocumentKey() {
    return trustedRendererDocumentKey;
}

function logRejectedIpc(reason, event) {
    const senderUrl = event?.senderFrame?.url || '';
    const mainUrl = currentMainWindowUrl();
    console.error(
        `[SECURITY] Rejected IPC: ${reason}; senderFrame.url=${redactUrlForLog(senderUrl)}; mainWindow.url=${redactUrlForLog(mainUrl)}`
    );
}

// Security: Validate IPC sender origin
function validateSender(event) {
    if (!event || !mainWindow || mainWindow.isDestroyed()) {
        logRejectedIpc('main window unavailable', event);
        return false;
    }

    if (event.sender !== mainWindow.webContents) {
        logRejectedIpc('unexpected webContents', event);
        return false;
    }

    const senderFrame = event.senderFrame;
    const mainFrame = event.sender.mainFrame;
    const senderProcessId = Number(senderFrame?.processId);
    const mainProcessId = Number(mainFrame?.processId);
    const senderRoutingId = Number(senderFrame?.routingId);
    const mainRoutingId = Number(mainFrame?.routingId);
    const hasProcessAndRoutingIds =
        Number.isFinite(senderProcessId) &&
        Number.isFinite(mainProcessId) &&
        Number.isFinite(senderRoutingId) &&
        Number.isFinite(mainRoutingId);
    const isMainFrameSender = hasProcessAndRoutingIds
        ? (senderProcessId === mainProcessId && senderRoutingId === mainRoutingId)
        : (senderFrame === mainFrame);

    if (!senderFrame || !mainFrame || !isMainFrameSender) {
        logRejectedIpc('non-main-frame sender', event);
        return false;
    }

    const senderUrl = senderFrame.url || event.sender?.getURL?.() || '';
    const senderKey = normalizeRendererDocumentKey(senderUrl);
    const trustedKey = getTrustedRendererDocumentKey();
    if (!senderKey || !trustedKey || senderKey !== trustedKey) {
        logRejectedIpc('untrusted frame URL', event);
        return false;
    }
    return true;
}

function isMainTestMode() {
    return !app.isPackaged && (process.env.DATEBACK_TEST_MODE === '1' || process.env.NODE_ENV === 'test');
}

function getMainTestOverride(name) {
    if (!isMainTestMode()) {
        return undefined;
    }
    const overrides = globalThis.__DATEBACK_MAIN_TEST_OVERRIDES;
    if (!overrides || typeof overrides !== 'object') {
        return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, name)) {
        return undefined;
    }
    return overrides[name];
}

function getMainDep(name, fallback) {
    const override = getMainTestOverride(name);
    return override !== undefined ? override : fallback;
}

function spawnProcess(command, args, options) {
    const spawnFn = getMainDep('spawn', spawn);
    return spawnFn(command, args, options);
}

// Security: Ensure path is inside allowed directory (prevent path traversal)
function isPathInsideDir(filePath, allowedDir) {
    const canonicalFile = normalizePathForCompare(getCanonicalPath(filePath));
    const canonicalDir = normalizePathForCompare(getCanonicalPath(allowedDir));
    if (!canonicalFile || !canonicalDir) {
        return false;
    }
    const dirWithSep = canonicalDir.endsWith(path.sep) ? canonicalDir : canonicalDir + path.sep;
    return canonicalFile === canonicalDir || canonicalFile.startsWith(dirWithSep);
}

function normalizeFolderSelectionPurpose(rawPurpose) {
    if (typeof rawPurpose !== 'string') {
        return 'output';
    }
    const purpose = rawPurpose.trim().toLowerCase();
    if (!FOLDER_SELECTION_PURPOSES.has(purpose)) {
        return 'output';
    }
    return purpose;
}

function getApprovedDirectorySetForPurpose(purpose) {
    if (purpose === 'destination') {
        return approvedAutoUploadDestinationDirs;
    }
    if (purpose === 'staging') {
        return approvedAutoUploadStagingDirs;
    }
    return approvedOutputDirs;
}

function getAllApprovedDirectorySets() {
    return [
        approvedOutputDirs,
        approvedAutoUploadDestinationDirs,
        approvedAutoUploadStagingDirs
    ];
}

function approveDirectoryForPurpose(canonicalPath, rawPurpose) {
    const purpose = normalizeFolderSelectionPurpose(rawPurpose);
    getApprovedDirectorySetForPurpose(purpose).add(normalizePathForCompare(canonicalPath));
}

function approveRevealOnlyDirectory(dirPath) {
    try {
        const canonical = getCanonicalPath(dirPath);
        approvedRevealOnlyDirs.add(normalizePathForCompare(canonical));
    } catch {
        // Ignore invalid paths
    }
}

function approveDiscoveryReadDirectory(dirPath) {
    try {
        const canonical = getCanonicalPath(dirPath);
        approvedDiscoveryReadDirs.add(normalizePathForCompare(canonical));
        approvedRevealOnlyDirs.add(normalizePathForCompare(canonical));
    } catch {
        // Ignore invalid paths
    }
}

function approveZipFile(zipPath) {
    try {
        const canonicalZipPath = getCanonicalPath(zipPath);
        if (canonicalZipPath.toLowerCase().endsWith('.zip')) {
            approvedZipFiles.add(normalizePathForCompare(canonicalZipPath));
        }
    } catch {
        // Ignore invalid picker results; later validation will reject them.
    }
}

function isCanonicalInsideHome(canonicalPath) {
    const canonicalHome = normalizePathForCompare(getCanonicalPath(app.getPath('home')));
    const normalizedPath = normalizePathForCompare(canonicalPath);
    if (!canonicalHome || !normalizedPath) {
        return false;
    }
    const homeWithSep = canonicalHome.endsWith(path.sep) ? canonicalHome : canonicalHome + path.sep;
    return normalizedPath === canonicalHome || normalizedPath.startsWith(homeWithSep);
}

function isCanonicalInsideApprovedDirectory(canonicalPath) {
    return getAllApprovedDirectorySets().some((approvedSet) => (
        Array.from(approvedSet).some(approvedRoot => isPathInsideDir(canonicalPath, approvedRoot))
    ));
}

function isCanonicalInsideApprovedDiscoveryDir(canonicalPath) {
    return Array.from(approvedDiscoveryReadDirs).some(
        approvedRoot => isPathInsideDir(canonicalPath, approvedRoot)
    );
}

function authorizeReadPath(canonicalPath, { allowApprovedZip = false, error }) {
    if (
        isCanonicalInsideHome(canonicalPath) ||
        isCanonicalInsideApprovedDirectory(canonicalPath) ||
        isCanonicalInsideApprovedDiscoveryDir(canonicalPath)
    ) {
        return { success: true };
    }
    if (allowApprovedZip && isNormalizedPathInSet(approvedZipFiles, canonicalPath)) {
        return { success: true };
    }
    return { success: false, error };
}

function findNearestExistingPath(pathToCheck, fsExistsSync = fs.existsSync) {
    if (typeof pathToCheck !== 'string' || !pathToCheck.trim()) {
        throw new Error('Path is required');
    }
    let checkPath = pathToCheck;
    while (!fsExistsSync(checkPath)) {
        const parent = path.dirname(checkPath);
        if (!parent || parent === checkPath) {
            throw new Error(`Path root does not exist: ${checkPath}`);
        }
        checkPath = parent;
    }
    return checkPath;
}

async function getDiskFreeBytesForPath(pathToCheck) {
    const checkPath = findNearestExistingPath(pathToCheck);

    if (fs.promises && typeof fs.promises.statfs === 'function') {
        const stats = await fs.promises.statfs(checkPath);
        const blockSize = Number(stats.bsize ?? stats.frsize ?? 0);
        const availableBlocks = Number(stats.bavail ?? stats.bfree ?? 0);
        const freeBytes = blockSize * availableBlocks;
        if (Number.isFinite(freeBytes) && freeBytes >= 0) {
            return { freeBytes, volumePath: checkPath };
        }
    }

    const diskSpace = await checkDiskSpace(checkPath);
    return { freeBytes: diskSpace.free, volumePath: checkPath };
}

function ensureCanonicalWritableDirectory(dirPath, label = 'Directory') {
    if (!dirPath || typeof dirPath !== 'string') {
        throw new Error(`${label} path is required`);
    }
    if (dirPath.includes('\0') || dirPath.includes('\n') || dirPath.includes('\r')) {
        throw new Error(`${label} contains invalid characters`);
    }

    const requestedPath = path.resolve(dirPath);
    if (fs.existsSync(requestedPath)) {
        const requestedStat = fs.lstatSync(requestedPath);
        if (requestedStat.isSymbolicLink()) {
            throw new Error(`${label} cannot be a symbolic link`);
        }
    }

    let canonical = getCanonicalPath(requestedPath);

    if (isSensitiveRoot(canonical)) {
        throw new Error(`${label} must be a subfolder, not a root/system folder`);
    }

    if (!fs.existsSync(canonical)) {
        fs.mkdirSync(canonical, { recursive: true, mode: 0o700 });
    }

    canonical = realpathSyncNative(canonical);
    const stat = fs.lstatSync(canonical);
    if (!stat.isDirectory()) {
        throw new Error(`${label} path is not a directory`);
    }
    if (stat.isSymbolicLink()) {
        throw new Error(`${label} cannot be a symbolic link`);
    }

    const probe = path.join(canonical, `.dateback_write_test_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(probe, 'ok', { encoding: 'utf8' });
    fs.unlinkSync(probe);

    return canonical;
}

function requireApprovedWritableDirectory(dirPath, label, approvedSet, approvalError) {
    const normalizedPath = sanitizePathInput(dirPath, `${label} path`);

    if (isSensitiveRoot(normalizedPath)) {
        throw new Error(`${label} must be a subfolder, not a root/system folder`);
    }

    const canonicalCandidate = getCanonicalPath(normalizedPath);
    if (!isNormalizedPathInSet(approvedSet, canonicalCandidate)) {
        throw new Error(approvalError);
    }

    const canonicalWritable = ensureCanonicalWritableDirectory(normalizedPath, label);
    if (
        normalizePathForCompare(canonicalWritable) !== normalizePathForCompare(canonicalCandidate) &&
        !isNormalizedPathInSet(approvedSet, canonicalWritable)
    ) {
        throw new Error(`${label} validation changed after creation. Please choose it again with the folder picker.`);
    }
    return canonicalWritable;
}

function getCanonicalDefaultOutputDir() {
    const homeDir = app.getPath('home');
    const defaultPicDir = path.join(homeDir, 'Pictures', 'SnapchatMemories');
    return getCanonicalPath(defaultPicDir);
}

function authorizeOutputDirForOperation(canonicalOutputDir, options = {}) {
    const {
        rejectSensitiveRoot = false,
        sensitiveRootError = 'Output directory is a restricted system folder.',
        allowDefaultSubpath = false,
        allowApprovedExact = false,
        allowCurrentSessionExact = false,
        unapprovedError = 'Output directory not approved',
        unapprovedLogPrefix = null
    } = options;

    if (rejectSensitiveRoot && isSensitiveRoot(canonicalOutputDir)) {
        return { success: false, response: { success: false, error: sensitiveRootError } };
    }

    const normalizedCanonical = normalizePathForCompare(canonicalOutputDir);
    const canonicalDefault = allowDefaultSubpath ? getCanonicalDefaultOutputDir() : null;
    const normalizedDefault = canonicalDefault ? normalizePathForCompare(canonicalDefault) : null;
    const isDefault = !!normalizedDefault && (
        normalizedCanonical === normalizedDefault ||
        normalizedCanonical.startsWith(normalizedDefault + path.sep)
    );
    const isUserApproved = allowApprovedExact && isNormalizedPathInSet(approvedOutputDirs, canonicalOutputDir);
    const isCurrentSession = allowCurrentSessionExact && currentValidatedOutputDir && (
        normalizedCanonical === normalizePathForCompare(currentValidatedOutputDir)
    );

    if (!isDefault && !isUserApproved && !isCurrentSession) {
        if (unapprovedLogPrefix) {
            console.error(`${unapprovedLogPrefix}: ${canonicalOutputDir}`);
        }
        return { success: false, response: { success: false, error: unapprovedError } };
    }

    return { success: true };
}

function authorizeOpenFolderTarget(canonicalPath) {
    return (
        (currentValidatedOutputDir && isPathInsideDir(canonicalPath, currentValidatedOutputDir)) ||
        getAllApprovedDirectorySets().some((approvedSet) => (
            Array.from(approvedSet).some(approvedRoot => isPathInsideDir(canonicalPath, approvedRoot))
        )) ||
        isNormalizedPathInSet(approvedRevealOnlyDirs, canonicalPath)
    );
}

function sanitizeAndCanonicalizePath(rawPath, label) {
    let normalizedPath;
    try {
        normalizedPath = sanitizePathInput(rawPath, label);
    } catch (e) {
        return { success: false, response: { success: false, error: e.message } };
    }
    return { success: true, canonicalPath: getCanonicalPath(normalizedPath) };
}

function authorizeCanonicalOutputDir(canonicalOutputDir, options) {
    const outputAuthorization = authorizeOutputDirForOperation(canonicalOutputDir, options);
    if (!outputAuthorization.success) {
        return { success: false, response: outputAuthorization.response };
    }
    return { success: true };
}

function parseJsonFile(filePath, maxBytes = MAX_MANIFEST_BYTES) {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error('Manifest must be a regular file (symlinks are not allowed)');
    }
    if (stat.size > maxBytes) {
        throw new Error('Manifest file exceeds maximum allowed size');
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function canonicalizeManifestOutputDir(outputDirValue) {
    if (typeof outputDirValue !== 'string' || !outputDirValue.trim()) {
        return null;
    }
    try {
        return getCanonicalPath(outputDirValue.trim());
    } catch {
        return null;
    }
}

function loadParentOwnedManifest(parentManifestPath, canonicalOutputDir) {
    if (!fs.existsSync(parentManifestPath)) {
        return { owned: false, legacy: false, manifest: null, error: null };
    }

    try {
        const manifest = parseJsonFile(parentManifestPath);
        const manifestOutputDir = canonicalizeManifestOutputDir(manifest?.output_dir);
        if (!manifestOutputDir || normalizePathForCompare(manifestOutputDir) !== normalizePathForCompare(canonicalOutputDir)) {
            return { owned: false, legacy: path.basename(parentManifestPath) === '.batch_progress', manifest: null, error: null };
        }
        return {
            owned: true,
            legacy: path.basename(parentManifestPath) === '.batch_progress',
            manifest,
            error: null
        };
    } catch (error) {
        return { owned: false, legacy: path.basename(parentManifestPath) === '.batch_progress', manifest: null, error };
    }
}

function resolveResumeManifestForOutputDir(canonicalOutputDir) {
    const manifestInOutput = path.join(canonicalOutputDir, '.batch_progress.json');
    const legacyInOutput = path.join(canonicalOutputDir, '.batch_progress');
    const parentDir = path.dirname(canonicalOutputDir);
    const manifestInParent = path.join(parentDir, '.batch_progress.json');
    const legacyInParent = path.join(parentDir, '.batch_progress');

    for (const candidate of [manifestInOutput, legacyInOutput]) {
        if (!fs.existsSync(candidate)) {
            continue;
        }
        return {
            pathToUse: candidate,
            legacy: candidate === legacyInOutput,
            ownedFallback: false
        };
    }

    for (const candidate of [manifestInParent, legacyInParent]) {
        const parentManifest = loadParentOwnedManifest(candidate, canonicalOutputDir);
        if (parentManifest.error) {
            continue;
        }
        if (!parentManifest.owned) {
            continue;
        }
        return {
            pathToUse: candidate,
            legacy: parentManifest.legacy,
            ownedFallback: true
        };
    }

    return {
        pathToUse: null,
        legacy: false,
        ownedFallback: false
    };
}

function computeResumeZipSetFingerprint(primaryZipPath) {
    if (!primaryZipPath) {
        return null;
    }

    const zipPaths = new Set([primaryZipPath]);
    const primaryBase = path.basename(primaryZipPath);
    const primaryMatch = primaryBase.match(/^mydata~(\d+)\.zip$/i);

    if (primaryMatch) {
        const zipDir = path.dirname(primaryZipPath);
        const companionRe = new RegExp(`^mydata~${primaryMatch[1]}-\\d+\\.zip$`, 'i');
        for (const entry of fs.readdirSync(zipDir)) {
            if (!companionRe.test(entry)) {
                continue;
            }
            const companionPath = path.join(zipDir, entry);
            const st = fs.statSync(companionPath);
            if (st.isFile()) {
                zipPaths.add(companionPath);
            }
        }
    }

    return [...zipPaths].sort().map((zipPath) => {
        const st = fs.statSync(zipPath);
        return `${path.basename(zipPath)}|${st.size}|${Math.floor(st.mtimeMs / 1000)}`;
    }).join(';');
}

function getStartOverTargets(canonicalOutputDir) {
    const targets = [];
    if (!fs.existsSync(canonicalOutputDir)) {
        return targets;
    }

    const items = fs.readdirSync(canonicalOutputDir);
    for (const item of items) {
        if (
            item.startsWith('Processed_Memories') ||
            item.startsWith('Corrupted_Memories') ||
            item.startsWith('temp_processing') ||
            item === '.staging' ||
            item === 'detailed_report.json' ||
            item === '.upload_ledger.jsonl' ||
            item === '.batch_progress.json' ||
            item === '.batch_progress' ||
            item.startsWith('.dateback')
        ) {
            targets.push({
                name: item,
                itemPath: path.join(canonicalOutputDir, item)
            });
        }
    }

    return targets;
}

function validateStartOverDirectoryTree(dirPath) {
    const items = fs.readdirSync(dirPath);
    for (const subItem of items) {
        const subPath = path.join(dirPath, subItem);
        const subStat = fs.lstatSync(subPath);
        if (subStat.isSymbolicLink()) {
            throw new Error(`Cannot clear output folder because it contains a symbolic link: ${subPath}`);
        }
        if (subStat.isDirectory()) {
            validateStartOverDirectoryTree(subPath);
        }
    }
}

function enforceAuthorizedSender(event, unauthorizedResponse) {
    if (!validateSender(event)) {
        return unauthorizedResponse;
    }
    return null;
}

function validateExternalUrlInput(url) {
    if (typeof url !== 'string' || url.length > 2048) {
        return { success: false, error: 'Invalid URL' };
    }
    return null;
}

const validateAndCanonicalizeOutputDir = createValidateAndCanonicalizeOutputDir({
    approvedOutputDirs,
    getCurrentValidatedOutputDir: () => currentValidatedOutputDir
});

async function resolveAndValidateAutoUploadOptions(
    { autoUpload, destinationDir, cacheGb, cacheLowGb, uploadMode, stagingDir, maxUploadRetries },
    canonicalOutputDir,
    { withDiskPreflight = false, isRetry = false, cacheComputation = null } = {}
) {
    const autoUploadEnabled = !!autoUpload;
    const normalizedUploadMode = uploadMode === 'move' ? 'move' : 'copy';
    const hasExplicitValue = (val) => val !== null && val !== undefined && !(typeof val === 'string' && val.trim() === '');
    const resolvedCacheGb = hasExplicitValue(cacheGb) ? Number(cacheGb) : DEFAULT_CACHE_GB;
    const resolvedCacheLowGb = hasExplicitValue(cacheLowGb) ? Number(cacheLowGb) : DEFAULT_CACHE_LOW_GB;
    const resolvedMaxUploadRetries = hasExplicitValue(maxUploadRetries) ? Number(maxUploadRetries) : DEFAULT_MAX_UPLOAD_RETRIES;
    const providedStagingDir = typeof stagingDir === 'string' && stagingDir.trim().length > 0;

    let canonicalDestinationDir = null;
    let canonicalStagingDir = null;

    if (autoUploadEnabled) {
        if (!destinationDir || typeof destinationDir !== 'string' || destinationDir.trim().length === 0) {
            return { success: false, response: { success: false, error: 'Destination directory is required when Auto Upload is enabled.' } };
        }
        if (!Number.isFinite(resolvedCacheGb) || resolvedCacheGb <= 0) {
            return { success: false, response: { success: false, error: 'Cache GB must be greater than 0.' } };
        }
        if (!Number.isFinite(resolvedCacheLowGb) || resolvedCacheLowGb < 0 || resolvedCacheLowGb > resolvedCacheGb) {
            return { success: false, response: { success: false, error: 'Cache Low GB must be between 0 and Cache GB.' } };
        }
        if (isRetry && (!Number.isInteger(resolvedMaxUploadRetries) || resolvedMaxUploadRetries <= 0)) {
            return { success: false, response: { success: false, error: 'Max upload retries must be a positive integer.' } };
        }

        try {
            canonicalDestinationDir = requireApprovedWritableDirectory(
                destinationDir.trim(),
                'Destination directory',
                approvedAutoUploadDestinationDirs,
                'Destination directory not approved. Please choose it with the folder picker.'
            );
            const stagingCandidate = providedStagingDir
                ? stagingDir.trim()
                : path.join(canonicalOutputDir, '.staging');
            canonicalStagingDir = providedStagingDir
                ? requireApprovedWritableDirectory(
                    stagingCandidate,
                    'Staging directory',
                    approvedAutoUploadStagingDirs,
                    'Staging directory not approved. Please choose it with the folder picker.'
                )
                : ensureCanonicalWritableDirectory(stagingCandidate, 'Staging directory');
        } catch (e) {
            return { success: false, response: { success: false, errorType: 'PATH_VALIDATION', message: e.message, error: e.message } };
        }

        if (canonicalDestinationDir === canonicalStagingDir) {
            return {
                success: false,
                response: {
                    success: false,
                    errorType: 'PATH_VALIDATION',
                    message: 'Destination and staging folders must be different.',
                    error: 'Destination and staging folders must be different.'
                }
            };
        }

        if (isPathInsideDir(canonicalDestinationDir, canonicalStagingDir)) {
            return {
                success: false,
                response: {
                    success: false,
                    errorType: 'PATH_VALIDATION',
                    message: 'Destination folder cannot be inside the staging folder.',
                    error: 'Destination folder cannot be inside the staging folder.'
                }
            };
        }

        if (isPathInsideDir(canonicalStagingDir, canonicalDestinationDir)) {
            return {
                success: false,
                response: {
                    success: false,
                    errorType: 'PATH_VALIDATION',
                    message: 'Staging folder cannot be inside the destination folder.',
                    error: 'Staging folder cannot be inside the destination folder.'
                }
            };
        }

        if (isPathInsideDir(canonicalDestinationDir, canonicalOutputDir)) {
            return {
                success: false,
                response: {
                    success: false,
                    errorType: 'PATH_VALIDATION',
                    message: 'Destination folder cannot be inside the processing output root.',
                    error: 'Destination folder cannot be inside the processing output root.'
                }
            };
        }

        if (isPathInsideDir(canonicalOutputDir, canonicalDestinationDir)) {
            return {
                success: false,
                response: {
                    success: false,
                    errorType: 'PATH_VALIDATION',
                    message: 'Destination folder cannot be a parent of the processing output root.',
                    error: 'Destination folder cannot be a parent of the processing output root.'
                }
            };
        }

        if (withDiskPreflight) {
            const stagingPathForCheck = canonicalStagingDir || path.join(canonicalOutputDir, '.staging');
            try {
                const { freeBytes, volumePath } = await getDiskFreeBytesForPath(stagingPathForCheck);
                const gib = 1024 ** 3;
                const freeGb = freeBytes / gib;
                const safetyBufferGb = Math.max(10, Math.round((freeGb * 0.10) * 10) / 10);
                const requiredGb = resolvedCacheGb + safetyBufferGb;
                const requiredBytes = requiredGb * gib;
                const roundedFreeGb = Math.round(freeGb * 10) / 10;
                const roundedRequiredGb = Math.round(requiredGb * 10) / 10;

                console.log(`[AUTO UPLOAD PREFLIGHT] free=${roundedFreeGb} GB required=${roundedRequiredGb} GB cache=${resolvedCacheGb} GB buffer=${safetyBufferGb} GB stagingPath=${stagingPathForCheck}`);

                if (freeBytes < requiredBytes) {
                    return {
                        success: false,
                        response: {
                            success: false,
                            errorType: 'DISK_SPACE',
                            message: 'Not enough free disk space on the staging volume for Auto Upload Mode.',
                            details: {
                                free_gb: roundedFreeGb,
                                cache_gb: resolvedCacheGb,
                                safety_buffer_gb: safetyBufferGb,
                                required_gb: roundedRequiredGb,
                                path: stagingPathForCheck,
                                volume_path: volumePath
                            }
                        }
                    };
                }
            } catch (e) {
                return {
                    success: false,
                    response: {
                        success: false,
                        errorType: 'DISK_SPACE',
                        message: `Unable to check free disk space for staging volume: ${e.message}`,
                        details: {
                            cache_gb: resolvedCacheGb,
                            path: stagingPathForCheck
                        }
                    }
                };
            }

            if (cacheComputation && cacheComputation.mode === 'automatic') {
                const freeGb = Number(cacheComputation.freeGb);
                const reserveGb = Number(cacheComputation.reserveGb);
                const volumePath = typeof cacheComputation.volumePath === 'string' ? cacheComputation.volumePath : 'unknown';
                const debugLine = `Auto cache computed: free=${freeGb.toFixed(1)} GB, reserve=${reserveGb.toFixed(1)} GB, cache_gb=${resolvedCacheGb}, cache_low_gb=${resolvedCacheLowGb}, volumePath=${volumePath}`;
                console.log(debugLine);
                if (logger) {
                    logger.debug('Auto cache computed', {
                        freeGb,
                        reserveGb,
                        cacheGb: resolvedCacheGb,
                        cacheLowGb: resolvedCacheLowGb,
                        volumePath
                    });
                }
            }
        }
    }

    return {
        success: true,
        options: {
            autoUploadEnabled,
            normalizedUploadMode,
            resolvedCacheGb,
            resolvedCacheLowGb,
            resolvedMaxUploadRetries,
            providedStagingDir,
            canonicalDestinationDir,
            canonicalStagingDir
        }
    };
}

function buildOrganizerArgsForStart({
    canonicalZipPath,
    canonicalOutputDir,
    pauseBetweenBatches,
    resumeMode,
    autoUploadOptions
}) {
    const cliArgs = [
        '--zip', canonicalZipPath,
        '--output', canonicalOutputDir
    ];

    if (pauseBetweenBatches) {
        cliArgs.push('--pause-batches');
    }
    if (resumeMode === 'trust') {
        cliArgs.push('--trust-manifest');
    }
    if (autoUploadOptions.autoUploadEnabled) {
        cliArgs.push('--auto-upload');
        cliArgs.push('--destination-dir', autoUploadOptions.canonicalDestinationDir);
        cliArgs.push('--cache-gb', String(autoUploadOptions.resolvedCacheGb));
        cliArgs.push('--cache-low-gb', String(autoUploadOptions.resolvedCacheLowGb));
        cliArgs.push('--upload-mode', autoUploadOptions.normalizedUploadMode);
        if (autoUploadOptions.providedStagingDir) {
            cliArgs.push('--staging-dir', autoUploadOptions.canonicalStagingDir);
        }
    }

    return cliArgs;
}

function buildOrganizerArgsForRetry({
    reportPath,
    canonicalOutputDir,
    autoUploadOptions
}) {
    const retryArgs = [
        '--retry-report', reportPath,
        '--output', canonicalOutputDir
    ];

    if (autoUploadOptions.autoUploadEnabled) {
        retryArgs.push('--auto-upload');
        retryArgs.push('--destination-dir', autoUploadOptions.canonicalDestinationDir);
        retryArgs.push('--cache-gb', String(autoUploadOptions.resolvedCacheGb));
        retryArgs.push('--cache-low-gb', String(autoUploadOptions.resolvedCacheLowGb));
        retryArgs.push('--upload-mode', autoUploadOptions.normalizedUploadMode);
        retryArgs.push('--max-upload-retries', String(autoUploadOptions.resolvedMaxUploadRetries));
        if (autoUploadOptions.providedStagingDir) {
            retryArgs.push('--staging-dir', autoUploadOptions.canonicalStagingDir);
        }
    }

    return retryArgs;
}

function prepareStartOrganizerRun({
    isDev,
    cliArgs,
    pauseBetweenBatches,
    autoUploadEnabled,
    cleanupOrphanedProcessesFn,
    resolveOrganizerCommandFn
}) {
    // CLEANUP: Kill any orphaned processes before starting new one
    cleanupOrphanedProcessesFn();
    const organizer = resolveOrganizerCommandFn(isDev, cliArgs);

    const processEnv = buildOrganizerProcessEnv(organizer.ffmpegPath);

    // Add logging directory if logger is initialized
    if (logger) {
        processEnv.DATEBACK_LOG_DIR = logger.getLogDirectory();
        logger.info('Starting processing', {
            pauseBetweenBatches,
            autoUpload: autoUploadEnabled
        });
    }

    return { organizer, processEnv };
}

function prepareRetryOrganizerRun({
    isDev,
    retryArgs,
    resolveOrganizerCommandFn
}) {
    const organizer = resolveOrganizerCommandFn(isDev, retryArgs);
    const processEnv = buildOrganizerProcessEnv(organizer.ffmpegPath);
    if (logger) {
        processEnv.DATEBACK_LOG_DIR = logger.getLogDirectory();
    }
    return { organizer, processEnv };
}

function buildOrganizerProcessEnv(ffmpegPath, envSource = process.env, platform = process.platform) {
    const processEnv = {};
    const entries = Object.entries(envSource || {});

    // Preserve a single PATH key (Windows env objects can contain both PATH and Path)
    const pathEntry = entries.find(([k, v]) => typeof v === 'string' && k.toLowerCase() === 'path');
    if (pathEntry) {
        processEnv.PATH = pathEntry[1];
    }

    const commonAllowlist = new Set(['HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG']);
    const windowsAllowlist = new Set([
        'SYSTEMROOT',
        'WINDIR',
        'COMSPEC',
        'USERPROFILE',
        'HOMEDRIVE',
        'HOMEPATH',
        'APPDATA',
        'LOCALAPPDATA',
        'SYSTEMDRIVE',
        'PATHEXT',
        'NUMBER_OF_PROCESSORS',
        'PROCESSOR_ARCHITECTURE'
    ]);

    const seenKeysLower = new Set(['path']);

    for (const [name, value] of entries) {
        if (typeof value !== 'string') {
            continue;
        }
        const upper = name.toUpperCase();
        const lower = name.toLowerCase();
        if (seenKeysLower.has(lower)) {
            continue;
        }

        const isAllowedCommon = commonAllowlist.has(name) || (platform === 'win32' && commonAllowlist.has(upper));
        const isAllowedWindows = platform === 'win32' && windowsAllowlist.has(upper);
        const isAllowedDynamic =
            name === 'LC_ALL' ||
            name.startsWith('LC_') ||
            name === 'DATEBACK_LOG_DIR' ||
            name.startsWith('DATEBACK_LOG_') ||
            name.startsWith('DATEBACK_DEBUG');

        if (isAllowedCommon || isAllowedWindows || isAllowedDynamic) {
            processEnv[name] = value;
            seenKeysLower.add(lower);
        }
    }

    processEnv.FFMPEG_PATH = ffmpegPath;
    return processEnv;
}

function checkRegularNonSymlinkZipFile(rawPath) {
    const resolvedPath = path.resolve(rawPath);
    const fsLstatSync = getMainDep('fsLstatSync', fs.lstatSync.bind(fs));
    const fsRealpathSync = getMainDep('fsRealpathSync', realpathSyncNative);

    const zipStat = fsLstatSync(resolvedPath);
    if (!zipStat.isFile() || zipStat.isSymbolicLink()) {
        return { ok: false, error: 'ZIP path must be a regular file (symlinks are blocked).' };
    }

    const realPath = fsRealpathSync(resolvedPath);
    if (normalizePathForCompare(realPath) !== normalizePathForCompare(resolvedPath)) {
        return { ok: false, error: 'ZIP path cannot reside inside a symlinked directory.' };
    }

    return { ok: true, canonicalZipPath: realPath };
}

async function validateZipArchive(rawOrCanonicalZipPath) {
    try {
        if (!rawOrCanonicalZipPath.toLowerCase().endsWith('.zip')) {
            return { found: false, error: 'Selected file is not a ZIP archive.', count: 0 };
        }

        const fileCheck = checkRegularNonSymlinkZipFile(rawOrCanonicalZipPath);
        if (!fileCheck.ok) {
            return { found: false, error: fileCheck.error, count: 0 };
        }

        const inspectZipArchiveFn = getMainDep('inspectZipArchive', inspectZipArchive);
        return await inspectZipArchiveFn(fileCheck.canonicalZipPath);
    } catch (error) {
        return { found: false, error: error.message, count: 0 };
    }
}

function validateZipPathForProcessing(zipPath) {
    let normalizedZipPath;

    try {
        normalizedZipPath = sanitizePathInput(zipPath, 'ZIP path');
    } catch (error) {
        return { success: false, response: { success: false, error: error.message } };
    }

    const resolvedZipPath = path.resolve(normalizedZipPath);
    let canonicalZipPath;
    try {
        // Lstat the raw resolved path BEFORE canonicalizing so symlinks and symlinked parents are caught.
        const zipStat = fs.lstatSync(resolvedZipPath);
        if (!zipStat.isFile() || zipStat.isSymbolicLink()) {
            return { success: false, response: { success: false, error: 'ZIP path must be a regular file, not a symlink' } };
        }
        canonicalZipPath = realpathSyncNative(resolvedZipPath);
        if (normalizePathForCompare(canonicalZipPath) !== normalizePathForCompare(resolvedZipPath)) {
            return { success: false, response: { success: false, error: 'ZIP path cannot reside inside a symlinked directory' } };
        }
    } catch (e) {
        return { success: false, response: { success: false, error: `Cannot access ZIP file: ${e.message}` } };
    }

    const authorization = authorizeReadPath(canonicalZipPath, {
        allowApprovedZip: true,
        error: 'ZIP path is outside approved locations. Please choose it with the file picker.'
    });
    if (!authorization.success) {
        return {
            success: false,
            response: {
                success: false,
                error: authorization.error,
                errorType: 'PATH_VALIDATION'
            }
        };
    }

    return { success: true, canonicalZipPath };
}

// Validate ZIP file
ipcMain.handle('validate-zip', async (event, zipPath) => {
    if (!validateSender(event)) {
        return { found: false, error: 'Unauthorized sender', count: 0 };
    }

    try {
        const normalizedZipPath = sanitizePathInput(zipPath, 'ZIP path');
        if (!normalizedZipPath.toLowerCase().endsWith('.zip')) {
            return { found: false, error: 'Selected file is not a ZIP archive.', count: 0 };
        }
        const resolvedZipPath = path.resolve(normalizedZipPath);
        const canonicalCandidate = getCanonicalPath(resolvedZipPath);
        const authorization = authorizeReadPath(canonicalCandidate, {
            allowApprovedZip: true,
            error: 'ZIP path is outside approved locations. Please choose it with the file picker.'
        });
        if (!authorization.success) {
            return { found: false, error: authorization.error, count: 0 };
        }
        return await validateZipArchive(resolvedZipPath);
    } catch (error) {
        return { found: false, error: error.message, count: 0 };
    }
});

// Check Disk Space
ipcMain.handle('get-disk-space', async (event, pathToCheck) => {
    if (!validateSender(event)) {
        return { success: false, error: 'Unauthorized sender' };
    }

    try {
        const requestedPath = (typeof pathToCheck === 'string' && pathToCheck.trim())
            ? sanitizePathInput(pathToCheck, 'Disk check path')
            : app.getPath('home');
        const canonicalRequestedPath = getCanonicalPath(requestedPath);
        const authorization = authorizeReadPath(canonicalRequestedPath, {
            error: 'Disk check path is outside approved locations.'
        });
        if (!authorization.success) {
            return { success: false, error: authorization.error };
        }
        const { freeBytes } = await getDiskFreeBytesForPath(requestedPath);
        const checkPath = findNearestExistingPath(requestedPath);
        const diskSpace = await checkDiskSpace(checkPath);
        return { success: true, free: freeBytes, size: diskSpace.size };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('get-disk-free-bytes', async (event, pathToCheck) => {
    if (!validateSender(event)) {
        return { success: false, error: 'Unauthorized sender' };
    }

    try {
        const requestedPath = (typeof pathToCheck === 'string' && pathToCheck.trim())
            ? sanitizePathInput(pathToCheck, 'Disk check path')
            : app.getPath('home');
        const canonicalRequestedPath = getCanonicalPath(requestedPath);
        const authorization = authorizeReadPath(canonicalRequestedPath, {
            error: 'Disk check path is outside approved locations.'
        });
        if (!authorization.success) {
            return { success: false, error: authorization.error };
        }
        const { freeBytes, volumePath } = await getDiskFreeBytesForPath(requestedPath);
        return { success: true, freeBytes, volumePath };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

// Create application menu with About dialog
function createMenu() {
    const template = [
        {
            label: app.name,
            submenu: [
                {
                    label: 'About DateBack',
                    click: () => {
                        dialog.showMessageBox(getDialogParentWindow(), {
                            type: 'info',
                            title: 'About DateBack',
                            message: 'DateBack',
                            detail: `Version: ${getAppVersionString()}

Archive Memories the Right Way

This software uses FFmpeg (https://ffmpeg.org) 
licensed under GPL v2.0+ (includes GPL codecs).

Not affiliated with Snap Inc. 
Snapchat® is a registered trademark of Snap Inc.

© 2026 Giovanni Lunetta
Free for personal, non-commercial use. All rights reserved.`,
                            buttons: ['OK']
                        });
                    }
                },
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' }
            ]
        },
        {
            label: 'Edit',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'selectAll' }
            ]
        },
        {
            label: 'Window',
            submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                { type: 'separator' },
                { role: 'front' }
            ]
        },
        {
            label: 'Help',
            submenu: [
                {
                    label: 'Support',
                    click: () => {
                        openExternalSafely('mailto:support@dateback.app');
                    }
                },
                { type: 'separator' },
                {
                    label: 'Export Support Logs…',
                    accelerator: 'CmdOrCtrl+Shift+L',
                    click: async () => {
                        try {
                            if (!logger || !supportLogs) {
                                dialog.showErrorBox('Not Ready', 'Logging system not initialized');
                                return;
                            }

                            const filename = supportLogs.getDefaultZipFilename();
                            const result = await dialog.showSaveDialog(getDialogParentWindow(), {
                                title: 'Export Support Logs',
                                defaultPath: path.join(app.getPath('desktop'), filename),
                                filters: [{ name: 'ZIP Files', extensions: ['zip'] }]
                            });

                            if (result.canceled || !result.filePath) {
                                return;
                            }

                            await supportLogs.createSupportZip(result.filePath);

                            // Show success and reveal file
                            shell.showItemInFolder(result.filePath);

                            // Send event to renderer to show custom modal
                            if (mainWindow && !mainWindow.isDestroyed()) {
                                mainWindow.webContents.send('show-logs-exported-modal', {
                                    filename: path.basename(result.filePath)
                                });
                            }
                        } catch (error) {
                            if (logger) {
                                logger.error('Failed to export logs from menu', { error: error.message });
                            }
                            dialog.showErrorBox('Export Failed', `Error: ${error.message}`);
                        }
                    }
                },
                {
                    label: 'Reveal Logs Folder',
                    click: async () => {
                        if (logger) {
                            try {
                                const openErr = await shell.openPath(logger.getLogDirectory());
                                if (openErr) {
                                    logger.warn('Failed to reveal logs folder', { error: openErr });
                                }
                            } catch (err) {
                                logger.warn('Failed to reveal logs folder', { error: err?.message || String(err) });
                            }
                        } else {
                            dialog.showErrorBox('Not Ready', 'Logging system not initialized');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Support the Project ☕',
                    click: () => {
                        openExternalSafely('https://www.buymeacoffee.com/giovannilunetta');
                    }
                },
                { type: 'separator' },
                {
                    label: 'View Licenses',
                    click: async () => {
                        const licenseInfo = `This software uses the following third-party components:

• FFmpeg v8.0.1 - GPL v2.0+
  Includes GPL-licensed codecs (libx264, libx265)
  Source: https://github.com/FFmpeg/FFmpeg
  License: See licenses/GPL-2.0.txt in app bundle
  Complete source package: https://dateback.app/licenses/ffmpeg-source.zip
  https://ffmpeg.org

• Electron - MIT License

• Python - PSF License

• Pillow - HPND License

• Requests - Apache 2.0

Full license details are included in the LICENSE file 
bundled with this application.`;

                        dialog.showMessageBox(getDialogParentWindow(), {
                            type: 'info',
                            title: 'Third-Party Licenses',
                            message: 'Third-Party Licenses',
                            detail: licenseInfo,
                            buttons: ['OK']
                        });
                    }
                }
            ]
        }
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
}

function getAppVersionString() {
    try {
        const version = typeof app.getVersion === 'function' ? app.getVersion() : '';
        if (typeof version === 'string' && version.trim()) {
            return version.trim();
        }
    } catch (_error) {
        // Fall back to a stable placeholder if Electron cannot provide a version.
    }
    return 'Unknown';
}

// Helper to kill orphaned Python processes from previous runs
function cleanupOrphanedProcesses() {
    console.log('[Cleanup] Checking for tracked organizer worker...');
    try {
        const { state, parseError } = loadTrackedWorkerStateRecord();
        if (!state) {
            if (parseError) {
                clearTrackedWorkerState();
            }
            return;
        }

        const trackedPid = Number(state.pid);
        if (!Number.isInteger(trackedPid) || trackedPid <= 0 || !Array.isArray(state.verificationTokens) || state.verificationTokens.length === 0) {
            clearTrackedWorkerState();
            return;
        }

        const commandText = getTrackedWorkerCommandText(trackedPid);
        if (!commandText) {
            clearTrackedWorkerState(trackedPid);
            console.log(`[Cleanup] Removed stale worker state for pid=${trackedPid}`);
            return;
        }

        if (!trackedWorkerStateMatchesCommand(state, commandText)) {
            clearTrackedWorkerState(trackedPid);
            console.log(`[Cleanup] Worker state pid=${trackedPid} did not match a DateBack organizer command; skipping termination.`);
            return;
        }

        writeTrackedWorkerState({
            ...state,
            cleanupRequestedAt: new Date().toISOString()
        });

        const terminated = terminateTrackedWorkerProcessTree(trackedPid);
        clearTrackedWorkerState(trackedPid);
        if (terminated === false) {
            console.log(`[Cleanup] Tracked worker pid=${trackedPid} was already gone.`);
            return;
        }

        console.log(`✓ Terminated tracked organizer worker pid=${trackedPid}`);
    } catch (e) {
        console.warn('[Cleanup] Error during process cleanup:', e.message);
    }
}

function resolveOrganizerCommand(isDev, baseArgs = []) {
    const archSubdir = process.platform === 'win32'
        ? 'win-x64'
        : `mac-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
    const binDir = isDev
        ? path.join(__dirname, 'assets', 'bin', archSubdir)
        : path.join(process.resourcesPath, 'bin');
    const ext = process.platform === 'win32' ? '.exe' : '';
    const binaryPath = path.join(binDir, `memory-organizer${ext}`);
    const ffmpegPath = path.join(binDir, `ffmpeg${ext}`);

    if (isDev) {
        const devCliPath = path.join(__dirname, 'python', 'cli.py');
        if (fs.existsSync(devCliPath)) {
            const pythonCmd = process.env.DATEBACK_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
            return {
                command: pythonCmd,
                args: [devCliPath, ...baseArgs],
                ffmpegPath
            };
        }
    }

    return {
        command: binaryPath,
        args: baseArgs,
        ffmpegPath
    };
}

function runOrganizerSubprocess({ organizer, env, mode, sessionOutputDir = null }) {
    return new Promise((resolve) => {
        let settled = false;
        const settle = (payload) => {
            if (settled) return;
            settled = true;
            resolve(payload);
        };

        let proc;
        const previousValidatedOutputDir = currentValidatedOutputDir;
        const spawnOptions = mode === 'start'
            ? {
                stdio: ['pipe', 'pipe', 'pipe'], // Enable stdin for resume signals
                env,
                shell: false,
                ...(process.platform !== 'win32' ? { detached: true } : {})
            }
            : {
                env,
                shell: false,
                ...(process.platform !== 'win32' ? { detached: true } : {})
            };

        if (mode === 'start') {
            try {
                proc = spawnProcess(organizer.command, organizer.args, spawnOptions);
            } catch (err) {
                if (logger) {
                    logger.error('Python process spawn threw synchronously', { error: err.message, stack: err.stack });
                }
                stopSleepPreventionSafely();
                clearTrackedWorkerState();
                settle({ success: false, error: `Failed to start processing: ${err.message}` });
                return;
            }
            proc._sessionOutputDir = (typeof sessionOutputDir === 'string' && sessionOutputDir.trim().length > 0)
                ? sessionOutputDir
                : null;
            setOrganizerProcess(proc);
            if (proc._sessionOutputDir) {
                setSessionOutputDir(proc._sessionOutputDir);
            }
        } else {
            try {
                proc = spawnProcess(organizer.command, organizer.args, spawnOptions);
            } catch (err) {
                stopSleepPreventionSafely();
                clearTrackedWorkerState();
                settle({ success: false, error: err.message });
                return;
            }
            proc._sessionOutputDir = (typeof sessionOutputDir === 'string' && sessionOutputDir.trim().length > 0)
                ? sessionOutputDir
                : currentValidatedOutputDir;
            setOrganizerProcess(proc);
        }

        persistTrackedWorkerForProcess(proc, organizer, {
            mode
        });

        let output = '';
        let stats = null;
        let runtimeDiskFull = null;
        let lastOrganizerOutputAt = Date.now();
        let stalledEventSent = false;
        const watchdogMs = Number(process.env.DATEBACK_ORGANIZER_WATCHDOG_MS || (5 * 60 * 1000));
        const watchdogTimer = mode === 'start' && Number.isFinite(watchdogMs) && watchdogMs > 0
            ? setInterval(() => {
                if (stalledEventSent || Date.now() - lastOrganizerOutputAt < watchdogMs) {
                    return;
                }
                stalledEventSent = true;
                if (logger) {
                    logger.warn('Memory organizer appears stalled', { watchdogMs });
                }
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('progress-update', {
                        type: 'stalled',
                        schema_version: 1,
                        message: 'DateBack has not received worker progress recently. It is still waiting for the organizer process.'
                    });
                }
            }, Math.min(watchdogMs, 60 * 1000))
            : null;
        if (watchdogTimer && typeof watchdogTimer.unref === 'function') {
            watchdogTimer.unref();
        }

        const handleStdoutLine = (rawLine) => {
            const line = rawLine.trim();
            if (!line) {
                return;
            }

            if (mode === 'start') {
                const now = Date.now();
                if (logger && now - lastPythonSampleLogAt > 2000) {
                    lastPythonSampleLogAt = now;
                    logger.debug('Python output', { sampleLines: [line] });
                }

                try {
                    const msg = JSON.parse(line);
                    if (msg && typeof msg === 'object') {
                        if (msg.type === 'disk_full') {
                            runtimeDiskFull = { ...msg };
                            if (mainWindow && !mainWindow.isDestroyed()) {
                                mainWindow.webContents.send('progress-update', msg);
                            }
                            return;
                        }
                        if (msg.type === 'error' && msg.errorType === 'DISK_FULL') {
                            runtimeDiskFull = {
                                type: 'disk_full',
                                ...(msg.details || {}),
                                message: msg.message || msg.details?.message || 'DateBack stopped because the drive ran out of space.'
                            };
                            if (mainWindow && !mainWindow.isDestroyed()) {
                                mainWindow.webContents.send('progress-update', runtimeDiskFull);
                            }
                            return;
                        }
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('progress-update', msg);
                        }
                        return;
                    }
                } catch {
                    // Regular non-JSON log line
                }

                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('log-message', line);
                }
                return;
            }

            // Retry mode: parse JSON events and forward progress-update too
            if (line.startsWith('{')) {
                try {
                    const msg = JSON.parse(line);
                    if (msg && typeof msg === 'object') {
                        if (msg.type === 'complete' && msg.stats) {
                            stats = msg.stats;
                        }
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('progress-update', msg);
                        }
                        return;
                    }
                } catch {
                    // Fall through as plain log text
                }
            }

            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('log-message', line);
            }
        };

        const stdoutLineBuffer = createLineBuffer(handleStdoutLine);

        proc.stdout.on('data', (data) => {
            lastOrganizerOutputAt = Date.now();
            stalledEventSent = false;
            if (mode !== 'start') {
                output = appendTailCapped(output, data.toString());
            }
            stdoutLineBuffer.push(data);
        });

        proc.stderr.on('data', (data) => {
            lastOrganizerOutputAt = Date.now();
            stalledEventSent = false;
            const stderrOutput = data.toString();
            if (mode === 'start') {
                // Log first 500 chars of stderr
                if (logger) {
                    logger.warn('Python stderr', { output: stderrOutput.substring(0, 500) });
                }

                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('log-message', stderrOutput);
                }
                return;
            }

            output = appendTailCapped(output, stderrOutput);
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('log-message', stderrOutput);
            }
        });

        proc.on('close', (code) => {
            stdoutLineBuffer.flush();
            clearStopEscalationTimer(proc);
            if (watchdogTimer) {
                clearInterval(watchdogTimer);
            }
            stopSleepPreventionSafely();

            if (mode === 'start') {
                // Log exit code
                if (logger) {
                    logger.info('Python process exited', { exitCode: code, intentionalStop: !!proc._intentionallyStopped });

                    // Track error for error report generation
                    if (code !== 0 && !proc._intentionallyStopped) {
                        lastError = {
                            error: new Error(`Python process exited with code ${code}`),
                            step: 'Memory Processing',
                            context: { pythonExitCode: code }
                        };
                    }
                }

                clearOrganizerProcess(proc);
                clearTrackedWorkerState(proc.pid);
                clearSessionOutputDir();

                // Check if this was an intentional stop (user clicked Stop/Cancel/Pause)
                if (proc._intentionallyStopped) {
                    settle({ success: true, stopped: true });
                } else if (runtimeDiskFull) {
                    settle({
                        success: false,
                        errorType: 'DISK_FULL',
                        message: runtimeDiskFull.message || 'DateBack stopped because the drive ran out of space.',
                        details: runtimeDiskFull
                    });
                } else if (code === 0) {
                    settle({ success: true });
                } else {
                    settle({ success: false, error: `Process exited with code ${code}` });
                }
                return;
            }

            clearOrganizerProcess(proc);
            clearTrackedWorkerState(proc.pid);
            if (proc._intentionallyStopped) {
                settle({ success: true, stopped: true });
            } else if (code === 0) {
                settle({ success: true, message: output, stats });
            } else {
                settle({ success: false, error: output || 'Retry process failed' });
            }
        });

        proc.on('error', (err) => {
            clearStopEscalationTimer(proc);
            if (watchdogTimer) {
                clearInterval(watchdogTimer);
            }
            stopSleepPreventionSafely();

            if (mode === 'start') {
                // Log spawn error
                if (logger) {
                    logger.error('Python process spawn failed', { error: err.message, stack: err.stack });
                }
                lastError = { error: err, step: 'Spawn Memory Organizer', context: {} };

                // Send error to renderer for user feedback
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('log-message', `❌ Fatal Error: ${err.message}`);
                }
                clearOrganizerProcess(proc);
                clearTrackedWorkerState(proc?.pid ?? null);
                restoreSessionOutputDir(previousValidatedOutputDir);
                settle({ success: false, error: `Failed to start processing: ${err.message}` });
                return;
            }

            clearOrganizerProcess(proc);
            clearTrackedWorkerState(proc?.pid ?? null);
            settle({ success: false, error: err.message });
        });
    });
}

function createWindow() {
    // Precompute trusted renderer document key BEFORE loading the page so validateSender
    // never trusts an arbitrary URL prior to did-finish-load.
    const indexHtmlPath = path.join(__dirname, 'src', 'index.html');
    trustedRendererDocumentKey = normalizeRendererDocumentKey(pathToFileURL(indexHtmlPath).toString());
    allowWindowCloseDuringJob = false;

    mainWindow = new BrowserWindow({
        width: 900,
        height: 700,
        minWidth: 800,
        minHeight: 650,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false
        },
        titleBarStyle: 'hiddenInset',
        backgroundColor: '#1a1a2e'
    });

    mainWindow.loadFile('src/index.html');

    // Warn before closing while Python is still running
    mainWindow.on('close', async (event) => {
        if (isQuitting || allowWindowCloseDuringJob || !organizerProcess) return;
        event.preventDefault();
        const { response } = await dialog.showMessageBox(getDialogParentWindow(), {
            type: 'warning',
            title: 'Processing in Progress',
            message: 'DateBack is still processing your memories.',
            detail: 'Pause processing first to keep your progress safe. Closing now may lose your most recent batch.',
            buttons: ['Keep Working', 'Close Anyway'],
            defaultId: 0,
            cancelId: 0
        });
        if (response === 1) {
            allowWindowCloseDuringJob = true;
            app.quit();
        }
    });

    const handleUntrustedNavigation = (event, url) => {
        const trustedKey = getTrustedRendererDocumentKey();
        const targetKey = normalizeRendererDocumentKey(url);
        if (trustedKey && targetKey && targetKey === trustedKey) {
            return;
        }
        if (SECURITY_DEBUG_ENABLED) {
            const reason = !trustedKey
                ? 'no trusted renderer key set'
                : (!targetKey ? 'target URL uses non-trusted protocol/document key' : 'target does not match trusted renderer key');
            console.warn(
                `[SECURITY] Blocked untrusted navigation: ${reason}; target=${redactUrlForLog(url)}; trusted=${trustedKey || '(none)'}`
            );
        }
        event.preventDefault();
        let isFileProtocol = false;
        try {
            isFileProtocol = new URL(url).protocol === 'file:';
        } catch {
            isFileProtocol = false;
        }
        if (!isFileProtocol) {
            openExternalSafely(url);
        }
    };

    // Security: Prevent navigation and redirects to external URLs inside the app
    mainWindow.webContents.on('will-navigate', handleUntrustedNavigation);
    mainWindow.webContents.on('will-redirect', handleUntrustedNavigation);
    mainWindow.webContents.on('will-attach-webview', (event) => {
        event.preventDefault();
    });

    // Security: Open external links in system browser (using safe helper)
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        let isFileProtocol = false;
        try {
            isFileProtocol = new URL(url).protocol === 'file:';
        } catch {
            isFileProtocol = false;
        }
        if (isFileProtocol) {
            return { action: 'deny' };
        }
        openExternalSafely(url);
        return { action: 'deny' };
    });

    mainWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(false);
    });
    if (typeof mainWindow.webContents.session.setPermissionCheckHandler === 'function') {
        mainWindow.webContents.session.setPermissionCheckHandler(() => false);
    }
}

// Auto-updater event handlers
function showUpdateAvailableDialog(info) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    dialog.showMessageBox(getDialogParentWindow(), {
        type: 'info',
        title: 'Update Available',
        message: `Version ${info.version} is available!`,
        detail: 'A new version of DateBack is ready to download. Would you like to download it now?',
        buttons: ['Download', 'Later'],
        defaultId: 0,
        cancelId: 1
    }).then(result => {
        if (result.response === 0) {
            Promise.resolve(autoUpdater.downloadUpdate()).catch(err => console.error('Update download error:', err));
        }
    }).catch(err => console.error('Update dialog error:', err));
}

function showUpdateDownloadedDialog() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    dialog.showMessageBox(getDialogParentWindow(), {
        type: 'info',
        title: 'Update Ready',
        message: 'Update downloaded successfully!',
        detail: 'The update will be installed when you restart DateBack.',
        buttons: ['Restart Now', 'Later'],
        defaultId: 0,
        cancelId: 1
    }).then(result => {
        if (result.response === 0) {
            isQuitAndInstall = true;
            autoUpdater.quitAndInstall();
        }
    }).catch(err => console.error('Update-downloaded dialog error:', err));
}

autoUpdater.on('update-available', (info) => {
    if (jobStarting || organizerProcess) {
        // A job is running — defer the dialog and notify renderer to show banner
        pendingUpdateInfo = info;
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('update-available-notification', { version: info.version });
        }
    } else {
        showUpdateAvailableDialog(info);
    }
});

autoUpdater.on('update-not-available', () => {
    // Silent - don't bother users if no update
});

autoUpdater.on('download-progress', (_progressObj) => {
    // No renderer UI for download progress; event is a no-op.
});

autoUpdater.on('update-downloaded', () => {
    if (jobStarting || organizerProcess) {
        pendingUpdateDownloaded = true;
        return;
    }
    showUpdateDownloadedDialog();
});

autoUpdater.on('error', (err) => {
    // Silent error handling - don't interrupt user workflow
    console.error('Auto-updater error:', err);
});

app.whenReady().then(() => {
    // Clean up any orphaned organizer worker left over from a prior crash
    cleanupOrphanedProcesses();

    createWindow();

    // Initialize support logs system AFTER app is ready
    logger = new Logger('main');
    supportLogs = new SupportLogs(logger);

    logger.info('DateBack started', {
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch
    });

    // Global exception handlers
    process.on('uncaughtException', (error) => {
        if (logger) logger.error('Uncaught Exception', { error: error.message, stack: error.stack });
        lastError = { error, step: 'Uncaught Exception', context: {} };
    });

    process.on('unhandledRejection', (reason) => {
        const msg = (() => {
            if (typeof reason === 'string') return reason;
            try { return JSON.stringify(reason); } catch { return String(reason); }
        })();
        const err = reason instanceof Error ? reason : new Error(msg);

        if (logger) logger.error('Unhandled Rejection', { error: err.message, stack: err.stack });
        lastError = { error: err, step: 'Unhandled Promise Rejection', context: {} };
    });

    createMenu();

    // Check for updates after window is ready (5 second delay)
    setTimeout(() => {
        Promise.resolve(autoUpdater.checkForUpdates()).catch(err => console.error('Update check error:', err));
    }, 5000);

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('before-quit', (e) => {
    if (isQuitAndInstall) {
        requestOrganizerShutdown('auto_updater_install');
        stopSleepPreventionSafely();
        return;
    }
    if (isQuitting) return;
    isQuitting = true;

    e.preventDefault();

    (async () => {
        try {
            requestOrganizerShutdown('app_before_quit');
            stopSleepPreventionSafely();
            if (logger) {
                logger.info('App shutting down');

                // Timeout safety net - ensure app quits even if flush hangs
                const timeoutMs = 1500;
                const flushTimeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), timeoutMs));
                const flushPromise = logger.flush().then(() => 'flushed').catch(() => 'flush_error');
                const flushResult = await Promise.race([flushPromise, flushTimeout]);

                if (flushResult === 'timeout') {
                    // Timeout won - log warning
                    logger.warn('Logger flush timed out; quitting anyway', { timeoutMs });
                }

                if (flushResult === 'flush_error') {
                    // Flush failed - log warning
                    logger.warn('Logger flush failed; quitting anyway', { timeoutMs });
                }
            }
        } finally {
            app.quit();
        }
    })();
});

app.on('window-all-closed', () => {
    requestOrganizerShutdown('window_all_closed');
    stopSleepPreventionSafely();
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

// IPC Handlers

// Open a dialog that accepts a folder, a single ZIP, or multiple ZIPs
ipcMain.handle('select-zip-or-folder', async (event) => {
    if (!validateSender(event)) {
        return null;
    }
    const dialogOptions = process.platform === 'win32'
        ? {
            properties: ['openFile', 'multiSelections'],
            filters: [{ name: 'ZIP Archives', extensions: ['zip'] }]
        }
        : {
            properties: ['openFile', 'openDirectory', 'multiSelections']
        };
    const result = await dialog.showOpenDialog(getDialogParentWindow(), dialogOptions);
    if (result.canceled || result.filePaths.length === 0) return null;
    for (const selectedPath of result.filePaths) {
        try {
            const st = fs.lstatSync(selectedPath);
            if (st.isDirectory()) {
                approveDiscoveryReadDirectory(selectedPath);
                continue;
            }
        } catch {
            // Fall through to ZIP approval if stat fails (e.g. mocked path)
        }
        approveZipFile(selectedPath);
    }
    return result.filePaths;
});

// Discover all ZIPs from the same Snapchat export
ipcMain.handle('discover-zip-set', async (event, { expand = false, folderPath = null } = {}) => {
    if (!validateSender(event)) {
        return { success: false, error: 'Unauthorized sender' };
    }

    const homeDir = app.getPath('home');
    const downloadsDir = app.getPath('downloads');

    let canonicalFolderPath = null;

    // Validate folderPath if provided (must be inside home dir or user-selected via picker, must exist)
    if (folderPath) {
        try {
            const sanitizedFolder = sanitizePathInput(folderPath, 'Folder path');
            canonicalFolderPath = realpathSyncNative(sanitizedFolder);
            const allowedFolder =
                isCanonicalInsideHome(canonicalFolderPath) ||
                isCanonicalInsideApprovedDiscoveryDir(canonicalFolderPath);
            if (!allowedFolder) {
                return { success: false, error: 'Folder must be inside your home directory or chosen with the folder picker' };
            }
        } catch (e) {
            return { success: false, error: 'Could not access that folder' };
        }
    }

    const PRIMARY_RE = /^mydata~(\d+)\.zip$/i;

    let primaryCandidates = [];
    try {
        const { glob } = require('glob');
        const scanRoot = canonicalFolderPath || (expand ? homeDir : downloadsDir);
        const pattern = canonicalFolderPath || !expand
            ? 'mydata~*.zip'
            : '**/mydata~*.zip';
        const opts = {
            cwd: scanRoot,
            absolute: true,
            maxDepth: canonicalFolderPath ? 1 : (expand ? 5 : 1),
            ignore: ['**/node_modules/**', '**/Library/**', '**/.Trash/**'],
            nocase: true,
        };
        const found = await glob(pattern, opts);
        for (const f of found) {
            const base = path.basename(f);
            if (!PRIMARY_RE.test(base)) {
                continue;
            }
            // lstat-safe: skip broken symlinks, symlinks, and non-regular files
            try {
                const st = fs.lstatSync(f);
                if (!st.isFile() || st.isSymbolicLink()) {
                    continue;
                }
                primaryCandidates.push({ filePath: f, mtimeMs: st.mtimeMs });
            } catch {
                // Skip unreadable / broken symlink entries
            }
        }
    } catch (e) {
        console.warn('discover-zip-set scan error:', e.message);
        if (e.code === 'EPERM' || e.code === 'EACCES') {
            return { success: false, error: 'Permission denied — check Privacy & Security → Files and Folders in System Settings and allow DateBack to access your Downloads folder.' };
        }
    }

    if (primaryCandidates.length === 0) {
        return { success: false, error: 'No Snapchat export ZIP found' };
    }

    // Pick the most recently modified primary
    primaryCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const primaryPath = primaryCandidates[0].filePath;
    const seedFolder = path.dirname(primaryPath);
    const canonicalSeedFolder = getCanonicalPath(seedFolder);
    // Case-insensitive .zip stem stripping (handles .ZIP as well as .zip)
    const stem = path.basename(primaryPath).replace(/\.zip$/i, '');

    // Find companions: same folder, same stem, -N.zip suffix
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const COMPANION_RE = new RegExp(`^${escapedStem}-\\d+\\.zip$`, 'i');
    let companionPaths = [];
    try {
        const entries = fs.readdirSync(seedFolder);
        for (const entry of entries) {
            if (!COMPANION_RE.test(entry)) continue;
            const full = path.join(seedFolder, entry);
            try {
                const st = fs.lstatSync(full);
                if (st.isFile() && !st.isSymbolicLink()) companionPaths.push(full);
            } catch {
                // Skip broken symlinks / unreadable entries
            }
        }
        companionPaths.sort();
    } catch (e) {
        console.warn('discover-zip-set companion scan error:', e.message);
    }

    const needsOrganizing = isSensitiveRoot(canonicalSeedFolder);

    // Track ZIP folder in the separate reveal-only set (never grants write/delete, survives start-processing)
    approveRevealOnlyDirectory(canonicalSeedFolder);

    return {
        success: true,
        primaryPath,
        companionPaths,
        totalCount: 1 + companionPaths.length,
        seedFolder,
        needsOrganizing,
    };
});

function moveFileWithExdevFallback(src, dest) {
    try {
        fs.renameSync(src, dest);
    } catch (err) {
        if (err && err.code === 'EXDEV') {
            const srcStat = fs.lstatSync(src);
            fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
            const destStat = fs.lstatSync(dest);
            if (destStat.size !== srcStat.size) {
                try { fs.unlinkSync(dest); } catch { /* best effort */ }
                throw new Error(`Copy size mismatch while moving ${path.basename(src)}`);
            }
            fs.unlinkSync(src);
            return;
        }
        throw err;
    }
}

// Move a set of Snapchat ZIPs into a new organized folder
ipcMain.handle('organize-zip-set', async (event, { zipPaths, destFolderName } = {}) => {
    const unauthorizedResponse = enforceAuthorizedSender(event, { success: false, error: 'Unauthorized sender' });
    if (unauthorizedResponse) return unauthorizedResponse;

    if (!Array.isArray(zipPaths) || zipPaths.length === 0) {
        return { success: false, error: 'zipPaths must be a non-empty array' };
    }
    if (typeof destFolderName !== 'string' || !destFolderName.trim()) {
        return { success: false, error: 'destFolderName is required' };
    }

    const requestedFolderName = destFolderName.trim();
    if (
        path.isAbsolute(requestedFolderName) ||
        requestedFolderName === '.' ||
        requestedFolderName === '..' ||
        requestedFolderName.includes('/') ||
        requestedFolderName.includes('\\') ||
        requestedFolderName.includes('\0') ||
        requestedFolderName.includes('\n') ||
        requestedFolderName.includes('\r')
    ) {
        return { success: false, error: 'Destination folder name must be a single folder inside Pictures/SnapchatMemories' };
    }

    const homeDir = app.getPath('home');
    const canonicalHome = getCanonicalPath(homeDir);
    const normalizedHome = normalizePathForCompare(canonicalHome);
    const picturesDir = path.join(homeDir, 'Pictures');
    const snapchatRoot = path.join(picturesDir, 'SnapchatMemories');
    const destFolder = path.join(snapchatRoot, requestedFolderName);

    // Security: destination must be inside Pictures/SnapchatMemories (checked BEFORE creating anything)
    const canonicalRoot = getCanonicalPath(snapchatRoot);
    let canonical = getCanonicalPath(destFolder);
    const normalizedRoot = normalizePathForCompare(canonicalRoot);
    if (!normalizePathForCompare(canonical).startsWith(normalizedRoot + path.sep)) {
        return { success: false, error: 'Destination must be inside Pictures/SnapchatMemories' };
    }

    const PRIMARY_RE = /^mydata~\d+\.zip$/i;
    const VALID_ZIP_RE = /^mydata~\d+(-\d+)?\.zip$/i;
    let primaryPath = null;

    const movePlans = [];
    const plannedDestinations = new Set();

    // Validate ALL source and destination paths BEFORE creating or approving the destination folder
    for (const src of zipPaths) {
        let sanitizedSrc;
        try {
            sanitizedSrc = sanitizePathInput(src, 'ZIP path');
        } catch {
            return { success: false, error: 'Invalid ZIP path: must be a non-empty string' };
        }
        const base = path.basename(sanitizedSrc);
        if (!VALID_ZIP_RE.test(base)) {
            return { success: false, error: `Invalid ZIP filename: ${base}` };
        }

        // Lstat raw resolved path BEFORE canonicalizing so symlinks & symlinked parents are caught
        const resolvedSrc = path.resolve(sanitizedSrc);
        let lstat;
        try {
            lstat = fs.lstatSync(resolvedSrc);
        } catch (e) {
            return { success: false, error: `ZIP file not found: ${base}` };
        }
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
            return { success: false, error: `Not a regular file: ${base}` };
        }

        let srcCanonical;
        try {
            srcCanonical = realpathSyncNative(resolvedSrc);
        } catch (e) {
            return { success: false, error: `ZIP file not found: ${base}` };
        }
        if (normalizePathForCompare(srcCanonical) !== normalizePathForCompare(resolvedSrc)) {
            return { success: false, error: `ZIP path cannot reside inside a symlinked directory: ${base}` };
        }
        if (!normalizePathForCompare(srcCanonical).startsWith(normalizedHome + path.sep)) {
            return { success: false, error: `ZIP path must be inside home directory: ${base}` };
        }
        if (isSensitiveRoot(srcCanonical)) {
            return { success: false, error: `Refusing to move from sensitive root: ${base}` };
        }

        const dest = path.join(canonical, base);
        const normalizedDest = normalizePathForCompare(dest);
        if (plannedDestinations.has(normalizedDest)) {
            return { success: false, error: `Duplicate ZIP filename in selected set: ${base}` };
        }
        plannedDestinations.add(normalizedDest);
        if (fs.existsSync(dest)) {
            return { success: false, error: `Destination ZIP already exists: ${base}` };
        }
        movePlans.push({ srcCanonical, base, dest });
    }

    // Create destination folder only after all inputs passed validation
    try {
        fs.mkdirSync(snapchatRoot, { recursive: true });
        fs.mkdirSync(destFolder, { recursive: true });
        const canonicalCreatedRoot = realpathSyncNative(snapchatRoot);
        canonical = realpathSyncNative(destFolder);
        if (!normalizePathForCompare(canonical).startsWith(normalizePathForCompare(canonicalCreatedRoot) + path.sep)) {
            return { success: false, error: 'Destination must be inside Pictures/SnapchatMemories' };
        }
    } catch (e) {
        return { success: false, error: `Could not create folder: ${e.message}` };
    }

    // Rebind dest paths to the post-creation canonical folder
    for (const plan of movePlans) {
        plan.dest = path.join(canonical, plan.base);
        if (fs.existsSync(plan.dest)) {
            return { success: false, error: `Destination ZIP already exists: ${plan.base}` };
        }
    }

    const movedPairs = []; // Track { dest, src } for rollback
    for (const { srcCanonical, base, dest } of movePlans) {
        try {
            moveFileWithExdevFallback(srcCanonical, dest);
            movedPairs.push({ dest, src: srcCanonical });
            if (PRIMARY_RE.test(base)) primaryPath = dest;
        } catch (e) {
            // Attempt rollback of already-moved files
            for (const { dest: movedDest, src: origSrc } of movedPairs) {
                try { moveFileWithExdevFallback(movedDest, origSrc); } catch (_) { /* best effort */ }
            }
            return {
                success: false,
                error: `Could not move ${base}: ${e.message}. ${movedPairs.length} file(s) were moved back.`
            };
        }
    }

    approveRevealOnlyDirectory(canonical);
    return { success: true, primaryPath, folderPath: canonical, movedCount: movedPairs.length };
});

// Open folder dialog for purpose-specific folder selection
ipcMain.handle('select-folder', async (event, purpose = 'output') => {
    if (!validateSender(event)) {
        return null;
    }

    const result = await dialog.showOpenDialog(getDialogParentWindow(), {
        properties: ['openDirectory', 'createDirectory']
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return null;
    }

    const selectedPath = result.filePaths[0] || null;
    if (!selectedPath) {
        return null;
    }

    const canonical = getCanonicalPath(selectedPath);

    // Security: Prevention of root/system directory selection
    if (isSensitiveRoot(canonical)) {
        console.error(`[SECURITY] refused to approve sensitive root: ${canonical}`);
        await dialog.showMessageBox(getDialogParentWindow(), {
            type: 'warning',
            title: 'Folder Not Allowed',
            message: 'Please choose a subfolder instead',
            detail: getSensitiveRootError(canonical),
            buttons: ['OK']
        });
        return null;
    }

    approveDirectoryForPurpose(canonical, purpose);
    return selectedPath;
});

// Open folder in Finder / Explorer
ipcMain.handle('open-folder', async (event, folderPath) => {
    const unauthorizedResponse = enforceAuthorizedSender(event, { success: false, error: 'Unauthorized sender' });
    if (unauthorizedResponse) {
        return unauthorizedResponse;
    }

    const canonicalPathResult = sanitizeAndCanonicalizePath(folderPath, 'Folder path');
    if (!canonicalPathResult.success) {
        return canonicalPathResult.response;
    }
    const canonicalPath = canonicalPathResult.canonicalPath;

    try {
        if (!fs.existsSync(canonicalPath)) {
            return { success: false, error: 'Path does not exist' };
        }
        const stat = fs.statSync(canonicalPath);
        if (!stat.isDirectory()) {
            console.error(`[SECURITY] Blocked open-folder for non-directory: ${canonicalPath}`);
            return { success: false, error: 'Target is not a directory' };
        }
    } catch (e) {
        return { success: false, error: 'Invalid path' };
    }

    // Security: Only allow opening approved directories, reveal-only ZIP dirs, or current session dir
    const isApproved = authorizeOpenFolderTarget(canonicalPath);

    if (!isApproved) {
        console.error(`[SECURITY] Blocked open-folder for unapproved path: ${canonicalPath}`);
        return { success: false, error: 'Access denied: Folder not in approved list.' };
    }

    try {
        const openErr = await shell.openPath(canonicalPath);
        if (openErr) {
            return { success: false, error: openErr };
        }
        return { success: true };
    } catch (e) {
        return { success: false, error: e?.message || 'Failed to open folder' };
    }
});

// Open URL in browser (ELEC-002: Whitelist protocols)
ipcMain.handle('open-url', async (event, url) => {
    const unauthorizedResponse = enforceAuthorizedSender(event, { success: false, error: 'Unauthorized sender' });
    if (unauthorizedResponse) {
        return unauthorizedResponse;
    }
    const invalidUrlResponse = validateExternalUrlInput(url);
    if (invalidUrlResponse) {
        return invalidUrlResponse;
    }
    return openExternalSafely(url);
});

// Open external URL (e.g., mailto: links for email)
ipcMain.handle('open-external', async (event, url) => {
    const unauthorizedResponse = enforceAuthorizedSender(event, { success: false, error: 'Unauthorized sender' });
    if (unauthorizedResponse) {
        return unauthorizedResponse;
    }
    const invalidUrlResponse = validateExternalUrlInput(url);
    if (invalidUrlResponse) {
        return invalidUrlResponse;
    }
    return openExternalSafely(url);
});

// Get default paths
ipcMain.handle('get-defaults', async (event) => {
    if (!validateSender(event)) {
        return { zipPath: null, outputDir: null, error: 'Unauthorized sender' };
    }

    const homeDir = app.getPath('home');
    const defaultOutputDir = path.join(homeDir, 'Pictures', 'SnapchatMemories');

    // Approve the default output dir for output use so clear-output-folder / resume work in a fresh session
    approveDirectoryForPurpose(getCanonicalPath(defaultOutputDir), 'output');

    // ZIP discovery is now handled by 'discover-zip-set'; get-defaults no longer auto-sets the ZIP.
    let defaultZip = null;

    return {
        zipPath: defaultZip,
        outputDir: defaultOutputDir
    };
});

ipcMain.handle('get-app-version', async (event) => {
    if (!validateSender(event)) {
        return null;
    }
    return app.getVersion();
});

// Get resume manifest (for Trust Manifest mode)
ipcMain.handle('get-resume-manifest', async (event, payload = {}) => {
    const unauthorizedResponse = enforceAuthorizedSender(event, { success: false, error: 'Unauthorized sender' });
    if (unauthorizedResponse) {
        return unauthorizedResponse;
    }
    const { outputDir, zipPath } = payload && typeof payload === 'object' ? payload : {};
    const canonicalOutputDirResult = sanitizeAndCanonicalizePath(outputDir, 'Output directory');
    if (!canonicalOutputDirResult.success) {
        return canonicalOutputDirResult.response;
    }
    const canonicalOutputDir = canonicalOutputDirResult.canonicalPath;
    const outputAuthorization = authorizeCanonicalOutputDir(canonicalOutputDir, {
        rejectSensitiveRoot: true,
        sensitiveRootError: 'Output directory is a restricted system folder.',
        allowDefaultSubpath: true,
        allowApprovedExact: true,
        allowCurrentSessionExact: false,
        unapprovedError: 'Output directory not approved',
        unapprovedLogPrefix: null
    });
    if (!outputAuthorization.success) {
        return outputAuthorization.response;
    }

    const { pathToUse, legacy } = resolveResumeManifestForOutputDir(canonicalOutputDir);

    if (!pathToUse) {
        return { success: true, manifest: null };
    }

    try {
        const data = parseJsonFile(pathToUse);
        let zipMatch;
        if (zipPath && data && data.zip_fingerprint) {
            try {
                const sanitizedZip = sanitizePathInput(zipPath, 'ZIP path');
                const canonicalZip = getCanonicalPath(sanitizedZip);
                const zipAuth = authorizeReadPath(canonicalZip, {
                    allowApprovedZip: true,
                    error: 'ZIP path is outside approved locations.'
                });
                if (zipAuth.success) {
                    const fingerprint = computeResumeZipSetFingerprint(canonicalZip);
                    zipMatch = fingerprint === data.zip_fingerprint;
                } else {
                    zipMatch = undefined;
                }
            } catch (e) {
                zipMatch = undefined;
            }
        }
        return { success: true, manifest: data, legacy, zipMatch };
    } catch (error) {
        return { success: false, error: 'Manifest corrupted or unreadable' };
    }
});

// Check battery status for power warning
ipcMain.handle('check-battery-status', async (event) => {
    if (!validateSender(event)) {
        return { success: false, onBattery: false };
    }

    try {
        const monitor = getMainDep('powerMonitor', powerMonitor);
        if (monitor && typeof monitor.isOnBatteryPower === 'function') {
            return {
                success: true,
                onBattery: Boolean(monitor.isOnBatteryPower())
            };
        }
        return { success: false, onBattery: false };
    } catch (e) {
        console.warn('Could not check battery status:', e.message);
        return { success: false, onBattery: false };
    }
});

// Stop processing - stop the active worker (start or retry mode) and sleep prevention
ipcMain.handle('stop-processing', async (event) => {
    if (!validateSender(event)) {
        return { success: false, error: 'Unauthorized sender' };
    }
    stopSleepPreventionSafely();

    if (organizerProcess) {
        stopOrganizerProcessGracefully(organizerProcess, 'manual_stop');
        // Do NOT clear organizerProcess here; it is cleared when the process actually exits.
        return { success: true };
    }
    return { success: false, error: 'No process running' };
});

// Clear output folder (for Start Over functionality)
ipcMain.handle('clear-output-folder', async (event, payload = {}) => {
    const unauthorizedResponse = enforceAuthorizedSender(event, { success: false, error: 'Unauthorized sender' });
    if (unauthorizedResponse) {
        return unauthorizedResponse;
    }
    if (jobStarting || organizerProcess) {
        return { success: false, error: 'A job is currently running.' };
    }
    const { outputDir } = payload && typeof payload === 'object' ? payload : {};
    const canonicalOutputDirResult = sanitizeAndCanonicalizePath(outputDir, 'Output directory');
    if (!canonicalOutputDirResult.success) {
        return canonicalOutputDirResult.response;
    }
    const canonicalOutputDir = canonicalOutputDirResult.canonicalPath;
    const outputAuthorization = authorizeCanonicalOutputDir(canonicalOutputDir, {
        rejectSensitiveRoot: true,
        sensitiveRootError: getSensitiveRootError(canonicalOutputDir),
        allowDefaultSubpath: false,
        allowApprovedExact: true,
        allowCurrentSessionExact: true,
        unapprovedError: 'Output directory not approved.',
        unapprovedLogPrefix: '[SECURITY] Rejected unapproved output directory for clearing'
    });
    if (!outputAuthorization.success) {
        return outputAuthorization.response;
    }

    try {
        const startOverTargets = getStartOverTargets(canonicalOutputDir);

        for (const { itemPath } of startOverTargets) {
            const stat = fs.lstatSync(itemPath);
            if (stat.isDirectory() && !stat.isSymbolicLink()) {
                validateStartOverDirectoryTree(itemPath);
            }
        }

        for (const { name, itemPath } of startOverTargets) {
            const stat = fs.lstatSync(itemPath);
            if (stat.isSymbolicLink()) {
                fs.unlinkSync(itemPath);
                console.log(`[START OVER] Unlinked symlink: ${name}`);
            } else if (stat.isDirectory()) {
                fs.rmSync(itemPath, { recursive: true, force: true });
                console.log(`[START OVER] Deleted directory: ${name}`);
            } else {
                fs.unlinkSync(itemPath);
                console.log(`[START OVER] Deleted file: ${name}`);
            }
        }

        const parentDir = path.dirname(canonicalOutputDir);
        for (const filePath of [path.join(parentDir, '.batch_progress.json'), path.join(parentDir, '.batch_progress')]) {
            const parentManifest = loadParentOwnedManifest(filePath, canonicalOutputDir);
            if (!parentManifest.owned || parentManifest.error || !fs.existsSync(filePath)) {
                continue;
            }
            fs.unlinkSync(filePath);
            console.log(`[START OVER] Deleted manifest: ${path.basename(filePath)}`);
        }

        console.log(`[START OVER] Cleared output folder: ${canonicalOutputDir}`);
        return { success: true };
    } catch (error) {
        if (logger && error && typeof error.message === 'string' && error.message.includes('symbolic link')) {
            logger.warn('Blocked recursive delete due to nested symlink', { path: canonicalOutputDir, error: error.message });
        }
        console.error(`[START OVER] Failed to clear output folder: ${error.message}`);
        return { success: false, error: error.message };
    }
});

// Start processing
ipcMain.handle('start-processing', async (event, payload = {}) => {
    const validateSenderFn = getMainDep('validateSender', validateSender);
    if (!validateSenderFn(event)) {
        return { success: false, error: 'Unauthorized sender' };
    }
    if (jobStarting || organizerProcess) {
        return { success: false, error: 'A processing job is already running.' };
    }
    jobStarting = true;

    try {
        const validateZipPathForProcessingFn = getMainDep('validateZipPathForProcessing', validateZipPathForProcessing);
        const validateZipArchiveFn = getMainDep('validateZipArchive', validateZipArchive);
        const validateOutputDirFn = getMainDep('validateAndCanonicalizeOutputDir', validateAndCanonicalizeOutputDir);
        const resolveAutoUploadOptionsFn = getMainDep('resolveAndValidateAutoUploadOptions', resolveAndValidateAutoUploadOptions);
        const buildStartArgsFn = getMainDep('buildOrganizerArgsForStart', buildOrganizerArgsForStart);
        const resolveOrganizerCommandFn = getMainDep('resolveOrganizerCommand', resolveOrganizerCommand);
        const runOrganizerSubprocessFn = getMainDep('runOrganizerSubprocess', runOrganizerSubprocess);
        const cleanupOrphanedProcessesFn = getMainDep('cleanupOrphanedProcesses', cleanupOrphanedProcesses);
        const {
            zipPath,
            outputDir,
            pauseBetweenBatches,
            resumeMode,
            autoUpload,
            destinationDir,
            cacheGb,
            cacheLowGb,
            uploadMode,
            stagingDir,
            cacheComputation
        } = payload && typeof payload === 'object' ? payload : {};
        const outputValidation = validateOutputDirFn(outputDir, {
            allowCurrentSession: false,
            includeSymlinkPathValidationError: true,
            createIfMissing: true,
            unapprovedError: 'Output directory not approved. Please use the folder picker.',
            unapprovedLogPrefix: '[SECURITY] Rejected unapproved output directory',
            sensitiveRootError: null,
            sensitiveRootLog: true
        });
        if (!outputValidation.success) {
            return outputValidation.response;
        }
        const canonicalOutputDir = outputValidation.canonicalOutputDir;

        const autoUploadEnabled = !!autoUpload;
        const manualCloudUploadEnabled = !!pauseBetweenBatches;
        if (autoUploadEnabled && manualCloudUploadEnabled) {
            return {
                success: false,
                errorType: 'MODE_CONFLICT',
                message: 'Choose either Store Memories on Cloud or Store Memories on Computer with Pause after batch (not both).',
                error: 'Choose either Store Memories on Cloud or Store Memories on Computer with Pause after batch (not both).'
            };
        }

        const zipValidation = validateZipPathForProcessingFn(zipPath);
        if (!zipValidation.success) {
            return zipValidation.response;
        }
        const canonicalZipPath = zipValidation.canonicalZipPath;

        const archiveValidation = await validateZipArchiveFn(canonicalZipPath);
        if (!archiveValidation || !archiveValidation.found) {
            return {
                success: false,
                error: archiveValidation?.error || 'Selected ZIP does not contain a valid Snapchat memories_history.json.'
            };
        }

        const autoUploadValidation = await resolveAutoUploadOptionsFn(
            { autoUpload, destinationDir, cacheGb, cacheLowGb, uploadMode, stagingDir, maxUploadRetries: undefined },
            canonicalOutputDir,
            { withDiskPreflight: true, isRetry: false, cacheComputation }
        );
        if (!autoUploadValidation.success) {
            return autoUploadValidation.response;
        }
        const autoUploadOptions = autoUploadValidation.options;

        // Find bundled executables
        const isDev = !app.isPackaged;

        // Reset write-approved dirs for this run — currentValidatedOutputDir covers open-folder for the session,
        // and approvedRevealOnlyDirs intentionally survives so "Open ZIP Folder" keeps working.
        approvedOutputDirs.clear();
        approvedAutoUploadDestinationDirs.clear();
        approvedAutoUploadStagingDirs.clear();
        approvedOutputDirs.add(normalizePathForCompare(canonicalOutputDir));
        if (autoUploadOptions && autoUploadOptions.canonicalDestinationDir) {
            approvedAutoUploadDestinationDirs.add(normalizePathForCompare(autoUploadOptions.canonicalDestinationDir));
        }
        if (autoUploadOptions && autoUploadOptions.canonicalStagingDir) {
            approvedAutoUploadStagingDirs.add(normalizePathForCompare(autoUploadOptions.canonicalStagingDir));
        }

        // Build CLI arguments
        // CRITICAL SECURITY: Pass the CANONICAL paths to the CLI
        const cliArgs = [
            ...buildStartArgsFn({
                canonicalZipPath,
                canonicalOutputDir,
                pauseBetweenBatches,
                resumeMode,
                autoUploadOptions
            })
        ];

        // Start sleep prevention only after all validation has passed.
        startSleepPreventionSafely();

        const { organizer, processEnv } = prepareStartOrganizerRun({
            isDev,
            cliArgs,
            pauseBetweenBatches,
            autoUploadEnabled,
            cleanupOrphanedProcessesFn,
            resolveOrganizerCommandFn
        });
        return await runOrganizerSubprocessFn({
            organizer,
            env: processEnv,
            mode: 'start',
            sessionOutputDir: canonicalOutputDir
        });
    } catch (err) {
        stopSleepPreventionSafely();
        return { success: false, error: err?.message || 'Failed to start processing' };
    } finally {
        jobStarting = false;
    }
});

// Resume batch processing (ELEC-001: Hardened - main process controls file path)
ipcMain.handle('resume-batch', async (event) => {
    const unauthorizedResponse = enforceAuthorizedSender(event, { success: false, error: 'Unauthorized sender' });
    if (unauthorizedResponse) {
        return unauthorizedResponse;
    }

    // Security: Use hardcoded signal filename inside validated output directory
    if (!currentValidatedOutputDir) {
        console.error('[SECURITY] resume-batch called without validated output directory');
        return { success: false, error: 'No active processing session' };
    }

    const signalFile = path.join(currentValidatedOutputDir, '.dateback_resume_signal');

    // Security: Double-check the signal file path is inside the validated directory
    if (!isPathInsideDir(signalFile, currentValidatedOutputDir)) {
        console.error(`[SECURITY] Attempted path traversal in resume-batch: ${signalFile}`);
        return { success: false, error: 'Invalid signal file path' };
    }

    try {
        // Create the signal file to trigger Python to continue
        fs.writeFileSync(signalFile, 'RESUME', 'utf8');

        // Verify the file was created
        if (!fs.existsSync(signalFile)) {
            throw new Error('Signal file was not created');
        }

        return { success: true };
    } catch (err) {
        console.error('[IPC] Failed to create resume signal file:', err);
        return { success: false, error: err.message };
    }
});

// Retry corrupted files
ipcMain.handle('retry-corrupted', async (event, {
    outputDir,
    autoUpload,
    destinationDir,
    cacheGb,
    cacheLowGb,
    uploadMode,
    stagingDir,
    maxUploadRetries
} = {}) => {
    const validateSenderFn = getMainDep('validateSender', validateSender);
    if (!validateSenderFn(event)) {
        return { success: false, error: 'Unauthorized sender' };
    }
    if (jobStarting || organizerProcess) {
        return { success: false, error: 'A processing job is already running.' };
    }
    jobStarting = true;

    try {
        const validateOutputDirFn = getMainDep('validateAndCanonicalizeOutputDir', validateAndCanonicalizeOutputDir);
        const resolveAutoUploadOptionsFn = getMainDep('resolveAndValidateAutoUploadOptions', resolveAndValidateAutoUploadOptions);
        const buildRetryArgsFn = getMainDep('buildOrganizerArgsForRetry', buildOrganizerArgsForRetry);
        const resolveOrganizerCommandFn = getMainDep('resolveOrganizerCommand', resolveOrganizerCommand);
        const runOrganizerSubprocessFn = getMainDep('runOrganizerSubprocess', runOrganizerSubprocess);
        const fsExistsSyncFn = getMainDep('fsExistsSync', fs.existsSync.bind(fs));
        const outputValidation = validateOutputDirFn(outputDir, {
            allowCurrentSession: true,
            includeSymlinkPathValidationError: false,
            createIfMissing: false,
            unapprovedError: 'Output directory not approved',
            unapprovedLogPrefix: '[SECURITY] retry-corrupted rejected unapproved outputDir',
            sensitiveRootError: 'Output directory is a restricted system folder.',
            sensitiveRootLog: false
        });
        if (!outputValidation.success) {
            return outputValidation.response;
        }
        const canonicalOutputDir = outputValidation.canonicalOutputDir;

        const autoUploadValidation = await resolveAutoUploadOptionsFn(
            { autoUpload, destinationDir, cacheGb, cacheLowGb, uploadMode, stagingDir, maxUploadRetries },
            canonicalOutputDir,
            { withDiskPreflight: false, isRetry: true, cacheComputation: null }
        );
        if (!autoUploadValidation.success) {
            return autoUploadValidation.response;
        }
        const autoUploadOptions = autoUploadValidation.options;

        // Find the detailed_report.json
        const reportPath = path.join(canonicalOutputDir, 'detailed_report.json');

        if (!fsExistsSyncFn(reportPath)) {
            return { success: false, error: 'No detailed_report.json found. Run full processing first.' };
        }

        const isDev = !app.isPackaged;
        const retryArgs = buildRetryArgsFn({
            reportPath,
            canonicalOutputDir,
            autoUploadOptions
        });
        startSleepPreventionSafely();
        const { organizer, processEnv } = prepareRetryOrganizerRun({
            isDev,
            retryArgs,
            resolveOrganizerCommandFn
        });
        return await runOrganizerSubprocessFn({
            organizer,
            env: processEnv,
            mode: 'retry',
            sessionOutputDir: canonicalOutputDir
        });
    } catch (err) {
        stopSleepPreventionSafely();
        return { success: false, error: err?.message || 'Retry process failed' };
    } finally {
        jobStarting = false;
    }
});

if (isMainTestMode()) {
    module.exports = {
        findNearestExistingPath,
        buildOrganizerProcessEnv,
        buildOrganizerVerificationTokens,
        trackedWorkerStateMatchesCommand,
        resolveOrganizerCommand
    };
}
