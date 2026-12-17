/**
 * supportLogs.js - Privacy-first support logs export (NON-BLOCKING + HARDENED)
 * 
 * Features:
 * - Memory-efficient log collection
 * - Stream-based time range scanning (no full file reads)
 * - Enhanced privacy in system.json
 * - ZIP export with complete metadata
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { app } = require('electron');
const { createReadStream } = require('fs');
const { createInterface } = require('readline');
const AdmZip = require('adm-zip');

const LOG_FILENAME_PATTERN = /^[a-zA-Z0-9_-]+-\d{4}-\d{2}-\d{2}(?:\.part\d+)?\.log$/;
const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_TAIL_SCAN_BYTES = 512 * 1024;

class SupportLogs {
    constructor(logger) {
        this.logger = logger;
        this.logDir = logger.getLogDirectory();
    }

    /**
     * Validate that a filename matches the logger's own naming convention
     */
    isValidLogFilename(filename) {
        return typeof filename === 'string' && LOG_FILENAME_PATTERN.test(filename);
    }

    /**
     * Get all regular, non-symlink log files from the last 7 days (sync)
     */
    collectLogFiles() {
        try {
            const files = fs.readdirSync(this.logDir);
            const logFiles = files.filter(f => this.isValidLogFilename(f));

            const sevenDaysAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);

            const recentLogs = logFiles.filter(file => {
                const filePath = path.join(this.logDir, file);
                try {
                    const stats = fs.lstatSync(filePath);
                    if (stats.isSymbolicLink() || !stats.isFile()) {
                        return false;
                    }
                    return stats.mtime.getTime() >= sevenDaysAgo;
                } catch (e) {
                    return false;
                }
            }).map(file => path.join(this.logDir, file));

            return recentLogs;
        } catch (error) {
            this.logger.error('Failed to collect log files', { error: error.message });
            return [];
        }
    }

    /**
     * Get all regular, non-symlink log files from the last 7 days (async)
     */
    async collectLogFilesAsync() {
        try {
            const files = await fs.promises.readdir(this.logDir);
            const logFiles = files.filter(f => this.isValidLogFilename(f));

            const sevenDaysAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
            const recentLogs = [];

            for (const file of logFiles) {
                const filePath = path.join(this.logDir, file);
                try {
                    const stats = await fs.promises.lstat(filePath);
                    if (stats.isSymbolicLink() || !stats.isFile()) {
                        continue;
                    }
                    if (stats.mtime.getTime() >= sevenDaysAgo) {
                        recentLogs.push(filePath);
                    }
                } catch {
                    // Skip unreadable or vanished entries
                }
            }

            return recentLogs;
        } catch (error) {
            this.logger.error('Failed to collect log files', { error: error.message });
            return [];
        }
    }

    /**
     * Get time range covered by logs (STREAM-BASED, memory-efficient)
     * Reads first and last valid JSON lines without loading entire file
     */
    async getLogTimeRange(logFiles) {
        let earliest = null;
        let latest = null;

        for (const filePath of logFiles) {
            try {
                // Get first timestamp (read first valid JSON line)
                const firstTimestamp = await this.getFirstTimestamp(filePath);
                if (firstTimestamp) {
                    const firstTime = new Date(firstTimestamp);
                    if (!Number.isNaN(firstTime.getTime()) && (!earliest || firstTime < earliest)) {
                        earliest = firstTime;
                    }
                }

                // Get last timestamp (read last lines until valid JSON found)
                const lastTimestamp = await this.getLastTimestamp(filePath);
                if (lastTimestamp) {
                    const lastTime = new Date(lastTimestamp);
                    if (!Number.isNaN(lastTime.getTime()) && (!latest || lastTime > latest)) {
                        latest = lastTime;
                    }
                }
            } catch (error) {
                // Skip malformed log files
                this.logger.warn('Failed to parse log file for time range', {
                    file: path.basename(filePath),
                    error: error.message
                });
            }
        }

        return {
            start: earliest ? earliest.toISOString() : null,
            end: latest ? latest.toISOString() : null
        };
    }

    /**
     * Get first timestamp from log file (stream-based)
     */
    async getFirstTimestamp(filePath) {
        try {
            const stats = await fs.promises.lstat(filePath);
            if (stats.isSymbolicLink() || !stats.isFile()) {
                return null;
            }
        } catch {
            return null;
        }

        return new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (!settled) {
                    settled = true;
                    resolve(value);
                }
            };

            const stream = createReadStream(filePath, { encoding: 'utf8' });
            const rl = createInterface({ input: stream, crlfDelay: Infinity });

            stream.on('error', () => {
                rl.close();
                finish(null);
            });

            rl.on('line', (line) => {
                try {
                    const entry = JSON.parse(line.trim());
                    if (entry && entry.timestamp) {
                        const parsed = new Date(entry.timestamp);
                        if (!Number.isNaN(parsed.getTime())) {
                            finish(entry.timestamp);
                            rl.close();
                            stream.destroy();
                        }
                    }
                } catch {
                    // Skip invalid JSON lines
                }
            });

            rl.on('close', () => finish(null));
            rl.on('error', () => {
                stream.destroy();
                finish(null);
            });
        });
    }

    /**
     * Get last timestamp from log file by scanning backwards in chunks
     */
    async getLastTimestamp(filePath) {
        try {
            const stats = await fs.promises.lstat(filePath);
            if (stats.isSymbolicLink() || !stats.isFile() || stats.size === 0) {
                return null;
            }
            const { size } = stats;
            const fh = await fs.promises.open(filePath, 'r');
            try {
                let bytesScanned = 0;
                let position = size;
                let trailingPartial = '';

                while (position > 0 && bytesScanned < MAX_TAIL_SCAN_BYTES) {
                    const readSize = Math.min(TAIL_CHUNK_BYTES, position, MAX_TAIL_SCAN_BYTES - bytesScanned);
                    position -= readSize;
                    bytesScanned += readSize;

                    const buffer = Buffer.alloc(readSize);
                    const { bytesRead } = await fh.read(buffer, 0, readSize, position);
                    const chunkText = buffer.toString('utf8', 0, bytesRead) + trailingPartial;
                    const lines = chunkText.split('\n');

                    // If we haven't reached the start of the file, the first element may be a partial line
                    trailingPartial = position > 0 ? (lines.shift() || '') : '';

                    for (let i = lines.length - 1; i >= 0; i--) {
                        const trimmed = lines[i].trim();
                        if (!trimmed) continue;
                        try {
                            const entry = JSON.parse(trimmed);
                            if (entry && entry.timestamp) {
                                const parsed = new Date(entry.timestamp);
                                if (!Number.isNaN(parsed.getTime())) {
                                    return entry.timestamp;
                                }
                            }
                        } catch {
                            // skip invalid JSON
                        }
                    }
                }

                // Check any remaining buffered first line if we reached start of file
                if (trailingPartial.trim()) {
                    try {
                        const entry = JSON.parse(trailingPartial.trim());
                        if (entry && entry.timestamp) {
                            const parsed = new Date(entry.timestamp);
                            if (!Number.isNaN(parsed.getTime())) {
                                return entry.timestamp;
                            }
                        }
                    } catch {
                        // ignore
                    }
                }
            } finally {
                await fh.close();
            }
            return null;
        } catch {
            return null;
        }
    }

    /**
     * Generate system.json metadata (privacy-hardened)
     */
    async generateSystemInfo(logFiles) {
        const [timeRange, totalLogSizeMB] = await Promise.all([
            this.getLogTimeRange(logFiles),
            this.getTotalLogSizeAsync(logFiles)
        ]);

        return {
            appName: app.getName(),
            appVersion: app.getVersion(),
            buildNumber: app.getVersion(), // Can be enhanced with separate build number
            platform: process.platform,
            arch: process.arch,
            osVersion: `${os.type()} ${os.release()}`,
            nodeVersion: process.versions.node,
            electronVersion: process.versions.electron,
            exportedAt: new Date().toISOString(),
            logsIncluded: logFiles.map(f => path.basename(f)), // Only basenames, no full paths
            timeRange: timeRange,
            features: {
                cloudMode: null, // Populated if available
                totalLogSizeMB
            }
        };
    }

    /**
     * Get total size of log files (in MB, sync)
     */
    getTotalLogSize(logFiles) {
        let totalBytes = 0;
        logFiles.forEach(filePath => {
            try {
                const stats = fs.lstatSync(filePath);
                if (!stats.isSymbolicLink() && stats.isFile()) {
                    totalBytes += stats.size;
                }
            } catch {
                // Skip files that can't be read
            }
        });
        return (totalBytes / (1024 * 1024)).toFixed(2);
    }

    /**
     * Get total size of log files (in MB, async)
     */
    async getTotalLogSizeAsync(logFiles) {
        let totalBytes = 0;
        for (const filePath of logFiles) {
            try {
                const stats = await fs.promises.lstat(filePath);
                if (!stats.isSymbolicLink() && stats.isFile()) {
                    totalBytes += stats.size;
                }
            } catch {
                // Skip files that can't be read
            }
        }
        return (totalBytes / (1024 * 1024)).toFixed(2);
    }

    /**
     * Create support logs ZIP file (privacy-hardened)
     * @param {string} savePath - Where to save the ZIP file
     * @returns {Promise<string>} - Path to created ZIP file
     */
    async createSupportZip(savePath) {
        try {
            // Privacy: Only log basename, not full savePath
            this.logger.info('Creating support logs ZIP', {
                filename: path.basename(savePath)
            });

            // Flush/drain pending logger writes to disk before reading log files
            if (typeof this.logger.drain === 'function') {
                await this.logger.drain();
            } else if (typeof this.logger.processQueue === 'function') {
                await this.logger.processQueue();
            }

            // Collect log files (async, lstat, regular files matching logger pattern only)
            const logFiles = await this.collectLogFilesAsync();

            if (logFiles.length === 0) {
                throw new Error('No log files found to export');
            }

            // Generate system info
            const systemInfo = await this.generateSystemInfo(logFiles);

            // Create ZIP
            const zip = new AdmZip();

            // Add system.json
            zip.addFile('system.json', Buffer.from(JSON.stringify(systemInfo, null, 2), 'utf8'));

            // Add each log file under logs/ directory (verify lstat again and read async)
            const includedFiles = [];
            for (const logFilePath of logFiles) {
                try {
                    const stats = await fs.promises.lstat(logFilePath);
                    if (stats.isSymbolicLink() || !stats.isFile()) {
                        continue;
                    }
                    const filename = path.basename(logFilePath);
                    const content = await fs.promises.readFile(logFilePath);
                    zip.addFile(`logs/${filename}`, content);
                    includedFiles.push(filename);
                } catch {
                    // Skip files that disappeared or cannot be read
                }
            }

            if (includedFiles.length === 0) {
                throw new Error('No readable log files found to export');
            }

            // Write ZIP file asynchronously
            await fs.promises.writeFile(savePath, zip.toBuffer());

            const zipStats = await fs.promises.stat(savePath);
            this.logger.info('Support logs ZIP created successfully', {
                filename: path.basename(savePath),
                fileCount: includedFiles.length,
                sizeKB: (zipStats.size / 1024).toFixed(2)
            });

            return savePath;
        } catch (error) {
            this.logger.error('Failed to create support logs ZIP', {
                error: error.message,
                stack: error.stack
            });
            throw error;
        }
    }

    /**
     * Generate default filename for support logs ZIP
     */
    getDefaultZipFilename() {
        const now = new Date();
        const dateStr = now.toISOString().split('T')[0]; // YYYY-MM-DD
        const timeStr = now.toISOString().split('T')[1].split('.')[0].replace(/:/g, ''); // HHMMSS
        return `DateBack-SupportLogs-${dateStr}-${timeStr}.zip`;
    }

    /**
     * Generate error report string for copying to clipboard
     * @param {Error} error - The error object
     * @param {string} step - What step was executing
     * @param {object} context - Additional context (e.g., ffmpeg exit code)
     */
    generateErrorReport(error, step = 'Unknown', context = {}) {
        const rawMessage = error && typeof error === 'object' && 'message' in error
            ? String(error.message ?? '')
            : String(error ?? 'Unknown error');
        const safeMessage = this.logger.redactPath(rawMessage);
        const safeStep = this.logger.redactPath(String(step ?? 'Unknown'));

        const lines = [
            '=== DateBack Error Report ===',
            `App Version: ${app.getVersion()}`,
            `Platform: ${process.platform} ${process.arch}`,
            `OS: ${os.type()} ${os.release()}`,
            `Timestamp: ${new Date().toISOString()}`,
            '',
            `Step: ${safeStep}`,
            `Error: ${safeMessage}`,
            ''
        ];

        if (context.ffmpegExitCode !== undefined) {
            lines.push(`FFmpeg Exit Code: ${context.ffmpegExitCode}`);
        }

        if (context.pythonExitCode !== undefined) {
            lines.push(`Python Exit Code: ${context.pythonExitCode}`);
        }

        if (context.filesProcessed !== undefined) {
            lines.push(`Files Processed: ${context.filesProcessed}`);
        }

        if (error && error.stack) {
            lines.push('');
            lines.push('Stack Trace (redacted):');
            lines.push(this.logger.redactPath(String(error.stack)));
        }

        lines.push('');
        lines.push('=== End Report ===');
        lines.push('');
        lines.push('To resolve this issue:');
        lines.push('1. Try the "Export Support Logs" feature (Help menu)');
        lines.push('2. Email the generated ZIP file to support@dateback.app');
        lines.push('3. Include this error report in your email');

        return lines.join('\n');
    }
}

module.exports = SupportLogs;