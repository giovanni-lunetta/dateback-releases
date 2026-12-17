const path = require('path');
const fs = require('fs');
const { app } = require('electron');

function realpathSyncNative(filePath) {
    if (typeof fs.realpathSync.native === 'function') {
        return fs.realpathSync.native(filePath);
    }
    return fs.realpathSync(filePath);
}

function normalizePathForCompare(filePath, platform = process.platform) {
    if (typeof filePath !== 'string') {
        return '';
    }
    let normalized = filePath.trim();
    if (!normalized) {
        return '';
    }
    if (platform === 'win32') {
        normalized = normalized.replace(/\//g, '\\');
        if (!/^[a-zA-Z]:\\?$/.test(normalized)) {
            normalized = normalized.replace(/\\+$/, '');
        } else if (/^[a-zA-Z]:$/.test(normalized)) {
            normalized = `${normalized}\\`;
        }
        return normalized.toLowerCase();
    }
    if (normalized.length > 1) {
        normalized = normalized.replace(/\/+$/, '') || '/';
    }
    if (platform === 'darwin') {
        return normalized.toLowerCase();
    }
    return normalized;
}

function stripWindowsExtendedPrefix(rawPath) {
    if (typeof rawPath !== 'string') {
        return '';
    }
    const normalized = rawPath.trim().replace(/\//g, '\\');
    if (/^\\\\\?\\UNC\\/i.test(normalized)) {
        return '\\\\' + normalized.slice(8);
    }
    if (/^\\\\\?\\/.test(normalized)) {
        return normalized.slice(4);
    }
    return normalized;
}

function sanitizePathInput(value, label = 'Path') {
    if (typeof value !== 'string') {
        throw new Error(`${label} must be a string`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error(`${label} is required`);
    }
    if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
        throw new Error(`${label} contains invalid characters`);
    }
    return trimmed;
}

// Security: Safely resolve path to canonical form (resolve symlinks)
function getCanonicalPath(filePath) {
    const resolved = path.resolve(filePath);
    try {
        if (fs.existsSync(resolved)) {
            return realpathSyncNative(resolved);
        }
    } catch (e) {
        // Path might not exist yet
    }
    try {
        const missingParts = [];
        let probe = resolved;
        while (probe && probe !== path.dirname(probe) && !fs.existsSync(probe)) {
            missingParts.unshift(path.basename(probe));
            probe = path.dirname(probe);
        }
        if (probe && fs.existsSync(probe)) {
            return path.join(realpathSyncNative(probe), ...missingParts);
        }
    } catch (e) {
        // Fall back to the resolved string when no existing ancestor can be canonicalized.
    }
    return resolved;
}

function isWindowsDriveRootPath(dirPath) {
    if (typeof dirPath !== 'string') {
        return false;
    }
    const stripped = stripWindowsExtendedPrefix(dirPath);
    return /^[a-zA-Z]:\\*$/.test(stripped);
}

function isWindowsShareRootPath(dirPath) {
    if (typeof dirPath !== 'string') {
        return false;
    }
    const stripped = stripWindowsExtendedPrefix(dirPath);
    if (!stripped.startsWith('\\\\')) {
        return false;
    }
    const parts = stripped.replace(/^\\+/, '').split('\\').filter(Boolean);
    return parts.length === 1 || parts.length === 2;
}

function isWindowsSensitiveSystemDir(dirPath) {
    if (typeof dirPath !== 'string') {
        return false;
    }
    const stripped = stripWindowsExtendedPrefix(dirPath).replace(/\\+$/, '').toLowerCase();
    return /^[a-z]:\\(windows|program files|program files \(x86\)|programdata|users)$/.test(stripped);
}

function getSensitiveRootError(dirPath) {
    if (isWindowsDriveRootPath(dirPath)) {
        return 'Cannot use Windows drive root. Please create a subfolder (for example, C:\\DateBack_Output).';
    }
    if (isWindowsShareRootPath(dirPath)) {
        return 'Cannot use Windows network share root. Please create a subfolder inside the share.';
    }
    if (typeof dirPath === 'string' && /^\/volumes\//i.test(dirPath.trim())) {
        const cleaned = dirPath.trim().replace(/\/+$/, '');
        const driveName = path.basename(cleaned);
        return `Cannot use external drive root. Please create a subfolder (e.g., /Volumes/${driveName}/DateBack_Output)`;
    }
    return 'Please select a subfolder, not a system or root Documents/Downloads folder.';
}

const POSIX_SENSITIVE_ROOTS = [
    '/',
    '/Users',
    '/Applications',
    '/System',
    '/Library',
    '/Volumes',
    '/private',
    '/etc',
    '/usr',
    '/var',
    '/bin',
    '/sbin',
    '/opt',
    '/tmp',
    '/private/etc',
    '/private/tmp',
    '/private/var'
];

// Security: Deny commonly unsafe roots to prevent accidental home/system directory wipes
function isSensitiveRoot(dirPath) {
    if (typeof dirPath !== 'string' || !dirPath.trim()) {
        return false;
    }
    if (
        isWindowsDriveRootPath(dirPath) ||
        isWindowsShareRootPath(dirPath) ||
        isWindowsSensitiveSystemDir(dirPath)
    ) {
        return true;
    }

    const normalizedTarget = normalizePathForCompare(dirPath);

    // Check POSIX system directories (exact match, trailing-slash and case robust)
    for (const root of POSIX_SENSITIVE_ROOTS) {
        if (normalizePathForCompare(root) === normalizedTarget) {
            return true;
        }
    }

    const home = getCanonicalPath(app.getPath('home'));
    const sensitiveHomeDirs = [
        home,
        path.join(home, 'Documents'),
        path.join(home, 'Downloads'),
        path.join(home, 'Desktop'),
        path.join(home, 'Pictures'),
        path.join(home, 'Library')
    ];

    if (sensitiveHomeDirs.some(s => normalizePathForCompare(s) === normalizedTarget)) {
        return true;
    }

    // Check external drive roots (e.g., /Volumes/USB or /Volumes/USB/)
    // Require subfolders to avoid permission/write issues
    const posixNormalized = dirPath.trim().replace(/\/+$/, '');
    if (/^\/volumes\//i.test(posixNormalized)) {
        const segments = posixNormalized.split('/').filter(Boolean);
        if (segments.length <= 2) {
            return true; // Block external drive roots
        }
    }

    return false;
}

function isNormalizedPathInSet(dirSet, canonicalPath) {
    if (!dirSet || !canonicalPath) {
        return false;
    }
    const normalized = normalizePathForCompare(canonicalPath);
    if (dirSet.has(normalized) || dirSet.has(canonicalPath)) {
        return true;
    }
    for (const entry of dirSet) {
        if (normalizePathForCompare(entry) === normalized) {
            return true;
        }
    }
    return false;
}

// Security: Validate, canonicalize, and authorize an output directory.
// Factory so main.js can supply its session-scoped approval state
// (approvedOutputDirs set, current resume session dir) without this
// module owning that mutable state itself.
function createValidateAndCanonicalizeOutputDir({ approvedOutputDirs, getCurrentValidatedOutputDir }) {
    return function validateAndCanonicalizeOutputDir(outputDir, options = {}) {
        const {
            allowCurrentSession = false,
            includeSymlinkPathValidationError = false,
            createIfMissing = false,
            unapprovedError = 'Output directory not approved. Please use the folder picker.',
            unapprovedLogPrefix = '[SECURITY] Rejected unapproved output directory',
            sensitiveRootError = null,
            sensitiveRootLog = false
        } = options;

        let normalizedOutputDir;
        try {
            normalizedOutputDir = sanitizePathInput(outputDir, 'Output directory');
        } catch (e) {
            return { success: false, response: { success: false, error: e.message } };
        }

        if (isSensitiveRoot(normalizedOutputDir)) {
            if (sensitiveRootLog) {
                console.error(`[SECURITY] Rejected sensitive root output directory: ${normalizedOutputDir}`);
            }
            return {
                success: false,
                response: {
                    success: false,
                    error: sensitiveRootError || getSensitiveRootError(normalizedOutputDir)
                }
            };
        }

        const requestedOutputDir = path.resolve(normalizedOutputDir);
        if (includeSymlinkPathValidationError && fs.existsSync(requestedOutputDir)) {
            try {
                const outputStat = fs.lstatSync(requestedOutputDir);
                if (outputStat.isSymbolicLink()) {
                    return {
                        success: false,
                        response: {
                            success: false,
                            errorType: 'PATH_VALIDATION',
                            message: 'Output directory cannot be a symbolic link.',
                            error: 'Output directory cannot be a symbolic link.'
                        }
                    };
                }
            } catch (e) {
                return { success: false, response: { success: false, error: `Cannot access output directory: ${e.message}` } };
            }
        }

        const canonicalOutputDir = getCanonicalPath(requestedOutputDir);

        if (isSensitiveRoot(canonicalOutputDir)) {
            if (sensitiveRootLog) {
                console.error(`[SECURITY] Rejected sensitive root output directory: ${canonicalOutputDir}`);
            }

            const errorMsg = sensitiveRootError || getSensitiveRootError(canonicalOutputDir);

            return { success: false, response: { success: false, error: errorMsg } };
        }

        const normalizedCanonical = normalizePathForCompare(canonicalOutputDir);
        const isUserApproved = isNormalizedPathInSet(approvedOutputDirs, canonicalOutputDir);
        const homeDir = app.getPath('home');
        const defaultPicDir = path.join(homeDir, 'Pictures', 'SnapchatMemories');
        const normalizedDefault = normalizePathForCompare(getCanonicalPath(defaultPicDir));
        const isDefault = normalizedCanonical === normalizedDefault || normalizedCanonical.startsWith(normalizedDefault + path.sep);
        const currentSessionDir = getCurrentValidatedOutputDir();
        const isCurrentSession = allowCurrentSession && !!currentSessionDir && normalizedCanonical === normalizePathForCompare(currentSessionDir);

        if (!isDefault && !isUserApproved && !isCurrentSession) {
            if (unapprovedLogPrefix) {
                console.error(`${unapprovedLogPrefix}: ${canonicalOutputDir}`);
            }
            return { success: false, response: { success: false, error: unapprovedError } };
        }

        if (createIfMissing) {
            try {
                if (!fs.existsSync(canonicalOutputDir)) {
                    fs.mkdirSync(canonicalOutputDir, { recursive: true, mode: 0o700 });
                }

                const postCreateCanonical = realpathSyncNative(canonicalOutputDir);
                if (normalizePathForCompare(postCreateCanonical) !== normalizedCanonical) {
                    console.error(`[SECURITY] Directory path changed after creation - possible symlink attack`);
                    return {
                        success: false,
                        response: {
                            success: false,
                            error: 'Security validation failed: directory path changed after creation'
                        }
                    };
                }

                const stat = fs.lstatSync(canonicalOutputDir);
                if (!stat.isDirectory()) {
                    return { success: false, response: { success: false, error: 'Output path exists but is not a directory' } };
                }
                if (stat.isSymbolicLink()) {
                    console.error(`[SECURITY] Output path is a symlink - blocked for security`);
                    return { success: false, response: { success: false, error: 'Symbolic links are not allowed for output directory' } };
                }
            } catch (e) {
                console.error(`[SECURITY] Failed to validate/create output directory: ${e.message}`);
                return { success: false, response: { success: false, error: `Cannot access output directory: ${e.message}` } };
            }
        }

        return { success: true, canonicalOutputDir };
    };
}

module.exports = {
    realpathSyncNative,
    normalizePathForCompare,
    sanitizePathInput,
    getCanonicalPath,
    isSensitiveRoot,
    getSensitiveRootError,
    isNormalizedPathInSet,
    createValidateAndCanonicalizeOutputDir
};
