const { StringDecoder } = require('string_decoder');

const DEFAULT_RETRY_OUTPUT_MAX_CHARS = 64 * 1024;

function createLineBuffer(onLine) {
    const decoder = new StringDecoder('utf8');
    let carry = '';

    function emitLinesFromBuffer() {
        let newlineIndex;
        while ((newlineIndex = carry.indexOf('\n')) !== -1) {
            let line = carry.slice(0, newlineIndex);
            carry = carry.slice(newlineIndex + 1);
            if (line.endsWith('\r')) {
                line = line.slice(0, -1);
            }
            onLine(line);
        }
    }

    return {
        push(chunk) {
            if (chunk === null || chunk === undefined) {
                return;
            }
            const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
            if (!text) {
                return;
            }
            carry += text;
            emitLinesFromBuffer();
        },
        flush() {
            const tail = decoder.end();
            if (tail) {
                carry += tail;
                emitLinesFromBuffer();
            }
            if (carry.length > 0) {
                const remaining = carry.endsWith('\r') ? carry.slice(0, -1) : carry;
                carry = '';
                onLine(remaining);
            }
        }
    };
}

function appendTailCapped(existing, addition, maxChars = DEFAULT_RETRY_OUTPUT_MAX_CHARS) {
    const combined = (existing || '') + (addition || '');
    if (combined.length <= maxChars) {
        return combined;
    }
    return combined.slice(combined.length - maxChars);
}

module.exports = {
    createLineBuffer,
    appendTailCapped,
    DEFAULT_RETRY_OUTPUT_MAX_CHARS
};
