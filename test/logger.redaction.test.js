const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
        return {
            app: {
                getPath: () => os.tmpdir(),
                isPackaged: false
            }
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let Logger;
try {
    Logger = require('../src/logger');
} finally {
    Module._load = originalLoad;
}

test('logger redacts common secret key variants case-insensitively', () => {
    const logger = new Logger({ appName: 'DateBack Test' });
    const redacted = logger.redactObject({
        access_token: 'a',
        refresh_token: 'b',
        Authorization: 'Bearer c',
        client_secret: 'd',
        apiKey: 'e',
        nested: { PASSWORD: 'f' },
        key: 'g',
        safe: 'keep'
    });

    assert.equal(redacted.access_token, '<redacted>');
    assert.equal(redacted.refresh_token, '<redacted>');
    assert.equal(redacted.Authorization, '<redacted>');
    assert.equal(redacted.client_secret, '<redacted>');
    assert.equal(redacted.apiKey, '<redacted>');
    assert.equal(redacted.nested.PASSWORD, '<redacted>');
    assert.equal(redacted.key, '<redacted>');
    assert.equal(redacted.safe, 'keep');
});

test('logger redacts camelCase-compound secret keys', () => {
    const logger = new Logger({ appName: 'DateBack Test' });
    const redacted = logger.redactObject({
        authToken: '1',
        sessionToken: '2',
        clientSecret: '3',
        bearerToken: '4',
        idToken: '5',
        cookieValue: '6',
        safeCamelKey: 'keep'
    });

    assert.equal(redacted.authToken, '<redacted>');
    assert.equal(redacted.sessionToken, '<redacted>');
    assert.equal(redacted.clientSecret, '<redacted>');
    assert.equal(redacted.bearerToken, '<redacted>');
    assert.equal(redacted.idToken, '<redacted>');
    assert.equal(redacted.cookieValue, '<redacted>');
    assert.equal(redacted.safeCamelKey, 'keep');
});

test('redactPath redacts .zip export filenames like other media files', () => {
    const logger = new Logger({ appName: 'DateBack Test' });
    const redacted = logger.redactPath('Loading /Users/shalyssa/Downloads/mydata~shalyssa123.zip now');
    assert.ok(!redacted.includes('mydata~shalyssa123.zip'), `expected zip filename to be redacted, got: ${redacted}`);
    assert.ok(redacted.includes('<media-file>'), `expected <media-file> placeholder, got: ${redacted}`);
});

test('redactPath handles paths with spaces and case-insensitive /users/', () => {
    const logger = new Logger('test-spaces');
    const macSpaced = logger.redactPath('Opened /Users/John Doe/Downloads/export.zip safely');
    assert.ok(!macSpaced.includes('John Doe'), `expected macOS spaced username redacted, got: ${macSpaced}`);
    assert.ok(!macSpaced.includes('export.zip'), `expected zip filename redacted, got: ${macSpaced}`);

    const lowerUsers = logger.redactPath('Reading /users/Jane Smith/Pictures/photo.jpg');
    assert.ok(!lowerUsers.includes('Jane Smith'), `expected lowercase /users/ redacted, got: ${lowerUsers}`);

    const winSpaced = logger.redactPath('Saved C:\\Users\\John Doe\\Pictures\\clip.mp4');
    assert.ok(!winSpaced.includes('John Doe'), `expected Windows spaced username redacted, got: ${winSpaced}`);
});

test('redactPath redacts URLs (userinfo, query, fragment), emails, and bearer/auth tokens', () => {
    const logger = new Logger('test-urls');
    const urlStr = logger.redactPath('GET https://alice:s3cr3t@cdn.snap.com/media/123?sig=abc&uid=99#frag failed');
    assert.ok(!urlStr.includes('alice:s3cr3t'), `expected userinfo redacted, got: ${urlStr}`);
    assert.ok(!urlStr.includes('sig=abc'), `expected query string redacted, got: ${urlStr}`);
    assert.ok(!urlStr.includes('#frag'), `expected fragment redacted, got: ${urlStr}`);
    assert.ok(urlStr.includes('https://cdn.snap.com/media/123'), `expected base URL preserved, got: ${urlStr}`);

    const emailStr = logger.redactPath('Contact john.doe+test@example.com for help');
    assert.ok(!emailStr.includes('john.doe+test@example.com'), `expected email redacted, got: ${emailStr}`);
    assert.ok(emailStr.includes('<redacted-email>'), `expected email placeholder, got: ${emailStr}`);

    const tokenStr = logger.redactPath('Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig');
    assert.ok(!tokenStr.includes('eyJhbGciOiJIUzI1NiJ9'), `expected bearer token redacted, got: ${tokenStr}`);
});

test('logger handles circular objects, BigInt, and non-string messages without throwing', async () => {
    const logger = new Logger('test-circular');
    const circular = { name: 'root', count: 42n };
    circular.self = circular;

    const redacted = logger.redactObject(circular);
    assert.equal(redacted.count, '42');
    assert.equal(redacted.self, '[Circular]');

    assert.doesNotThrow(() => {
        logger.error(12345, circular);
    });
    await logger.flush();

    // Write after flush must be a safe no-op
    assert.doesNotThrow(() => {
        logger.info('after flush should be ignored');
    });
    assert.equal(logger.queue.length, 0);
});
