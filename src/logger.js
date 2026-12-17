/**
 * logger.js - Privacy-first, non-blocking logging system for DateBack
 * 
 * Features:
 * - JSONL format (newline-delimited JSON)
 * - NON-BLOCKING async writes (queue + WriteStream)
 * - Enhanced privacy: redacts ALL paths + media filenames
 * - Size limits: 50k chars/field, 5MB/file with .part2/.part3 rollover
 * - Log rotation (7 days or 10 files max)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { app } = require('electron');

const SECRET_KEY_PATTERN = /(^|_|-)(password|passwd|pwd|token|secret|api.?key|access.?token|refresh.?token|authorization|auth|session|cookie|signature|private.?key)(_|-|$)/i;

// SECRET_KEY_PATTERN requires a `_`/`-`/boundary immediately around each
// sensitive word, which camelCase compounds (authToken, sessionToken,
// clientSecret, ...) don't have. Insert an underscore at each lower-to-upper
// camelCase transition before re-testing, so "authToken" is checked as
// "auth_Token" — matching the same boundary rules snake_case keys already get.
function insertCamelCaseBoundaries(key) {
    return String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2');
}

// Constants
const MAX_FIELD_SIZE = 50000; // 50k characters per field
const MAX_LOG_FILE_SIZE = 5 * 1024 * 1024; // 5MB per log file
const MAX_QUEUE_SIZE = 1000; // Max pending log entries

class Logger {
    constructor(source = 'main') {
        this.source = (typeof source === 'string' && source.trim())
            ? source.trim().replace(/[^a-zA-Z0-9_-]/g, '_')
            : 'main';
        this.logDir = path.join(app.getPath('userData'), 'logs');
        this.writeStream = null;
        this.queue = [];
        this.isWriting = false;
        this.closed = false;
        this.currentWritePromise = null;
        this.currentLogPath = null;
        this.currentPartNumber = 1;
        this.currentFileSize = 0;

        this.ensureLogDirectory();
        this.rotateOldLogs();
        this.initializeWriteStream();
    }

    /**
     * Ensure log directory exists
     */
    ensureLogDirectory() {
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }
    }

    /**
     * Find an available log file part under MAX_LOG_FILE_SIZE and open write stream
     */
    initializeWriteStream() {
        this.selectAvailableLogPart();
        this.writeStream = fs.createWriteStream(this.currentLogPath, { flags: 'a' });
        this.writeStream.on('error', (error) => {
            console.error('Log write stream error:', error);
        });
    }

    /**
     * Advance part number until currentLogPath is under MAX_LOG_FILE_SIZE
     */
    selectAvailableLogPart() {
        const MAX_PARTS = 1000;
        this.currentLogPath = this.getCurrentLogPath();
        this.currentFileSize = 0;

        while (this.currentPartNumber < MAX_PARTS && fs.existsSync(this.currentLogPath)) {
            let stats;
            try {
                stats = fs.lstatSync(this.currentLogPath);
            } catch {
                break;
            }
            if (!stats.isFile() || stats.size >= MAX_LOG_FILE_SIZE) {
                this.currentPartNumber++;
                this.currentLogPath = this.getCurrentLogPath();
                this.currentFileSize = 0;
            } else {
                this.currentFileSize = stats.size;
                break;
            }
        }
    }

    /**
     * Get current log file path (with part number if needed)
     */
    getCurrentLogPath() {
        const date = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
        const base = path.join(this.logDir, `${this.source}-${date}`);
        return this.currentPartNumber === 1 ? `${base}.log` : `${base}.part${this.currentPartNumber}.log`;
    }

    /**
     * Enhanced privacy redaction - removes ALL absolute paths, URLs (userinfo/query/fragment),
     * email addresses, bearer/auth tokens, and media filenames.
     * - macOS/Linux: /Users/*, /home/*, /Applications/*, etc. (case-insensitive, spaces supported)
     * - Windows: C:\Users\*, D:\*, etc.
     */
    redactPath(str) {
        if (typeof str !== 'string') return str;

        // Authorization headers and Bearer/Basic/Token credentials
        str = str.replace(/\b(Authorization\s*:\s*)(?:Bearer|Basic|Token)?\s*[^\r\n,;]+/gi, '$1<redacted>');
        str = str.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1 <redacted>');

        // URLs: strip userinfo (user:pass@), query strings (?...), and fragments (#...)
        str = str.replace(/https?:\/\/[^\s"'<>()]+/gi, (rawUrl) => {
            const trailingMatch = rawUrl.match(/[.,;:!?]+$/);
            const trailing = trailingMatch ? trailingMatch[0] : '';
            const candidate = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
            try {
                const parsed = new URL(candidate);
                const hadQueryOrHash = Boolean(parsed.search || parsed.hash);
                const base = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
                return (hadQueryOrHash ? `${base}?<redacted>` : base) + trailing;
            } catch {
                // Fallback regex strip for malformed URLs
                const stripped = candidate
                    .replace(/^(https?:\/\/)[^/@\s]+@/i, '$1')
                    .replace(/[?#].*$/, '?<redacted>');
                return stripped + trailing;
            }
        });

        // Email addresses
        str = str.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<redacted-email>');

        // macOS/Linux home paths (handle spaces in usernames when followed by '/', and case-insensitive /users/)
        str = str.replace(/\/Users\/[^/\r\n"'`<>|]+(?=\/)/gi, '~');
        str = str.replace(/\/Users\/[^/\s"'`<>|]+/gi, '~');
        str = str.replace(/\/home\/[^/\r\n"'`<>|]+(?=\/)/gi, '~');
        str = str.replace(/\/home\/[^/\s"'`<>|]+/gi, '~');

        str = str.replace(/\/Applications\/[^\r\n"'`<>|]+?(?=\s+[a-z0-9_-]+=|\s*$|\r|\n|["'`<>|])/gi, '<app-path>');
        str = str.replace(/\/Applications\/[^\s]+/gi, '<app-path>');
        str = str.replace(/\/Library\/[^\s"'`<>|]+/gi, '<library-path>');
        str = str.replace(/\/private\/[^\s"'`<>|]+/gi, '<private-path>');

        // macOS temp and volume paths
        str = str.replace(/\/var\/folders\/[^\s"'`<>|]+/gi, '<temp-path>');
        str = str.replace(/\/Volumes\/[^/\r\n"'`<>|]+(?=\/)/gi, '<volume>');
        str = str.replace(/\/Volumes\/[^/\s"'`<>|]+/gi, '<volume>');

        // Any remaining absolute path on Unix
        str = str.replace(/\/[a-zA-Z0-9_\-./ ]+\/(Downloads|Documents|Desktop|Pictures|Movies)/gi, '~/<folder>');

        // Windows absolute paths (handle spaces in usernames when followed by '\')
        str = str.replace(/[A-Z]:\\Users\\[^\\\r\n"'`<>|]+(?=\\)/gi, '~');
        str = str.replace(/[A-Z]:\\Users\\[^\\\s"'`<>|]+/gi, '~');
        str = str.replace(/[A-Z]:\\[^\s"'`<>|]+/gi, '<drive-path>');

        // Media filenames (privacy - don't expose user's media file names)
        str = str.replace(/[^\s/\\"'`<>|]+\.(mp4|mov|avi|mkv|jpg|jpeg|png|heic|gif|webp|zip)/gi, '<media-file>');

        return str;
    }

    /**
     * Truncate field to max size
     */
    truncateField(value) {
        if (typeof value === 'string' && value.length > MAX_FIELD_SIZE) {
            return value.substring(0, MAX_FIELD_SIZE) + `... [truncated ${value.length - MAX_FIELD_SIZE} chars]`;
        }
        if (Array.isArray(value) && value.length > 200) {
            return [...value.slice(0, 200), `... [truncated ${value.length - 200} items]`];
        }
        return value;
    }

    /**
     * Redact object recursively (for data field) — circular-safe and BigInt-safe
     */
    redactObject(obj, seen = new WeakSet()) {
        if (obj === null || obj === undefined) return obj;
        if (typeof obj === 'string') {
            return this.truncateField(this.redactPath(obj));
        }
        if (typeof obj === 'bigint') {
            return obj.toString();
        }
        if (typeof obj !== 'object') return obj;

        if (obj instanceof Date) {
            return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
        }

        if (seen.has(obj)) {
            return '[Circular]';
        }
        seen.add(obj);

        try {
            if (obj instanceof Error) {
                const errObj = {
                    name: this.truncateField(this.redactPath(String(obj.name || 'Error'))),
                    message: this.truncateField(this.redactPath(String(obj.message || '')))
                };
                if (obj.stack) {
                    errObj.stack = this.truncateField(this.redactPath(String(obj.stack)));
                }
                return errObj;
            }

            if (Array.isArray(obj)) {
                const truncated = obj.slice(0, 200); // Max 200 array items
                const mapped = truncated.map(item => this.redactObject(item, seen));
                if (obj.length > 200) {
                    mapped.push(`... [truncated ${obj.length - 200} items]`);
                }
                return mapped;
            }

            const redacted = {};
            for (const [key, value] of Object.entries(obj)) {
                // Don't log these sensitive keys
                if (key === 'key' || SECRET_KEY_PATTERN.test(key) || SECRET_KEY_PATTERN.test(insertCamelCaseBoundaries(key))) {
                    redacted[key] = '<redacted>';
                } else {
                    redacted[key] = this.redactObject(value, seen);
                }
            }
            return redacted;
        } finally {
            seen.delete(obj);
        }
    }

    /**
     * Write log entry (async, non-blocking)
     */
    write(level, message, data = {}) {
        if (this.closed) {
            return;
        }

        let logLine;
        try {
            const rawMessage = typeof message === 'string'
                ? message
                : (message === null || message === undefined ? '' : String(message));
            const entry = {
                timestamp: new Date().toISOString(),
                level,
                source: this.source,
                message: this.truncateField(this.redactPath(rawMessage)),
                data: this.redactObject(data)
            };

            logLine = JSON.stringify(entry, (_, value) => (
                typeof value === 'bigint' ? value.toString() : value
            )) + '\n';
        } catch (err) {
            try {
                logLine = JSON.stringify({
                    timestamp: new Date().toISOString(),
                    level: 'error',
                    source: this.source,
                    message: 'Failed to serialize log entry',
                    data: { error: this.redactPath(String(err && err.message ? err.message : err)) }
                }) + '\n';
            } catch {
                return;
            }
        }

        // Add to queue
        if (this.queue.length < MAX_QUEUE_SIZE) {
            this.queue.push(logLine);
            this.processQueue();
        } else {
            // Queue full - log to console as fallback
            console.warn('Log queue full, dropping entry');
        }
    }

    /**
     * Process queue asynchronously (non-blocking)
     */
    async processQueue() {
        if (this.isWriting || this.queue.length === 0) {
            return this.currentWritePromise || Promise.resolve();
        }

        this.isWriting = true;
        this.currentWritePromise = (async () => {
            try {
                while (this.queue.length > 0) {
                    if (!this.writeStream || this.writeStream.destroyed || this.writeStream.writableEnded) {
                        this.queue.length = 0;
                        break;
                    }

                    const logLine = this.queue.shift();
                    const lineSize = Buffer.byteLength(logLine, 'utf8');

                    // Check if we need to roll to next part
                    if (this.currentFileSize + lineSize > MAX_LOG_FILE_SIZE) {
                        await this.rolloverLogFile();
                    }

                    // Write asynchronously; count bytes only on successful write
                    await new Promise((resolve) => {
                        if (!this.writeStream || this.writeStream.destroyed || this.writeStream.writableEnded) {
                            resolve();
                            return;
                        }
                        this.writeStream.write(logLine, 'utf8', (err) => {
                            if (!err) {
                                this.currentFileSize += lineSize;
                            }
                            resolve();
                        });
                    });
                }
            } finally {
                this.isWriting = false;
                this.currentWritePromise = null;
            }
        })();

        return this.currentWritePromise;
    }

    /**
     * Rollover to next log file part (.part2, .part3, etc.)
     */
    async rolloverLogFile() {
        return new Promise((resolve) => {
            const openNextStream = () => {
                // Increment part number and check existing file size on disk
                this.currentPartNumber++;
                this.selectAvailableLogPart();

                // Create new stream
                this.writeStream = fs.createWriteStream(this.currentLogPath, { flags: 'a' });
                this.writeStream.on('error', (error) => {
                    console.error('Log write stream error:', error);
                });

                this.rotateOldLogs();
                resolve();
            };

            if (this.writeStream && !this.writeStream.destroyed && !this.writeStream.writableEnded) {
                this.writeStream.end(openNextStream);
            } else {
                openNextStream();
            }
        });
    }

    /**
     * Drain pending queue entries to disk without closing the stream
     */
    async drain() {
        await this.processQueue();
        if (this.queue.length > 0) {
            await this.processQueue();
        }
    }

    /**
     * Flush remaining queue and close the stream (call on app shutdown)
     */
    async flush() {
        this.closed = true;
        await this.drain();
        return new Promise((resolve) => {
            if (this.writeStream && !this.writeStream.destroyed && !this.writeStream.writableEnded) {
                const stream = this.writeStream;
                this.writeStream = null;
                stream.end(resolve);
            } else {
                this.writeStream = null;
                resolve();
            }
        });
    }

    /**
     * Log info message
     */
    info(message, data = {}) {
        this.write('info', message, data);
    }

    /**
     * Log warning message
     */
    warn(message, data = {}) {
        this.write('warn', message, data);
    }

    /**
     * Log error message
     */
    error(message, data = {}) {
        this.write('error', message, data);
    }

    /**
     * Log debug message
     */
    debug(message, data = {}) {
        this.write('debug', message, data);
    }

    /**
     * Rotate old logs
     * Keep logs from last 7 days OR max 10 files (whichever is more restrictive)
     */
    rotateOldLogs() {
        try {
            const files = fs.readdirSync(this.logDir);
            const logFiles = files.filter(f => f.endsWith('.log') || f.includes('.part'));

            // Sort by modification time (oldest first)
            const filesWithStats = logFiles.map(file => {
                const filePath = path.join(this.logDir, file);
                const stats = fs.statSync(filePath);
                return { file, filePath, mtime: stats.mtime };
            }).sort((a, b) => a.mtime - b.mtime);

            const now = Date.now();
            const sevenDaysAgo = now - (7 * 24 * 60 * 60 * 1000);

            // Delete files older than 7 days
            filesWithStats.forEach(({ filePath, mtime }) => {
                if (mtime.getTime() < sevenDaysAgo) {
                    try {
                        fs.unlinkSync(filePath);
                    } catch (e) {
                        console.warn('Failed to delete old log:', e.message);
                    }
                }
            });

            // After age-based deletion, keep only 10 most recent files per source
            const remainingFiles = fs.readdirSync(this.logDir)
                .filter(f => (f.endsWith('.log') || f.includes('.part')) && f.startsWith(this.source));

            if (remainingFiles.length > 10) {
                const sourceFilesWithStats = remainingFiles.map(file => {
                    const filePath = path.join(this.logDir, file);
                    const stats = fs.statSync(filePath);
                    return { file, filePath, mtime: stats.mtime };
                }).sort((a, b) => a.mtime - b.mtime);

                // Delete oldest files beyond 10
                const toDelete = sourceFilesWithStats.slice(0, sourceFilesWithStats.length - 10);
                toDelete.forEach(({ filePath }) => {
                    try {
                        fs.unlinkSync(filePath);
                    } catch (e) {
                        console.warn('Failed to delete old log:', e.message);
                    }
                });
            }
        } catch (error) {
            console.error('Log rotation failed:', error);
        }
    }

    /**
     * Get all log files in directory
     */
    getAllLogFiles() {
        try {
            const files = fs.readdirSync(this.logDir);
            return files.filter(f => f.endsWith('.log') || f.includes('.part'))
                .map(f => path.join(this.logDir, f));
        } catch (error) {
            console.error('Failed to list log files:', error);
            return [];
        }
    }

    /**
     * Get log directory path
     */
    getLogDirectory() {
        return this.logDir;
    }
}

module.exports = Logger;
