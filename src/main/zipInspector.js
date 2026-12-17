const fs = require('fs');
const zlib = require('zlib');
const { MAX_ZIP_ENTRIES } = require('../constants');

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

const MAX_EOCD_SEARCH = 22 + 65535;
const MAX_CD_SIZE = 128 * 1024 * 1024; // 128 MiB cap on central directory buffer
const MAX_ENTRY_SIZE = 500 * 1024 * 1024; // 500 MiB per file
const MAX_TOTAL_SIZE = 50 * 1024 * 1024 * 1024; // 50 GiB total uncompressed
const MAX_JSON_ENTRY_SIZE = 100 * 1024 * 1024; // 100 MiB hard cap on memories_history.json
const STREAM_CHUNK_SIZE = 64 * 1024;

async function readExact(fh, length, position) {
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
        const { bytesRead } = await fh.read(buf, offset, length - offset, position + offset);
        if (bytesRead === 0) {
            throw new Error('Unexpected end of ZIP file');
        }
        offset += bytesRead;
    }
    return buf;
}

function isZipEntrySymlink(externalFileAttributes) {
    const unixMode = (externalFileAttributes >>> 16) & 0xffff;
    return (unixMode & 0o170000) === 0o120000;
}

function validateZipEntryPath(entryName) {
    if (typeof entryName !== 'string' || entryName.length === 0) {
        return { ok: false, reason: 'traversal' };
    }
    if (entryName.includes('\0')) {
        return { ok: false, reason: 'traversal' };
    }
    if (entryName.startsWith('/') || entryName.startsWith('\\') || /^[a-zA-Z]:/.test(entryName)) {
        return { ok: false, reason: 'traversal' };
    }
    const rawSegments = entryName.split(/[\\/]/);
    for (const seg of rawSegments) {
        if (seg === '..') {
            return { ok: false, reason: 'traversal' };
        }
    }
    const nonEmptySegments = rawSegments.filter((seg) => seg.length > 0 && seg !== '.');
    for (const seg of nonEmptySegments) {
        if (/^\.(bash|zsh|ssh|gnupg|git)/.test(seg)) {
            return { ok: false, reason: 'hidden' };
        }
    }
    return { ok: true, segments: nonEmptySegments };
}

function parseZip64ExtraField(extraBuf, { needUncompressed, needCompressed, needLocalHeaderOffset }) {
    let offset = 0;
    const result = {};
    while (offset + 4 <= extraBuf.length) {
        const headerId = extraBuf.readUInt16LE(offset);
        const dataSize = extraBuf.readUInt16LE(offset + 2);
        offset += 4;
        if (offset + dataSize > extraBuf.length) {
            break;
        }
        if (headerId === 0x0001) {
            let fieldPos = offset;
            if (needUncompressed && fieldPos + 8 <= offset + dataSize) {
                result.uncompressedSize = Number(extraBuf.readBigUInt64LE(fieldPos));
                fieldPos += 8;
            }
            if (needCompressed && fieldPos + 8 <= offset + dataSize) {
                result.compressedSize = Number(extraBuf.readBigUInt64LE(fieldPos));
                fieldPos += 8;
            }
            if (needLocalHeaderOffset && fieldPos + 8 <= offset + dataSize) {
                result.localHeaderOffset = Number(extraBuf.readBigUInt64LE(fieldPos));
                fieldPos += 8;
            }
            return result;
        }
        offset += dataSize;
    }
    return result;
}

async function locateCentralDirectory(fh, fileSize) {
    if (fileSize < 22) {
        throw new Error('File is too small to be a valid ZIP archive.');
    }

    const tailLen = Math.min(fileSize, MAX_EOCD_SEARCH);
    const tailOffset = fileSize - tailLen;
    const tailBuf = await readExact(fh, tailLen, tailOffset);

    let eocdRel = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
        if (tailBuf.readUInt32LE(i) === EOCD_SIGNATURE) {
            const commentLen = tailBuf.readUInt16LE(i + 20);
            if (i + 22 + commentLen === tailLen) {
                eocdRel = i;
                break;
            }
        }
    }

    if (eocdRel < 0) {
        throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
    }

    const eocdOffset = tailOffset + eocdRel;
    const diskNumber = tailBuf.readUInt16LE(eocdRel + 4);
    const cdStartDisk = tailBuf.readUInt16LE(eocdRel + 6);
    let totalEntries = tailBuf.readUInt16LE(eocdRel + 10);
    let cdSize = tailBuf.readUInt32LE(eocdRel + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdRel + 16);

    const needsZip64 =
        diskNumber === 0xffff ||
        cdStartDisk === 0xffff ||
        totalEntries === 0xffff ||
        cdSize === 0xffffffff ||
        cdOffset === 0xffffffff;

    if (needsZip64) {
        if (eocdOffset < 20) {
            throw new Error('Invalid ZIP64 archive: locator missing.');
        }
        const locatorBuf = await readExact(fh, 20, eocdOffset - 20);
        if (locatorBuf.readUInt32LE(0) !== ZIP64_EOCD_LOCATOR_SIGNATURE) {
            throw new Error('Invalid ZIP64 archive: EOCD locator signature mismatch.');
        }
        const zip64EocdOffset = Number(locatorBuf.readBigUInt64LE(8));
        if (!Number.isSafeInteger(zip64EocdOffset) || zip64EocdOffset < 0 || zip64EocdOffset + 56 > fileSize) {
            throw new Error('Invalid ZIP64 archive: EOCD offset out of bounds.');
        }
        const z64Buf = await readExact(fh, 56, zip64EocdOffset);
        if (z64Buf.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
            throw new Error('Invalid ZIP64 archive: EOCD signature mismatch.');
        }
        const z64Disk = z64Buf.readUInt32LE(16);
        const z64CdDisk = z64Buf.readUInt32LE(20);
        if (z64Disk !== 0 || z64CdDisk !== 0) {
            throw new Error('Multi-disk ZIP archives are not supported.');
        }
        totalEntries = Number(z64Buf.readBigUInt64LE(32));
        cdSize = Number(z64Buf.readBigUInt64LE(40));
        cdOffset = Number(z64Buf.readBigUInt64LE(48));
    } else if (diskNumber !== 0 || cdStartDisk !== 0) {
        throw new Error('Multi-disk ZIP archives are not supported.');
    }

    if (
        !Number.isSafeInteger(totalEntries) ||
        !Number.isSafeInteger(cdSize) ||
        !Number.isSafeInteger(cdOffset) ||
        cdOffset < 0 ||
        cdSize < 0 ||
        cdOffset + cdSize > fileSize
    ) {
        throw new Error('Invalid ZIP archive: Central Directory bounds are invalid.');
    }

    return { totalEntries, cdSize, cdOffset };
}

function parseCentralDirectoryEntries(cdBuf, maxEntries) {
    const entries = [];
    let offset = 0;

    while (offset < cdBuf.length) {
        if (offset + 46 > cdBuf.length) {
            throw new Error('Invalid ZIP archive: truncated Central Directory header.');
        }
        if (cdBuf.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
            throw new Error('Invalid ZIP archive: Central Directory signature mismatch.');
        }

        if (entries.length >= maxEntries) {
            return { tooManyEntries: true, countSoFar: entries.length + 1, entries };
        }

        const generalPurposeBitFlag = cdBuf.readUInt16LE(offset + 8);
        const compressionMethod = cdBuf.readUInt16LE(offset + 10);
        let compressedSize = cdBuf.readUInt32LE(offset + 20);
        let uncompressedSize = cdBuf.readUInt32LE(offset + 24);
        const fileNameLength = cdBuf.readUInt16LE(offset + 28);
        const extraFieldLength = cdBuf.readUInt16LE(offset + 30);
        const fileCommentLength = cdBuf.readUInt16LE(offset + 32);
        const externalFileAttributes = cdBuf.readUInt32LE(offset + 38);
        let localHeaderOffset = cdBuf.readUInt32LE(offset + 42);

        const headerEnd = offset + 46 + fileNameLength + extraFieldLength + fileCommentLength;
        if (headerEnd > cdBuf.length) {
            throw new Error('Invalid ZIP archive: Central Directory entry extends past end of directory.');
        }

        const nameBuf = cdBuf.subarray(offset + 46, offset + 46 + fileNameLength);
        const entryName = nameBuf.toString('utf8');
        const extraBuf = cdBuf.subarray(
            offset + 46 + fileNameLength,
            offset + 46 + fileNameLength + extraFieldLength
        );

        const needUncompressed = uncompressedSize === 0xffffffff;
        const needCompressed = compressedSize === 0xffffffff;
        const needLocalHeaderOffset = localHeaderOffset === 0xffffffff;
        if (needUncompressed || needCompressed || needLocalHeaderOffset) {
            const z64 = parseZip64ExtraField(extraBuf, {
                needUncompressed,
                needCompressed,
                needLocalHeaderOffset
            });
            if (needUncompressed && z64.uncompressedSize !== undefined) {
                uncompressedSize = z64.uncompressedSize;
            }
            if (needCompressed && z64.compressedSize !== undefined) {
                compressedSize = z64.compressedSize;
            }
            if (needLocalHeaderOffset && z64.localHeaderOffset !== undefined) {
                localHeaderOffset = z64.localHeaderOffset;
            }
        }

        entries.push({
            entryName,
            generalPurposeBitFlag,
            compressionMethod,
            compressedSize,
            uncompressedSize,
            externalFileAttributes,
            localHeaderOffset,
            isDirectory: entryName.endsWith('/') || entryName.endsWith('\\'),
            isSymlink: isZipEntrySymlink(externalFileAttributes)
        });

        offset = headerEnd;
    }

    return { tooManyEntries: false, entries };
}

async function readLocalEntryBounded(fh, fileSize, entry, maxBytes) {
    if (entry.generalPurposeBitFlag & 0x0001) {
        throw new Error('Encrypted ZIP entries are not supported.');
    }

    if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > fileSize) {
        throw new Error('Invalid ZIP archive: local file header offset out of bounds.');
    }

    const lfh = await readExact(fh, 30, entry.localHeaderOffset);
    if (lfh.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIGNATURE) {
        throw new Error('Invalid ZIP archive: local file header signature mismatch.');
    }

    const lfhNameLen = lfh.readUInt16LE(26);
    const lfhExtraLen = lfh.readUInt16LE(28);
    const dataOffset = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;

    if (dataOffset > fileSize) {
        throw new Error('Invalid ZIP archive: entry data offset out of bounds.');
    }

    if (entry.compressionMethod === 0) {
        if (entry.compressedSize > maxBytes) {
            const err = new Error('ENTRY_TOO_LARGE');
            err.code = 'ENTRY_TOO_LARGE';
            throw err;
        }
        if (dataOffset + entry.compressedSize > fileSize) {
            throw new Error('Invalid ZIP archive: stored entry data truncated.');
        }
        return readExact(fh, entry.compressedSize, dataOffset);
    }

    if (entry.compressionMethod !== 8) {
        throw new Error(`Unsupported ZIP compression method: ${entry.compressionMethod}`);
    }

    const compressedLimit = entry.compressedSize > 0
        ? Math.min(entry.compressedSize, fileSize - dataOffset)
        : (fileSize - dataOffset);

    if (entry.compressedSize > 0 && dataOffset + entry.compressedSize > fileSize) {
        throw new Error('Invalid ZIP archive: compressed entry data truncated.');
    }

    return new Promise((resolve, reject) => {
        const inflater = zlib.createInflateRaw();
        const chunks = [];
        let totalOut = 0;
        let finished = false;

        const fail = (err) => {
            if (finished) return;
            finished = true;
            inflater.destroy();
            reject(err);
        };

        inflater.on('data', (chunk) => {
            if (finished) return;
            totalOut += chunk.length;
            if (totalOut > maxBytes) {
                const err = new Error('ENTRY_TOO_LARGE');
                err.code = 'ENTRY_TOO_LARGE';
                fail(err);
                return;
            }
            chunks.push(chunk);
        });

        inflater.on('end', () => {
            if (finished) return;
            finished = true;
            resolve(Buffer.concat(chunks, totalOut));
        });

        inflater.on('error', (err) => {
            fail(err);
        });

        (async () => {
            try {
                let remaining = compressedLimit;
                let pos = dataOffset;
                const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_SIZE);
                while (remaining > 0 && !finished) {
                    const toRead = Math.min(STREAM_CHUNK_SIZE, remaining);
                    const { bytesRead } = await fh.read(readBuf, 0, toRead, pos);
                    if (bytesRead === 0) {
                        break;
                    }
                    pos += bytesRead;
                    remaining -= bytesRead;
                    if (finished) {
                        return;
                    }
                    const slice = Buffer.from(readBuf.subarray(0, bytesRead));
                    const canContinue = inflater.write(slice);
                    if (!canContinue && !finished) {
                        await new Promise((res) => inflater.once('drain', res));
                    }
                }
                if (!finished) {
                    inflater.end();
                }
            } catch (err) {
                fail(err);
            }
        })();
    });
}

async function inspectZipArchive(zipPath, options = {}) {
    const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
        ? options.maxEntries
        : MAX_ZIP_ENTRIES;
    const maxEntrySize = Number.isFinite(options.maxEntrySize) && options.maxEntrySize > 0
        ? options.maxEntrySize
        : MAX_ENTRY_SIZE;
    const maxTotalSize = Number.isFinite(options.maxTotalSize) && options.maxTotalSize > 0
        ? options.maxTotalSize
        : MAX_TOTAL_SIZE;
    const maxJsonBytes = Number.isFinite(options.maxJsonBytes) && options.maxJsonBytes > 0
        ? options.maxJsonBytes
        : MAX_JSON_ENTRY_SIZE;

    let fh;
    try {
        fh = await fs.promises.open(zipPath, 'r');
        const st = await fh.stat();
        const fileSize = st.size;

        const { totalEntries, cdSize, cdOffset } = await locateCentralDirectory(fh, fileSize);

        if (totalEntries > maxEntries) {
            return {
                found: false,
                error: `ZIP contains too many files (${totalEntries.toLocaleString()}). Maximum allowed: ${maxEntries.toLocaleString()} files.`,
                count: 0
            };
        }

        if (cdSize > MAX_CD_SIZE) {
            return {
                found: false,
                error: 'ZIP central directory is too large to be a legitimate Snapchat export.',
                count: 0
            };
        }

        const cdBuf = await readExact(fh, cdSize, cdOffset);
        const parsed = parseCentralDirectoryEntries(cdBuf, maxEntries);
        if (parsed.tooManyEntries) {
            return {
                found: false,
                error: `ZIP contains too many files (>${maxEntries.toLocaleString()}). Maximum allowed: ${maxEntries.toLocaleString()} files.`,
                count: 0
            };
        }

        const entries = parsed.entries;
        let totalSize = 0;
        const jsonCandidates = [];

        for (const entry of entries) {
            if (entry.uncompressedSize > maxEntrySize) {
                return {
                    found: false,
                    error: `ZIP contains file larger than 500MB: ${entry.entryName}`,
                    count: 0
                };
            }
            totalSize += entry.uncompressedSize;
            if (totalSize > maxTotalSize) {
                const sizeGB = (totalSize / (1024 * 1024 * 1024)).toFixed(2);
                return {
                    found: false,
                    error: `ZIP total uncompressed size (${sizeGB}GB) exceeds 50GB limit.`,
                    count: 0
                };
            }

            const pathCheck = validateZipEntryPath(entry.entryName);
            if (!pathCheck.ok) {
                if (pathCheck.reason === 'hidden') {
                    return {
                        found: false,
                        error: 'ZIP contains potentially dangerous system files.',
                        count: 0
                    };
                }
                return {
                    found: false,
                    error: 'ZIP contains invalid file paths (path traversal detected). Please use a legitimate Snapchat export.',
                    count: 0
                };
            }

            if (!entry.isDirectory) {
                const segs = pathCheck.segments;
                if (segs.length >= 2 && segs[segs.length - 2] === 'json' && segs[segs.length - 1] === 'memories_history.json') {
                    if (entry.isSymlink) {
                        return {
                            found: false,
                            error: 'ZIP contains a symbolic link for memories_history.json, which is not allowed.',
                            count: 0
                        };
                    }
                    jsonCandidates.push(entry);
                }
            }
        }

        if (jsonCandidates.length === 0) {
            return { found: false, count: 0 };
        }

        if (jsonCandidates.length > 1) {
            return {
                found: false,
                error: 'ZIP contains multiple memories_history.json files.',
                count: 0
            };
        }

        const jsonEntry = jsonCandidates[0];
        if (jsonEntry.uncompressedSize > maxJsonBytes) {
            return {
                found: false,
                error: 'ZIP contains a memories_history.json entry that is too large to be a legitimate Snapchat export.',
                count: 0
            };
        }

        let jsonBuf;
        try {
            jsonBuf = await readLocalEntryBounded(fh, fileSize, jsonEntry, maxJsonBytes);
        } catch (err) {
            if (err && err.code === 'ENTRY_TOO_LARGE') {
                return {
                    found: false,
                    error: 'ZIP contains a memories_history.json entry that is too large to be a legitimate Snapchat export.',
                    count: 0
                };
            }
            return {
                found: false,
                error: `Failed to read memories_history.json from ZIP: ${err.message}`,
                count: 0
            };
        }

        let count = 0;
        try {
            const jsonData = JSON.parse(jsonBuf.toString('utf8'));
            if (jsonData && Array.isArray(jsonData['Saved Media'])) {
                count = jsonData['Saved Media'].length;
            }
        } catch (e) {
            console.error('Error parsing JSON:', e);
        }

        return { found: true, count };
    } catch (error) {
        return { found: false, error: error.message, count: 0 };
    } finally {
        if (fh) {
            try {
                await fh.close();
            } catch {
                // Ignore close errors
            }
        }
    }
}

module.exports = {
    inspectZipArchive,
    validateZipEntryPath,
    isZipEntrySymlink,
    MAX_ENTRY_SIZE,
    MAX_TOTAL_SIZE,
    MAX_JSON_ENTRY_SIZE
};
