const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const helpers = require(path.resolve(__dirname, '..', 'src', 'renderer.helpers.js'));
const rendererSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'renderer.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'index.html'), 'utf8');
const cssSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'styles.css'), 'utf8');

function extractNamedFunctionSource(source, functionName) {
    const asyncSignature = `async function ${functionName}(`;
    const syncSignature = `function ${functionName}(`;
    let start = source.indexOf(asyncSignature);
    if (start < 0) start = source.indexOf(syncSignature);
    assert.ok(start >= 0, `Could not find ${functionName} in renderer.js`);

    const paramsStart = source.indexOf('(', start);
    let parenDepth = 0;
    let bodyStart = -1;
    for (let i = paramsStart; i < source.length; i++) {
        if (source[i] === '(') parenDepth += 1;
        if (source[i] === ')') parenDepth -= 1;
        if (parenDepth === 0) {
            bodyStart = source.indexOf('{', i);
            break;
        }
    }
    let depth = 0;
    for (let i = bodyStart; i < source.length; i++) {
        if (source[i] === '{') depth += 1;
        if (source[i] === '}') depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
    }
    throw new Error(`Could not extract ${functionName}`);
}

function createClassList(initial = []) {
    const set = new Set(initial);
    return {
        add(...names) { names.forEach(n => set.add(n)); },
        remove(...names) { names.forEach(n => set.delete(n)); },
        toggle(name, force) {
            if (typeof force === 'boolean') {
                if (force) set.add(name); else set.delete(name);
                return force;
            }
            if (set.has(name)) { set.delete(name); return false; }
            set.add(name); return true;
        },
        contains(name) { return set.has(name); }
    };
}

function createElement(initialClasses = []) {
    return {
        classList: createClassList(initialClasses),
        style: {},
        textContent: '',
        innerHTML: '',
        value: '',
        disabled: false,
        querySelector: () => null,
        setAttribute() {}
    };
}

test('computeModeVisibilityState keeps mode checkboxes locked when stoppedByUser is true', () => {
    const state = helpers.computeModeVisibilityState({
        mode: 'COMPUTER',
        isProcessing: false,
        stoppedByUser: true,
        pauseAfterBatchChecked: true,
        advancedOpen: false,
        diskUsageMode: 'automatic'
    });
    assert.equal(state.disableComputerModeCheckbox, true);
    assert.equal(state.disableCloudModeCheckbox, true);
    assert.equal(state.pauseAfterBatchDisabled, true);
});

test('computeStorageEstimates uses 500 files per batch in pause-after-batch mode', () => {
    const avg = 8 * 1024 * 1024;
    const est = helpers.computeStorageEstimates({
        mode: 'COMPUTER',
        count: 2000,
        pauseAfterBatchChecked: true,
        avgFileBytes: avg,
        formatBytes: (b) => `${b}B`
    });
    assert.equal(est.requiredBytes, 500 * avg);
});

test('startZipDiscovery resets dropZone.searching and btnFindZip on failure and rejection', async () => {
    const resetSource = extractNamedFunctionSource(rendererSrc, 'resetZipDiscoveryUi');
    const startSource = extractNamedFunctionSource(rendererSrc, 'startZipDiscovery');

    const dropZone = createElement();
    const zipDiscoveryStatus = createElement(['hidden']);
    const zipDiscoveryText = createElement();
    const btnFindZip = createElement();
    const zipPathInput = createElement();

    const ctx = vm.createContext({
        dropZone,
        zipDiscoveryStatus,
        zipDiscoveryText,
        btnFindZip,
        zipPathInput,
        window: {
            api: {
                discoverZipSet: async () => { throw new Error('TCC denied'); }
            }
        }
    });

    new vm.Script(`
let zipDiscoveryPromise = null;
let zipDiscoveryResult = null;
let isZipDiscovering = false;
${resetSource}
${startSource}
this.__startZipDiscovery = startZipDiscovery;
`).runInContext(ctx);

    const res = await ctx.__startZipDiscovery(false, '/tmp/empty');
    assert.equal(res.success, false);
    assert.equal(res.error, 'TCC denied');
    assert.equal(dropZone.classList.contains('searching'), false);
    assert.equal(zipDiscoveryStatus.classList.contains('hidden'), true);
    assert.equal(btnFindZip.disabled, false);
});

test('validateZipFile ignores stale responses and displays result.error on failure', async () => {
    const validateSource = extractNamedFunctionSource(rendererSrc, 'validateZipFile');
    const clearSource = extractNamedFunctionSource(rendererSrc, 'clearFilePath');

    const zipPathInput = createElement();
    const fileName = createElement();
    const dropZone = createElement();
    const fileSelected = createElement(['hidden']);
    const zipValidation = createElement(['hidden']);
    const validationStatus = createElement();
    const btnValidationHelp = createElement(['hidden']);
    const storageCheckSection = createElement(['hidden']);
    const storageWarning = createElement(['hidden']);
    const btnFindZip = createElement();

    let resolveSlow;
    const slowPromise = new Promise((r) => { resolveSlow = r; });

    const ctx = vm.createContext({
        zipPathInput,
        fileName,
        dropZone,
        fileSelected,
        zipValidation,
        validationStatus,
        btnValidationHelp,
        storageCheckSection,
        storageWarning,
        btnFindZip,
        document: { getElementById: () => null },
        checkStorage: async () => {},
        updateStartButtonState: () => {},
        window: {
            api: {
                validateZip: (p) => {
                    if (p === '/slow.zip') return slowPromise;
                    return Promise.resolve({ found: false, count: 0, error: 'Archive exceeds safety limits' });
                }
            }
        }
    });

    new vm.Script(`
let zipValidationRequestId = 0;
let storageCheckRequestId = 0;
let currentMemoryCount = 0;
let isStorageCriticallyLow = false;
let lastStorageEstimate = null;
let zipDiscoveryHandled = false;
let zipDiscoveryPromise = null;
let zipDiscoveryResult = null;
${validateSource}
${clearSource}
this.__validateZipFile = validateZipFile;
this.__clearFilePath = clearFilePath;
`).runInContext(ctx);

    // Start slow validation, then clear before it resolves
    zipPathInput.value = '/slow.zip';
    const slowRun = ctx.__validateZipFile('/slow.zip');
    ctx.__clearFilePath();
    resolveSlow({ found: true, count: 100 });
    await slowRun;
    assert.equal(zipValidation.classList.contains('valid'), false, 'stale validation must not mark cleared ZIP as valid');

    // Error message from main is shown directly
    zipPathInput.value = '/bad.zip';
    await ctx.__validateZipFile('/bad.zip');
    assert.equal(zipValidation.classList.contains('invalid'), true);
    assert.ok(validationStatus.textContent.includes('Archive exceeds safety limits'));
});

test('handleProgressUpdate ignores late progress after pause and handles stalled', () => {
    const handleSource = extractNamedFunctionSource(rendererSrc, 'handleProgressUpdate');
    const progressTextContent = createElement();
    const progressEta = createElement();
    const progressFill = createElement();
    const phases = [];

    const ctx = vm.createContext({
        Date,
        progressTextContent,
        progressEta,
        progressFill,
        etaTimestamps: [],
        lastProgressCount: 0,
        lastProgressTime: 0,
        lastUploadUiUpdateAt: 0,
        stoppedByUser: true,
        setProgressPhase: (...args) => phases.push(args),
        setProgressStatusVisibility: () => {},
        formatTimeRemaining: (s) => `${s}s`,
        showBatchPauseModal: () => {},
        formatBytes: (b) => `${b}B`,
        enterNeedsAttentionState: () => {},
        enterRuntimeDiskFullState: () => {},
        showSuccessModal: () => {}
    });

    new vm.Script(`${handleSource}\nthis.__handle = handleProgressUpdate;`).runInContext(ctx);

    progressTextContent.textContent = 'Paused safely';
    ctx.__handle({ type: 'progress', count: 50, total: 100 });
    assert.equal(progressTextContent.textContent, 'Paused safely', 'late progress must not overwrite paused state');

    ctx.stoppedByUser = false;
    ctx.__handle({ type: 'stalled', message: 'No progress for 5 minutes.' });
    assert.equal(progressEta.textContent, 'No progress for 5 minutes.');
    assert.deepEqual(phases.at(-1), ['Slow Progress', 'paused']);
});

test('formatBytes guards against invalid and negative inputs', () => {
    const fnSrc = extractNamedFunctionSource(rendererSrc, 'formatBytes');
    const ctx = vm.createContext({});
    new vm.Script(`${fnSrc}\nthis.__formatBytes = formatBytes;`).runInContext(ctx);

    assert.equal(ctx.__formatBytes(NaN), '0 B');
    assert.equal(ctx.__formatBytes(-100), '0 B');
    assert.equal(ctx.__formatBytes(undefined), '0 B');
    assert.equal(ctx.__formatBytes(0), '0 B');
    assert.equal(ctx.__formatBytes(1024), '1 KB');
});

test('HTML and CSS fixes: instructions modal hidden, Start Over copy, CSP, accessibility, contrast', () => {
    // Instructions modal starts hidden
    assert.ok(htmlSrc.includes('id="instructions-modal" class="modal hidden"'));

    // Start Over modal does not claim to delete processed files
    assert.equal(htmlSrc.includes('delete all processed files'), false);

    // CSP meta tag does not include ignored frame-ancestors directive
    assert.equal(htmlSrc.includes('frame-ancestors'), false);

    // Every modal has role="dialog" and aria-modal="true"
    const modalTags = htmlSrc.match(/<div\s+id="[^"]+"\s+class="modal[^"]*"[^>]*>/g) || [];
    assert.ok(modalTags.length >= 10, `expected modals in index.html, found ${modalTags.length}`);
    for (const tag of modalTags) {
        assert.ok(tag.includes('role="dialog"'), `missing role="dialog" on ${tag}`);
        assert.ok(tag.includes('aria-modal="true"'), `missing aria-modal="true" on ${tag}`);
        assert.ok(tag.includes('aria-labelledby="'), `missing aria-labelledby on ${tag}`);
    }

    // Guide tabs are buttons with role="tab"
    assert.ok(htmlSrc.includes('<button type="button" id="tab-btn-google" class="tab active" role="tab"'));
    assert.ok(htmlSrc.includes('<button type="button" id="tab-btn-icloud" class="tab" role="tab"'));

    // Progress bar has ARIA role
    assert.ok(htmlSrc.includes('class="progress-bar" role="progressbar"'));

    // CSS defines --accent-green and fixes update-banner contrast
    assert.ok(cssSrc.includes('--accent-green:'));
    assert.ok(cssSrc.includes('color: #0f172a;'));

    // Escape handler does not click btnPauseAfterBatch
    assert.equal(rendererSrc.includes('btnPauseAfterBatch.click()'), false);

    // Start Fresh checks clearOutputFolder result
    assert.ok(rendererSrc.includes('const clearResult = await window.api.clearOutputFolder'));
    assert.ok(rendererSrc.includes('!clearResult || !clearResult.success'));

    // Never falls back to '.' for disk check
    assert.equal(rendererSrc.includes("defaults.outputDir || '.'"), false);
});
