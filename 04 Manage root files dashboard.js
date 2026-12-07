// ==========================
// LOGIC SUMMARY / CHANGE NOTES
// ==========================
// Sync rule:
// - `04 Manage root files dashboard.js` and the embedded `func` for "Manage root files dashboard"
//   in `flows.json` must always stay synchronized.
// Purpose:
// - Read-only handler of the Files page: lists the log files with sizes and disk usage,
//   shows the selected file and remembers the selection in a JSON config file.
// Config / paths:
// - Config : /data/home/nodered/grid-control-config/files-dashboard-state.json
// - Logs   : /data/home/nodered/grid-control-logs/
// Input (msg.topic):
// - `load-root-files-ui-state-request` (dashboard opened), `files-refresh` -> rescan the folder
// - `load-root-files-ui-state` (exec: the saved selection)                  -> restore it, rescan
// - `root-files-nav` { action: prev | next | select | select-section | refresh, index }
// - `root-files-list` / `root-file-content` (exec stdout)                   -> list / file text
// Outputs (6):
// - 1 summary text, 2 file list, 3 file content, 4 exec "list files", 5 exec "read file",
//   6 file node that stores the selection
// Change notes:
// 1. Initial version.
// 2. Fixed the folder regex (`//+$/` was parsed as a comment, so the node never compiled).
//    Exec commands are now single-quoted for `sh -c` (the exec nodes run `sh -c <payload>`).
//    The list command reports disk usage, log file allocation and sizes. Page opens reuse the
//    last scan for 30 minutes; explicit refresh bypasses the cache but not an active scan.
// 3. `.gz` files are unpacked for the preview, a plain-file preview is cut at 512 KB, the file path is
//    shell-quoted, and the state file stores only the selection (it used to hold a copy of the
//    whole selected file and the file list, rewritten on every click).
// ==========================
const ROOT_PATH = '/data/home/nodered/grid-control-logs';
const CONFIG_PATH = '/data/home/nodered/grid-control-config/files-dashboard-state.json';
const MAX_PREVIEW_KB = 512;
const FOLDER_SECTIONS = [
    '/data/home/nodered/grid-control-logs'
];
const LIST_INTERVAL_MS = 30 * 60000;
const LIST_EXEC_TIMEOUT_MS = 12000; // Slightly longer than the exec node's 10 s timeout.
// #include lib/root-files/scan.js
const LIST_SCRIPT = [
    'echo "@@DF"',
    'df -Pk "' + ROOT_PATH + '" 2>/dev/null | tail -n 1',
    'node -e ' + shellQuote('setTimeout(() => { console.log("@@SCAN_ERROR timeout"); process.exitCode = 1; ' +
        'setTimeout(() => process.exit(1), 100); }, 8500).unref(); (' + scanRootFiles.toString() + ')(require("fs").promises,process.argv[1]).then(' +
        'scan => console.log(scan), error => console.log("@@SCAN_ERROR " + (error.code || error.name)))') +
        ' ' + shellQuote(ROOT_PATH)
].join('; ');

// The exec nodes run `sh -c <payload>`, so the whole script must be one shell word.
function shellQuote(script) {
    return "'" + String(script).replace(/'/g, "'\\''") + "'";
}

// #include lib/root-files/disk-view.js

function byteSize(rawText) {
    if (typeof rawText !== 'string' || !rawText.length) {
        return 0;
    }

    return typeof Buffer !== 'undefined'
        ? Buffer.byteLength(rawText, 'utf8')
        : rawText.length;
}

function normalizeFolder(path) {
    return String(path || '').replace(/\/+$/, '');
}

function sanitizeFile(file) {
    if (!file || typeof file !== 'object') {
        return null;
    }

    const path = typeof file.path === 'string' ? file.path.trim() : '';
    if (!path) {
        return null;
    }

    return {
        path,
        name: typeof file.name === 'string' && file.name.trim() ? file.name.trim() : (path.split('/').pop() || path),
        size: Number(file.size) || 0
    };
}

function normalizeLoadedState(rawState) {
    if (!rawState || typeof rawState !== 'object') {
        return null;
    }

    const files = Array.isArray(rawState.files)
        ? rawState.files.map(sanitizeFile).filter(Boolean)
        : [];
    const requestedPath = typeof rawState.selectedPath === 'string' ? rawState.selectedPath.trim() : '';
    let selectedIndex = Number.isInteger(rawState.selectedIndex) ? rawState.selectedIndex : -1;

    if (requestedPath) {
        const matchedIndex = files.findIndex(file => file.path === requestedPath);
        if (matchedIndex >= 0) {
            selectedIndex = matchedIndex;
        }
    }

    if (!(selectedIndex >= 0 && selectedIndex < files.length)) {
        selectedIndex = files.length ? 0 : 0;
    }

    const rawContent = rawState.content && typeof rawState.content === 'object' ? rawState.content : {};
    const rawText = typeof rawContent.rawText === 'string' ? rawContent.rawText : '';
    const rawStatus = typeof rawContent.status === 'string' ? rawContent.status : 'idle';
    const contentStatus = (rawStatus === 'loading' || rawStatus === 'loading-list')
        ? (rawText ? 'loaded' : (files.length ? 'idle' : 'empty'))
        : rawStatus;
    const contentPath = typeof rawContent.path === 'string' && rawContent.path.trim() ? rawContent.path.trim() : (files[selectedIndex] ? files[selectedIndex].path : ROOT_PATH);

    return {
        files,
        selectedIndex,
        content: {
            path: contentPath,
            name: typeof rawContent.name === 'string' && rawContent.name.trim() ? rawContent.name.trim() : (contentPath.split('/').pop() || ''),
            status: contentStatus,
            fileSize: Number(rawContent.fileSize) || 0,
            rawText
        }
    };
}

function getState() {
    const files = Array.isArray(flow.get('dashboardRootFiles')) ? flow.get('dashboardRootFiles') : [];
    const selectedIndex = Math.max(0, Number(flow.get('dashboardRootFileIndex')) || 0);
    const content = flow.get('dashboardRootFileContent') || {
        path: ROOT_PATH,
        name: '',
        status: 'idle',
        fileSize: 0,
        rawText: ''
    };
    const disk = flow.get('dashboardRootDisk') || null;

    return { files, selectedIndex, content, disk };
}

function saveState(state) {
    flow.set('dashboardRootFiles', state.files);
    flow.set('dashboardRootFileIndex', state.selectedIndex);
    flow.set('dashboardRootFileContent', state.content);
    flow.set('dashboardRootDisk', state.disk || null);
}

function buildPersistMsg(state) {
    const selectedFile = state.files[state.selectedIndex] || null;
    return {
        filename: CONFIG_PATH,
        // Only the selection is written to disk; the list is cached in flow context.
        payload: JSON.stringify({
            selectedPath: selectedFile ? selectedFile.path : '',
            content: { path: state.content.path, name: state.content.name },
            updatedAt: new Date().toISOString()
        }, null, 2),
        encoding: 'utf8'
    };
}

function buildOutputs(state, listMsg, readMsg, persistMsg) {
    const selectedFile = state.files[state.selectedIndex] || null;
    const status = state.content.status || 'idle';
    const diskView = buildDiskView(state.disk, state.files);
    const diskText = diskView.valid
        ? ' | Disk ' + diskView.mount + ' used ' + diskView.usedText + ' of ' + diskView.totalText + ' (' + diskView.usePct + '%), free ' + diskView.availableText
        : '';
    const summary = 'Files ' + state.files.length + ' (' + diskView.logsText + ') | Selected ' + (selectedFile ? selectedFile.name : 'none') + ' | Status ' + status + ' | Size ' + formatBytes(state.content.fileSize || 0) + diskText;

    const folderSections = FOLDER_SECTIONS.map((folderPath, sectionIndex) => {
        const normalized = normalizeFolder(folderPath);
        const sectionFiles = state.files.filter(file => file.path === normalized || file.path.startsWith(normalized + '/'));
        const selectedInSection = selectedFile && (selectedFile.path === normalized || selectedFile.path.startsWith(normalized + '/'));

        return {
            index: sectionIndex,
            path: folderPath,
            count: sectionFiles.length,
            selected: Boolean(selectedInSection),
            firstIndex: sectionFiles.length ? state.files.indexOf(sectionFiles[0]) : -1
        };
    });

    const listPayload = {
        rootPath: ROOT_PATH,
        count: state.files.length,
        status,
        selectedPath: selectedFile ? selectedFile.path : '',
        canPrev: status !== 'loading-list' && state.selectedIndex > 0,
        canNext: status !== 'loading-list' && state.selectedIndex >= 0 && state.selectedIndex < state.files.length - 1,
        isLoading: status === 'loading-list' || status === 'loading',
        folderSections,
        disk: diskView,
        files: state.files.map((file, index) => ({
            index,
            name: file.name,
            path: file.path,
            sizeText: formatBytes(file.size),
            selected: index === state.selectedIndex
        }))
    };

    const rawPayload = {
        fileName: state.content.path || (selectedFile ? selectedFile.path : ROOT_PATH),
        status,
        fileSize: state.content.fileSize || 0,
        rawText: state.content.rawText || ''
    };

    return [
        { payload: summary },
        { payload: listPayload },
        { payload: rawPayload },
        listMsg || null,
        readMsg || null,
        persistMsg || null
    ];
}

function startListReload(state, force = false) {
    const now = Date.now();
    const last = context.get('rootFilesScanAt');
    const started = context.get('rootFilesScanStarted');
    if ((Number.isFinite(started) && now - started < LIST_EXEC_TIMEOUT_MS) ||
        (!force && Number.isFinite(last) && now - last < LIST_INTERVAL_MS)) return buildOutputs(state);
    context.set('rootFilesScanStarted', now);
    // Remember the selected file so the rescan re-selects it.
    const selectedFile = state.files[state.selectedIndex] || null;
    const keepPath = selectedFile ? selectedFile.path : (state.content && state.content.path) || ROOT_PATH;

    state.content = {
        path: keepPath,
        name: '',
        status: 'loading-list',
        fileSize: 0,
        rawText: ''
    };
    saveState(state);

    return buildOutputs(state, {
        topic: 'root-files-list',
        payload: shellQuote(LIST_SCRIPT)
    }, null, buildPersistMsg(state));
}

// Prints at most MAX_PREVIEW_KB of a plain file (`dd`: BusyBox on the GX has no `head -c`);
// `.gz` files (heat pump hours, a few KB) are unpacked in full.
// The path is quoted as a shell word, so a file name can never run as a command.
function buildReadMsg(selectedFile) {
    const file = selectedFile ? shellQuote(selectedFile.path) : '';
    const reader = selectedFile && /\.gz$/.test(selectedFile.path)
        ? 'gzip -dc ' + file
        : 'dd if=' + file + ' bs=1024 count=' + MAX_PREVIEW_KB;
    return selectedFile ? {
        topic: 'root-file-content',
        payload: shellQuote(reader + ' 2>/dev/null'),
        filePath: selectedFile.path,
        fileName: selectedFile.name
    } : null;
}

let state = getState();

if (msg.topic === 'load-root-files-ui-state-request') {
    return startListReload(state);
}

if (msg.topic === 'load-root-files-ui-state' || msg.execNode === 'Read root files UI state file') {
    if (Number.isFinite(context.get('rootFilesScanAt'))) return startListReload(state);
    const rawText = typeof msg.payload === 'string' ? msg.payload.trim() : '';

    if (!rawText) {
        return startListReload(state);
    }

    try {
        const parsed = JSON.parse(rawText);
        const loadedState = normalizeLoadedState(parsed);
        if (loadedState) {
            loadedState.files = state.files;
            loadedState.selectedIndex = Math.max(0, state.files.findIndex(file => file.path === loadedState.content.path));
            loadedState.disk = state.disk;
            return startListReload(loadedState);
        }
    }
    catch (error) {
    }

    return startListReload(state);
}

if (msg.topic === 'files-refresh') {
    return startListReload(state, true);
}

if (msg.topic === 'root-files-nav') {
    const action = msg.payload && msg.payload.action;

    if (action === 'refresh' || !state.files.length) {
        return startListReload(state, action === 'refresh');
    }

    if (action === 'prev') {
        state.selectedIndex = Math.max(0, state.selectedIndex - 1);
    }
    else if (action === 'next') {
        state.selectedIndex = Math.min(state.files.length - 1, state.selectedIndex + 1);
    }
    else if (action === 'select') {
        const requestedIndex = Number(msg.payload && msg.payload.index);
        if (Number.isInteger(requestedIndex) && requestedIndex >= 0 && requestedIndex < state.files.length) {
            state.selectedIndex = requestedIndex;
        }
    }
    else if (action === 'select-section') {
        const requestedIndex = Number(msg.payload && msg.payload.index);
        const folderPath = FOLDER_SECTIONS[requestedIndex];
        const normalized = normalizeFolder(folderPath);
        const firstIndex = state.files.findIndex(file => file.path === normalized || file.path.startsWith(normalized + '/'));
        if (firstIndex >= 0) {
            state.selectedIndex = firstIndex;
        }
    }

    const selectedFile = state.files[state.selectedIndex] || null;
    state.content = {
        path: selectedFile ? selectedFile.path : ROOT_PATH,
        name: selectedFile ? selectedFile.name : '',
        status: selectedFile ? 'loading' : 'empty',
        fileSize: 0,
        rawText: ''
    };
    saveState(state);

    return buildOutputs(state, null, buildReadMsg(selectedFile), buildPersistMsg(state));
}

if (msg.topic === 'root-files-list') {
    const rawText = String(msg.payload || '');
    context.set('rootFilesScanStarted', undefined);

    // stdout always carries the markers; anything else (e.g. stderr) must not wipe the list.
    if (!/^@@FILES\r?$/m.test(rawText) || /^@@SCAN_ERROR /m.test(rawText)) {
        node.warn('Root files scan failed; retaining the previous file list');
        context.set('rootFilesScanAt', undefined);
        state.content.status = 'scan-failed';
        saveState(state);
        return buildOutputs(state);
    }
    context.set('rootFilesScanAt', Date.now());

    const parsed = parseListOutput(rawText);
    const files = parsed.files;

    state.files = files;
    state.disk = parsed.disk;

    const currentPath = state.content && typeof state.content.path === 'string' ? state.content.path : '';
    const matchedIndex = currentPath ? state.files.findIndex(file => file.path === currentPath) : -1;
    state.selectedIndex = matchedIndex >= 0 ? matchedIndex : (files.length ? 0 : 0);

    const selectedFile = state.files[state.selectedIndex] || null;
    state.content = {
        path: selectedFile ? selectedFile.path : ROOT_PATH,
        name: selectedFile ? selectedFile.name : '',
        status: selectedFile ? 'loading' : 'empty',
        fileSize: 0,
        rawText: ''
    };
    saveState(state);

    return buildOutputs(state, null, buildReadMsg(selectedFile), buildPersistMsg(state));
}

if (msg.topic === 'root-file-content') {
    const rawText = typeof msg.payload === 'string' ? msg.payload : '';
    const selectedFile = state.files[state.selectedIndex] || null;
    state.content = {
        path: msg.filePath || (selectedFile ? selectedFile.path : ROOT_PATH),
        name: msg.fileName || (selectedFile ? selectedFile.name : ''),
        status: rawText ? 'loaded' : 'empty',
        fileSize: byteSize(rawText),
        rawText
    };
    saveState(state);

    return buildOutputs(state, null, null, buildPersistMsg(state));
}

return buildOutputs(state, null, null, null);